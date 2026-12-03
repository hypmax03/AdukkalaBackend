import mongoose from 'mongoose';

const tableSchema = new mongoose.Schema(
  {
    tableId: { type: String, required: true, unique: true, trim: true },
    label: { type: String, required: true, trim: true },
    section: {
      type: String,
      enum: ['Indoor Dining', 'Courtyard Verandah', 'Malabar Lounge', 'Chef Counter'],
      default: 'Indoor Dining'
    },
    capacity: { type: Number, required: true, min: 1, default: 4 },
    isActive: { type: Boolean, default: true },
    currentOrderId: { type: String, default: null }
  },
  { timestamps: true }
);

export const Table = mongoose.model('Table', tableSchema);
