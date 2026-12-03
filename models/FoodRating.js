import mongoose from 'mongoose';

const foodRatingSchema = new mongoose.Schema(
  {
    foodItemId: { type: String, required: true, trim: true, index: true },
    rating: {
      type: Number,
      required: true,
      min: 1,
      max: 5,
      validate: {
        validator: Number.isInteger,
        message: 'Rating must be an integer between 1 and 5.'
      }
    },
    review: { type: String, trim: true, maxlength: 300, default: '' },
    sessionId: { type: String, required: true, trim: true, index: true },
    tableNumber: { type: String, required: true, trim: true, default: '01' }
  },
  { timestamps: true }
);

// Prevent duplicate ratings from the same customer/session for the same food item
foodRatingSchema.index({ foodItemId: 1, sessionId: 1 }, { unique: true });

export const FoodRating = mongoose.model('FoodRating', foodRatingSchema);
