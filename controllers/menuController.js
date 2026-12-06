import { Category } from '../models/Category.js';
import { MenuItem } from '../models/MenuItem.js';
import { FoodRating } from '../models/FoodRating.js';
import { getRatingStatsMap, getSummaryForItem } from './ratingController.js';
import {
  syncMissingMenuDishes,
  syncMissingCategories,
  migrateMenuClassifications
} from '../utils/seedData.js';
import { emitCatalogEvent } from '../socket/io.js';

const VALID_CLASSIFICATIONS = ['Veg', 'Non-Veg'];
const UNDO_DELETE_WINDOW_MS = 30 * 1000;

export async function purgeExpiredDeletedMenuItems() {
  const now = new Date();
  const expired = await MenuItem.find(
    { isDeleted: true, deleteExpiresAt: { $lte: now } },
    'itemId'
  ).lean();
  if (expired.length === 0) return 0;
  const ids = expired.map((d) => d.itemId);
  const res = await MenuItem.deleteMany({ itemId: { $in: ids }, isDeleted: true });
  return res.deletedCount || 0;
}

function resolveClassificationFromBody(body, requireExplicit = true) {
  if (body.classification !== undefined) {
    if (!VALID_CLASSIFICATIONS.includes(body.classification)) {
      return { error: 'Classification must be either "Veg" or "Non-Veg".' };
    }
    return { classification: body.classification, isVeg: body.classification === 'Veg' };
  }
  if (typeof body.isVeg === 'boolean') {
    const classification = body.isVeg ? 'Veg' : 'Non-Veg';
    return { classification, isVeg: body.isVeg };
  }
  if (requireExplicit) {
    return { error: 'Food classification ("Veg" or "Non-Veg") is required.' };
  }
  return {};
}

const toClientCategory = (c) => ({
  id: c.catId,
  name: c.name,
  slug: c.slug,
  description: c.description,
  bannerImage: c.bannerImage
});

const toClientMenuItem = (m, stats = { averageRating: 0, ratingCount: 0 }) => {
  const classification = VALID_CLASSIFICATIONS.includes(m.classification)
    ? m.classification
    : m.isVeg === false
      ? 'Non-Veg'
      : 'Veg';

  return {
    id: m.itemId,
    slug: m.slug,
    name: m.name,
    malayalamName: m.malayalamName,
    description: m.description,
    category: m.category,
    price: m.price,
    classification,
    isVeg: classification === 'Veg',
    isAvailable: m.isAvailable,
    isChefSpecial: m.isChefSpecial,
    isBestseller: m.isBestseller,
    isTodaySpecial: m.isTodaySpecial,
    isSpicy: m.isSpicy,
    prepTimeMinutes: m.prepTimeMinutes,
    calories: m.calories,
    region: m.region,
    collections: m.collections,
    addOns: m.addOns,
    image: m.image,
    tags: m.tags,
    averageRating: stats.averageRating ?? 0,
    ratingCount: stats.ratingCount ?? 0
  };
};

export async function getMenu(_req, res) {
  await purgeExpiredDeletedMenuItems().catch(() => {});
  const [categories, items, ratingStatsMap] = await Promise.all([
    Category.find({}).sort({ createdAt: 1 }).lean(),
    MenuItem.find({ isDeleted: { $ne: true } }).sort({ createdAt: 1 }).lean(),
    getRatingStatsMap()
  ]);
  return res.json({
    categories: categories.map(toClientCategory),
    items: items.map((m) => toClientMenuItem(m, ratingStatsMap.get(m.itemId)))
  });
}

export async function createMenuItem(req, res) {
  try {
    const body = req.body || {};
    if (!body.name || !body.category || !(Number(body.price) > 0)) {
      return res.status(400).json({ error: 'Dish name, category, and valid price are required.' });
    }
    const resolved = resolveClassificationFromBody(body, true);
    if (resolved.error) {
      return res.status(400).json({ error: resolved.error });
    }

    const itemId = body.id || `dish-${Date.now()}`;
    const created = await MenuItem.create({
      itemId,
      slug: body.slug || String(body.name).toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      name: String(body.name).trim(),
      malayalamName: body.malayalamName || '',
      description: body.description || 'Authentic Kerala culinary preparation.',
      category: body.category,
      price: Number(body.price),
      classification: resolved.classification,
      isVeg: resolved.isVeg,
      isAvailable: body.isAvailable !== false,
      isChefSpecial: Boolean(body.isChefSpecial),
      isBestseller: Boolean(body.isBestseller),
      isTodaySpecial: Boolean(body.isTodaySpecial),
      isSpicy: Boolean(body.isSpicy),
      prepTimeMinutes: Number(body.prepTimeMinutes) || 18,
      calories: Number(body.calories) || 400,
      region: body.region || 'Kerala',
      collections: body.collections || [],
      addOns: body.addOns || [],
      image: body.image || '/images/menu/kozhikode-chicken-biryani.webp',
      tags: body.tags || []
    });
    const clientItem = toClientMenuItem(created.toObject());
    emitCatalogEvent('menu:updated', { action: 'item_created', item: clientItem });
    return res.status(201).json({ item: clientItem });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to create dish.', details: err.message });
  }
}

