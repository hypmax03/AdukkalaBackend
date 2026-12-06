import mongoose from 'mongoose';

const archiveItemSchema = new mongoose.Schema(
  {
    menuItemId: { type: String, required: true },
    name: { type: String, required: true },
    price: { type: Number, required: true, min: 0 },
    quantity: { type: Number, required: true, min: 1 },
    isVeg: { type: Boolean, default: true }
  },
  { _id: false }
);

const staffTicketArchiveSchema = new mongoose.Schema(
  {
    orderNumber: { type: String, required: true, unique: true, index: true },
    tableNumber: { type: String, required: true },
    customerName: { type: String, default: '' },
    customerPhone: { type: String, default: '' },
    items: [archiveItemSchema],
    total: { type: Number, required: true, min: 0 },
    paymentStatus: { type: String, default: 'PENDING' },
    paymentMethod: { type: String, default: 'PAY_AT_COUNTER' },
    servedAt: { type: Date, required: true },
    archivedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true }
  },
  { timestamps: true }
);

// Automatically expire Staff Station archive metadata after 1 day without touching permanent Order records
staffTicketArchiveSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const StaffTicketArchive = mongoose.model('StaffTicketArchive', staffTicketArchiveSchema);
