import crypto from 'node:crypto';
import { Order } from '../models/Order.js';
import { Table } from '../models/Table.js';
import { MenuItem } from '../models/MenuItem.js';
import { FoodRating } from '../models/FoodRating.js';
import { StaffTicketArchive } from '../models/StaffTicketArchive.js';
import { BusinessSession } from '../models/BusinessSession.js';
import { DailySettlement } from '../models/DailySettlement.js';
import { resolveAuthenticatedUser } from '../middleware/auth.js';
import {
  ensureInitialBusinessSession,
  getActiveBusinessSession,
  getIstDateString
} from '../utils/posSettlement.js';
import {
  createRazorpayOrder,
  createRazorpayRefund,
  isRazorpayConfigured,
  verifyRazorpaySignature
} from '../utils/razorpay.js';
import { normalizePhoneNumber } from '../utils/phone.js';
import {
  emitOrderRealtimeEvent,
  emitCatalogEvent,
  emitStaffStationSyncEvent
} from '../socket/io.js';

const CANCELLATION_WINDOW_MS = 120 * 1000;
const CUSTOMER_ORDER_VISIBILITY_MS = 24 * 60 * 60 * 1000; // 24 hours rolling customer visibility
const SERVED_HISTORY_RETENTION_MS = 60 * 60 * 1000; // 1 hour
const STAFF_ARCHIVE_TTL_MS = 24 * 60 * 60 * 1000; // 1 day
const CANCELLABLE_STATUSES = ['pending', 'accepted'];
const CANCELLED_STATUSES = new Set(['CANCELLED', 'rejected']);

/**
 * Returns the rolling 24-hour UTC cutoff Date for customer order visibility.
 * Orders created at or before this timestamp are hidden from customer views while preserved in MongoDB.
 */
function getCustomerVisibilityCutoff(nowMs = Date.now()) {
  return new Date(nowMs - CUSTOMER_ORDER_VISIBILITY_MS);
}

/**
 * Checks whether an individual order has reached or passed its 24-hour customer visibility window.
 */
function isOrderExpiredForCustomer(order, nowMs = Date.now()) {
  if (!order?.createdAt) return false;
  const createdMs = new Date(order.createdAt).getTime();
  if (!Number.isFinite(createdMs)) return false;
  return nowMs - createdMs >= CUSTOMER_ORDER_VISIBILITY_MS;
}

function sanitizeContactPhone(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const trimmed = String(raw).trim();
  if (!trimmed) return '';
  const e164 = normalizePhoneNumber(trimmed);
  if (e164) return e164;
  return trimmed.replace(/[^\d+\s()-]/g, '').slice(0, 20).trim();
}

