import express from 'express';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import {
  createOrder,
  listOrders,
  getMyOrders,
  getOrdersForTable,
  getOrderById,
  updateOrderStatus,
  updateOrderPayment,
  initiateRazorpayPayment,
  verifyRazorpayPayment,
  recordRazorpayFailure,
  switchOrderToCounter,
  modifyGraceOrder,
  cancelOrder,
  getStaffStationTickets,
  getOrderAnalytics
} from '../controllers/orderController.js';

export const orderRouter = express.Router();

// Public customer dine-in routes (guest token or auth validated in controller)
orderRouter.post('/', createOrder);
orderRouter.get('/table/:tableNumber', getOrdersForTable);
orderRouter.post('/:orderId/cancel', cancelOrder);
orderRouter.patch('/:orderId/grace', modifyGraceOrder);
orderRouter.post('/:orderId/payment/razorpay', initiateRazorpayPayment);
orderRouter.post('/:orderId/payment/verify', verifyRazorpayPayment);
orderRouter.post('/:orderId/payment/failure', recordRazorpayFailure);
orderRouter.post('/:orderId/payment/counter', switchOrderToCounter);

// Authenticated user's own order history (customer or any logged-in user)
orderRouter.get('/my', requireAuth, getMyOrders);

// Protected staff/manager/admin listing & mutations
orderRouter.get('/', requireAuth, requireRoles('admin', 'manager', 'staff'), listOrders);
orderRouter.get('/staff-station', requireAuth, requireRoles('admin', 'manager', 'staff'), getStaffStationTickets);
orderRouter.get('/analytics', requireAuth, requireRoles('admin'), getOrderAnalytics);
orderRouter.patch('/:orderId/status', requireAuth, requireRoles('admin', 'manager', 'staff'), updateOrderStatus);
orderRouter.patch('/:orderId/payment', requireAuth, requireRoles('admin', 'manager', 'staff'), updateOrderPayment);

// Public with secure order token OR authenticated staff/manager/admin OR owning customer
orderRouter.get('/:orderId', getOrderById);
