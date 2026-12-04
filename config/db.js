import dns from 'node:dns';
import mongoose from 'mongoose';

export async function connectDB() {
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/adukkala_restaurant';
  if (uri.startsWith('mongodb+srv://')) {
    const match = uri.match(/^mongodb\+srv:\/\/(?:[^@]+@)?([^/?]+)/);
    if (match?.[1]) {
      try {
        await dns.promises.resolveSrv(`_mongodb._tcp.${match[1]}`);
      } catch {
        dns.setServers(['8.8.8.8', '1.1.1.1']);
      }
    }
  }
  await mongoose.connect(uri);
  return mongoose.connection;
}
