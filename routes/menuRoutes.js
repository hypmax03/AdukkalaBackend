import express from 'express';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import {
  getMenu,
  createMenuItem,
  updateMenuItem,
  toggleAvailability,
  toggleBestseller,
  deleteMenuItem,
  seedMenu,
  createCategory,
  deleteCategory
} from '../controllers/menuController.js';

export const menuRouter = express.Router();
export const categoriesRouter = express.Router();

menuRouter.get('/', getMenu);
menuRouter.post('/', requireAuth, requireRoles('admin', 'manager'), createMenuItem);
menuRouter.post('/seed', requireAuth, requireRoles('admin', 'manager'), seedMenu);
menuRouter.put('/:id', requireAuth, requireRoles('admin', 'manager'), updateMenuItem);
menuRouter.patch('/:id/availability', requireAuth, requireRoles('admin', 'manager'), toggleAvailability);
menuRouter.patch('/:id/bestseller', requireAuth, requireRoles('admin', 'manager'), toggleBestseller);
menuRouter.delete('/:id', requireAuth, requireRoles('admin', 'manager'), deleteMenuItem);

categoriesRouter.post('/', requireAuth, requireRoles('admin', 'manager'), createCategory);
categoriesRouter.delete('/:id', requireAuth, requireRoles('admin', 'manager'), deleteCategory);
