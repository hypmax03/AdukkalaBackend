import mongoose from 'mongoose';

const addOnSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
    price: { type: Number, required: true, min: 0 }
  },
  { _id: false }
);

const menuItemSchema = new mongoose.Schema(
  {
    itemId: { type: String, required: true, unique: true, trim: true },
    slug: { type: String, trim: true },
    name: { type: String, required: true, trim: true },
    malayalamName: { type: String, trim: true },
    description: { type: String, required: true },
    category: { type: String, required: true, index: true },
    price: { type: Number, required: true, min: 1 },
    classification: {
      type: String,
      enum: ['Veg', 'Non-Veg'],
      required: true,
      default: 'Veg',
      index: true
    },
    isVeg: { type: Boolean, default: true },
    isAvailable: { type: Boolean, default: true, index: true },
    isChefSpecial: { type: Boolean, default: false },
    isBestseller: { type: Boolean, default: false },
    isTodaySpecial: { type: Boolean, default: false },
    isSpicy: { type: Boolean, default: false },
    prepTimeMinutes: { type: Number, default: 18 },
    calories: { type: Number, default: 400 },
    region: { type: String, default: 'Kerala' },
    collections: [{ type: String }],
    addOns: [addOnSchema],
    image: { type: String, required: true },
    tags: [{ type: String }],
    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: { type: Date, default: null },
    deleteExpiresAt: { type: Date, default: null }
  },
  { timestamps: true }
);

export const MenuItem = mongoose.model('MenuItem', menuItemSchema);
