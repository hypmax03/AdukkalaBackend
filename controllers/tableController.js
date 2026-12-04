import { Table } from '../models/Table.js';
import { Order } from '../models/Order.js';
import { emitCatalogEvent } from '../socket/io.js';

const toClientTable = (t) => ({
  id: t.tableId,
  label: t.label,
  section: t.section,
  capacity: t.capacity,
  isActive: t.isActive,
  currentOrderId: t.currentOrderId || undefined
});

export async function listTables(_req, res) {
  const tables = await Table.find({}).sort({ tableId: 1 }).lean();
  return res.json({ tables: tables.map(toClientTable) });
}

export async function getTableById(req, res) {
  const { tableId } = req.params;
  const table = await Table.findOne({ tableId }).lean();
  if (!table) {
    return res.status(404).json({ error: `Table "${tableId}" was not found.` });
  }
  const activeOrders = await Order.find(
    { tableNumber: tableId },
    'orderNumber tableNumber items subtotal tax total status paymentStatus paymentMethod specialInstructions createdAt publicToken'
  )
    .sort({ createdAt: -1 })
    .lean();

  return res.json({
    table: toClientTable(table),
    ordersCount: activeOrders.length,
    activeOrders: activeOrders.map((o) => ({
      id: o.orderNumber,
      publicToken: o.publicToken,
      tableNumber: o.tableNumber,
      items: o.items,
      subtotal: o.subtotal,
      tax: o.tax,
      total: o.total,
      status: o.status,
      paymentStatus: o.paymentStatus,
      specialInstructions: o.specialInstructions,
      createdAt: new Date(o.createdAt).getTime()
    }))
  });
}

export async function toggleTableStatus(req, res) {
  const { tableId } = req.params;
  const table = await Table.findOne({ tableId });
  if (!table) return res.status(404).json({ error: 'Table not found.' });
  table.isActive = !table.isActive;
  await table.save();
  const clientTable = toClientTable(table.toObject());
  emitCatalogEvent('table:updated', { table: clientTable }, { includeStaff: true });
  return res.json({ table: clientTable });
}
