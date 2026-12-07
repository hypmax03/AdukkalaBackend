import jwt from 'jsonwebtoken';
import { User } from '../models/User.js';

export const AUTH_COOKIE_NAME = 'adukkala_token';

export function getJwtSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim()) {
    return process.env.JWT_SECRET.trim();
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET environment variable must be set in production.');
  }
  return 'adukkala_dev_fallback_secret_change_in_prod';
}

export function toSafeUser(user) {
  if (!user) return null;
  const email = String(user.email || '').trim().toLowerCase();
  const fallbackUsername = email.includes('@') ? email.split('@')[0] : String(user.name || '').trim().toLowerCase().replace(/\s+/g, '');
  return {
    id: String(user._id || user.id),
    name: user.name,
    username: user.username || fallbackUsername,
    email,
    phone: user.phone || '',
    role: user.role,
    authProvider: user.authProvider || (user.googleId ? 'google' : 'local'),
    hasGoogleLinked: Boolean(user.googleId),
    avatarUrl: user.avatarUrl || '',
    isActive: Boolean(user.isActive),
    createdAt: user.createdAt
  };
}

/**
 * Extracts and verifies JWT from HTTP-only cookie or Bearer header,
 * then resolves the trusted user record and role from MongoDB.
 */
export async function resolveAuthenticatedUser(req) {
  let token = req.cookies?.[AUTH_COOKIE_NAME];
  if (!token && req.headers.authorization?.startsWith('Bearer ')) {
    token = req.headers.authorization.slice(7).trim();
  }
  if (!token) return null;

  const decoded = jwt.verify(token, getJwtSecret());
  if (!decoded || !decoded.sub) return null;

  const user = await User.findById(decoded.sub).lean();
  if (!user || !user.isActive) return null;

  return toSafeUser(user);
}

/**
 * Verifies authentication cookie/token and attaches trusted MongoDB user to req.user.
 */
export async function authenticateToken(req, res, next) {
  try {
    const user = await resolveAuthenticatedUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required. Please log in.' });
    }
    req.user = user;
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired session token. Please log in again.' });
  }
}

/**
 * Enforces role-based authorization using database-backed user role.
 */
export function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: `Access forbidden. Required role: ${allowedRoles.join(' or ')}.`
      });
    }
    return next();
  };
}

export const requireAuth = authenticateToken;
export const requireRoles = requireRole;
export const authorizePermission = requireRole;
