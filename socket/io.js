import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/mongo-adapter';
import { User } from '../models/User.js';
import { Order } from '../models/Order.js';
import { AUTH_COOKIE_NAME, getJwtSecret, toSafeUser } from '../middleware/auth.js';
import { isOriginAllowed, parseAllowedOrigins } from '../app.js';

let ioInstance = null;

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const key = part.slice(0, idx).trim();
      const rawVal = part.slice(idx + 1).trim();
      try {
        cookies[key] = decodeURIComponent(rawVal);
      } catch {
        cookies[key] = rawVal;
      }
    }
  }
  return cookies;
}

async function resolveSocketUser(handshake) {
  const cookies = parseCookies(handshake.headers?.cookie);
  let token =
    typeof handshake.auth?.token === 'string' && handshake.auth.token.trim()
      ? handshake.auth.token.trim()
      : '';

  if (!token && typeof handshake.headers?.authorization === 'string') {
    if (handshake.headers.authorization.startsWith('Bearer ')) {
      token = handshake.headers.authorization.slice(7).trim();
    }
  }
  if (!token && cookies[AUTH_COOKIE_NAME]) {
    token = cookies[AUTH_COOKIE_NAME];
  }
  if (!token) {
    return { user: null, authError: null };
  }

  try {
    const decoded = jwt.verify(token, getJwtSecret());
    if (!decoded?.sub) return { user: null, authError: 'Invalid session token.' };
    const dbUser = await User.findById(decoded.sub).lean();
    if (!dbUser || !dbUser.isActive) {
      return { user: null, authError: 'Account inactive or not found.' };
    }
    return { user: toSafeUser(dbUser), authError: null };
  } catch {
    return { user: null, authError: 'Invalid or expired session token.' };
  }
}

export function attachSocketIO(httpServer) {
  const allowedOrigins = parseAllowedOrigins();

  const io = new Server(httpServer, {
    cors: {
      origin: (origin, cb) => {
        if (!origin) return cb(null, true);
        if (isOriginAllowed(origin, allowedOrigins)) {
          return cb(null, true);
        }
        return cb(new Error('Origin not allowed by CORS'), false);
      },
      credentials: true,
      methods: ['GET', 'POST']
    },
    transports: ['websocket', 'polling'],
    pingInterval: 25000,
    pingTimeout: 20000
  });

  // Authenticate socket connection cleanly using JWT / HTTP-only cookie
  io.use(async (socket, next) => {
    try {
      const { user, authError } = await resolveSocketUser(socket.handshake);
      // If caller explicitly passed a bad auth token, keep unauthenticated as guest only if no explicit token was required,
      // OR tag authError so protected operations remain strictly denied.
      socket.data.user = user;
      socket.data.authError = authError;
      return next();
    } catch {
      socket.data.user = null;
      return next();
    }
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;

    // Everyone receives public catalog, dish rating summaries, and table availability events
    socket.join('public:menu');

    // Assign role and user-specific rooms strictly on the backend from verified MongoDB user
    if (user) {
      socket.join(`user:${user.id}`);
      if (user.role === 'staff') {
        socket.join('role:staff');
      } else if (user.role === 'manager') {
        socket.join('role:staff');
        socket.join('role:manager');
      } else if (user.role === 'admin') {
        socket.join('role:staff');
        socket.join('role:manager');
        socket.join('role:admin');
      }
    }

    // Verified private order subscription for authenticated owner, staff, or guest holding order publicToken
    socket.on('order:subscribe', async (payload, ack) => {
      const respond = typeof ack === 'function' ? ack : () => {};
      try {
        const orderId = typeof payload?.orderId === 'string' ? payload.orderId.trim() : '';
        const token = typeof payload?.token === 'string' ? payload.token.trim() : '';
        if (!orderId) {
          return respond({ ok: false, error: 'orderId is required.' });
        }

        const order = await Order.findOne({ orderNumber: orderId })
          .select('orderNumber userId publicToken')
          .lean();
        if (!order) {
          return respond({ ok: false, error: 'Order not found.' });
        }

        const isStaff = Boolean(user && ['admin', 'manager', 'staff'].includes(user.role));
        const isOwner = Boolean(user && order.userId && String(order.userId) === String(user.id));
        const isPureGuestOrder = !order.userId;
        const expectedBuf = order.publicToken ? Buffer.from(String(order.publicToken), 'utf8') : null;
        const providedBuf = token ? Buffer.from(token, 'utf8') : null;
        const hasValidGuestToken = Boolean(
          isPureGuestOrder &&
            expectedBuf &&
            providedBuf &&
            expectedBuf.length === providedBuf.length &&
            crypto.timingSafeEqual(providedBuf, expectedBuf)
        );

        if (!isStaff && !isOwner && !hasValidGuestToken) {
          return respond({ ok: false, error: 'Unauthorized to subscribe to this order.' });
        }

        await socket.join(`order:${order.orderNumber}`);
        return respond({ ok: true, orderId: order.orderNumber });
      } catch {
        return respond({ ok: false, error: 'Unable to subscribe to order updates.' });
      }
    });

    // Clear all order-specific rooms immediately when a user logs out or switches accounts
    socket.on('order:unsubscribe_all', () => {
      for (const roomName of socket.rooms) {
        if (typeof roomName === 'string' && roomName.startsWith('order:')) {
          socket.leave(roomName);
        }
      }
    });

    // Reject any client attempt to arbitrarily join privileged rooms
    socket.on('room:join', (_payload, ack) => {
      if (typeof ack === 'function') {
        ack({ ok: false, error: 'Arbitrary room joins are forbidden.' });
      }
    });
  });

  ioInstance = io;
  return io;
}

