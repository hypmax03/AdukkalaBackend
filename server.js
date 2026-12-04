import 'dotenv/config';
import http from 'node:http';
import mongoose from 'mongoose';
import { createApp } from './app.js';
import { connectDB } from './config/db.js';
import { attachSocketIO, attachSocketMongoAdapter } from './socket/io.js';
import {
  seedDatabaseIfEmpty,
  syncMissingCategories,
  migrateMenuClassifications
} from './utils/seedData.js';

const PORT = Number(process.env.PORT) || 5000;
const HOST = process.env.HOST || '0.0.0.0';

let dbInitialized = false;

async function initializeDatabase() {
  try {
    await connectDB();
    await seedDatabaseIfEmpty();
    await syncMissingCategories();
    await migrateMenuClassifications();
    await attachSocketMongoAdapter(mongoose.connection.db);
    dbInitialized = true;
    console.log('ADUKKALA MongoDB connected and catalog ready.');
  } catch (err) {
    dbInitialized = false;
    console.error('MongoDB initialization failed:', err?.message || err);
  }
}

function startServer() {
  const app = createApp({
    isDbReady: () => dbInitialized && mongoose.connection.readyState === 1
  });
  const httpServer = http.createServer(app);
  attachSocketIO(httpServer);

  httpServer.listen(PORT, HOST, () => {
    console.log(`ADUKKALA API & Socket.IO listening on http://${HOST}:${PORT}`);
  });
  void initializeDatabase();
}

startServer();
