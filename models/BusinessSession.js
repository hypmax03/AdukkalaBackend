import mongoose from 'mongoose';

const actorSnapshotSchema = new mongoose.Schema(
  {
    id: { type: String },
    name: { type: String },
    role: { type: String }
  },
  { _id: false }
);

const businessSessionSchema = new mongoose.Schema(
  {
    sessionCode: { type: String, required: true, unique: true },
    businessDate: { type: String, required: true, index: true }, // YYYY-MM-DD (Asia/Kolkata)
    sequenceNumber: { type: Number, required: true, min: 1, default: 1 },
    status: {
      type: String,
      enum: ['OPEN', 'CLOSING', 'CLOSED'],
      default: 'OPEN'
    },
    openedAt: { type: Date, required: true, default: Date.now },
    closedAt: { type: Date },
    openedBy: { type: actorSnapshotSchema, default: () => ({ name: 'System', role: 'admin' }) },
    closedBy: { type: actorSnapshotSchema },
    reopenedFromSessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'BusinessSession' },
    settlementId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'DailySettlement',
      unique: true,
      sparse: true
    }
  },
  { timestamps: true }
);

// Enforce at most one active OPEN or CLOSING session across the entire database
businessSessionSchema.index(
  { status: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ['OPEN', 'CLOSING'] } }
  }
);
businessSessionSchema.index({ businessDate: 1, sequenceNumber: 1 }, { unique: true });

export const BusinessSession = mongoose.model('BusinessSession', businessSessionSchema);
