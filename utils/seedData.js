import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { fileURLToPath } from 'node:url';
import { Category } from '../models/Category.js';
import { MenuItem } from '../models/MenuItem.js';
import { Table } from '../models/Table.js';
import { Order } from '../models/Order.js';
import { User } from '../models/User.js';
import { Settings } from '../models/Settings.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_PATH = path.join(__dirname, '..', 'data', 'seedCatalog.json');

export function loadSeedCatalog() {
  const raw = fs.readFileSync(CATALOG_PATH, 'utf8');
  return JSON.parse(raw);
}

export async function seedDatabaseIfEmpty() {
  const catalog = loadSeedCatalog();

  if ((await Category.countDocuments()) === 0 && Array.isArray(catalog.categories)) {
    await Category.insertMany(
      catalog.categories.map((c) => ({
        catId: c.id,
        name: c.name,
        slug: c.slug,
        description: c.description,
        bannerImage: c.bannerImage
      }))
    );
  }

  if ((await MenuItem.countDocuments()) === 0 && Array.isArray(catalog.menuItems)) {
    await MenuItem.insertMany(
      catalog.menuItems.map((m) => ({
        itemId: m.id,
        slug: m.slug,
        name: m.name,
        malayalamName: m.malayalamName,
        description: m.description,
        category: m.category,
        price: m.price,
        isVeg: m.isVeg,
        isAvailable: m.isAvailable,
        isChefSpecial: Boolean(m.isChefSpecial),
        isBestseller: Boolean(m.isBestseller),
        isTodaySpecial: Boolean(m.isTodaySpecial),
        isSpicy: Boolean(m.isSpicy),
        prepTimeMinutes: m.prepTimeMinutes || 18,
        calories: m.calories || 400,
        region: m.region || 'Kerala',
        collections: m.collections || [],
        addOns: m.addOns || [],
        image: m.image,
        tags: m.tags || []
      }))
    );
  }

  if ((await Table.countDocuments()) === 0 && Array.isArray(catalog.tables)) {
    await Table.insertMany(
      catalog.tables.map((t) => ({
        tableId: t.id,
        label: t.label,
        section: t.section,
        capacity: t.capacity,
        isActive: t.isActive
      }))
    );
  }

  const existingSettings = await Settings.findOne({ key: 'site_config' });
  if (!existingSettings && catalog.websiteConfig) {
    await Settings.create({ key: 'site_config', ...catalog.websiteConfig });
  }

  if ((await User.countDocuments()) === 0) {
    const adminEmail = (process.env.ADMIN_EMAIL || 'admin@adukkala.in').trim().toLowerCase();
    const adminName = (process.env.ADMIN_NAME || 'ADUKKALA Admin').trim();
    const adminPassword =
      process.env.ADMIN_PASSWORD ||
      process.env.SEED_ADMIN_PASS ||
      (process.env.NODE_ENV !== 'production' ? 'Admin@123' : '');

    const defaultUsers = [];
    if (adminPassword) {
      defaultUsers.push({
        name: adminName,
        email: adminEmail,
        passwordHash: await bcrypt.hash(adminPassword, 10),
        role: 'admin'
      });
    }
    if (process.env.NODE_ENV !== 'production' || process.env.SEED_MANAGER_PASS) {
      defaultUsers.push({
        name: 'Floor Manager',
        email: (process.env.MANAGER_EMAIL || 'manager@adukkala.in').trim().toLowerCase(),
        passwordHash: await bcrypt.hash(process.env.SEED_MANAGER_PASS || 'Manager@123', 10),
        role: 'manager'
      });
    }
    if (process.env.NODE_ENV !== 'production' || process.env.SEED_STAFF_PASS) {
      defaultUsers.push({
        name: 'Kitchen Staff',
        email: (process.env.STAFF_EMAIL || 'staff@adukkala.in').trim().toLowerCase(),
        passwordHash: await bcrypt.hash(process.env.SEED_STAFF_PASS || 'Staff@123', 10),
        role: 'staff'
      });
    }
    if (defaultUsers.length > 0) {
      await User.insertMany(defaultUsers);
    }
  }

  if ((await Order.countDocuments()) === 0 && Array.isArray(catalog.orders)) {
    await Order.insertMany(
      catalog.orders.map((o) => ({
        orderNumber: o.id,
        publicToken: crypto.randomBytes(16).toString('hex'),
        tableNumber: o.tableNumber,
        orderType: 'dine-in',
        items: o.items,
        subtotal: o.subtotal,
        tax: o.tax,
        total: o.total,
        status: o.status,
        paymentStatus: o.paymentStatus,
        paymentMethod: o.paymentMethod || 'counter',
        transactionRef: o.transactionRef,
        customerName: o.customerName || `Table ${o.tableNumber}`,
        specialInstructions: o.specialInstructions,
        editExpiresAt: o.editExpiresAt || Date.now() - 1000,
        editingLocked: Boolean(o.editingLocked),
        history: o.history || []
      }))
    );
  }
}

export async function syncMissingMenuDishes() {
  const catalog = loadSeedCatalog();
  const existing = await MenuItem.find({}, 'itemId name').lean();
  const existingIds = new Set(existing.map((e) => e.itemId));
  const existingNames = new Set(existing.map((e) => e.name.toLowerCase()));

  const missing = (catalog.menuItems || []).filter(
    (m) => !existingIds.has(m.id) && !existingNames.has(m.name.toLowerCase())
  );
  if (missing.length > 0) {
    await MenuItem.insertMany(
      missing.map((m) => ({
        itemId: m.id,
        slug: m.slug,
        name: m.name,
        malayalamName: m.malayalamName,
        description: m.description,
        category: m.category,
        price: m.price,
        isVeg: m.isVeg,
        isAvailable: m.isAvailable,
        isChefSpecial: Boolean(m.isChefSpecial),
        isBestseller: Boolean(m.isBestseller),
        isTodaySpecial: Boolean(m.isTodaySpecial),
        isSpicy: Boolean(m.isSpicy),
        prepTimeMinutes: m.prepTimeMinutes || 18,
        calories: m.calories || 400,
        region: m.region || 'Kerala',
        collections: m.collections || [],
        addOns: m.addOns || [],
        image: m.image,
        tags: m.tags || []
      }))
    );
  }
  return missing.length;
}
