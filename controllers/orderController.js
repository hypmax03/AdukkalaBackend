import crypto from 'node:crypto';
import { Order } from '../models/Order.js';
import { Table } from '../models/Table.js';
import { MenuItem } from '../models/MenuItem.js';
import { resolveAuthenticatedUser } from '../middleware/auth.js';

const toClientOrder = (o) => ({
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
  customerName: o.customerName || `Table ${o.tableNumber}`,
  specialInstructions: o.specialInstructions,
  createdAt: new Date(o.createdAt).getTime(),
  editExpiresAt: o.editExpiresAt,
  editingLocked: Boolean(o.editingLocked),
  history: o.history || []
});

export async function createOrder(req, res) {
  try {
    const { tableNumber, items, specialInstructions, idempotencyKey } = req.body || {};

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

    // 4-second server-side duplicate tap guard for identical table + items + instructions
    const fourSecAgo = new Date(Date.now() - 4000);
    const recentOrder = await Order.findOne({
      tableNumber: normalizedTable,
      subtotal,
      createdAt: { $gte: fourSecAgo }
    }).lean();
    if (
      recentOrder &&
      JSON.stringify(recentOrder.items.map((i) => `${i.menuItemId}:${i.quantity}`).sort()) ===
        JSON.stringify(resolvedItems.map((i) => `${i.menuItemId}:${i.quantity}`).sort())
    ) {
      return res.status(200).json({
        order: toClientOrder(recentOrder),
        deduplicated: true
      });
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
      paymentStatus: 'unpaid',
      paymentMethod: 'counter',
      customerName: authUser?.name || `Table ${normalizedTable}`,
      specialInstructions: combinedInstructions,
      idempotencyKey: idempotencyKey ? String(idempotencyKey) : undefined,
      editExpiresAt: now + 120 * 1000,
      editingLocked: false,
      history: [
        {
          timestamp: now,
          action: `Table ${normalizedTable} dine-in order placed`,
          actor: 'customer'
        }
      ]
    });

    tableDoc.currentOrderId = created.orderNumber;
    await tableDoc.save();

    return res.status(201).json({ order: toClientOrder(created.toObject()) });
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
  const orders = await Order.find({ userId: req.user.id }).sort({ createdAt: -1 }).lean();
  return res.json({ orders: orders.map(toClientOrder) });
}

export async function getOrdersForTable(req, res) {
  const { tableNumber } = req.params;
  const tableExists = await Table.exists({ tableId: tableNumber });
  if (!tableExists) {
    return res.status(404).json({ error: `Table "${tableNumber}" not found.` });
  }
  const orders = await Order.find({ tableNumber }).sort({ createdAt: -1 }).lean();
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

  order.status = status;
  order.history.push({
    timestamp: Date.now(),
    action: `Status updated to "${status.toUpperCase()}"`,
    actor: req.user?.role || 'staff'
  });
  await order.save();
  return res.json({ order: toClientOrder(order.toObject()) });
}

export async function updateOrderPayment(req, res) {
  const { orderId } = req.params;
  const { paymentStatus, paymentMethod, transactionRef } = req.body || {};
  if (!['paid', 'unpaid', 'pending', 'failed', 'refunded'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Invalid payment status.' });
  }
  const order = await Order.findOne({ orderNumber: orderId });
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  order.paymentStatus = paymentStatus;
  if (paymentMethod) order.paymentMethod = paymentMethod;
  if (transactionRef) order.transactionRef = transactionRef;
  else if (paymentStatus === 'paid' && !order.transactionRef) {
    order.transactionRef = `TXN_${Math.floor(100000 + Math.random() * 900000)}`;
  }
  order.history.push({
    timestamp: Date.now(),
    action: `Payment marked ${paymentStatus.toUpperCase()} (${order.paymentMethod})`,
    actor: req.user?.role || 'staff'
  });
  await order.save();
  return res.json({ order: toClientOrder(order.toObject()) });
}

export async function modifyGraceOrder(req, res) {
  const { orderId } = req.params;
  const { items, specialInstructions, cancel, token } = req.body || {};
  const order = await Order.findOne({ orderNumber: orderId });
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  if (!token || token !== order.publicToken) {
    return res.status(403).json({ error: 'Valid table order token required to modify order.' });
  }
  if (order.editingLocked || Date.now() > order.editExpiresAt) {
    order.editingLocked = true;
    await order.save();
    return res.status(400).json({ error: '2-minute editing window has ended.' });
  }

  if (cancel) {
    order.status = 'rejected';
    order.history.push({
      timestamp: Date.now(),
      action: 'Order cancelled by guest during 2-minute window',
      actor: 'customer'
    });
    await order.save();
    return res.json({ order: toClientOrder(order.toObject()) });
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
  return res.json({ order: toClientOrder(order.toObject()) });
}
