import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { FoodRating } from '../models/FoodRating.js';
import { MenuItem } from '../models/MenuItem.js';
import { emitRatingUpdatedEvent, emitReviewAdminEvent } from '../socket/io.js';

const SESSION_COOKIE_NAME = 'adukkala_guest_session';

function sanitizeReview(input) {
  if (typeof input !== 'string') return '';
  const withoutTags = input.replace(/<[^>]*>/g, '');
  let cleaned = '';
  for (let i = 0; i < withoutTags.length; i++) {
    const code = withoutTags.charCodeAt(i);
    cleaned += code < 32 || code === 127 ? ' ' : withoutTags[i];
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function resolveSessionId(req, res) {
  const cookieId = typeof req.cookies?.[SESSION_COOKIE_NAME] === 'string'
    ? req.cookies[SESSION_COOKIE_NAME].trim()
    : '';
  const bodyId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
  const headerId = typeof req.headers['x-guest-session'] === 'string'
    ? req.headers['x-guest-session'].trim()
    : '';

  const candidate = [cookieId, bodyId, headerId].find(
    (v) => v.length >= 6 && v.length <= 128 && /^[a-zA-Z0-9_-]+$/.test(v)
  );

  if (candidate) {
    if (!cookieId) {
      const prod = process.env.NODE_ENV === 'production';
      res.cookie(SESSION_COOKIE_NAME, candidate, {
        httpOnly: true,
        sameSite: prod ? 'none' : 'lax',
        secure: prod,
        maxAge: 1000 * 60 * 60 * 24 * 90
      });
    }
    return candidate;
  }

  const generated = crypto.randomUUID();
  const prod = process.env.NODE_ENV === 'production';
  res.cookie(SESSION_COOKIE_NAME, generated, {
    httpOnly: true,
    sameSite: prod ? 'none' : 'lax',
    secure: prod,
    maxAge: 1000 * 60 * 60 * 24 * 90
  });
  return generated;
}

export async function getRatingStatsMap(foodItemIdFilter = null) {
  const pipeline = [];
  if (foodItemIdFilter) {
    pipeline.push({ $match: { foodItemId: foodItemIdFilter } });
  }
  pipeline.push({
    $group: {
      _id: '$foodItemId',
      averageRating: { $avg: '$rating' },
      ratingCount: { $sum: 1 }
    }
  });

  const rows = await FoodRating.aggregate(pipeline);
  const map = new Map();
  for (const row of rows) {
    map.set(row._id, {
      averageRating: Math.round(row.averageRating * 10) / 10,
      ratingCount: row.ratingCount
    });
  }
  return map;
}

export async function getSummaryForItem(foodItemId) {
  const statsMap = await getRatingStatsMap(foodItemId);
  return statsMap.get(foodItemId) || { averageRating: 0, ratingCount: 0 };
}

export async function submitFoodRating(req, res) {
  try {
    const body = req.body || {};
    const foodItemId = typeof body.foodItemId === 'string' ? body.foodItemId.trim() : '';
    const numericRating = Number(body.rating);

    if (!foodItemId) {
      return res.status(400).json({ error: 'foodItemId is required.' });
    }

    if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5) {
      return res.status(400).json({ error: 'Rating must be a whole number from 1 to 5.' });
    }

    const dish = await MenuItem.findOne({ itemId: foodItemId }).lean();
    if (!dish) {
      return res.status(404).json({ error: 'Food item not found.' });
    }

    const sessionId = resolveSessionId(req, res);
    const review = sanitizeReview(body.review);
    const rawTable = typeof body.tableNumber === 'string' ? body.tableNumber.trim() : '';
    const tableNumber = /^[a-zA-Z0-9-]{1,10}$/.test(rawTable) ? rawTable : '01';

    const existing = await FoodRating.findOne({ foodItemId, sessionId }).lean();

    const saved = await FoodRating.findOneAndUpdate(
      { foodItemId, sessionId },
      {
        $set: {
          rating: numericRating,
          review,
          tableNumber
        }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    const summary = await getSummaryForItem(foodItemId);
    const summaryPayload = {
      foodItemId,
      averageRating: summary.averageRating,
      ratingCount: summary.ratingCount
    };

    emitRatingUpdatedEvent(summaryPayload);
    emitReviewAdminEvent('review:submitted', {
      updatedExisting: Boolean(existing),
      summary: summaryPayload,
      review: {
        id: String(saved._id),
        foodItemId: saved.foodItemId,
        foodName: dish.name || 'Unknown Dish',
        malayalamName: dish.malayalamName || '',
        category: dish.category || '',
        foodImage: dish.image || '',
        rating: saved.rating,
        review: saved.review || '',
        tableNumber: saved.tableNumber || '01',
        createdAt: saved.createdAt
      }
    });

    return res.status(existing ? 200 : 201).json({
      updatedExisting: Boolean(existing),
      rating: {
        id: String(saved._id),
        foodItemId: saved.foodItemId,
        rating: saved.rating,
        review: saved.review,
        tableNumber: saved.tableNumber,
        createdAt: saved.createdAt
      },
      summary: summaryPayload
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to save rating.', details: err.message });
  }
}

export async function getRatingsForItem(req, res) {
  try {
    const { foodItemId } = req.params;
    const [summary, reviews] = await Promise.all([
      getSummaryForItem(foodItemId),
      FoodRating.find({ foodItemId })
        .sort({ updatedAt: -1 })
        .limit(20)
        .select('foodItemId rating review tableNumber createdAt updatedAt -_id')
        .lean()
    ]);

    return res.json({
      summary: { foodItemId, ...summary },
      reviews
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch ratings.', details: err.message });
  }
}

export async function getMySessionRatings(req, res) {
  try {
    const cookieId = typeof req.cookies?.[SESSION_COOKIE_NAME] === 'string'
      ? req.cookies[SESSION_COOKIE_NAME].trim()
      : '';
    const queryId = typeof req.query?.sessionId === 'string' ? req.query.sessionId.trim() : '';
    const sessionId = cookieId || queryId;

    if (!sessionId) {
      return res.json({ ratings: {} });
    }

    const docs = await FoodRating.find({ sessionId })
      .select('foodItemId rating review -_id')
      .lean();

    const ratings = {};
    for (const d of docs) {
      ratings[d.foodItemId] = { rating: d.rating, review: d.review || '' };
    }
    return res.json({ ratings });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load session ratings.', details: err.message });
  }
}

export async function listAllRatings(req, res) {
  try {
    const filter = {};
    if (typeof req.query?.foodItemId === 'string' && req.query.foodItemId.trim()) {
      filter.foodItemId = req.query.foodItemId.trim();
    }
    const ratingNum = Number(req.query?.rating);
    if (Number.isInteger(ratingNum) && ratingNum >= 1 && ratingNum <= 5) {
      filter.rating = ratingNum;
    }

    const [docs, dishes] = await Promise.all([
      FoodRating.find(filter).sort({ createdAt: -1 }).limit(300).lean(),
      MenuItem.find({}, 'itemId name malayalamName category image').lean()
    ]);

    const dishMap = new Map(dishes.map((d) => [d.itemId, d]));
    const reviews = docs.map((doc) => {
      const dish = dishMap.get(doc.foodItemId);
      return {
        id: String(doc._id),
        foodItemId: doc.foodItemId,
        foodName: dish?.name || 'Unknown Dish',
        malayalamName: dish?.malayalamName || '',
        category: dish?.category || '',
        foodImage: dish?.image || '',
        rating: doc.rating,
        review: doc.review || '',
        tableNumber: doc.tableNumber || '01',
        createdAt: doc.createdAt
      };
    });

    return res.json({ reviews, totalCount: reviews.length });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load customer reviews.', details: err.message });
  }
}

export async function deleteRating(req, res) {
  try {
    const { ratingId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(ratingId)) {
      return res.status(400).json({ error: 'Invalid rating ID.' });
    }
    const deleted = await FoodRating.findByIdAndDelete(ratingId).lean();
    if (!deleted) {
      return res.status(404).json({ error: 'Review not found.' });
    }
    const summary = await getSummaryForItem(deleted.foodItemId);
    const summaryPayload = {
      foodItemId: deleted.foodItemId,
      averageRating: summary.averageRating,
      ratingCount: summary.ratingCount
    };

    emitRatingUpdatedEvent(summaryPayload);
    emitReviewAdminEvent('review:deleted', {
      deletedId: String(deleted._id),
      summary: summaryPayload
    });

    return res.json({
      ok: true,
      deletedId: String(deleted._id),
      summary: summaryPayload
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to delete review.', details: err.message });
  }
}
