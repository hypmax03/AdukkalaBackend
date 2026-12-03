import express from 'express';
import { authenticateToken, requireRole } from '../middleware/auth.js';
import {
  login,
  registerCustomer,
  logout,
  getMe,
  getUserById,
  listUsers,
  createUser,
  toggleUserStatus,
  updateUserRole
} from '../controllers/authController.js';

export const authRouter = express.Router();
export const usersRouter = express.Router();

authRouter.post('/login', login);
authRouter.post('/logout', logout);
authRouter.get('/me', authenticateToken, getMe);
authRouter.post('/register', registerCustomer);

usersRouter.get('/', authenticateToken, requireRole('admin'), listUsers);
usersRouter.get('/:id', authenticateToken, getUserById);
usersRouter.post('/', authenticateToken, requireRole('admin'), createUser);
usersRouter.patch('/:id/toggle', authenticateToken, requireRole('admin'), toggleUserStatus);
usersRouter.patch('/:id/role', authenticateToken, requireRole('admin'), updateUserRole);
