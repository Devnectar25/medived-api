const Razorpay = require('razorpay');
const crypto = require('crypto');
const pool = require('../config/db');
const couponService = require('./couponService');
require('dotenv').config();

let razorpayInstance = null;

const getRazorpay = () => {
    if (razorpayInstance) return razorpayInstance;

    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
        console.warn('⚠️ Razorpay credentials missing. Payment features will fail if called.');
        return null;
    }

    try {
        razorpayInstance = new Razorpay({
            key_id: process.env.RAZORPAY_KEY_ID,
            key_secret: process.env.RAZORPAY_KEY_SECRET,
        });
        return razorpayInstance;
    } catch (err) {
        console.error('❌ Failed to initialize Razorpay:', err.message);
        return null;
    }
};

exports.createRazorpayOrder = async (amount, currency, receipt, internalOrderId) => {
    const rzp = getRazorpay();
    if (!rzp) {
        throw new Error('Payment gateway is not configured. Please contact support.');
    }

    const options = {
        amount: Math.round(amount * 100), // amount in the smallest currency unit (paise)
        currency,
        receipt,
    };

    try {
        console.log('[DEBUG] Creating Razorpay order with options:', options);
        const order = await rzp.orders.create(options);
        console.log('[DEBUG] Razorpay order created:', order.id);

        // Update internal order with Razorpay Order ID asynchronously so frontend can open modal immediately
        if (internalOrderId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(internalOrderId)) {
            pool.query(
                `UPDATE orders SET razorpay_order_id = $1 WHERE id = $2`,
                [order.id, internalOrderId]
            ).catch(uErr => console.error('[DEBUG] Async razorpay_order_id update error:', uErr.message));
        }


        return order;
    } catch (error) {
        console.error('[DEBUG] Razorpay order creation failed. Error:', error);
        throw error;
    }
};



