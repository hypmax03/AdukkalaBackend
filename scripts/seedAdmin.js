import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { connectDB } from '../config/db.js';
import { User } from '../models/User.js';

export async function ensureEnvAdminUser() {
  const name = (process.env.ADMIN_NAME || 'ADUKKALA Admin').trim();
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';

  if (!email || !password) {
    throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD must be set in backend .env to seed the Admin user.');
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const existing = await User.findOne({ email });

  if (existing) {
    existing.name = name;
    existing.username = existing.username || 'admin';
    existing.role = 'admin';
    existing.isActive = true;
    existing.passwordHash = passwordHash;
    await existing.save();
    return { created: false, email: existing.email, id: String(existing._id) };
  }

  let adminUsername = 'admin';
  if (await User.exists({ username: adminUsername })) {
    let suffix = 1;
    while (await User.exists({ username: `admin${suffix}` })) {
      suffix += 1;
    }
    adminUsername = `admin${suffix}`;
  }

  const created = await User.create({
    name,
    username: adminUsername,
    email,
    passwordHash,
    role: 'admin',
    isActive: true
  });

  return { created: true, email: created.email, id: String(created._id) };
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() || '');

if (isDirectRun) {
  try {
    await connectDB();
    const result = await ensureEnvAdminUser();
    console.log(
      result.created
        ? `Seeded ADUKKALA Admin account (${result.email}).`
        : `Updated ADUKKALA Admin account from environment (${result.email}).`
    );
    process.exit(0);
  } catch (err) {
    console.error('Admin seed failed:', err.message);
    process.exit(1);
  }
}
