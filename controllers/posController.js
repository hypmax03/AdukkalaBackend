import mongoose from 'mongoose';
import { BusinessSession } from '../models/BusinessSession.js';
import { DailySettlement } from '../models/DailySettlement.js';
import { Order } from '../models/Order.js';
import {
  buildSessionCode,
  buildSettlementNumber,
  computeSessionMetrics,
  ensureInitialBusinessSession,
  getActiveBusinessSession,
  getIstDateString,
  getLatestBusinessSession,
  toClientSession,
  toClientSettlement
} from '../utils/posSettlement.js';
import { emitPosRealtimeEvent, emitSettlementCreatedEvent } from '../socket/io.js';

function isReplicaSetTransactionSupported() {
  try {
    const topoDesc = mongoose.connection?.client?.topology?.description;
    const type = topoDesc?.type;
    return type === 'ReplicaSetWithPrimary' || type === 'ReplicaSetNoPrimary' || type === 'Sharded';
  } catch {
    return false;
  }
}

export async function getPosStatus(_req, res) {
  try {
    await ensureInitialBusinessSession();
    const active = await getActiveBusinessSession();
    const latest = active || (await getLatestBusinessSession());
    const currentIstDate = getIstDateString();
    const posOpen = Boolean(active && active.status === 'OPEN');
    const isCrossedMidnight = Boolean(
      posOpen && active.businessDate && active.businessDate !== currentIstDate
    );

    return res.json({
      posOpen,
      status: posOpen ? 'OPEN' : 'CLOSED',
      currentIstDate,
      isCrossedMidnight,
      activeSession: active ? toClientSession(active) : null,
      lastClosedSession:
        !posOpen && latest && latest.status === 'CLOSED' ? toClientSession(latest) : null,
      message: posOpen
        ? isCrossedMidnight
          ? `Session from ${active.businessDate} is still open across midnight. Close & settle ${active.businessDate} before opening ${currentIstDate}.`
          : 'POS is open and accepting orders.'
        : 'Restaurant ordering is currently closed. Please check back later.'
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unable to load POS status.' });
  }
}

export async function getTodayDashboard(_req, res) {
  try {
    await ensureInitialBusinessSession();
    const active = await getActiveBusinessSession();
    const latest = active || (await getLatestBusinessSession());
    const currentIstDate = getIstDateString();

    const targetSession = active || null;
    const orders = targetSession
      ? await Order.find({ businessSessionId: targetSession._id }).sort({ createdAt: -1 }).lean()
      : [];

    const metrics = computeSessionMetrics(orders);

    return res.json({
      posOpen: Boolean(active && active.status === 'OPEN'),
      currentIstDate,
      isCrossedMidnight: Boolean(active && active.businessDate !== currentIstDate),
      session: toClientSession(latest),
      todayOrders: metrics.orderSummary.totalOrders,
      todayRevenue: metrics.totalCollectedPayments,
      ...metrics
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unable to compute session dashboard.' });
  }
}

export async function getSettlementPreview(_req, res) {
  try {
    const active = await getActiveBusinessSession();
    if (!active || active.status !== 'OPEN') {
      return res.status(409).json({
        error: 'POS is already closed. Reopen POS to start a new business session.'
      });
    }

    const orders = await Order.find({ businessSessionId: active._id }).lean();
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    const inFlightOnlineCount = orders.filter(
      (o) =>
        o.paymentMethod === 'RAZORPAY' &&
        o.paymentStatus === 'PENDING' &&
        Boolean(o.razorpayOrderId) &&
        o.status !== 'CANCELLED' &&
        o.status !== 'rejected' &&
        new Date(o.createdAt) >= tenMinutesAgo
    ).length;

    const metrics = computeSessionMetrics(orders);
    return res.json({
      session: toClientSession(active),
      currentIstDate: getIstDateString(),
      previewTimestamp: Date.now(),
      inFlightOnlineCount,
      ...metrics
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unable to build settlement preview.' });
  }
}

export async function closePosSession(req, res) {
  const { actualCashCounted, closingNotes, confirmed, allowInFlightOnline = true } = req.body || {};

  if (confirmed !== true) {
    return res.status(400).json({
      error: 'Explicit confirmation is required before closing POS and finalizing settlement.'
    });
  }

  const parsedActualCash = Number(actualCashCounted);
  if (!Number.isFinite(parsedActualCash) || parsedActualCash < 0) {
    return res.status(400).json({
      error: 'Actual Cash Counted must be a valid non-negative amount.'
    });
  }

  const safeNotes = typeof closingNotes === 'string' ? closingNotes.trim().slice(0, 500) : '';
  const actor = {
    id: String(req.user.id),
    name: req.user.name,
    role: req.user.role
  };

  // Atomic lock: transition OPEN -> CLOSING so concurrent close requests cannot race
  const lockedSession = await BusinessSession.findOneAndUpdate(
    { status: 'OPEN' },
    { $set: { status: 'CLOSING' } },
    { returnDocument: 'after' }
  );

  if (!lockedSession) {
    return res.status(409).json({
      error: 'POS is already closed or a day closing is currently in progress.'
    });
  }

  let mongoTxSession = null;
  try {
    const orders = await Order.find({ businessSessionId: lockedSession._id }).lean();

    if (!allowInFlightOnline) {
      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
      const inFlight = orders.filter(
        (o) =>
          o.paymentMethod === 'RAZORPAY' &&
          o.paymentStatus === 'PENDING' &&
          Boolean(o.razorpayOrderId) &&
          o.status !== 'CANCELLED' &&
          o.status !== 'rejected' &&
          new Date(o.createdAt) >= tenMinutesAgo
      );
      if (inFlight.length > 0) {
        await BusinessSession.updateOne(
          { _id: lockedSession._id, status: 'CLOSING' },
          { $set: { status: 'OPEN' } }
        );
        return res.status(409).json({
          error: `${inFlight.length} online payment checkout(s) are currently in progress.`,
          code: 'IN_FLIGHT_ONLINE_PAYMENT',
          inFlightCount: inFlight.length
        });
      }
    }

    const metrics = computeSessionMetrics(orders, parsedActualCash);
    const closedAt = new Date();
    const settlementNumber = buildSettlementNumber(
      lockedSession.businessDate,
      lockedSession.sequenceNumber || 1
    );

    if (isReplicaSetTransactionSupported()) {
      mongoTxSession = await mongoose.startSession();
      mongoTxSession.startTransaction();
    }

    const settlementDocs = await DailySettlement.create(
      [
        {
          settlementNumber,
          sessionId: lockedSession._id,
          sessionCode: lockedSession.sessionCode,
          businessDate: lockedSession.businessDate,
          openedAt: lockedSession.openedAt,
          closedAt,
          openedBy: lockedSession.openedBy,
          closedBy: actor,
          createdBy: actor,
          closingNotes: safeNotes,
          orderSummary: metrics.orderSummary,
          grossSales: metrics.grossSales,
          discounts: metrics.discounts,
          refunds: metrics.refunds,
          netSales: metrics.netSales,
          totalCollectedPayments: metrics.totalCollectedPayments,
          outstandingPayments: metrics.outstandingPayments,
          cashSummary: metrics.cashSummary,
          onlineSummary: metrics.onlineSummary,
          expectedCash: metrics.expectedCash,
          actualCash: metrics.actualCash,
          cashDifference: metrics.cashDifference,
          status: 'FINALIZED',
          locked: true
        }
      ],
      mongoTxSession ? { session: mongoTxSession } : undefined
    );

    const savedSettlement = settlementDocs[0];
    const updatedSession = await BusinessSession.findOneAndUpdate(
      { _id: lockedSession._id, status: 'CLOSING' },
      {
        $set: {
          status: 'CLOSED',
          closedAt,
          closedBy: actor,
          settlementId: savedSettlement._id
        }
      },
      {
        returnDocument: 'after',
        ...(mongoTxSession ? { session: mongoTxSession } : {})
      }
    ).lean();

    if (mongoTxSession) {
      await mongoTxSession.commitTransaction();
    }

    const clientSession = toClientSession(updatedSession);
    const clientSettlement = toClientSettlement(savedSettlement.toObject());
    const currentIstDate = getIstDateString();

    emitPosRealtimeEvent('pos:closed', {
      posOpen: false,
      status: 'CLOSED',
      currentIstDate,
      session: clientSession,
      message: 'Restaurant ordering is currently closed. Please check back later.'
    });
    emitPosRealtimeEvent('business-session:closed', {
      posOpen: false,
      currentIstDate,
      session: clientSession
    });
    emitSettlementCreatedEvent(clientSettlement);

    return res.status(201).json({
      ok: true,
      message: `Business session ${clientSession.sessionCode} closed and settled permanently.`,
      session: clientSession,
      settlement: clientSettlement
    });
  } catch (err) {
    if (mongoTxSession) {
      await mongoTxSession.abortTransaction().catch(() => {});
    }
    // Rollback CLOSING lock cleanly if settlement creation failed before persisting
    const alreadySettled = await DailySettlement.findOne({ sessionId: lockedSession._id }).lean();
    if (!alreadySettled) {
      await BusinessSession.updateOne(
        { _id: lockedSession._id, status: 'CLOSING' },
        { $set: { status: 'OPEN' } }
      ).catch(() => {});
    }
    if (err?.code === 11000) {
      return res.status(409).json({
        error: 'A finalized settlement already exists for this business session.'
      });
    }
    return res.status(500).json({ error: err.message || 'Unable to close POS session.' });
  } finally {
    if (mongoTxSession) {
      await mongoTxSession.endSession().catch(() => {});
    }
  }
}

export async function reopenPosSession(req, res) {
  try {
    const existingActive = await getActiveBusinessSession();
    if (existingActive) {
      return res.status(409).json({
        error: `POS is already ${existingActive.status.toLowerCase()} for ${existingActive.businessDate}.`
      });
    }

    const todayIst = getIstDateString();
    const lastClosed = await BusinessSession.findOne({ status: 'CLOSED' })
      .sort({ closedAt: -1 })
      .lean();
    const sameDayMaxSeq = await BusinessSession.findOne({ businessDate: todayIst })
      .sort({ sequenceNumber: -1 })
      .select('sequenceNumber')
      .lean();

    const nextSeq = sameDayMaxSeq ? Number(sameDayMaxSeq.sequenceNumber || 1) + 1 : 1;
    const isNewBusinessDate = Boolean(!lastClosed || lastClosed.businessDate !== todayIst);

    const created = await BusinessSession.create({
      sessionCode: buildSessionCode(todayIst, nextSeq),
      businessDate: todayIst,
      sequenceNumber: nextSeq,
      status: 'OPEN',
      openedAt: new Date(),
      openedBy: {
        id: String(req.user.id),
        name: req.user.name,
        role: req.user.role
      },
      reopenedFromSessionId: lastClosed?._id || undefined
    });

    const clientSession = toClientSession(created.toObject());
    emitPosRealtimeEvent('pos:reopened', {
      posOpen: true,
      status: 'OPEN',
      currentIstDate: todayIst,
      isNewBusinessDate,
      session: clientSession,
      message: 'POS reopened successfully. You can now accept new orders.'
    });
    emitPosRealtimeEvent('business-session:opened', {
      posOpen: true,
      currentIstDate: todayIst,
      isNewBusinessDate,
      session: clientSession
    });

    return res.status(201).json({
      ok: true,
      isNewBusinessDate,
      businessDate: todayIst,
      message: 'POS reopened successfully. You can now accept new orders.',
      session: clientSession
    });
  } catch (err) {
    if (err?.code === 11000) {
      return res.status(409).json({ error: 'POS is already open.' });
    }
    return res.status(500).json({ error: err.message || 'Unable to reopen POS session.' });
  }
}

export async function listSettlements(req, res) {
  try {
    const { from, to, businessDate, closedBy, status } = req.query || {};
    const query = {};

    if (businessDate && String(businessDate).trim()) {
      query.businessDate = String(businessDate).trim();
    } else if (from || to) {
      query.businessDate = {};
      if (from && String(from).trim()) query.businessDate.$gte = String(from).trim();
      if (to && String(to).trim()) query.businessDate.$lte = String(to).trim();
    }

    if (status && ['FINALIZED', 'LOCKED'].includes(String(status))) {
      query.status = String(status);
    }

    if (closedBy && String(closedBy).trim()) {
      const escaped = String(closedBy)
        .trim()
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query['closedBy.name'] = { $regex: escaped, $options: 'i' };
    }

    const docs = await DailySettlement.find(query)
      .sort({ businessDate: -1, closedAt: -1 })
      .limit(200)
      .lean();

    return res.json({
      settlements: docs.map(toClientSettlement)
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unable to load settlement history.' });
  }
}

export async function getSettlementById(req, res) {
  try {
    const { id } = req.params;
    const query = mongoose.isValidObjectId(id)
      ? { $or: [{ _id: id }, { settlementNumber: id }] }
      : { settlementNumber: id };
    const doc = await DailySettlement.findOne(query).lean();
    if (!doc) {
      return res.status(404).json({ error: 'Settlement report not found.' });
    }
    return res.json({ settlement: toClientSettlement(doc) });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unable to load settlement report.' });
  }
}
