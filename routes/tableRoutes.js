import express from 'express';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import { listTables, getTableById, toggleTableStatus } from '../controllers/tableController.js';

export const tableRouter = express.Router();

tableRouter.get('/', listTables);
tableRouter.get('/:tableId', getTableById);
tableRouter.patch('/:tableId/toggle', requireAuth, requireRoles('admin', 'manager'), toggleTableStatus);