export async function attachSocketMongoAdapter(db) {
  if (
    !ioInstance ||
    !db ||
    process.env.SOCKET_ADAPTER === 'memory' ||
    process.env.ENABLE_SOCKET_MONGO_ADAPTER !== 'true'
  ) {
    return false;
  }
  try {
    const hello = await db.admin().command({ hello: 1 }).catch(() => null);
    if (!hello?.setName) {
      return false;
    }
    const collectionName = 'socket_io_events';
    const existing = await db.listCollections({ name: collectionName }).toArray();
    if (existing.length === 0) {
      await db.createCollection(collectionName, {
        capped: true,
        size: 10 * 1024 * 1024 // 10 MB capped event buffer for multi-instance Render scaling
      });
    }
    const collection = db.collection(collectionName);
    ioInstance.adapter(createAdapter(collection));
    return true;
  } catch (err) {
    console.warn('Socket.IO Mongo adapter fallback to in-memory:', err?.message || err);
    return false;
  }
}

export function getIO() {
  return ioInstance;
}

export function clearIOForTest() {
  ioInstance = null;
}

export function emitOrderRealtimeEvent(eventName, order, { ownerUserId, ...meta } = {}) {
  if (!ioInstance || !order?.id) return;

  const eventId = crypto.randomUUID();
  const emittedAt = Date.now();
  // Never broadcast secret guest order tokens over Socket.IO
  const { publicToken: _omitGuestToken, ...cleanOrder } = order;

  // Authorized staff/manager/admin rooms receive order details including customerPhone (without guest token)
  ioInstance
    .to('role:staff')
    .to('role:manager')
    .to('role:admin')
    .emit(eventName, {
      eventId,
      emittedAt,
      order: cleanOrder,
      ...meta
    });

  // Owner customer room receives their own order details (without guest token)
  if (ownerUserId) {
    ioInstance.to(`user:${String(ownerUserId)}`).emit(eventName, {
      eventId,
      emittedAt,
      order: cleanOrder,
      ...meta
    });
  }

  // Verified order-token subscribers receive order updates without exposing phone PII or guest token
  const { customerPhone: _omitPhone, ...safeGuestOrder } = cleanOrder;
  ioInstance.to(`order:${cleanOrder.id}`).emit(eventName, {
    eventId,
    emittedAt,
    order: safeGuestOrder,
    ...meta
  });
}

export function emitStaffCallEvent(eventName, staffCall) {
  if (!ioInstance || !staffCall) return;
  const eventId = crypto.randomUUID();
  const emittedAt = Date.now();
  ioInstance
    .to('role:staff')
    .to('role:manager')
    .to('role:admin')
    .emit(eventName, {
      eventId,
      emittedAt,
      staffCall
    });

  const { customerPhone: _omitPhone, ...publicStaffCall } = staffCall;
  ioInstance.to('public:menu').emit(eventName, {
    eventId,
    emittedAt,
    staffCall: publicStaffCall
  });
}

export function emitStaffStationSyncEvent(payload = {}) {
  if (!ioInstance) return;
  ioInstance
    .to('role:staff')
    .to('role:manager')
    .to('role:admin')
    .emit('staff:tickets_synced', {
      eventId: crypto.randomUUID(),
      emittedAt: Date.now(),
      ...payload
    });
}

export function emitPosRealtimeEvent(eventName, payload = {}) {
  if (!ioInstance) return;
  ioInstance
    .to('public:menu')
    .to('role:staff')
    .to('role:manager')
    .to('role:admin')
    .emit(eventName, {
      eventId: crypto.randomUUID(),
      emittedAt: Date.now(),
      ...payload
    });
}

export function emitSettlementCreatedEvent(settlement) {
  if (!ioInstance || !settlement) return;
  ioInstance
    .to('role:admin')
    .to('role:manager')
    .emit('settlement:created', {
      eventId: crypto.randomUUID(),
      emittedAt: Date.now(),
      settlement
    });
}

export function emitRatingUpdatedEvent(summary) {
  if (!ioInstance || !summary?.foodItemId) return;
  ioInstance.to('public:menu').emit('rating:updated', {
    eventId: crypto.randomUUID(),
    emittedAt: Date.now(),
    ...summary
  });
}

export function emitReviewAdminEvent(eventName, payload) {
  if (!ioInstance) return;
  ioInstance.to('role:admin').to('role:manager').emit(eventName, {
    eventId: crypto.randomUUID(),
    emittedAt: Date.now(),
    ...payload
  });
}

export function emitCatalogEvent(eventName, payload = {}, { includeStaff = false } = {}) {
  if (!ioInstance) return;
  let emitter = ioInstance.to('public:menu');
  if (includeStaff) {
    emitter = emitter.to('role:staff').to('role:manager').to('role:admin');
  }
  emitter.emit(eventName, {
    eventId: crypto.randomUUID(),
    emittedAt: Date.now(),
    ...payload
  });
}
