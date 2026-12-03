import express from 'express';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import {
  createOrder,
  listOrders,
  getOrdersForTable,
  getOrderById,
  updateOrderStatus,
  updateOrderPayment,
  modifyGraceOrder
} from '../controllers/orderController.js';

export const orderRouter = express.Router();

// Public customer dine-in routes
orderRouter.post('/', createOrder);
orderRouter.get('/table/:tableNumber', getOrdersForTable);
orderRouter.patch('/:orderId/grace', modifyGraceOrder);

// Protected staff/manager/admin listing & mutations
orderRouter.get('/', requireAuth, requireRoles('admin', 'manager', 'staff'), listOrders);
orderRouter.patch('/:orderId/status', requireAuth, requireRoles('admin', 'manager', 'staff'), updateOrderStatus);
orderRouter.patch('/:orderId/payment', requireAuth, requireRoles('admin', 'manager', 'staff'), updateOrderPayment);

// Public with secure order token OR authenticated staff/manager/admin
orderRouter.get('/:orderId', getOrderById);
