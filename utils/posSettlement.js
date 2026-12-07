import { BusinessSession } from '../models/BusinessSession.js';
import { Order } from '../models/Order.js';

export const BUSINESS_TIMEZONE = 'Asia/Kolkata';

const PAID_STATUSES = new Set(['PAID', 'paid']);
const FAILED_STATUSES = new Set(['FAILED', 'failed']);
const REFUNDED_STATUSES = new Set(['REFUNDED', 'refunded']);
const CANCELLED_ORDER_STATUSES = new Set(['CANCELLED', 'rejected']);
const ONLINE_METHODS = new Set(['RAZORPAY', 'upi', 'card']);
const COUNTER_CASH_METHODS = new Set(['PAY_AT_COUNTER', 'counter', 'cash']);

export const roundCurrency = (n) => Number((Number(n) || 0).toFixed(2));

/**
 * Formats a Date into Indian Standard Time calendar date string YYYY-MM-DD.
 */
export function getIstDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

export function buildSessionCode(businessDate, sequenceNumber = 1) {
  const compact = String(businessDate).replace(/-/g, '');
  return `SES-${compact}-${String(sequenceNumber).padStart(2, '0')}`;
}

export function buildSettlementNumber(businessDate, sequenceNumber = 1) {
  const compact = String(businessDate).replace(/-/g, '');
  return `STL-${compact}-${String(sequenceNumber).padStart(2, '0')}`;
}

export async function getActiveBusinessSession() {
  return BusinessSession.findOne({ status: { $in: ['OPEN', 'CLOSING'] } })
    .sort({ openedAt: -1 })
    .lean();
}

export async function getLatestBusinessSession() {
  return BusinessSession.findOne({}).sort({ openedAt: -1 }).lean();
}

/**
 * Ensures an initial BusinessSession exists only on a fresh installation with zero sessions.
 * Never auto-reopens a closed session after midnight.
 */
export async function ensureInitialBusinessSession() {
  const existingAny = await BusinessSession.findOne({}).sort({ openedAt: -1 }).lean();
  if (existingAny) {
    return existingAny;
  }

  const todayIst = getIstDateString();
  try {
    const created = await BusinessSession.create({
      sessionCode: buildSessionCode(todayIst, 1),
      businessDate: todayIst,
      sequenceNumber: 1,
      status: 'OPEN',
      openedAt: new Date(),
      openedBy: { id: 'system', name: 'System Initialization', role: 'admin' }
    });
    const sessionObj = created.toObject();
    await linkUnassignedTodayOrdersToSession(sessionObj);
    return sessionObj;
  } catch (err) {
    if (err?.code === 11000) {
      return BusinessSession.findOne({}).sort({ openedAt: -1 }).lean();
    }
    throw err;
  }
}

/**
 * Links legacy pre-session orders belonging to the same IST date (created before first session existed)
 * without touching orders already belonging to other sessions or closed dates.
 */
export async function linkUnassignedTodayOrdersToSession(session) {
  if (!session?._id || !session?.businessDate) return 0;
  const candidates = await Order.find({
    $or: [{ businessSessionId: { $exists: false } }, { businessSessionId: null }]
  })
    .select('_id createdAt businessDate')
    .lean();

  const matchingIds = candidates
    .filter((ord) => getIstDateString(new Date(ord.createdAt)) === session.businessDate)
    .map((ord) => ord._id);

  if (matchingIds.length === 0) return 0;

  const res = await Order.updateMany(
    { _id: { $in: matchingIds } },
    { $set: { businessSessionId: session._id, businessDate: session.businessDate } }
  );
  return res.modifiedCount || 0;
}

