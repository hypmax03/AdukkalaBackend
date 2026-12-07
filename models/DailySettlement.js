import mongoose from 'mongoose';

const actorSnapshotSchema = new mongoose.Schema(
  {
    id: { type: String },
    name: { type: String },
    role: { type: String }
  },
  { _id: false }
);

const dailySettlementSchema = new mongoose.Schema(
  {
    settlementNumber: { type: String, required: true, unique: true, index: true },
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BusinessSession',
      required: true,
      unique: true,
      index: true
    },
    sessionCode: { type: String, required: true },
    businessDate: { type: String, required: true, index: true },
    openedAt: { type: Date, required: true },
    closedAt: { type: Date, required: true },
    openedBy: { type: actorSnapshotSchema },
    closedBy: { type: actorSnapshotSchema, required: true },
    createdBy: { type: actorSnapshotSchema, required: true },
    closingNotes: { type: String, maxlength: 500, default: '' },
    orderSummary: {
      totalOrders: { type: Number, required: true, default: 0 },
      pendingOrders: { type: Number, required: true, default: 0 },
      acceptedOrders: { type: Number, required: true, default: 0 },
      preparingOrders: { type: Number, required: true, default: 0 },
      readyOrders: { type: Number, required: true, default: 0 },
      completedOrders: { type: Number, required: true, default: 0 },
      cancelledOrders: { type: Number, required: true, default: 0 }
    },
    grossSales: { type: Number, required: true, default: 0 },
    discounts: { type: Number, required: true, default: 0 },
    refunds: { type: Number, required: true, default: 0 },
    netSales: { type: Number, required: true, default: 0 },
    totalCollectedPayments: { type: Number, required: true, default: 0 },
    outstandingPayments: { type: Number, required: true, default: 0 },
    cashSummary: {
      expectedCashCollections: { type: Number, required: true, default: 0 },
      payAtCounterCollections: { type: Number, required: true, default: 0 },
      directCashCollections: { type: Number, required: true, default: 0 },
      cashTransactionsCount: { type: Number, required: true, default: 0 },
      cashRefunds: { type: Number, required: true, default: 0 },
      actualCashCounted: { type: Number, required: true, default: 0 },
      cashDifference: { type: Number, required: true, default: 0 },
      finalCashAmount: { type: Number, required: true, default: 0 }
    },
    onlineSummary: {
      verifiedOnlineCollections: { type: Number, required: true, default: 0 },
      verifiedOnlineCount: { type: Number, required: true, default: 0 },
      failedPaymentsAmount: { type: Number, required: true, default: 0 },
      failedPaymentsCount: { type: Number, required: true, default: 0 },
      pendingPaymentsAmount: { type: Number, required: true, default: 0 },
      pendingPaymentsCount: { type: Number, required: true, default: 0 },
      onlineRefunds: { type: Number, required: true, default: 0 },
      netOnlineCollections: { type: Number, required: true, default: 0 },
      gatewaySettlementNote: {
        type: String,
        default:
          'Gateway captures shown are verified Razorpay/UPI receipts; bank payouts settle on gateway cycle (T+2 business days).'
      }
    },
    expectedCash: { type: Number, required: true, default: 0 },
    actualCash: { type: Number, required: true, default: 0 },
    cashDifference: { type: Number, required: true, default: 0 },
    status: {
      type: String,
      enum: ['FINALIZED', 'LOCKED'],
      default: 'FINALIZED',
      index: true
    },
    locked: { type: Boolean, default: true }
  },
  { timestamps: true }
);

dailySettlementSchema.index({ businessDate: -1, createdAt: -1 });
dailySettlementSchema.index({ 'closedBy.name': 1 });

export const DailySettlement = mongoose.model('DailySettlement', dailySettlementSchema);
