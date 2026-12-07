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
    businessSessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'BusinessSession', index: true },
    businessDate: { type: String, index: true },
    discountAmount: { type: Number, default: 0, min: 0 },
    refundAmount: { type: Number, default: 0, min: 0 },
    items: {
      type: [orderItemSchema],
      validate: [(arr) => Array.isArray(arr) && arr.length > 0, 'Order must contain at least one item']
    },
    subtotal: { type: Number, required: true, min: 0 },
    tax: { type: Number, required: true, min: 0 },
    total: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: ['pending', 'accepted', 'preparing', 'ready', 'served', 'rejected', 'CANCELLED'],
      default: 'pending',
      index: true
    },
    paymentStatus: {
      type: String,
      enum: ['PENDING', 'PAID', 'FAILED', 'REFUNDED', 'CANCELLED', 'unpaid', 'paid', 'pending', 'failed', 'refunded'],
      default: 'PENDING'
    },
    paymentMethod: {
      type: String,
      enum: ['PAY_AT_COUNTER', 'RAZORPAY', 'counter', 'upi', 'card', 'cash'],
      default: 'PAY_AT_COUNTER'
    },
    transactionRef: { type: String },
    razorpayOrderId: { type: String, index: true, sparse: true },
    razorpayPaymentId: { type: String, unique: true, sparse: true },
    paymentVerifiedAt: { type: Date },
    cancelledAt: { type: Date },
    cancelledBy: { type: String, enum: ['customer', 'staff', 'manager', 'admin', 'system'] },
    cancellationReason: { type: String },
    refundStatus: {
      type: String,
      enum: ['NONE', 'PENDING_REFUND', 'REFUNDED', 'FAILED'],
      default: 'NONE'
    },
    refundId: { type: String },
    refundNotes: { type: String },
    refundRequestedAt: { type: Date },
    refundedAt: { type: Date },
    customerName: { type: String, default: '' },
    customerPhone: { type: String, trim: true, default: '' },
    specialInstructions: { type: String },
    servedAt: { type: Date, index: true },
    staffStationArchived: { type: Boolean, default: false, index: true },
    idempotencyKey: { type: String, unique: true, sparse: true },
    editExpiresAt: { type: Number, required: true },
    editingLocked: { type: Boolean, default: false },
    history: [historyEntrySchema]
  },
  { timestamps: true }
);

export const Order = mongoose.model('Order', orderSchema);
