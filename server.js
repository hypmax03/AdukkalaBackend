import 'dotenv/config';
import http from 'node:http';
import mongoose from 'mongoose';
import { createApp } from './app.js';
import { connectDB } from './config/db.js';
import { attachSocketIO, attachSocketMongoAdapter } from './socket/io.js';
import { purgeExpiredDeletedMenuItems } from './controllers/menuController.js';
import { syncStaffStationArchive } from './controllers/orderController.js';
import { ensureInitialBusinessSession } from './utils/posSettlement.js';
import {
  seedDatabaseIfEmpty,
  syncMissingCategories,
  migrateMenuClassifications
} from './utils/seedData.js';

const PORT = Number(process.env.PORT) || 5000;
const HOST = process.env.HOST || '0.0.0.0';

let dbInitialized = false;
let cleanupTimersStarted = false;
let currentInitPromise = null;

function isDbReadyNow() {
  return dbInitialized && mongoose.connection.readyState === 1;
}

function startBackgroundMaintenance() {
  if (cleanupTimersStarted) return;
  cleanupTimersStarted = true;
  // Purge expired soft-deleted menu items after Undo window closes
  setInterval(() => {
    if (mongoose.connection.readyState === 1) {
      void purgeExpiredDeletedMenuItems().catch(() => {});
    }
  }, 15000);
  // Move 1-hour-old served tickets from Served History to 1-day TTL Staff Archive
  setInterval(() => {
    if (mongoose.connection.readyState === 1) {
      void syncStaffStationArchive().catch(() => {});
    }
  }, 60000);
}

async function initializeDatabase() {
  if (isDbReadyNow()) return true;
  if (currentInitPromise) return currentInitPromise;

  currentInitPromise = (async () => {
    try {
      await connectDB();
      await seedDatabaseIfEmpty();
      await syncMissingCategories();
      await migrateMenuClassifications();
      await ensureInitialBusinessSession();
      dbInitialized = true;
      startBackgroundMaintenance();
      void attachSocketMongoAdapter(mongoose.connection.db).catch(() => {});
      void purgeExpiredDeletedMenuItems().catch(() => {});
      void syncStaffStationArchive().catch(() => {});
      console.log('ADUKKALA MongoDB connected and catalog ready.');
      return true;
    } catch (err) {
      dbInitialized = false;
      console.error('MongoDB initialization failed (retrying in 5s):', err?.message || err);
      setTimeout(() => {
        if (!isDbReadyNow()) {
          void initializeDatabase();
        }
      }, 5000);
      return false;
    } finally {
      currentInitPromise = null;
    }
  })();

  return currentInitPromise;
}

async function waitForDbReady(timeoutMs = 10000) {
  if (isDbReadyNow()) return true;
  const initPromise = initializeDatabase();
  const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs));
  await Promise.race([initPromise, timeoutPromise]);
  return isDbReadyNow();
}

function startServer() {
  const app = createApp({
    isDbReady: isDbReadyNow,
    waitForDbReady
  });
  const httpServer = http.createServer(app);
  attachSocketIO(httpServer);

  httpServer.listen(PORT, HOST, () => {
    console.log(`ADUKKALA API & Socket.IO listening on http://${HOST}:${PORT}`);
  });
  void initializeDatabase();
}

startServer();
