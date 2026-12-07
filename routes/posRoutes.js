import express from 'express';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import {
  getPosStatus,
  getTodayDashboard,
  getSettlementPreview,
  closePosSession,
  reopenPosSession,
  listSettlements,
  getSettlementById
} from '../controllers/posController.js';

export const posRouter = express.Router();

// Safe public POS status endpoint (no financial or sensitive totals exposed)
posRouter.get('/status', getPosStatus);

// Operational Admin & Manager financial dashboard, closing, reopening, and immutable settlements
posRouter.get('/dashboard', requireAuth, requireRoles('admin', 'manager'), getTodayDashboard);
posRouter.get(
  '/settlement-preview',
  requireAuth,
  requireRoles('admin', 'manager'),
  getSettlementPreview
);
posRouter.post('/close', requireAuth, requireRoles('admin', 'manager'), closePosSession);
posRouter.post('/reopen', requireAuth, requireRoles('admin', 'manager'), reopenPosSession);
posRouter.get('/settlements', requireAuth, requireRoles('admin', 'manager'), listSettlements);
posRouter.get('/settlements/:id', requireAuth, requireRoles('admin', 'manager'), getSettlementById);
