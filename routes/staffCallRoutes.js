import express from 'express';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import {
  createStaffCall,
  listStaffCalls,
  getTableStaffCalls,
  acknowledgeStaffCall,
  resolveStaffCall
} from '../controllers/staffCallController.js';

export const staffCallRouter = express.Router();

// Public guest assistance endpoint (validated against Table)
staffCallRouter.post('/', createStaffCall);
staffCallRouter.get('/table/:tableNumber', getTableStaffCalls);

// Protected Staff, Manager & Admin endpoints
staffCallRouter.get('/', requireAuth, requireRoles('admin', 'manager', 'staff'), listStaffCalls);
staffCallRouter.patch('/:id/acknowledge', requireAuth, requireRoles('admin', 'manager', 'staff'), acknowledgeStaffCall);
staffCallRouter.patch('/:id/resolve', requireAuth, requireRoles('admin', 'manager', 'staff'), resolveStaffCall);
