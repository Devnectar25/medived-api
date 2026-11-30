const express = require('express');
const router = express.Router();
const cartController = require('../controllers/cartController');
const { protect } = require('../middlewares/authMiddleware');

// Public live availability check for guest carts and stale catalog verification
router.post('/validate', cartController.validateCartProducts);

router.use(protect);

router.get('/', cartController.getCart);
router.post('/add', cartController.addToCart);
router.post('/instant', cartController.instantCheckout);
router.patch('/update', cartController.updateQuantity);
router.delete('/item/:productId', cartController.removeFromCart);
router.delete('/clear', cartController.clearCart);
router.post('/sync', cartController.syncCart);

module.exports = router;
