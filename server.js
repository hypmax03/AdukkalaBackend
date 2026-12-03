import 'dotenv/config';
import { createApp } from './app.js';
import { connectDB } from './config/db.js';
import {
  seedDatabaseIfEmpty,
  syncMissingCategories,
  migrateMenuClassifications
} from './utils/seedData.js';

const PORT = Number(process.env.PORT) || 5000;
const HOST = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');

async function startServer() {
  try {
    await connectDB();
    await seedDatabaseIfEmpty();
    await syncMissingCategories();
    await migrateMenuClassifications();
    const app = createApp();
    app.listen(PORT, HOST, () => {
      console.log(`ADUKKALA API listening on http://${HOST}:${PORT} (MongoDB connected)`);
    });
  } catch (err) {
    console.error('Failed to start ADUKKALA API:', err);
    process.exit(1);
  }
}

startServer();
