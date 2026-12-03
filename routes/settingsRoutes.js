import express from 'express';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import { getSettings, updateSettings } from '../controllers/settingsController.js';

export const settingsRouter = express.Router();

settingsRouter.get('/', getSettings);
settingsRouter.put('/', requireAuth, requireRoles('admin'), updateSettings);