export function computeSessionMetrics(orders = [], actualCashCountedInput = null) {
  let pendingOrders = 0;
  let acceptedOrders = 0;
  let preparingOrders = 0;
  let readyOrders = 0;
  let completedOrders = 0;
  let cancelledOrders = 0;

  let grossSales = 0;
  let discounts = 0;

  let activePaidCounter = 0;
  let activePaidDirectCash = 0;
  let cashTransactionsCount = 0;
  let cashRefunds = 0;

  let activePaidOnline = 0;
  let verifiedOnlineCount = 0;
  let failedPaymentsAmount = 0;
  let failedPaymentsCount = 0;
  let pendingPaymentsAmount = 0;
  let pendingPaymentsCount = 0;
  let onlineRefunds = 0;

  let outstandingPayments = 0;

  for (const ord of orders) {
    const orderStatus = ord.status;
    if (orderStatus === 'pending') pendingOrders += 1;
    else if (orderStatus === 'accepted') acceptedOrders += 1;
    else if (orderStatus === 'preparing') preparingOrders += 1;
    else if (orderStatus === 'ready') readyOrders += 1;
    else if (orderStatus === 'served') completedOrders += 1;
    else if (CANCELLED_ORDER_STATUSES.has(orderStatus)) cancelledOrders += 1;

    const total = Number(ord.total || 0);
    const discount = Number(ord.discountAmount || 0);
    const isOrderCancelled = CANCELLED_ORDER_STATUSES.has(orderStatus);
    const isOnline = ONLINE_METHODS.has(ord.paymentMethod);
    const isCashOrCounter = COUNTER_CASH_METHODS.has(ord.paymentMethod) || !isOnline;

    const isPaid = PAID_STATUSES.has(ord.paymentStatus);
    const isFailed = FAILED_STATUSES.has(ord.paymentStatus);
    const isRefunded =
      REFUNDED_STATUSES.has(ord.paymentStatus) || ord.refundStatus === 'REFUNDED';
    const refundAmt = isRefunded ? Number(ord.refundAmount || total || 0) : 0;

    if (!isOrderCancelled) {
      grossSales += total + discount;
      discounts += discount;
    }

    if (isPaid) {
      if (isOnline) {
        activePaidOnline += total;
        verifiedOnlineCount += 1;
      } else {
        cashTransactionsCount += 1;
        if (ord.paymentMethod === 'cash') {
          activePaidDirectCash += total;
        } else {
          activePaidCounter += total;
        }
      }
      continue;
    }

    if (isRefunded) {
      if (isOnline) {
        onlineRefunds += refundAmt;
        verifiedOnlineCount += 1;
      } else {
        cashRefunds += refundAmt;
      }
      continue;
    }

    if (isFailed) {
      if (isOnline) {
        failedPaymentsAmount += total;
        failedPaymentsCount += 1;
      }
      if (!isOrderCancelled) {
        outstandingPayments += total;
      }
      continue;
    }

    // Pending / Unpaid
    if (!isOrderCancelled && ord.paymentStatus !== 'CANCELLED') {
      outstandingPayments += total;
      if (isOnline) {
        pendingPaymentsAmount += total;
        pendingPaymentsCount += 1;
      }
    }
  }

  const refunds = roundCurrency(cashRefunds + onlineRefunds);
  const roundedGross = roundCurrency(grossSales);
  const roundedDiscounts = roundCurrency(discounts);
  const netSales = roundCurrency(Math.max(0, roundedGross - roundedDiscounts - refunds));

  const expectedCashCollections = roundCurrency(activePaidCounter + activePaidDirectCash);
  const netOnlineCollections = roundCurrency(activePaidOnline);
  const verifiedOnlineCollections = roundCurrency(activePaidOnline + onlineRefunds);
  const totalCollectedPayments = roundCurrency(expectedCashCollections + netOnlineCollections);

  const actualCashCounted =
    actualCashCountedInput !== null &&
    actualCashCountedInput !== undefined &&
    Number.isFinite(Number(actualCashCountedInput))
      ? roundCurrency(Number(actualCashCountedInput))
      : expectedCashCollections;

  const cashDifference = roundCurrency(actualCashCounted - expectedCashCollections);

  return {
    orderSummary: {
      totalOrders: orders.length,
      pendingOrders,
      acceptedOrders,
      preparingOrders,
      readyOrders,
      completedOrders,
      cancelledOrders
    },
    grossSales: roundedGross,
    discounts: roundedDiscounts,
    refunds,
    netSales,
    totalCollectedPayments,
    outstandingPayments: roundCurrency(outstandingPayments),
    cashSummary: {
      expectedCashCollections,
      payAtCounterCollections: roundCurrency(activePaidCounter),
      directCashCollections: roundCurrency(activePaidDirectCash),
      cashTransactionsCount,
      cashRefunds: roundCurrency(cashRefunds),
      actualCashCounted,
      cashDifference,
      finalCashAmount: actualCashCounted
    },
    onlineSummary: {
      verifiedOnlineCollections,
      verifiedOnlineCount,
      failedPaymentsAmount: roundCurrency(failedPaymentsAmount),
      failedPaymentsCount,
      pendingPaymentsAmount: roundCurrency(pendingPaymentsAmount),
      pendingPaymentsCount,
      onlineRefunds: roundCurrency(onlineRefunds),
      netOnlineCollections,
      gatewaySettlementNote:
        'Gateway captures shown are verified Razorpay/UPI receipts; bank payouts settle on gateway cycle (T+2 business days).'
    },
    expectedCash: expectedCashCollections,
    actualCash: actualCashCounted,
    cashDifference
  };
}

export function toClientSession(session) {
  if (!session) return null;
  return {
    id: String(session._id),
    sessionCode: session.sessionCode,
    businessDate: session.businessDate,
    sequenceNumber: session.sequenceNumber,
    status: session.status,
    openedAt: new Date(session.openedAt).getTime(),
    closedAt: session.closedAt ? new Date(session.closedAt).getTime() : undefined,
    openedBy: session.openedBy || undefined,
    closedBy: session.closedBy || undefined,
    settlementId: session.settlementId ? String(session.settlementId) : undefined
  };
}

export function toClientSettlement(s) {
  if (!s) return null;
  return {
    id: String(s._id),
    settlementNumber: s.settlementNumber,
    sessionId: String(s.sessionId),
    sessionCode: s.sessionCode,
    businessDate: s.businessDate,
    openedAt: new Date(s.openedAt).getTime(),
    closedAt: new Date(s.closedAt).getTime(),
    openedBy: s.openedBy,
    closedBy: s.closedBy,
    createdBy: s.createdBy,
    closingNotes: s.closingNotes || '',
    orderSummary: s.orderSummary,
    grossSales: s.grossSales,
    discounts: s.discounts,
    refunds: s.refunds,
    netSales: s.netSales,
    totalCollectedPayments: s.totalCollectedPayments,
    outstandingPayments: s.outstandingPayments,
    cashSummary: s.cashSummary,
    onlineSummary: s.onlineSummary,
    expectedCash: s.expectedCash,
    actualCash: s.actualCash,
    cashDifference: s.cashDifference,
    status: s.status,
    locked: Boolean(s.locked),
    createdAt: new Date(s.createdAt).getTime()
  };
}
