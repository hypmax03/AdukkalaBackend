import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { authRouter, usersRouter } from './routes/authRoutes.js';
import { menuRouter, categoriesRouter } from './routes/menuRoutes.js';
import { tableRouter } from './routes/tableRoutes.js';
import { orderRouter } from './routes/orderRoutes.js';
import { settingsRouter } from './routes/settingsRoutes.js';
import { ratingRouter } from './routes/ratingRoutes.js';

function parseAllowedOrigins() {
  const configured = [process.env.CLIENT_URL, process.env.CLIENT_ORIGIN]
    .filter(Boolean)
    .flatMap((v) => String(v).split(','))
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  if (process.env.NODE_ENV !== 'production') {
    configured.push(
      'http://localhost:5173',
      'http://localhost:4173',
      'http://127.0.0.1:5173',
      'http://127.0.0.1:4173'
    );
  }

  return Array.from(new Set(configured));
}

export function createApp({ isDbReady = () => true } = {}) {
  const app = express();
  const allowedOrigins = parseAllowedOrigins();

  app.set('trust proxy', 1);

  app.use(
    cors({
      origin: (origin, cb) => {
        if (!origin) return cb(null, true);
        const normalized = origin.trim().replace(/\/+$/, '');
        if (allowedOrigins.includes(normalized)) {
          return cb(null, true);
        }
        return cb(null, false);
      },
      credentials: true
    })
  );
  app.use(cookieParser());
  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'ADUKKALA Dine-In API',
      dbConnected: Boolean(isDbReady())
    });
  });

  app.use('/api', (req, res, next) => {
    if (req.path === '/health' || isDbReady()) {
      return next();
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

  app.use((err, _req, res, _next) => {
    console.error('Unhandled API Error:', err);
    res.status(err.status || 500).json({ error: err.message || 'Internal server error.' });
  });

  return app;
}