function verifyGuestOrderToken(providedToken, expectedToken) {
  const provided = typeof providedToken === 'string' ? providedToken.trim() : '';
  const expected = typeof expectedToken === 'string' ? expectedToken.trim() : '';
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const toClientOrder = (o, { includeCustomerContact = false, includeGuestToken = false } = {}) => {
  const createdMs = new Date(o.createdAt).getTime();
  return {
    id: o.orderNumber,
    ...(includeGuestToken && o.publicToken ? { publicToken: o.publicToken } : {}),
    tableNumber: o.tableNumber,
    orderType: o.orderType || 'dine-in',
    businessSessionId: o.businessSessionId ? String(o.businessSessionId) : undefined,
    businessDate: o.businessDate || getIstDateString(new Date(o.createdAt)),
    discountAmount: Number(o.discountAmount || 0),
    refundAmount: Number(o.refundAmount || 0),
    items: o.items,
    subtotal: o.subtotal,
    tax: o.tax,
    total: o.total,
    status: o.status,
    paymentStatus: o.paymentStatus,
    paymentMethod: o.paymentMethod,
    transactionRef: o.transactionRef,
    razorpayOrderId: o.razorpayOrderId,
    razorpayPaymentId: o.razorpayPaymentId,
    paymentVerifiedAt: o.paymentVerifiedAt ? new Date(o.paymentVerifiedAt).getTime() : undefined,
    servedAt: o.servedAt ? new Date(o.servedAt).getTime() : undefined,
    staffStationArchived: Boolean(o.staffStationArchived),
    cancelledAt: o.cancelledAt ? new Date(o.cancelledAt).getTime() : undefined,
    cancelledBy: o.cancelledBy,
    cancellationReason: o.cancellationReason,
    refundStatus: o.refundStatus || 'NONE',
    refundId: o.refundId,
    refundNotes: o.refundNotes,
    customerName: o.customerName || `Table ${o.tableNumber}`,
    ...(includeCustomerContact ? { customerPhone: o.customerPhone || '' } : {}),
    specialInstructions: o.specialInstructions,
    createdAt: createdMs,
    cancellationDeadline: createdMs + CANCELLATION_WINDOW_MS,
    serverNow: Date.now(),
    editExpiresAt: o.editExpiresAt,
    editingLocked: Boolean(o.editingLocked || CANCELLED_STATUSES.has(o.status)),
    history: o.history || []
  };
};

const PAID_STATUSES = new Set(['PAID', 'paid']);
const isOrderPaid = (order) => PAID_STATUSES.has(order?.paymentStatus);

/**
 * Authorizes an actor to view or modify an order.
 * - Authenticated account orders (`order.userId` present) ALWAYS require valid JWT ownership or staff role.
 * - Pure anonymous guest orders (`order.userId` absent) require a verified per-order cryptographic guest token or staff role.
 * @param {import('express').Request} req Express request carrying cookies/headers.
 * @param {object} order Mongoose order document.
 * @param {string} [bodyToken] Optional guest order access token supplied in request body/query.
 * @returns {Promise<{ok: boolean, status?: number, error?: string, actor?: string, user?: object}>}
 */
async function authorizeOrderActor(req, order, bodyToken) {
  const token = String(bodyToken || req.query?.token || req.headers['x-order-token'] || '').trim();
  const isPureGuestOrder = !order.userId;
  if (isPureGuestOrder && verifyGuestOrderToken(token, order.publicToken)) {
    return { ok: true, actor: 'customer' };
  }
  const authUser = await resolveAuthenticatedUser(req).catch(() => null);
  if (!authUser) {
    return {
      ok: false,
      status: 401,
      error: isPureGuestOrder
        ? 'Authentication or valid guest order token required.'
        : 'Authentication required to access account orders.'
    };
  }
  const isStaff = ['admin', 'manager', 'staff'].includes(authUser.role);
  const isOwner = order.userId && String(order.userId) === String(authUser.id);
  if (!isStaff && !isOwner) {
    return { ok: false, status: 403, error: 'Forbidden.' };
  }
  return { ok: true, actor: isStaff ? authUser.role : 'customer', user: authUser };
}

function normalizeCheckoutPaymentMethod(rawMethod) {
  if (!rawMethod || rawMethod === 'PAY_AT_COUNTER' || rawMethod === 'counter') {
    return 'PAY_AT_COUNTER';
  }
  if (rawMethod === 'RAZORPAY' || rawMethod === 'online') {
    return 'RAZORPAY';
  }
  return null;
}

export async function createOrder(req, res) {
  try {
    const authUser = await resolveAuthenticatedUser(req).catch(() => null);
    if (authUser && ['admin', 'manager', 'staff'].includes(authUser.role)) {
      return res.status(403).json({
        error:
          'Operational accounts (Staff, Manager, Admin) cannot place customer food orders. Please use Staff Station.'
      });
    }

    await ensureInitialBusinessSession();
    const activeSession = await getActiveBusinessSession();
    if (!activeSession || activeSession.status !== 'OPEN') {
      return res.status(403).json({
        error: 'Restaurant ordering is currently closed. Please check back later.',
        code: 'POS_CLOSED'
      });
    }

    const {
      tableNumber,
      items,
      paymentMethod: rawPaymentMethod,
      specialInstructions,
      customerName: rawCustomerName,
      customerPhone: rawCustomerPhone,
      idempotencyKey
    } = req.body || {};

    const normalizedMethod = normalizeCheckoutPaymentMethod(rawPaymentMethod);
    if (!normalizedMethod) {
      return res.status(400).json({ error: 'Invalid payment method selected.' });
    }
    if (normalizedMethod === 'RAZORPAY' && !isRazorpayConfigured()) {
      return res.status(503).json({
        error: 'Online payment is currently unavailable. Please pay at the counter.'
      });
    }

    const normalizedTable = String(tableNumber || '').trim();
    if (!normalizedTable) {
      return res.status(400).json({ error: 'Table number is required.' });
    }

    const tableDoc = await Table.findOne({ tableId: normalizedTable });
    if (!tableDoc) {
      return res.status(404).json({ error: `Invalid table number "${normalizedTable}". Please scan your table QR code.` });
    }
    if (!tableDoc.isActive) {
      return res.status(400).json({ error: `Table ${normalizedTable} is currently inactive. Please ask staff for assistance.` });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Please select at least one dish before placing an order.' });
    }

    // Prevent exact duplicate idempotencyKey replay
    if (idempotencyKey) {
      const existingByKey = await Order.findOne({ idempotencyKey: String(idempotencyKey) }).lean();
      if (existingByKey) {
        return res.status(200).json({
          order: toClientOrder(existingByKey),
          deduplicated: true
        });
      }
    }

    // Aggregate quantities by menuItemId and validate integers >= 1
    const qtyById = new Map();
    const notesById = new Map();
    for (const entry of items) {
      const id = String(entry?.menuItemId || '').trim();
      const qty = Number(entry?.quantity);
      if (!id || !Number.isInteger(qty) || qty < 1 || qty > 50) {
        return res.status(400).json({ error: 'Each dish must have a valid ID and quantity between 1 and 50.' });
      }
      qtyById.set(id, (qtyById.get(id) || 0) + qty);
      if (entry?.notes && String(entry.notes).trim()) {
        notesById.set(id, String(entry.notes).trim());
      }
    }

    // Load authoritative prices & availability from MongoDB
    const requestedIds = Array.from(qtyById.keys());
    const dbItems = await MenuItem.find({ itemId: { $in: requestedIds } }).lean();
    const dbMap = new Map(dbItems.map((m) => [m.itemId, m]));

    const resolvedItems = [];
    const itemNotes = [];

    for (const id of requestedIds) {
      const dbDish = dbMap.get(id);
      if (!dbDish || dbDish.isDeleted) {
        return res.status(400).json({
          error: 'One or more dishes are currently Out of Stock. Please remove unavailable items and try again.',
          code: 'OUT_OF_STOCK'
        });
      }
      if (!dbDish.isAvailable) {
        return res.status(400).json({
          error: `${dbDish.name} is currently Out of Stock.`,
          code: 'OUT_OF_STOCK'
        });
      }

      const quantity = qtyById.get(id);
      const rawNote = notesById.get(id) || '';

      // If guest added paid add-ons from FoodDetailDialog notes, match authoritative add-on prices in MongoDB
      let unitPrice = dbDish.price;
      if (rawNote && Array.isArray(dbDish.addOns) && dbDish.addOns.length > 0) {
        for (const ao of dbDish.addOns) {
          if (rawNote.includes(ao.name)) {
            unitPrice += ao.price;
          }
        }
      }

      if (rawNote) {
        itemNotes.push(`${dbDish.name}: ${rawNote}`);
      }

      resolvedItems.push({
        menuItemId: dbDish.itemId,
        name: dbDish.name,
        price: unitPrice,
        quantity,
        isVeg: dbDish.isVeg
      });
    }

    // Server-side totals calculation (never trust frontend amounts)
    const subtotal = Number(
      resolvedItems.reduce((sum, it) => sum + it.price * it.quantity, 0).toFixed(2)
    );
    const tax = Number((subtotal * 0.05).toFixed(2));
    const total = Number((subtotal + tax).toFixed(2));

    const combinedInstructions =
      [specialInstructions ? String(specialInstructions).trim() : '', ...itemNotes]
        .filter(Boolean)
        .join(' · ') || undefined;

    // 4-second server-side duplicate tap guard for identical unpaid/active requests without a fresh idempotencyKey
    if (!idempotencyKey) {
      const fourSecAgo = new Date(Date.now() - 4000);
      const recentOrder = await Order.findOne({
        tableNumber: normalizedTable,
        subtotal,
        createdAt: { $gte: fourSecAgo }
      }).lean();
      if (
        recentOrder &&
        !isOrderPaid(recentOrder) &&
        !CANCELLED_STATUSES.has(recentOrder.status) &&
        JSON.stringify(recentOrder.items.map((i) => `${i.menuItemId}:${i.quantity}`).sort()) ===
          JSON.stringify(resolvedItems.map((i) => `${i.menuItemId}:${i.quantity}`).sort())
      ) {
        return res.status(200).json({
          order: toClientOrder(recentOrder),
          deduplicated: true
        });
      }
    }

    const orderCount = await Order.countDocuments();
    const candidateSeq = 1001 + orderCount;
    let orderNumber = `ORD-${candidateSeq}`;
    if (await Order.exists({ orderNumber })) {
      orderNumber = `ORD-${Math.floor(1000 + Math.random() * 9000)}`;
    }

    const resolvedCustomerName =
      (typeof rawCustomerName === 'string' && rawCustomerName.trim().slice(0, 80)) ||
      authUser?.name ||
      `Table ${normalizedTable}`;
    const resolvedCustomerPhone =
      sanitizeContactPhone(rawCustomerPhone) || authUser?.phone || '';
    const now = Date.now();
    const created = await Order.create({
      orderNumber,
      publicToken: crypto.randomBytes(24).toString('hex'),
      userId: authUser?.id || undefined,
      tableNumber: normalizedTable,
      orderType: 'dine-in',
      businessSessionId: activeSession._id,
      businessDate: activeSession.businessDate,
      discountAmount: 0,
      refundAmount: 0,
      items: resolvedItems,
      subtotal,
      tax,
      total,
      status: 'pending',
      paymentStatus: 'PENDING',
      paymentMethod: normalizedMethod,
      customerName: resolvedCustomerName,
      customerPhone: resolvedCustomerPhone,
      specialInstructions: combinedInstructions,
      idempotencyKey: idempotencyKey ? String(idempotencyKey) : undefined,
      editExpiresAt: now + 120 * 1000,
      editingLocked: false,
      history: [
        {
          timestamp: now,
          action:
            normalizedMethod === 'RAZORPAY'
              ? `Table ${normalizedTable} order created (awaiting online payment)`
              : `Table ${normalizedTable} dine-in order placed (Pay at Counter)`,
          actor: 'customer'
        }
      ]
    });

    tableDoc.currentOrderId = created.orderNumber;
    await tableDoc.save();

    const clientOrder = toClientOrder(created.toObject(), {
      includeCustomerContact: true,
      includeGuestToken: !created.userId
    });
    const realtimeOrder = toClientOrder(created.toObject(), {
      includeCustomerContact: true,
      includeGuestToken: false
    });
    emitOrderRealtimeEvent('order:created', realtimeOrder, {
      ownerUserId: created.userId ? String(created.userId) : undefined
    });
    emitCatalogEvent(
      'table:updated',
      {
        table: {
          id: tableDoc.tableId,
          label: tableDoc.label,
          section: tableDoc.section,
          capacity: tableDoc.capacity,
          isActive: tableDoc.isActive,
          currentOrderId: tableDoc.currentOrderId || undefined
        }
      },
      { includeStaff: true }
    );

    return res.status(201).json({ order: clientOrder });
  } catch (err) {
    if (err?.code === 11000 && err?.keyPattern?.idempotencyKey && req.body?.idempotencyKey) {
      const existing = await Order.findOne({ idempotencyKey: String(req.body.idempotencyKey) }).lean();
      if (existing) return res.status(200).json({ order: toClientOrder(existing), deduplicated: true });
    }
    return res.status(500).json({ error: 'Failed to save order.', details: err.message });
  }
}

export async function listOrders(req, res) {
  try {
    const { page, limit, payment, search } = req.query || {};
    const filter = {};

    // Server-side payment filter (matches paid vs unpaid UI toggle)
    if (payment === 'paid') {
      filter.paymentStatus = { $in: ['PAID', 'paid'] };
    } else if (payment === 'unpaid') {
      filter.paymentStatus = { $nin: ['PAID', 'paid'] };
    }

    // Server-side keyword search across order number, table, customer, phone, items, and status
    const cleanSearch = typeof search === 'string' ? search.trim() : '';
    if (cleanSearch) {
      const escaped = cleanSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      filter.$or = [
        { orderNumber: regex },
        { tableNumber: regex },
        { customerName: regex },
        { customerPhone: regex },
        { status: regex },
        { 'items.name': regex }
      ];
    }

    const wantsPagination = page !== undefined || limit !== undefined;
    if (wantsPagination) {
      const parsedLimit = Math.min(50, Math.max(1, Number.parseInt(String(limit ?? 10), 10) || 10));
      const requestedPage = Math.max(1, Number.parseInt(String(page ?? 1), 10) || 1);
      const totalOrders = await Order.countDocuments(filter);
      const totalPages = totalOrders === 0 ? 0 : Math.ceil(totalOrders / parsedLimit);
      const currentPage = totalOrders === 0 ? 1 : Math.min(requestedPage, totalPages);
      const skip = (currentPage - 1) * parsedLimit;

      const orders = await Order.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parsedLimit)
        .lean();

      return res.json({
        orders: orders.map((o) => toClientOrder(o, { includeCustomerContact: true })),
        currentPage,
        totalPages,
        totalOrders,
        limit: parsedLimit
      });
    }

    const orders = await Order.find(filter).sort({ createdAt: -1 }).lean();
    const totalOrders = orders.length;
    return res.json({
      orders: orders.map((o) => toClientOrder(o, { includeCustomerContact: true })),
      currentPage: 1,
      totalPages: totalOrders > 0 ? 1 : 0,
      totalOrders,
      limit: totalOrders
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Unable to load orders.' });
  }
}

export async function getMyOrders(req, res) {
  try {
    const isOperational = Boolean(req.user && ['admin', 'manager', 'staff'].includes(req.user.role));
    const orders = await Order.find({
      userId: req.user.id,
      status: { $ne: 'CANCELLED' },
      ...(!isOperational ? { createdAt: { $gt: getCustomerVisibilityCutoff() } } : {})
    })
      .sort({ createdAt: -1 })
      .lean();
    return res.json({
      orders: orders.map((o) => toClientOrder(o, { includeCustomerContact: true }))
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Unable to load customer orders.' });
  }
}

export async function getOrdersForTable(req, res) {
  try {
    const { tableNumber } = req.params;
    const tableExists = await Table.exists({ tableId: tableNumber });
    if (!tableExists) {
      return res.status(404).json({ error: `Table "${tableNumber}" not found.` });
    }

    const authUser = await resolveAuthenticatedUser(req).catch(() => null);
    if (!authUser) {
      // Never leak another guest's orders based on table number alone
      return res.status(401).json({
        error: 'Authentication required. Guests must track their orders using their private session credentials.'
      });
    }

    const isOps = ['admin', 'manager', 'staff'].includes(authUser.role);
    const query = isOps
      ? { tableNumber, status: { $ne: 'CANCELLED' } }
      : {
          tableNumber,
          userId: authUser.id,
          status: { $ne: 'CANCELLED' },
          createdAt: { $gt: getCustomerVisibilityCutoff() }
        };

    const orders = await Order.find(query).sort({ createdAt: -1 }).lean();
    return res.json({
      orders: orders.map((o) =>
        toClientOrder(o, { includeCustomerContact: true, includeGuestToken: false })
      )
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Unable to load table orders.' });
  }
}

/**
 * Verifies per-order cryptographic guest tokens for unauthenticated dine-in customers
 * so guests can track ONLY orders they placed from their own session without login.
 */
export async function trackGuestOrders(req, res) {
  try {
    const rawCreds = Array.isArray(req.body?.credentials) ? req.body.credentials : [];
    const normalizedCreds = rawCreds
      .slice(0, 25)
      .map((c) => ({
        orderId: typeof c?.orderId === 'string' ? c.orderId.trim() : '',
        token: typeof c?.token === 'string' ? c.token.trim() : ''
      }))
      .filter((c) => c.orderId && c.token);

    if (normalizedCreds.length === 0) {
      return res.json({ orders: [] });
    }

    const tokenByOrderId = new Map(normalizedCreds.map((c) => [c.orderId, c.token]));
    const docs = await Order.find({
      orderNumber: { $in: Array.from(tokenByOrderId.keys()) },
      $or: [{ userId: { $exists: false } }, { userId: null }],
      status: { $ne: 'CANCELLED' },
      createdAt: { $gt: getCustomerVisibilityCutoff() }
    })
      .sort({ createdAt: -1 })
      .lean();

    const verifiedOrders = docs
      .filter((ord) => verifyGuestOrderToken(tokenByOrderId.get(ord.orderNumber), ord.publicToken))
      .map((ord) => toClientOrder(ord, { includeCustomerContact: false, includeGuestToken: false }));

    return res.json({ orders: verifiedOrders });
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Unable to verify guest orders.' });
  }
}

export async function getOrderById(req, res) {
  try {
    const { orderId } = req.params;
    const order = await Order.findOne({ orderNumber: orderId }).lean();
    if (!order) return res.status(404).json({ error: `Order #${orderId} not found.` });

    const token = String(req.query.token || req.headers['x-order-token'] || '').trim();
    const isPureGuestOrder = !order.userId;
    const hasPublicToken = isPureGuestOrder && verifyGuestOrderToken(token, order.publicToken);
    let includeContact = false;
    let isStaffRole = false;

    if (!hasPublicToken) {
      try {
        const authUser = await resolveAuthenticatedUser(req);
        if (!authUser) {
          return res.status(401).json({
            error: isPureGuestOrder
              ? 'Authentication or valid guest order token required.'
              : 'Authentication required to view this account order.'
          });
        }
        isStaffRole = ['admin', 'manager', 'staff'].includes(authUser.role);
        const isOwnerCustomer = order.userId && String(order.userId) === String(authUser.id);
        if (!isStaffRole && !isOwnerCustomer) {
          return res.status(403).json({ error: 'Forbidden.' });
        }
        includeContact = isStaffRole || isOwnerCustomer;
      } catch {
        return res.status(401).json({ error: 'Invalid or expired authentication token.' });
      }
    }

    // Enforce rolling 24-hour customer visibility policy without hiding orders from Admin/Manager/Staff
    if (!isStaffRole && isOrderExpiredForCustomer(order)) {
      return res.status(404).json({
        error: 'This order is no longer visible in customer history after 24 hours.',
        code: 'ORDER_VISIBILITY_EXPIRED'
      });
    }

    return res.json({
      order: toClientOrder(order, {
        includeCustomerContact: includeContact,
        includeGuestToken: false
      })
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Unable to load order.' });
  }
}

export async function updateOrderStatus(req, res) {
  try {
    const { orderId } = req.params;
    const { status } = req.body || {};
    const validStatuses = ['pending', 'accepted', 'preparing', 'ready', 'served', 'rejected'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid order status.' });
    }
    const order = await Order.findOne({ orderNumber: orderId });
    if (!order) return res.status(404).json({ error: 'Order not found.' });
    if (CANCELLED_STATUSES.has(order.status)) {
      return res.status(400).json({ error: 'Cancelled orders cannot be processed or reopened.' });
    }

    if (status === 'accepted' && order.status === 'pending') {
      const activeSession = await getActiveBusinessSession();
      if (!activeSession || activeSession.status !== 'OPEN') {
        return res.status(403).json({
          error: 'POS is closed. New customer orders cannot be accepted until POS is reopened.',
          code: 'POS_CLOSED'
        });
      }
    }

    order.status = status;
    if (status === 'served') {
      order.servedAt = order.servedAt || new Date();
      order.staffStationArchived = false;
    } else if (status === 'rejected') {
      order.editingLocked = true;
      order.cancelledAt = new Date();
      order.cancelledBy = req.user?.role || 'staff';
    }
    order.history.push({
      timestamp: Date.now(),
      action: `Status updated to "${status.toUpperCase()}"`,
      actor: req.user?.role || 'staff'
    });
    await order.save();
    const clientOrder = toClientOrder(order.toObject(), { includeCustomerContact: true });
    emitOrderRealtimeEvent('order:status_changed', clientOrder, {
      ownerUserId: order.userId ? String(order.userId) : undefined,
      status: clientOrder.status
    });
    return res.json({ order: clientOrder });
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Unable to update order status.' });
  }
}

export async function updateOrderPayment(req, res) {
  const { orderId } = req.params;
  const { paymentStatus, paymentMethod, transactionRef } = req.body || {};
  const validStatuses = ['PENDING', 'PAID', 'FAILED', 'REFUNDED', 'paid', 'unpaid', 'pending', 'failed', 'refunded'];
  const validMethods = ['PAY_AT_COUNTER', 'RAZORPAY', 'counter', 'upi', 'card', 'cash'];
  if (!validStatuses.includes(paymentStatus)) {
    return res.status(400).json({ error: 'Invalid payment status.' });
  }
  if (paymentMethod && !validMethods.includes(paymentMethod)) {
    return res.status(400).json({ error: 'Invalid payment method.' });
  }
  const order = await Order.findOne({ orderNumber: orderId });
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  const markingPaid = PAID_STATUSES.has(paymentStatus);
  const markingRefunded = paymentStatus === 'REFUNDED' || paymentStatus === 'refunded';
  if (CANCELLED_STATUSES.has(order.status) && !markingRefunded) {
    return res.status(400).json({ error: 'Cancelled orders cannot be marked as paid.' });
  }
  const targetsOnlineMethod =
    order.paymentMethod === 'RAZORPAY' ||
    paymentMethod === 'RAZORPAY' ||
    ['upi', 'card'].includes(String(paymentMethod || ''));

  if (markingPaid && order.paymentMethod === 'RAZORPAY') {
    return res.status(403).json({
      error: 'Online Razorpay payments require verified payment gateway signature.'
    });
  }
  if (markingPaid && targetsOnlineMethod && req.user?.role === 'staff') {
    return res.status(403).json({
      error: 'Staff cannot mark online payments as paid manually.'
    });
  }

  order.paymentStatus = paymentStatus;
  if (paymentMethod) order.paymentMethod = paymentMethod;
  if (transactionRef) order.transactionRef = transactionRef;
  else if (markingPaid && !order.transactionRef) {
    order.transactionRef = `CTR_${Math.floor(100000 + Math.random() * 900000)}`;
  }
  if (markingPaid && !order.paymentVerifiedAt) {
    order.paymentVerifiedAt = new Date();
  }
  if (markingRefunded) {
    order.refundStatus = 'REFUNDED';
    order.refundAmount = Number(order.total || 0);
    order.refundedAt = new Date();
    order.refundNotes = order.refundNotes || `Refund completed by ${req.user?.role || 'admin'}`;
  }
  order.history.push({
    timestamp: Date.now(),
    action: `Payment marked ${String(paymentStatus).toUpperCase()} (${order.paymentMethod})`,
    actor: req.user?.role || 'staff'
  });
  await order.save();
  const clientOrder = toClientOrder(order.toObject(), { includeCustomerContact: true });
  emitOrderRealtimeEvent('order:payment_updated', clientOrder, {
    ownerUserId: order.userId ? String(order.userId) : undefined
  });
  return res.json({ order: clientOrder });
}

export async function initiateRazorpayPayment(req, res) {
  try {
    const { orderId } = req.params;
    const { token } = req.body || {};
    const order = await Order.findOne({ orderNumber: orderId });
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    const auth = await authorizeOrderActor(req, order, token);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    if (CANCELLED_STATUSES.has(order.status)) {
      return res.status(400).json({ error: 'Cancelled orders cannot be paid.' });
    }

    const activeSession = await getActiveBusinessSession();
    if (!activeSession || activeSession.status !== 'OPEN') {
      return res.status(403).json({
        error: 'Restaurant ordering is currently closed. New online payments cannot be initiated until POS reopens.',
        code: 'POS_CLOSED'
      });
    }
    if (isOrderPaid(order)) {
      return res.status(409).json({
        error: 'This order is already paid.',
        order: toClientOrder(order.toObject())
      });
    }

    const amountPaise = Math.round(Number(order.total) * 100);
    const rpOrder = await createRazorpayOrder({
      amountPaise,
      receipt: order.orderNumber,
      notes: {
        orderNumber: order.orderNumber,
        tableNumber: order.tableNumber
      }
    });

    order.paymentMethod = 'RAZORPAY';
    order.paymentStatus = 'PENDING';
    order.razorpayOrderId = rpOrder.razorpayOrderId;
    await order.save();

    const includeContact = Boolean(
      (auth.user && ['admin', 'manager', 'staff'].includes(auth.user.role)) ||
      (auth.user && order.userId && String(order.userId) === String(auth.user.id))
    );
    const clientOrder = toClientOrder(order.toObject(), { includeCustomerContact: includeContact });
    emitOrderRealtimeEvent(
      'order:payment_updated',
      toClientOrder(order.toObject(), { includeCustomerContact: true }),
      {
        ownerUserId: order.userId ? String(order.userId) : undefined
      }
    );

    return res.json({
      keyId: rpOrder.keyId,
      razorpayOrderId: rpOrder.razorpayOrderId,
      amount: rpOrder.amount,
      currency: rpOrder.currency,
      order: clientOrder
    });
  } catch (err) {
    return res.status(err.status || 500).json({
      error: err.message || 'Unable to start online payment.'
    });
  }
}

export async function verifyRazorpayPayment(req, res) {
  try {
    const { orderId } = req.params;
    const {
      token,
      razorpay_order_id: rpOrderId,
      razorpay_payment_id: rpPaymentId,
      razorpay_signature: rpSignature
    } = req.body || {};

    const order = await Order.findOne({ orderNumber: orderId });
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    const auth = await authorizeOrderActor(req, order, token);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    if (!rpOrderId || !rpPaymentId || !rpSignature) {
      return res.status(400).json({ error: 'Missing payment verification details.' });
    }

    // Idempotent return if this exact Razorpay payment was already verified for this order
    if (isOrderPaid(order) && order.razorpayPaymentId === String(rpPaymentId)) {
      return res.json({
        ok: true,
        verified: true,
        deduplicated: true,
        order: toClientOrder(order.toObject())
      });
    }

    if (isOrderPaid(order)) {
      return res.status(409).json({
        error: 'Order payment is already completed.',
        order: toClientOrder(order.toObject())
      });
    }

    // Prevent payment replay against a different order
    const existingPaymentOrder = await Order.findOne({
      razorpayPaymentId: String(rpPaymentId),
      orderNumber: { $ne: order.orderNumber }
    }).lean();
    if (existingPaymentOrder) {
      return res.status(409).json({ error: 'Duplicate payment verification rejected.' });
    }

    if (!order.razorpayOrderId || order.razorpayOrderId !== String(rpOrderId)) {
      return res.status(400).json({ error: 'Payment order mismatch.' });
    }

    const validSignature = verifyRazorpaySignature({
      razorpayOrderId: String(rpOrderId),
      razorpayPaymentId: String(rpPaymentId),
      razorpaySignature: String(rpSignature)
    });

    if (!validSignature) {
      order.paymentStatus = 'FAILED';
      order.history.push({
        timestamp: Date.now(),
        action: 'Online payment verification failed',
        actor: 'system'
      });
      await order.save();
      const failedOrder = toClientOrder(order.toObject());
      emitOrderRealtimeEvent('order:payment_updated', failedOrder, {
        ownerUserId: order.userId ? String(order.userId) : undefined
      });
      return res.status(400).json({
        error: "Payment wasn't completed. Signature verification failed.",
        order: failedOrder
      });
    }

    order.paymentMethod = 'RAZORPAY';
    order.paymentStatus = 'PAID';
    order.razorpayPaymentId = String(rpPaymentId);
    order.transactionRef = String(rpPaymentId);
    order.paymentVerifiedAt = new Date();

    if (CANCELLED_STATUSES.has(order.status)) {
      order.refundStatus = 'PENDING_REFUND';
      order.refundRequestedAt = new Date();
      order.refundNotes = 'Online payment verified after cancellation; marked for refund processing.';
      order.history.push({
        timestamp: Date.now(),
        action: 'Verified online payment arrived after cancellation; marked for refund processing',
        actor: 'system'
      });
      await order.save();
      const refundIncludeContact = Boolean(
        (auth.user && ['admin', 'manager', 'staff'].includes(auth.user.role)) ||
        (auth.user && order.userId && String(order.userId) === String(auth.user.id))
      );
      const refundPendingOrder = toClientOrder(order.toObject(), {
        includeCustomerContact: refundIncludeContact
      });
      emitOrderRealtimeEvent(
        'order:payment_updated',
        toClientOrder(order.toObject(), { includeCustomerContact: true }),
        {
          ownerUserId: order.userId ? String(order.userId) : undefined
        }
      );
      return res.status(409).json({
        error: 'Order was already cancelled. Your verified payment has been marked for refund processing.',
        order: refundPendingOrder
      });
    }

    order.history.push({
      timestamp: Date.now(),
      action: 'Online payment completed via Razorpay',
      actor: 'customer'
    });
    await order.save();

    const verifiedIncludeContact = Boolean(
      (auth.user && ['admin', 'manager', 'staff'].includes(auth.user.role)) ||
      (auth.user && order.userId && String(order.userId) === String(auth.user.id))
    );
    const verifiedOrder = toClientOrder(order.toObject(), {
      includeCustomerContact: verifiedIncludeContact
    });
    emitOrderRealtimeEvent(
      'order:payment_updated',
      toClientOrder(order.toObject(), { includeCustomerContact: true }),
      {
        ownerUserId: order.userId ? String(order.userId) : undefined
      }
    );

    return res.json({
      ok: true,
      verified: true,
      order: verifiedOrder
    });
  } catch (err) {
    if (err?.code === 11000) {
      return res.status(409).json({ error: 'Duplicate payment reference rejected.' });
    }
    return res.status(500).json({ error: err.message || 'Unable to verify payment.' });
  }
}

export async function recordRazorpayFailure(req, res) {
  try {
    const { orderId } = req.params;
    const { token, reason } = req.body || {};
    const order = await Order.findOne({ orderNumber: orderId });
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    const auth = await authorizeOrderActor(req, order, token);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    if (isOrderPaid(order)) {
      return res.json({ ok: true, order: toClientOrder(order.toObject()) });
    }

    order.paymentStatus = 'FAILED';
    order.history.push({
      timestamp: Date.now(),
      action: reason === 'cancelled' ? 'Online payment cancelled by customer' : 'Online payment failed',
      actor: 'customer',
      note: typeof reason === 'string' && reason !== 'cancelled' ? reason.slice(0, 140) : undefined
    });
    await order.save();
    const clientOrder = toClientOrder(order.toObject(), {
      includeCustomerContact: Boolean(
        (auth.user && ['admin', 'manager', 'staff'].includes(auth.user.role)) ||
        (auth.user && order.userId && String(order.userId) === String(auth.user.id))
      )
    });
    emitOrderRealtimeEvent(
      'order:payment_updated',
      toClientOrder(order.toObject(), { includeCustomerContact: true }),
      {
        ownerUserId: order.userId ? String(order.userId) : undefined
      }
    );
    return res.json({ ok: true, order: clientOrder });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unable to record payment status.' });
  }
}

export async function switchOrderToCounter(req, res) {
  try {
    const { orderId } = req.params;
    const { token } = req.body || {};
    const order = await Order.findOne({ orderNumber: orderId });
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    const auth = await authorizeOrderActor(req, order, token);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    if (CANCELLED_STATUSES.has(order.status)) {
      return res.status(400).json({ error: 'Cancelled orders cannot be modified.' });
    }
    if (isOrderPaid(order)) {
      return res.status(409).json({ error: 'Order is already paid.' });
    }

    order.paymentMethod = 'PAY_AT_COUNTER';
    order.paymentStatus = 'PENDING';
    order.history.push({
      timestamp: Date.now(),
      action: 'Payment method updated to Pay at Counter',
      actor: 'customer'
    });
    await order.save();
    const clientOrder = toClientOrder(order.toObject(), {
      includeCustomerContact: Boolean(
        (auth.user && ['admin', 'manager', 'staff'].includes(auth.user.role)) ||
        (auth.user && order.userId && String(order.userId) === String(auth.user.id))
      )
    });
    emitOrderRealtimeEvent(
      'order:payment_updated',
      toClientOrder(order.toObject(), { includeCustomerContact: true }),
      {
        ownerUserId: order.userId ? String(order.userId) : undefined
      }
    );
    return res.json({ ok: true, order: clientOrder });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unable to update payment method.' });
  }
}

async function executeOrderCancellation(req, res, orderId, { token, reason } = {}) {
  try {
    const existing = await Order.findOne({ orderNumber: orderId });
    if (!existing) {
      return res.status(404).json({ error: 'Order not found.' });
    }

    const auth = await authorizeOrderActor(req, existing, token);
    if (!auth.ok) {
      return res.status(auth.status).json({ error: auth.error });
    }

    if (CANCELLED_STATUSES.has(existing.status)) {
      return res.status(409).json({ error: 'Order has already been cancelled.' });
    }
    if (!CANCELLABLE_STATUSES.includes(existing.status)) {
      return res.status(400).json({
        error: 'Orders already being prepared, ready, or served cannot be cancelled.'
      });
    }

    const createdMs = new Date(existing.createdAt).getTime();
    const deadlineMs = createdMs + CANCELLATION_WINDOW_MS;
    const nowMs = Date.now();
    if (nowMs >= deadlineMs) {
      if (!existing.editingLocked) {
        existing.editingLocked = true;
        await existing.save();
      }
      return res.status(400).json({
        error: 'Cancellation window expired. Orders can only be cancelled within 2 minutes of placement.'
      });
    }

    const cleanReason =
      typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 200) : undefined;
    const cutoffCreatedAt = new Date(nowMs - CANCELLATION_WINDOW_MS);

    // Atomic conditional update prevents concurrent/repeated cancellation races
    const updated = await Order.findOneAndUpdate(
      {
        orderNumber: orderId,
        status: { $in: CANCELLABLE_STATUSES },
        createdAt: { $gt: cutoffCreatedAt }
      },
      {
        $set: {
          status: 'CANCELLED',
          editingLocked: true,
          cancelledAt: new Date(nowMs),
          cancelledBy: auth.actor || 'customer',
          ...(cleanReason ? { cancellationReason: cleanReason } : {})
        }
      },
      { returnDocument: 'after' }
    );

    if (!updated) {
      const latest = await Order.findOne({ orderNumber: orderId }).lean();
      if (latest && CANCELLED_STATUSES.has(latest.status)) {
        return res.status(409).json({ error: 'Order has already been cancelled.' });
      }
      return res.status(400).json({
        error: 'Cancellation window expired or order is no longer eligible for cancellation.'
      });
    }

    // Handle payment & refund based strictly on server-side payment method and status
    if (isOrderPaid(updated)) {
      if (updated.paymentMethod === 'RAZORPAY' && updated.razorpayPaymentId && isRazorpayConfigured()) {
        try {
          const refundRes = await createRazorpayRefund({
            paymentId: updated.razorpayPaymentId,
            amountPaise: Math.round(Number(updated.total) * 100),
            notes: {
              orderNumber: updated.orderNumber,
              reason: cleanReason || 'Cancelled within 2-minute window'
            }
          });
          updated.paymentStatus = 'REFUNDED';
          updated.refundStatus = 'REFUNDED';
          updated.refundId = refundRes.refundId;
          updated.refundedAt = new Date();
          updated.refundNotes = 'Instant Razorpay refund initiated on 2-minute cancellation.';
          updated.history.push({
            timestamp: Date.now(),
            action: `Order cancelled within 2-minute window; Razorpay refund initiated (${refundRes.refundId})`,
            actor: auth.actor || 'customer',
            note: cleanReason
          });
        } catch (refundErr) {
          updated.refundStatus = 'PENDING_REFUND';
          updated.refundRequestedAt = new Date();
          updated.refundNotes =
            refundErr?.message || 'Online payment received; queued for verified refund processing.';
          updated.history.push({
            timestamp: Date.now(),
            action: 'Order cancelled within 2-minute window; paid online transaction marked for refund processing',
            actor: auth.actor || 'customer',
            note: cleanReason
          });
        }
      } else {
        updated.refundStatus = 'PENDING_REFUND';
        updated.refundRequestedAt = new Date();
        updated.refundNotes = 'Paid order cancelled within 2-minute window; marked for refund processing.';
        updated.history.push({
          timestamp: Date.now(),
          action: 'Order cancelled within 2-minute window; paid transaction marked for refund processing',
          actor: auth.actor || 'customer',
          note: cleanReason
        });
      }
    } else {
      updated.paymentStatus = 'CANCELLED';
      updated.refundStatus = 'NONE';
      updated.history.push({
        timestamp: Date.now(),
        action:
          updated.paymentMethod === 'RAZORPAY'
            ? 'Order cancelled within 2-minute window; unpaid online checkout cancelled (no charge)'
            : 'Order cancelled within 2-minute window; no payment required (Pay at Counter)',
        actor: auth.actor || 'customer',
        note: cleanReason
      });
    }

    await updated.save();

    await Table.updateOne(
      { tableId: updated.tableNumber, currentOrderId: updated.orderNumber },
      { $unset: { currentOrderId: '' } }
    );

    const clientOrder = toClientOrder(updated.toObject());
    emitOrderRealtimeEvent(
      'order:cancelled',
      toClientOrder(updated.toObject(), { includeCustomerContact: true }),
      {
        ownerUserId: updated.userId ? String(updated.userId) : undefined
      }
    );

    return res.json({
      ok: true,
      message: 'Order cancelled successfully.',
      order: clientOrder
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unable to cancel order.' });
  }
}

export async function cancelOrder(req, res) {
  const { orderId } = req.params;
  const { token, reason } = req.body || {};
  return executeOrderCancellation(req, res, orderId, { token, reason });
}

export async function modifyGraceOrder(req, res) {
  const { orderId } = req.params;
  const { items, specialInstructions, cancel, token, reason } = req.body || {};
  if (cancel) {
    return executeOrderCancellation(req, res, orderId, { token, reason });
  }

  const order = await Order.findOne({ orderNumber: orderId });
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  const auth = await authorizeOrderActor(req, order, token);
  if (!auth.ok) {
    return res.status(auth.status).json({ error: auth.error });
  }
  if (CANCELLED_STATUSES.has(order.status)) {
    return res.status(400).json({ error: 'Cancelled orders cannot be modified.' });
  }
  if (isOrderPaid(order)) {
    return res.status(400).json({
      error: 'Paid orders cannot be modified online. Please contact floor staff for assistance.'
    });
  }
  if (order.editingLocked || Date.now() >= new Date(order.createdAt).getTime() + CANCELLATION_WINDOW_MS) {
    order.editingLocked = true;
    await order.save();
    return res.status(400).json({ error: '2-minute editing window has ended.' });
  }

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Order items required.' });
  }

  const dbItems = await MenuItem.find({
    itemId: { $in: items.map((i) => i.menuItemId) },
    isDeleted: { $ne: true }
  }).lean();
  const dbMap = new Map(dbItems.map((d) => [d.itemId, d]));

  const verifiedItems = [];
  for (const it of items) {
    const qty = Number(it.quantity);
    if (!Number.isInteger(qty) || qty < 1) continue;
    const dish = dbMap.get(it.menuItemId);
    if (!dish || !dish.available) {
      return res.status(400).json({
        error: dish?.name ? `${dish.name} is currently Out of Stock.` : 'Out of Stock'
      });
    }
    verifiedItems.push({
      menuItemId: dish.itemId,
      name: dish.name,
      price: dish.price,
      quantity: qty,
      isVeg: dish.isVeg
    });
  }

  if (verifiedItems.length === 0) {
    order.status = 'rejected';
  } else {
    const subtotal = verifiedItems.reduce((s, i) => s + i.price * i.quantity, 0);
    const tax = Number((subtotal * 0.05).toFixed(2));
    order.items = verifiedItems;
    order.subtotal = subtotal;
    order.tax = tax;
    order.total = Number((subtotal + tax).toFixed(2));
    if (specialInstructions !== undefined) order.specialInstructions = specialInstructions;
    order.history.push({
      timestamp: Date.now(),
      action: `Guest updated dishes (${verifiedItems.length} items)`,
      actor: 'customer'
    });
  }

  await order.save();
  const clientOrder = toClientOrder(order.toObject(), { includeCustomerContact: true });
  emitOrderRealtimeEvent('order:updated', clientOrder, {
    ownerUserId: order.userId ? String(order.userId) : undefined
  });
  return res.json({ order: clientOrder });
}

export async function syncStaffStationArchive() {
  const cutoff = new Date(Date.now() - SERVED_HISTORY_RETENTION_MS);
  const eligible = await Order.find({
    status: 'served',
    staffStationArchived: { $ne: true },
    $or: [
      { servedAt: { $lte: cutoff } },
      { servedAt: { $exists: false }, updatedAt: { $lte: cutoff } }
    ]
  }).lean();

  if (eligible.length === 0) return 0;

  const now = new Date();
  const archivedIds = [];
  for (const ord of eligible) {
    const servedAtDate = ord.servedAt ? new Date(ord.servedAt) : new Date(ord.updatedAt || ord.createdAt);
    const archivedAtDate = new Date(servedAtDate.getTime() + SERVED_HISTORY_RETENTION_MS);
    const effectiveArchivedAt = archivedAtDate > now ? now : archivedAtDate;
    const expiresAtDate = new Date(effectiveArchivedAt.getTime() + STAFF_ARCHIVE_TTL_MS);

    if (expiresAtDate > now) {
      await StaffTicketArchive.updateOne(
        { orderNumber: ord.orderNumber },
        {
          $setOnInsert: {
            orderNumber: ord.orderNumber,
            tableNumber: ord.tableNumber,
            customerName: ord.customerName || `Table ${ord.tableNumber}`,
            customerPhone: ord.customerPhone || '',
            items: ord.items || [],
            total: ord.total,
            paymentStatus: ord.paymentStatus,
            paymentMethod: ord.paymentMethod,
            servedAt: servedAtDate,
            archivedAt: effectiveArchivedAt,
            expiresAt: expiresAtDate
          }
        },
        { upsert: true }
      );
    }
    await Order.updateOne(
      { _id: ord._id },
      { $set: { staffStationArchived: true, ...(ord.servedAt ? {} : { servedAt: servedAtDate }) } }
    );
    archivedIds.push(ord.orderNumber);
  }

  emitStaffStationSyncEvent({ archivedOrderIds: archivedIds });
  return archivedIds.length;
}

export async function getStaffStationTickets(_req, res) {
  try {
    await syncStaffStationArchive();
    const now = new Date();

    const [liveDocs, servedDocs, archiveDocs] = await Promise.all([
      Order.find({ status: { $in: ['pending', 'accepted', 'preparing', 'ready'] } })
        .sort({ createdAt: -1 })
        .lean(),
      Order.find({ status: 'served', staffStationArchived: { $ne: true } })
        .sort({ servedAt: -1, updatedAt: -1 })
        .lean(),
      StaffTicketArchive.find({ expiresAt: { $gt: now } })
        .sort({ archivedAt: -1 })
        .lean()
    ]);

    return res.json({
      liveTickets: liveDocs.map((o) => toClientOrder(o, { includeCustomerContact: true })),
      servedHistory: servedDocs.map((o) => toClientOrder(o, { includeCustomerContact: true })),
      archivedTickets: archiveDocs.map((a) => ({
        id: a.orderNumber,
        tableNumber: a.tableNumber,
        customerName: a.customerName || `Table ${a.tableNumber}`,
        customerPhone: a.customerPhone || '',
        items: a.items || [],
        total: a.total,
        paymentStatus: a.paymentStatus,
        paymentMethod: a.paymentMethod,
        servedAt: new Date(a.servedAt).getTime(),
        archivedAt: new Date(a.archivedAt).getTime(),
        expiresAt: new Date(a.expiresAt).getTime()
      })),
      serverNow: Date.now()
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unable to load staff station tickets.' });
  }
}

function getIsoWeekLabel(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export async function getOrderAnalytics(req, res) {
  try {
    const range = String(req.query?.range || '30d');
    const fromParam = req.query?.from ? new Date(String(req.query.from)) : null;
    const toParam = req.query?.to ? new Date(String(req.query.to)) : null;

    const dateFilter = {};
    if (fromParam && !Number.isNaN(fromParam.getTime())) {
      dateFilter.$gte = fromParam;
    } else if (range === '7d') {
      dateFilter.$gte = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    } else if (range === '30d') {
      dateFilter.$gte = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    } else if (range === '90d') {
      dateFilter.$gte = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    }
    if (toParam && !Number.isNaN(toParam.getTime())) {
      const endOfDay = new Date(toParam);
      endOfDay.setHours(23, 59, 59, 999);
      dateFilter.$lte = endOfDay;
    }

    const orderQuery = Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {};
    const ratingQuery = Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {};

    const [orders, ratings] = await Promise.all([
      Order.find(orderQuery).sort({ createdAt: 1 }).lean(),
      FoodRating.find(ratingQuery).lean()
    ]);

    const dailyMap = new Map();
    const weeklyMap = new Map();
    const monthlyMap = new Map();
    const dishMap = new Map();
    const cancellationMap = new Map();
    const refundMap = new Map();
    const statusCounts = {
      pending: 0,
      accepted: 0,
      preparing: 0,
      ready: 0,
      served: 0,
      CANCELLED: 0,
      rejected: 0
    };

    const STATUS_LABELS = {
      pending: 'Pending',
      accepted: 'Accepted',
      preparing: 'Preparing',
      ready: 'Ready',
      served: 'Served',
      CANCELLED: 'Cancelled',
      rejected: 'Rejected'
    };

    let validOrdersCount = 0;
    let activeOrdersCount = 0;
    let completedOrdersCount = 0;
    let collectedRevenue = 0;
    let cancelledOrders = 0;

    for (const o of orders) {
      if (o.status in statusCounts) {
        statusCounts[o.status] += 1;
      }
      const d = new Date(o.createdAt);
      const dayKey = getIstDateString(d);
      const isRefunded = o.paymentStatus === 'REFUNDED' || o.paymentStatus === 'refunded' || o.refundStatus === 'REFUNDED';
      const refundVal = isRefunded ? Number(o.refundAmount || o.total || 0) : 0;

      if (isRefunded) {
        const rEntry = refundMap.get(dayKey) || { key: dayKey, label: dayKey.slice(5), count: 0, amount: 0 };
        rEntry.count += 1;
        rEntry.amount = Number((rEntry.amount + refundVal).toFixed(2));
        refundMap.set(dayKey, rEntry);
      }

      const isCancelled = CANCELLED_STATUSES.has(o.status);
      if (isCancelled) {
        cancelledOrders += 1;
        const cEntry = cancellationMap.get(dayKey) || { key: dayKey, label: dayKey.slice(5), count: 0, amount: 0 };
        cEntry.count += 1;
        cEntry.amount = Number((cEntry.amount + Number(o.total || 0)).toFixed(2));
        cancellationMap.set(dayKey, cEntry);
        continue;
      }

      validOrdersCount += 1;
      if (o.status === 'served') {
        completedOrdersCount += 1;
      } else {
        activeOrdersCount += 1;
      }
      const paid = PAID_STATUSES.has(o.paymentStatus);
      const orderRevenue = paid ? Number(o.total || 0) : 0;
      if (paid) {
        collectedRevenue += Number(o.total || 0);
      }

      const weekKey = getIsoWeekLabel(d);
      const monthKey = dayKey.slice(0, 7);

      const dEntry = dailyMap.get(dayKey) || { key: dayKey, label: dayKey.slice(5), orders: 0, revenue: 0 };
      dEntry.orders += 1;
      dEntry.revenue = Number((dEntry.revenue + orderRevenue).toFixed(2));
      dailyMap.set(dayKey, dEntry);

      const wEntry = weeklyMap.get(weekKey) || { key: weekKey, label: weekKey, orders: 0, revenue: 0 };
      wEntry.orders += 1;
      wEntry.revenue = Number((wEntry.revenue + orderRevenue).toFixed(2));
      weeklyMap.set(weekKey, wEntry);

      const mEntry = monthlyMap.get(monthKey) || { key: monthKey, label: monthKey, orders: 0, revenue: 0 };
      mEntry.orders += 1;
      mEntry.revenue = Number((mEntry.revenue + orderRevenue).toFixed(2));
      monthlyMap.set(monthKey, mEntry);

      for (const it of o.items || []) {
        const prev = dishMap.get(it.menuItemId) || {
          menuItemId: it.menuItemId,
          name: it.name,
          quantity: 0,
          revenue: 0
        };
        prev.quantity += Number(it.quantity || 0);
        prev.revenue = Number((prev.revenue + Number(it.price || 0) * Number(it.quantity || 0)).toFixed(2));
        dishMap.set(it.menuItemId, prev);
      }
    }

    const ratingDistMap = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    for (const r of ratings) {
      const stars = Number(r.rating);
      if (stars >= 1 && stars <= 5) {
        ratingDistMap[stars] += 1;
      }
    }

    const [closedSettlements, openSessions] = await Promise.all([
      DailySettlement.find({}).sort({ businessDate: -1, closedAt: -1 }).limit(12).lean(),
      BusinessSession.find({ status: { $in: ['OPEN', 'CLOSING'] } }).lean()
    ]);

    const sessionComparison = closedSettlements
      .map((s) => ({
        sessionCode: s.sessionCode,
        businessDate: s.businessDate,
        status: 'CLOSED',
        totalOrders: s.orderSummary?.totalOrders || 0,
        grossSales: s.grossSales || 0,
        netSales: s.netSales || 0,
        collectedRevenue: s.totalCollectedPayments || 0,
        cashCollections: s.cashSummary?.expectedCashCollections || 0,
        onlineCollections: s.onlineSummary?.netOnlineCollections || 0,
        refunds: s.refunds || 0
      }))
      .reverse();

    for (const openSes of openSessions) {
      const sesOrders = orders.filter(
        (o) => String(o.businessSessionId || '') === String(openSes._id)
      );
      const validSes = sesOrders.filter((o) => !CANCELLED_STATUSES.has(o.status));
      const paidSes = validSes.filter((o) => PAID_STATUSES.has(o.paymentStatus));
      const paidRev = paidSes.reduce((sum, o) => sum + Number(o.total || 0), 0);
      sessionComparison.push({
        sessionCode: openSes.sessionCode,
        businessDate: openSes.businessDate,
        status: openSes.status,
        totalOrders: sesOrders.length,
        grossSales: Number(validSes.reduce((s, o) => s + Number(o.total || 0), 0).toFixed(2)),
        netSales: Number(validSes.reduce((s, o) => s + Number(o.total || 0), 0).toFixed(2)),
        collectedRevenue: Number(paidRev.toFixed(2)),
        cashCollections: Number(
          paidSes
            .filter((o) => !['RAZORPAY', 'upi', 'card'].includes(o.paymentMethod))
            .reduce((s, o) => s + Number(o.total || 0), 0)
            .toFixed(2)
        ),
        onlineCollections: Number(
          paidSes
            .filter((o) => ['RAZORPAY', 'upi', 'card'].includes(o.paymentMethod))
            .reduce((s, o) => s + Number(o.total || 0), 0)
            .toFixed(2)
        ),
        refunds: 0
      });
    }

    return res.json({
      range,
      from: dateFilter.$gte ? dateFilter.$gte.toISOString().slice(0, 10) : '',
      to: dateFilter.$lte ? dateFilter.$lte.toISOString().slice(0, 10) : '',
      summary: {
        totalOrders: orders.length,
        activeOrders: activeOrdersCount,
        completedOrders: completedOrdersCount,
        cancelledOrders,
        collectedRevenue: Number(collectedRevenue.toFixed(2)),
        avgOrderValue:
          validOrdersCount > 0 ? Number((collectedRevenue / validOrdersCount).toFixed(2)) : 0,
        totalReviews: ratings.length
      },
      dailyTrend: Array.from(dailyMap.values()).slice(-14),
      weeklyTrend: Array.from(weeklyMap.values()).slice(-12),
      monthlyTrend: Array.from(monthlyMap.values()).slice(-12),
      cancellationTrend: Array.from(cancellationMap.values()).slice(-14),
      refundTrend: Array.from(refundMap.values()).slice(-14),
      sessionComparison: sessionComparison.slice(-10),
      popularDishes: Array.from(dishMap.values())
        .sort((a, b) => b.quantity - a.quantity)
        .slice(0, 8),
      statusDistribution: Object.entries(statusCounts)
        .filter(([, count]) => count > 0)
        .map(([status, count]) => ({
          status,
          label: STATUS_LABELS[status] || status,
          count
        })),
      ratingDistribution: [5, 4, 3, 2, 1].map((stars) => ({
        stars,
        count: ratingDistMap[stars]
      }))
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unable to compute analytics.' });
  }
}
