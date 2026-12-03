import mongoose from 'mongoose';

const categorySchema = new mongoose.Schema(
  {
    catId: { type: String, required: true, unique: true, trim: true },
    name: { type: String, required: true, unique: true, trim: true },
    slug: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    bannerImage: { type: String, default: '/images/menu/kerala-sadya-banana-leaf.webp' }
  },
  { timestamps: true }
);

export const Category = mongoose.model('Category', categorySchema);