export async function updateMenuItem(req, res) {
  const { id } = req.params;
  const updates = { ...(req.body || {}) };
  delete updates.id;
  delete updates._id;
  delete updates.itemId;
  if (updates.price !== undefined && !(Number(updates.price) > 0)) {
    return res.status(400).json({ error: 'Price must be greater than 0.' });
  }
  const resolved = resolveClassificationFromBody(updates, false);
  if (resolved.error) {
    return res.status(400).json({ error: resolved.error });
  }
  if (resolved.classification) {
    updates.classification = resolved.classification;
    updates.isVeg = resolved.isVeg;
  }

  const updated = await MenuItem.findOneAndUpdate(
    { itemId: id, isDeleted: { $ne: true } },
    { $set: updates },
    { returnDocument: 'after', runValidators: true }
  ).lean();
  if (!updated) return res.status(404).json({ error: 'Dish not found.' });
  const summary = await getSummaryForItem(updated.itemId);
  const clientItem = toClientMenuItem(updated, summary);
  emitCatalogEvent('menu:updated', { action: 'item_updated', item: clientItem });
  return res.json({ item: clientItem });
}

export async function toggleAvailability(req, res) {
  const { id } = req.params;
  const item = await MenuItem.findOne({ itemId: id, isDeleted: { $ne: true } });
  if (!item) return res.status(404).json({ error: 'Dish not found.' });
  item.isAvailable = !item.isAvailable;
  await item.save();
  const summary = await getSummaryForItem(item.itemId);
  const clientItem = toClientMenuItem(item.toObject(), summary);
  emitCatalogEvent('menu:updated', { action: 'item_updated', item: clientItem });
  return res.json({ item: clientItem });
}

export async function toggleBestseller(req, res) {
  const { id } = req.params;
  const item = await MenuItem.findOne({ itemId: id, isDeleted: { $ne: true } });
  if (!item) return res.status(404).json({ error: 'Dish not found.' });
  item.isBestseller = !item.isBestseller;
  await item.save();
  const summary = await getSummaryForItem(item.itemId);
  const clientItem = toClientMenuItem(item.toObject(), summary);
  emitCatalogEvent('menu:updated', { action: 'item_updated', item: clientItem });
  return res.json({ item: clientItem });
}

export async function deleteMenuItem(req, res) {
  const { id } = req.params;
  const now = new Date();
  const undoExpiresAt = new Date(now.getTime() + UNDO_DELETE_WINDOW_MS);
  const softDeleted = await MenuItem.findOneAndUpdate(
    { itemId: id, isDeleted: { $ne: true } },
    { $set: { isDeleted: true, deletedAt: now, deleteExpiresAt: undoExpiresAt } },
    { returnDocument: 'after' }
  ).lean();

  if (!softDeleted) return res.status(404).json({ error: 'Dish not found.' });
  emitCatalogEvent('menu:updated', { action: 'item_deleted', itemId: id });
  return res.json({
    ok: true,
    itemId: id,
    name: softDeleted.name,
    undoExpiresAt: undoExpiresAt.getTime(),
    undoExpiresInSeconds: Math.round(UNDO_DELETE_WINDOW_MS / 1000)
  });
}

export async function restoreMenuItem(req, res) {
  const { id } = req.params;
  const existing = await MenuItem.findOne({ itemId: id }).lean();
  if (!existing) {
    return res.status(404).json({ error: 'Dish could not be restored because it was permanently removed.' });
  }
  if (!existing.isDeleted) {
    return res.status(409).json({ error: 'Dish is already restored and active on the menu.' });
  }
  if (existing.deleteExpiresAt && new Date(existing.deleteExpiresAt).getTime() <= Date.now()) {
    await MenuItem.deleteOne({ itemId: id, isDeleted: true });
    return res.status(410).json({ error: 'Undo window expired. Dish has been permanently deleted.' });
  }

  const restored = await MenuItem.findOneAndUpdate(
    { itemId: id, isDeleted: true },
    { $set: { isDeleted: false, deletedAt: null, deleteExpiresAt: null } },
    { returnDocument: 'after' }
  ).lean();
  if (!restored) {
    return res.status(409).json({ error: 'Dish was already restored.' });
  }

  const summary = await getSummaryForItem(restored.itemId);
  const clientItem = toClientMenuItem(restored, summary);
  emitCatalogEvent('menu:updated', { action: 'item_created', item: clientItem });
  return res.json({ ok: true, item: clientItem });
}

export async function seedMenu(_req, res) {
  await syncMissingCategories();
  const added = await syncMissingMenuDishes();
  await migrateMenuClassifications();
  const items = await MenuItem.find({ isDeleted: { $ne: true } }).sort({ createdAt: 1 }).lean();
  return res.json({ added, items: items.map(toClientMenuItem) });
}

export async function createCategory(req, res) {
  const { name, description, bannerImage } = req.body || {};
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'Category name is required.' });
  }
  const trimmed = String(name).trim();
  const exists = await Category.findOne({ name: new RegExp(`^${trimmed}$`, 'i') });
  if (exists) {
    return res.status(409).json({ error: `Category "${trimmed}" already exists.` });
  }
  const created = await Category.create({
    catId: `cat-${Date.now()}`,
    name: trimmed,
    slug: trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    description: description || `Authentic ${trimmed} dishes from ADUKKALA.`,
    bannerImage: bannerImage || '/images/menu/kerala-sadya-banana-leaf.webp'
  });
  const clientCategory = toClientCategory(created.toObject());
  emitCatalogEvent('menu:updated', { action: 'category_created', category: clientCategory });
  return res.status(201).json({ category: clientCategory });
}

export async function deleteCategory(req, res) {
  const { id } = req.params;
  const cat = await Category.findOne({ catId: id });
  if (!cat) return res.status(404).json({ error: 'Category not found.' });
  const inUse = await MenuItem.countDocuments({ category: cat.name });
  if (inUse > 0) {
    return res.status(400).json({ error: `Cannot delete "${cat.name}" while ${inUse} dishes use it.` });
  }
  await Category.deleteOne({ _id: cat._id });
  emitCatalogEvent('menu:updated', { action: 'category_deleted', categoryId: id });
  return res.json({ ok: true });
}
