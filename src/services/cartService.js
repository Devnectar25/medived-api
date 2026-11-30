const pool = require('../config/db');

const mapCartItemRow = (item) => ({
    ...item,
    id: item.product_id.toString(), // HOM-129: Consistent ID for UI (always Product ID)
    productId: item.product_id.toString(),
    cartItemId: item.id ?? null, // Keep DB ID if needed for debugging
    name: item.name,
    brand: item.brand_name || 'Homved',
    category: item.category_name || 'Uncategorized',
    price: parseFloat(item.price),
    originalPrice: parseFloat(item.originalprice),
    discount: parseFloat(item.discount),
    category_id: item.category_id ?? null,
    brand_id: item.brand_id ?? null,
    stockQuantity: item.stock_quantity !== null && item.stock_quantity !== undefined ? parseInt(item.stock_quantity, 10) : null,
    inStock: item.instock ?? true
});

exports.getCart = async (userId) => {
    // Purge any rows whose product was deleted or deactivated
    await pool.query(
        `DELETE FROM cart_items c
         WHERE c.user_id = $1
           AND NOT EXISTS (
               SELECT 1 FROM products p
               WHERE p.product_id = c.product_id
                 AND COALESCE(p.active, true) = true
           )`,
        [userId]
    );

    const result = await pool.query(
        `SELECT
            c.id,
            c.product_id,
            c.quantity,
            p.productname  AS name,
            p.price,
            p.image,
            p.originalprice,
            p.discount,
            p.category_id,
            p.brand        AS brand_id,
            p.stock_quantity,
            p.instock,
            cat.name       AS category_name,
            b.name         AS brand_name
         FROM cart_items c
         JOIN products p ON c.product_id = p.product_id
         LEFT JOIN category cat ON p.category_id = cat.category_id
         LEFT JOIN brand b ON p.brand = b.brand_id
         WHERE c.user_id = $1
           AND COALESCE(p.active, true) = true`,
        [userId]
    );
    return result.rows.map(mapCartItemRow);
};

exports.validateCartProducts = async (productIds) => {
    if (!Array.isArray(productIds) || productIds.length === 0) return [];
    const numericIds = Array.from(
        new Set(productIds.map((id) => parseInt(id, 10)).filter((id) => !isNaN(id)))
    );
    if (numericIds.length === 0) return [];

    const result = await pool.query(
        `SELECT
            p.product_id,
            p.productname  AS name,
            p.price,
            p.image,
            p.originalprice,
            p.discount,
            p.category_id,
            p.brand        AS brand_id,
            p.stock_quantity,
            p.instock,
            cat.name       AS category_name,
            b.name         AS brand_name
         FROM products p
         LEFT JOIN category cat ON p.category_id = cat.category_id
         LEFT JOIN brand b ON p.brand = b.brand_id
         WHERE p.product_id = ANY($1::integer[])
           AND COALESCE(p.active, true) = true`,
        [numericIds]
    );
    return result.rows.map(mapCartItemRow);
};

