import mongoose from 'mongoose';

const staffCallSchema = new mongoose.Schema(
  {
    tableNumber: { type: String, required: true, trim: true, index: true },
    orderId: { type: String, trim: true },
    customerName: { type: String, trim: true, default: '' },
    customerPhone: { type: String, trim: true, default: '' },
    note: { type: String, trim: true, maxlength: 200, default: 'Table assistance requested' },
    status: {
      type: String,
      enum: ['pending', 'acknowledged', 'resolved'],
      default: 'pending',
      index: true
    },
    guestSessionId: { type: String, trim: true },
    acknowledgedBy: {
      id: { type: String },
      name: { type: String },
      role: { type: String }
    },
    acknowledgedAt: { type: Date },
    resolvedBy: {
      id: { type: String },
      name: { type: String },
      role: { type: String }
    },
    resolvedAt: { type: Date }
  },
  { timestamps: true }
);

export const StaffCall = mongoose.model('StaffCall', staffCallSchema);
