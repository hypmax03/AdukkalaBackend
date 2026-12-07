import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { authRouter, usersRouter } from './routes/authRoutes.js';
import { menuRouter, categoriesRouter } from './routes/menuRoutes.js';
import { tableRouter } from './routes/tableRoutes.js';
import { orderRouter } from './routes/orderRoutes.js';
import { settingsRouter } from './routes/settingsRoutes.js';
import { ratingRouter } from './routes/ratingRoutes.js';
import { staffCallRouter } from './routes/staffCallRoutes.js';
import { posRouter } from './routes/posRoutes.js';

const DEFAULT_ALLOWED_ORIGINS = [
  'https://adukkala-61wsrdf8d-hypmax03s-projects.vercel.app',
  'https://adukkala.vercel.app',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  'http://localhost:3000',
  'http://127.0.0.1:3000'
];

const VERCEL_PROJECT_ORIGIN_REGEX = /^https:\/\/adukkala(?:-[a-z0-9-]+)?\.vercel\.app$/i;

export function normalizeOriginValue(raw) {
  const cleaned = String(raw || '').trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  try {
    return new URL(cleaned).origin;
  } catch {
    return cleaned;
  }
}

export function parseAllowedOrigins() {
  const envOrigins = [
    process.env.FRONTEND_URL,
    process.env.CLIENT_URL,
    process.env.CLIENT_ORIGIN,
    process.env.CORS_ORIGIN
  ]
    .filter(Boolean)
    .flatMap((v) => String(v).split(','))
    .map(normalizeOriginValue)
    .filter(Boolean);

  return Array.from(new Set([...DEFAULT_ALLOWED_ORIGINS, ...envOrigins]));
}

export function isOriginAllowed(origin, allowedOrigins = parseAllowedOrigins()) {
  const normalized = normalizeOriginValue(origin);
  if (!normalized) return false;
  return allowedOrigins.includes(normalized) || VERCEL_PROJECT_ORIGIN_REGEX.test(normalized);
}

export function createApp({ isDbReady = () => true, waitForDbReady } = {}) {
  const app = express();
  const allowedOrigins = parseAllowedOrigins();

  app.set('trust proxy', 1);

  const corsOptions = {
    origin: (origin, cb) => {
      // Allow server-to-server / curl / same-origin requests without an Origin header
      if (!origin) return cb(null, true);
      if (isOriginAllowed(origin, allowedOrigins)) {
        return cb(null, true);
      }
      return cb(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin'],
    optionsSuccessStatus: 204
  };

  app.use(cors(corsOptions));
  app.options('/{*splat}', cors(corsOptions));
  app.use(cookieParser());
  app.use(express.json({ limit: '4mb' }));

  // CSRF defense-in-depth for cookie-authenticated state-changing browser requests
  app.use((req, res, next) => {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return next();
    }
    const origin = req.headers.origin;
    if (origin && !isOriginAllowed(origin, allowedOrigins)) {
      return res.status(403).json({ error: 'Cross-origin request blocked.' });
    }
    return next();
  });

  app.get('/', (_req, res) => {
    res.json({
      ok: true,
      service: 'ADUKKALA Dine-In API',
      health: '/api/health',
      dbConnected: Boolean(isDbReady())
    });
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'ADUKKALA Dine-In API',
      dbConnected: Boolean(isDbReady())
    });
  });

  app.use('/api', async (req, res, next) => {
    if (req.path === '/health' || isDbReady()) {
      return next();
    }
    if (typeof waitForDbReady === 'function') {
      const ready = await waitForDbReady(10000).catch(() => false);
      if (ready && isDbReady()) {
        return next();
      }
    }
    return res.status(503).json({
      error: 'Database is connecting or unavailable. Please check MONGODB_URI and Atlas access.'
    });
  });

  app.use('/api/auth', authRouter);
  app.use('/api/users', usersRouter);
  app.use('/api/menu', menuRouter);
  app.use('/api/categories', categoriesRouter);
  app.use('/api/tables', tableRouter);
  app.use('/api/orders', orderRouter);
  app.use('/api/settings', settingsRouter);
  app.use('/api/ratings', ratingRouter);
  app.use('/api/staff-calls', staffCallRouter);
  app.use('/api/pos', posRouter);

  app.use('/api', (req, res) => {
    res.status(404).json({
      error: `API endpoint not found: ${req.method} ${req.originalUrl}`
    });
  });

  app.use((req, res) => {
    res.status(404).json({
      error: `Route not found: ${req.method} ${req.originalUrl}`
    });
  });

  app.use((err, req, res, _next) => {
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, allowedOrigins) && !res.getHeader('Access-Control-Allow-Origin')) {
      res.setHeader('Access-Control-Allow-Origin', normalizeOriginValue(origin));
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
    console.error('Unhandled API Error:', err);
    res.status(err.status || 500).json({ error: err.message || 'Internal server error.' });
  });

  return app;
}
