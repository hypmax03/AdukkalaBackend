import express from 'express';
import { authenticateToken, requireRole } from '../middleware/auth.js';
import {
  submitFoodRating,
  getRatingsForItem,
  getMySessionRatings,
  listAllRatings,
  deleteRating
} from '../controllers/ratingController.js';

export const ratingRouter = express.Router();

// Admin & Manager review moderation routes
ratingRouter.get('/', authenticateToken, requireRole('admin', 'manager'), listAllRatings);
ratingRouter.delete('/:ratingId', authenticateToken, requireRole('admin', 'manager'), deleteRating);

// Public diner rating routes
ratingRouter.post('/', submitFoodRating);
ratingRouter.get('/mine', getMySessionRatings);
ratingRouter.get('/:foodItemId', getRatingsForItem);