exports.addToCart = async (userId, productId, quantity, setMode = false) => {
    const parsedId = parseInt(productId, 10);
    if (isNaN(parsedId)) {
        throw Object.assign(new Error('This product is no longer available.'), { statusCode: 404 });
    }

    const prodRes = await pool.query(
        `SELECT product_id, stock_quantity, instock, COALESCE(active, true) AS is_active
         FROM products WHERE product_id = $1::integer`,
        [parsedId]
    );
    const prod = prodRes.rows[0];
    if (!prod || !prod.is_active) {
        await pool.query(`DELETE FROM cart_items WHERE user_id = $1 AND product_id = $2::integer`, [userId, parsedId]).catch(() => {});
        throw Object.assign(new Error('This product is no longer available.'), { statusCode: 404 });
    }
    if (prod.instock === false || (prod.stock_quantity !== null && prod.stock_quantity !== undefined && parseInt(prod.stock_quantity, 10) <= 0)) {
        throw Object.assign(new Error('This product is currently out of stock.'), { statusCode: 400 });
    }

    // HOM-11: If setMode is true, we reset the quantity to exactly 'quantity' (usually 1)
    // instead of incrementing. This supports modern Reorder and Buy Now behaviors.
    const result = await pool.query(
        `INSERT INTO cart_items (user_id, product_id, quantity, updated_at)
         SELECT $1, $2::integer, LEAST(10, LEAST($3, COALESCE(p.stock_quantity, 10))), NOW()
         FROM products p
         WHERE p.product_id = $2::integer
           AND COALESCE(p.active, true) = true
         ON CONFLICT (user_id, product_id)
         DO UPDATE SET 
            quantity = CASE 
                WHEN $4 THEN LEAST(10, LEAST(EXCLUDED.quantity, COALESCE((SELECT stock_quantity FROM products WHERE product_id = cart_items.product_id), 10)))
                ELSE LEAST(10, LEAST(cart_items.quantity + EXCLUDED.quantity, COALESCE((SELECT stock_quantity FROM products WHERE product_id = cart_items.product_id), 10)))
            END, 
            updated_at = NOW()
         RETURNING *`,
        [userId, parsedId, quantity, setMode]
    );
    if (!result.rows[0]) {
        throw Object.assign(new Error('This product is no longer available.'), { statusCode: 404 });
    }
    return result.rows[0];
};

exports.updateQuantity = async (userId, productId, quantity) => {
    const parsedId = parseInt(productId, 10);
    if (isNaN(parsedId)) {
        throw Object.assign(new Error('This product is no longer available.'), { statusCode: 404 });
    }

    // HOM-129: Cap quantity at available stock and ensure product is still active
    const result = await pool.query(
        `UPDATE cart_items c
         SET quantity = LEAST(10, LEAST($3, COALESCE(p.stock_quantity, 10))),
             updated_at = NOW()
         FROM products p
         WHERE c.user_id = $1
           AND c.product_id = $2::integer
           AND p.product_id = c.product_id
           AND COALESCE(p.active, true) = true
         RETURNING c.*`,
        [userId, parsedId, quantity]
    );
    if (result.rows.length === 0) {
        const activeCheck = await pool.query(
            `SELECT 1 FROM products WHERE product_id = $1::integer AND COALESCE(active, true) = true`,
            [parsedId]
        );
        if (activeCheck.rows.length === 0) {
            await pool.query(`DELETE FROM cart_items WHERE user_id = $1 AND product_id = $2::integer`, [userId, parsedId]).catch(() => {});
            throw Object.assign(new Error('This product is no longer available.'), { statusCode: 404 });
        }
    }
    return result.rows[0];
};

exports.removeFromCart = async (userId, productId) => {
    const result = await pool.query(
        `DELETE FROM cart_items
         WHERE user_id = $1 AND product_id = $2
         RETURNING *`,
        [userId, productId]
    );
    return result.rows[0];
};

exports.clearCart = async (userId) => {
    await pool.query(
        `DELETE FROM cart_items
         WHERE user_id = $1`,
        [userId]
    );
};

exports.syncCart = async (userId, localItems) => {
    if (!localItems || !Array.isArray(localItems)) return;

    // One statement for the whole cart; the last entry wins if a product is listed twice
    const quantities = new Map();
    for (const item of localItems) quantities.set(parseInt(item.id, 10), parseInt(item.quantity, 10));
    const rows = [...quantities].filter(([id, quantity]) => !isNaN(id) && !isNaN(quantity));
    if (rows.length === 0) return;

    // HOM-129: Ensure sync respects stock and ignores deleted or inactive products
    await pool.query(
        `INSERT INTO cart_items (user_id, product_id, quantity, updated_at)
         SELECT $1, p.product_id, LEAST(10, l.quantity, COALESCE(p.stock_quantity, 10)), NOW()
         FROM unnest($2::integer[], $3::integer[]) AS l(product_id, quantity)
         JOIN products p ON p.product_id = l.product_id
         WHERE COALESCE(p.active, true) = true
         ON CONFLICT (user_id, product_id)
         DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = NOW()`,
        [userId, rows.map((r) => r[0]), rows.map((r) => r[1])]
    );
};
