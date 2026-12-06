import { StaffCall } from '../models/StaffCall.js';
import { Table } from '../models/Table.js';
import { emitStaffCallEvent } from '../socket/io.js';

const toClientStaffCall = (c, { includePhone = false } = {}) => ({
  id: String(c._id),
  tableNumber: c.tableNumber,
  orderNumber: c.orderId || undefined,
  customerName: c.customerName || `Table ${c.tableNumber}`,
  ...(includePhone && c.customerPhone ? { customerPhone: c.customerPhone } : {}),
  note: c.note || 'Table assistance requested',
  status: c.status,
  acknowledgedBy: c.acknowledgedBy?.name || undefined,
  acknowledgedAt: c.acknowledgedAt ? new Date(c.acknowledgedAt).getTime() : undefined,
  resolvedBy: c.resolvedBy?.name || undefined,
  resolvedAt: c.resolvedAt ? new Date(c.resolvedAt).getTime() : undefined,
  createdAt: new Date(c.createdAt).getTime()
});

export async function createStaffCall(req, res) {
  try {
    const {
      tableNumber,
      orderId,
      orderNumber,
      customerName,
      customerPhone,
      note,
      sessionId
    } = req.body || {};
    const normalizedTable = String(tableNumber || '').trim();
    if (!normalizedTable) {
      return res.status(400).json({ error: 'Table number is required to request assistance.' });
    }

    const tableExists = await Table.exists({ tableId: normalizedTable });
    if (!tableExists) {
      return res.status(404).json({ error: `Table ${normalizedTable} was not found.` });
    }

    // Prevent duplicate spam calls while a pending request already exists for this table within 30s
    const thirtySecondsAgo = new Date(Date.now() - 30 * 1000);
    const existingPending = await StaffCall.findOne({
      tableNumber: normalizedTable,
      status: 'pending',
      createdAt: { $gte: thirtySecondsAgo }
    })
      .sort({ createdAt: -1 })
      .lean();

    if (existingPending) {
      return res.status(200).json({
        ok: true,
        deduplicated: true,
        message: `Staff and Manager already notified for Table ${normalizedTable}.`,
        staffCall: toClientStaffCall(existingPending)
      });
    }

    const safeNote =
      typeof note === 'string' && note.trim()
        ? note.trim().slice(0, 200)
        : 'Table assistance requested';
    const resolvedOrderId =
      typeof orderNumber === 'string' && orderNumber.trim()
        ? orderNumber.trim()
        : typeof orderId === 'string' && orderId.trim()
          ? orderId.trim()
          : undefined;
    const cleanPhone =
      typeof customerPhone === 'string' ? customerPhone.trim().slice(0, 32) : '';

    const created = await StaffCall.create({
      tableNumber: normalizedTable,
      orderId: resolvedOrderId,
      customerName:
        typeof customerName === 'string' && customerName.trim()
          ? customerName.trim().slice(0, 80)
          : `Table ${normalizedTable} Guest`,
      customerPhone: cleanPhone,
      note: safeNote,
      status: 'pending',
      guestSessionId: typeof sessionId === 'string' ? sessionId.trim().slice(0, 128) : undefined
    });

    const createdObj = created.toObject();
    emitStaffCallEvent('staff_call:created', toClientStaffCall(createdObj, { includePhone: true }));

    return res.status(201).json({
      ok: true,
      message: `Waiter & Manager notified for Table ${normalizedTable}.`,
      staffCall: toClientStaffCall(createdObj)
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to send staff assistance request.' });
  }
}

export async function listStaffCalls(_req, res) {
  try {
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const calls = await StaffCall.find({
      $or: [{ status: { $in: ['pending', 'acknowledged'] } }, { createdAt: { $gte: oneDayAgo } }]
    })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    return res.json({
      staffCalls: calls.map((c) => toClientStaffCall(c, { includePhone: true }))
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to load staff calls.' });
  }
}

export async function getTableStaffCalls(req, res) {
  try {
    const normalizedTable = String(req.params.tableNumber || '').trim();
    if (!normalizedTable) {
      return res.status(400).json({ error: 'Table number is required.' });
    }
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const latest = await StaffCall.findOne({
      tableNumber: normalizedTable,
      status: { $in: ['pending', 'acknowledged'] },
      createdAt: { $gte: twoHoursAgo }
    })
      .sort({ createdAt: -1 })
      .lean();

    return res.json({ activeCall: latest ? toClientStaffCall(latest) : null });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to fetch table call status.' });
  }
}

export async function acknowledgeStaffCall(req, res) {
  try {
    const { id } = req.params;
    const updated = await StaffCall.findOneAndUpdate(
      { _id: id, status: 'pending' },
      {
        $set: {
          status: 'acknowledged',
          acknowledgedBy: {
            id: req.user.id,
            name: req.user.name,
            role: req.user.role
          },
          acknowledgedAt: new Date()
        }
      },
      { returnDocument: 'after' }
    ).lean();

    if (!updated) {
      const existing = await StaffCall.findById(id).lean();
      if (!existing) return res.status(404).json({ error: 'Staff call not found.' });
      return res.json({
        ok: true,
        staffCall: toClientStaffCall(existing, { includePhone: true })
      });
    }

    const clientCall = toClientStaffCall(updated, { includePhone: true });
    emitStaffCallEvent('staff_call:updated', clientCall);
    return res.json({ ok: true, staffCall: clientCall });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unable to acknowledge staff call.' });
  }
}

export async function resolveStaffCall(req, res) {
  try {
    const { id } = req.params;
    const updated = await StaffCall.findOneAndUpdate(
      { _id: id, status: { $in: ['pending', 'acknowledged'] } },
      {
        $set: {
          status: 'resolved',
          resolvedBy: {
            id: req.user.id,
            name: req.user.name,
            role: req.user.role
          },
          resolvedAt: new Date()
        }
      },
      { returnDocument: 'after' }
    ).lean();

    if (!updated) {
      const existing = await StaffCall.findById(id).lean();
      if (!existing) return res.status(404).json({ error: 'Staff call not found.' });
      return res.json({
        ok: true,
        staffCall: toClientStaffCall(existing, { includePhone: true })
      });
    }

    const clientCall = toClientStaffCall(updated, { includePhone: true });
    emitStaffCallEvent('staff_call:updated', clientCall);
    return res.json({ ok: true, staffCall: clientCall });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unable to resolve staff call.' });
  }
}
