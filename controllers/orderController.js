import crypto from 'node:crypto';
import { Order } from '../models/Order.js';
import { Table } from '../models/Table.js';
import { MenuItem } from '../models/MenuItem.js';
import { resolveAuthenticatedUser } from '../middleware/auth.js';
import {
  createRazorpayOrder,
  createRazorpayRefund,
  isRazorpayConfigured,
  verifyRazorpaySignature
} from '../utils/razorpay.js';
import { emitOrderRealtimeEvent, emitCatalogEvent } from '../socket/io.js';

const CANCELLATION_WINDOW_MS = 120 * 1000;
const CANCELLABLE_STATUSES = ['pending', 'accepted'];
const CANCELLED_STATUSES = new Set(['CANCELLED', 'rejected']);

const toClientOrder = (o) => {
  const createdMs = new Date(o.createdAt).getTime();
  return {
    id: o.orderNumber,
    publicToken: o.publicToken,
    tableNumber: o.tableNumber,
    orderType: o.orderType || 'dine-in',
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
    cancelledAt: o.cancelledAt ? new Date(o.cancelledAt).getTime() : undefined,
    cancelledBy: o.cancelledBy,
    cancellationReason: o.cancellationReason,
    refundStatus: o.refundStatus || 'NONE',
    refundId: o.refundId,
    refundNotes: o.refundNotes,
    customerName: o.customerName || `Table ${o.tableNumber}`,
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

async function authorizeOrderActor(req, order, bodyToken) {
  const token = String(bodyToken || req.query?.token || '').trim();
  if (token && order.publicToken && token === order.publicToken) {
    return { ok: true, actor: 'customer' };
  }
  const authUser = await resolveAuthenticatedUser(req).catch(() => null);
  if (!authUser) {
    return { ok: false, status: 401, error: 'Authentication or valid order token required.' };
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
    const {
      tableNumber,
      items,
      paymentMethod: rawPaymentMethod,
      specialInstructions,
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
      if (!dbDish) {
        return res.status(400).json({ error: `Menu item "${id}" does not exist.` });
      }
      if (!dbDish.isAvailable) {
        return res.status(400).json({ error: `"${dbDish.name}" is currently unavailable.` });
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

    const authUser = await resolveAuthenticatedUser(req).catch(() => null);
    const now = Date.now();
    const created = await Order.create({
      orderNumber,
      publicToken: crypto.randomBytes(16).toString('hex'),
      userId: authUser?.id || undefined,
      tableNumber: normalizedTable,
      orderType: 'dine-in',
      items: resolvedItems,
      subtotal,
      tax,
      total,
      status: 'pending',
      paymentStatus: 'PENDING',
      paymentMethod: normalizedMethod,
      customerName: authUser?.name || `Table ${normalizedTable}`,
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

    const clientOrder = toClientOrder(created.toObject());
    emitOrderRealtimeEvent('order:created', clientOrder, {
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

export async function listOrders(_req, res) {
  const orders = await Order.find({}).sort({ createdAt: -1 }).lean();
  return res.json({ orders: orders.map(toClientOrder) });
}

export async function getMyOrders(req, res) {
  const orders = await Order.find({
    userId: req.user.id,
    status: { $ne: 'CANCELLED' }
  })
    .sort({ createdAt: -1 })
    .lean();
  return res.json({ orders: orders.map(toClientOrder) });
}

export async function getOrdersForTable(req, res) {
  const { tableNumber } = req.params;
  const tableExists = await Table.exists({ tableId: tableNumber });
  if (!tableExists) {
    return res.status(404).json({ error: `Table "${tableNumber}" not found.` });
  }
  const orders = await Order.find({
    tableNumber,
    status: { $ne: 'CANCELLED' }
  })
    .sort({ createdAt: -1 })
    .lean();
  return res.json({ orders: orders.map(toClientOrder) });
}

export async function getOrderById(req, res) {
  const { orderId } = req.params;
  const order = await Order.findOne({ orderNumber: orderId }).lean();
  if (!order) return res.status(404).json({ error: `Order #${orderId} not found.` });

  const token = req.query.token ? String(req.query.token) : '';
  const hasPublicToken = token && token === order.publicToken;

  if (!hasPublicToken) {
    try {
      const authUser = await resolveAuthenticatedUser(req);
      if (!authUser) {
        return res.status(401).json({ error: 'Authentication or valid order token required.' });
      }
      const isStaffRole = ['admin', 'manager', 'staff'].includes(authUser.role);
      const isOwnerCustomer = order.userId && String(order.userId) === String(authUser.id);
      if (!isStaffRole && !isOwnerCustomer) {
        return res.status(403).json({ error: 'Forbidden.' });
      }
    } catch {
      return res.status(401).json({ error: 'Invalid or expired authentication token.' });
    }
  }

  return res.json({ order: toClientOrder(order) });
}

export async function updateOrderStatus(req, res) {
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

  order.status = status;
  if (status === 'rejected') {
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
  const clientOrder = toClientOrder(order.toObject());
  emitOrderRealtimeEvent('order:status_changed', clientOrder, {
    ownerUserId: order.userId ? String(order.userId) : undefined,
    status: clientOrder.status
  });
  return res.json({ order: clientOrder });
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
    order.refundedAt = new Date();
    order.refundNotes = order.refundNotes || `Refund completed by ${req.user?.role || 'admin'}`;
  }
  order.history.push({
    timestamp: Date.now(),
    action: `Payment marked ${String(paymentStatus).toUpperCase()} (${order.paymentMethod})`,
    actor: req.user?.role || 'staff'
  });
  await order.save();
  const clientOrder = toClientOrder(order.toObject());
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

    const clientOrder = toClientOrder(order.toObject());
    emitOrderRealtimeEvent('order:payment_updated', clientOrder, {
      ownerUserId: order.userId ? String(order.userId) : undefined
    });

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
      const refundPendingOrder = toClientOrder(order.toObject());
      emitOrderRealtimeEvent('order:payment_updated', refundPendingOrder, {
        ownerUserId: order.userId ? String(order.userId) : undefined
      });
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

    const verifiedOrder = toClientOrder(order.toObject());
    emitOrderRealtimeEvent('order:payment_updated', verifiedOrder, {
      ownerUserId: order.userId ? String(order.userId) : undefined
    });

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
    const clientOrder = toClientOrder(order.toObject());
    emitOrderRealtimeEvent('order:payment_updated', clientOrder, {
      ownerUserId: order.userId ? String(order.userId) : undefined
    });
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
    const clientOrder = toClientOrder(order.toObject());
    emitOrderRealtimeEvent('order:payment_updated', clientOrder, {
      ownerUserId: order.userId ? String(order.userId) : undefined
    });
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
    emitOrderRealtimeEvent('order:cancelled', clientOrder, {
      ownerUserId: updated.userId ? String(updated.userId) : undefined
    });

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

  if (!token || token !== order.publicToken) {
    return res.status(403).json({ error: 'Valid table order token required to modify order.' });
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
    itemId: { $in: items.map((i) => i.menuItemId) }
  }).lean();
  const dbMap = new Map(dbItems.map((d) => [d.itemId, d]));

  const verifiedItems = [];
  for (const it of items) {
    const qty = Number(it.quantity);
    if (!Number.isInteger(qty) || qty < 1) continue;
    const dish = dbMap.get(it.menuItemId);
    if (!dish) return res.status(400).json({ error: `Unknown item ${it.menuItemId}` });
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
  const clientOrder = toClientOrder(order.toObject());
  emitOrderRealtimeEvent('order:updated', clientOrder, {
    ownerUserId: order.userId ? String(order.userId) : undefined
  });
  return res.json({ order: clientOrder });
}
