import { Settings } from '../models/Settings.js';
import { emitCatalogEvent } from '../socket/io.js';

export async function getSettings(_req, res) {
  let doc = await Settings.findOne({ key: 'site_config' }).lean();
  if (!doc) {
    doc = (await Settings.create({ key: 'site_config' })).toObject();
  }
  const { _id, __v, key, createdAt, updatedAt, ...config } = doc;
  void _id;
  void __v;
  void key;
  void createdAt;
  void updatedAt;
  emitCatalogEvent('settings:updated', { websiteConfig: config });
  return res.json({ websiteConfig: config });
}

export async function updateSettings(req, res) {
  const updates = { ...(req.body || {}) };
  delete updates._id;
  delete updates.key;
  const doc = await Settings.findOneAndUpdate(
    { key: 'site_config' },
    { $set: updates },
    { new: true, upsert: true }
  ).lean();
  const { _id, __v, key, createdAt, updatedAt, ...config } = doc;
  void _id;
  void __v;
  void key;
  void createdAt;
  void updatedAt;
  emitCatalogEvent('settings:updated', { websiteConfig: config });
  return res.json({ websiteConfig: config });
}