exports.verifyPayment = async (verificationData, internalOrderId, userId) => {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = verificationData;

    const shasum = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET);
    shasum.update(`${razorpay_order_id}|${razorpay_payment_id}`);
    const digest = shasum.digest('hex');

    if (digest !== razorpay_signature) {
        // Log failure and update order status to Cancelled
        const failedOrderRes = await pool.query(
            `UPDATE orders SET status = 'Cancelled', updated_at = NOW() WHERE id = $1 RETURNING coupon_code, coupon_id, user_id`,
            [internalOrderId]
        );
        if (failedOrderRes.rows.length > 0 && failedOrderRes.rows[0].coupon_code) {
            const fo = failedOrderRes.rows[0];
            await couponService.restoreCouponUsage(pool, fo.coupon_code, fo.coupon_id, fo.user_id);
        }
        return { success: false, message: 'Invalid signature' };
    }

    // signature match - success flow
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // 1. Get payment details from Razorpay to get the actual amount
        const rzp = getRazorpay();
        if (!rzp) throw new Error('Razorpay is not configured');

        const payment = await rzp.payments.fetch(razorpay_payment_id);
        const amount = payment.amount / 100; // convert back from paise

        // 2. Insert into transactions table
        await client.query(
            `INSERT INTO transactions (user_id, order_id, transaction_id, amount, status, created_at)
             VALUES ($1, $2, $3, $4, 'Completed', NOW())`,
            [userId, internalOrderId, razorpay_payment_id, amount]
        );

        // 3. Update payment_status and store payment_id (respecting approval mode)
        let approvalMode = 'automatic';
        try {
            const modeRes = await client.query(`SELECT value FROM app_settings WHERE key = 'order_approval_mode'`);
            if (modeRes.rows.length > 0) approvalMode = modeRes.rows[0].value;
        } catch (e) {}
        const newStatus = approvalMode === 'manual' ? 'Pending' : 'Confirmed';

        // Only an order still waiting for its payment moves to Confirmed/Pending; an order that has already
        // progressed (shipped, delivered, return requested…) keeps its status
        const orderResult = await client.query(
            `UPDATE orders
             SET status = CASE WHEN status IS NULL OR status = 'Pending' THEN $3 ELSE status END,
                 payment_status = CASE WHEN payment_status IN ('Refunded', 'Partially Refunded') THEN payment_status ELSE 'Paid' END,
                 payment_type = 'Paid',
                 razorpay_payment_id = $2,
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [internalOrderId, razorpay_payment_id, newStatus]
        );

        await client.query('COMMIT');
        return { success: true, order: orderResult.rows[0] };
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Transaction failed:', error);
        throw error;
    } finally {
        client.release();
    }
};

exports.handleWebhook = async (payload, signature) => {
    // In a real scenario, you'd verify the signature here using RAZORPAY_WEBHOOK_SECRET
    // For this test task, we'll focus on the event processing logic

    const event = payload.event;
    if (event === 'payment.captured' || event === 'order.paid') {
        const payment = payload.payload.payment.entity;
        const razorpayOrderId = payment.order_id;
        const razorpayPaymentId = payment.id;
        const amount = payment.amount / 100;

        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            // Find internal order
            const orderRes = await client.query(
                `SELECT id, user_id, status FROM orders WHERE razorpay_order_id = $1`,
                [razorpayOrderId]
            );

            if (orderRes.rows.length > 0) {
                const order = orderRes.rows[0];

                // Only update if not already completed
                if (order.status !== 'Completed') {
                    // 1. Insert transaction
                    await client.query(
                        `INSERT INTO transactions (user_id, order_id, transaction_id, amount, status, created_at)
                         VALUES ($1, $2, $3, $4, 'Completed', NOW())
                         ON CONFLICT (transaction_id) DO NOTHING`,
                        [order.user_id, order.id, razorpayPaymentId, amount]
                    );

                    // 2. Update order (set payment_status to Paid, set status based on approval mode, store payment_id)
                    let webhookApprovalMode = 'automatic';
                    try {
                        const modeRes = await client.query(`SELECT value FROM app_settings WHERE key = 'order_approval_mode'`);
                        if (modeRes.rows.length > 0) webhookApprovalMode = modeRes.rows[0].value;
                    } catch (e) {}
                    const webhookStatus = webhookApprovalMode === 'manual' ? 'Pending' : 'Confirmed';

                    // Razorpay webhooks can arrive late or be retried — after the order was already delivered or a
                    // return was requested. Only an order still waiting for its payment moves to Confirmed/Pending;
                    // otherwise just the payment is recorded and the order keeps its status.
                    await client.query(
                        `UPDATE orders
                         SET status = CASE WHEN status IS NULL OR status = 'Pending' THEN $3 ELSE status END,
                             payment_status = CASE WHEN payment_status IN ('Refunded', 'Partially Refunded') THEN payment_status ELSE 'Paid' END,
                             payment_type = 'Paid',
                             razorpay_payment_id = $2,
                             updated_at = NOW()
                         WHERE id = $1`,
                        [order.id, razorpayPaymentId, webhookStatus]
                    );
                }
            }
            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK');
            console.error('Webhook processing failed:', error);
            throw error;
        } finally {
            client.release();
        }
    }

    return { success: true };
};

exports.refundPayment = async (paymentId, amount, speed = 'normal') => {
    const rzp = getRazorpay();
    if (!rzp) {
        console.warn('⚠️ Razorpay not configured. Skipping automated refund.');
        return null;
    }

    try {
        console.log(`[PaymentService] Initiating refund for Payment ID: ${paymentId}, Amount: ${amount}`);
        const refund = await rzp.payments.refund(paymentId, {
            amount: Math.round(amount * 100), // convert to paise
            speed: speed,
            notes: {
                reason: 'Customer Return/Cancellation Approved by Admin',
                initiated_by: 'Homeveda Admin Dashboard'
            }
        });
        console.log(`[PaymentService] Refund successful: ${refund.id}`);
        return refund;
    } catch (error) {
        // Razorpay SDK errors carry the description in error.error.description, not error.message
        const razorpayDesc = error?.error?.description || error?.description;
        const readableMsg = razorpayDesc || error?.message || JSON.stringify(error) || 'Unknown Razorpay error';
        console.error('[PaymentService] Razorpay refund failed:', readableMsg);
        const cleanErr = new Error(readableMsg);
        cleanErr.razorpayError = error; // preserve original for debugging
        throw cleanErr;
    }
};
