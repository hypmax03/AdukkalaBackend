import mongoose from 'mongoose';

const orderItemSchema = new mongoose.Schema(
  {
    menuItemId: { type: String, required: true },
    name: { type: String, required: true },
    price: { type: Number, required: true, min: 0 },
    quantity: { type: Number, required: true, min: 1 },
    isVeg: { type: Boolean, default: true }
  },
  { _id: false }
);

const historyEntrySchema = new mongoose.Schema(
  {
    timestamp: { type: Number, required: true },
    action: { type: String, required: true },
    actor: { type: String, enum: ['customer', 'waiter', 'system', 'owner', 'staff', 'manager', 'admin'], default: 'system' },
    note: { type: String }
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    orderNumber: { type: String, required: true, unique: true, index: true },
    publicToken: { type: String, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
    tableNumber: { type: String, required: true, index: true },
    orderType: { type: String, enum: ['dine-in'], default: 'dine-in' },
    items: {
      type: [orderItemSchema],
      validate: [(arr) => Array.isArray(arr) && arr.length > 0, 'Order must contain at least one item']
    },
    subtotal: { type: Number, required: true, min: 0 },
    tax: { type: Number, required: true, min: 0 },
    total: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: ['pending', 'accepted', 'preparing', 'ready', 'served', 'rejected'],
      default: 'pending',
      index: true
    },
    paymentStatus: {
      type: String,
      enum: ['unpaid', 'paid', 'pending', 'failed', 'refunded'],
      default: 'unpaid'
    },
    paymentMethod: {
      type: String,
      enum: ['counter', 'upi', 'card', 'cash'],
      default: 'counter'
    },
    transactionRef: { type: String },
    customerName: { type: String, default: '' },
    specialInstructions: { type: String },
    idempotencyKey: { type: String, unique: true, sparse: true },
    editExpiresAt: { type: Number, required: true },
    editingLocked: { type: Boolean, default: false },
    history: [historyEntrySchema]
  },
  { timestamps: true }
);

export const Order = mongoose.model('Order', orderSchema);
