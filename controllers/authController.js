import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { User } from '../models/User.js';
import { AUTH_COOKIE_NAME, getJwtSecret, toSafeUser } from '../middleware/auth.js';
import { normalizePhoneNumber } from '../utils/phone.js';

const VALID_GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
let cachedGoogleClient = null;

/**
 * Lazily instantiates and caches Google's official OAuth2Client verifier instance.
 * @returns {OAuth2Client} Reusable Google OAuth2 client for ID token verification.
 */
function getGoogleOAuthClient() {
  if (!cachedGoogleClient) {
    cachedGoogleClient = new OAuth2Client();
  }
  return cachedGoogleClient;
}

/**
 * Reads configured Google OAuth Client ID(s) from backend environment variables.
 * Supports GOOGLE_CLIENT_ID (recommended), GOOGLE_CLIENT_IDS, or GOOGLE_OAUTH_CLIENT_ID.
 * Never exposes any client secret.
 * @returns {string[]} Unique list of allowed Google OAuth Client IDs.
 */
export function getConfiguredGoogleClientIds() {
  const rawList = [
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_IDS,
    process.env.GOOGLE_OAUTH_CLIENT_ID
  ]
    .filter(Boolean)
    .flatMap((v) => String(v).split(','))
    .map((v) => v.trim())
    .filter(Boolean);

  return Array.from(new Set(rawList));
}

const isProduction = () => process.env.NODE_ENV === 'production';

const cookieOptions = () => {
  const prod = isProduction();
  return {
    httpOnly: true,
    sameSite: prod ? 'none' : 'lax',
    secure: prod,
    path: '/',
    maxAge: 1000 * 60 * 60 * 12 // 12 hours
  };
};

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmail(email) {
  return EMAIL_REGEX.test(String(email || '').trim().toLowerCase());
}

function handleUserWriteError(err, res, fallbackMessage) {
  if (err?.code === 11000) {
    const keyField = Object.keys(err.keyPattern || err.keyValue || {})[0];
    if (keyField === 'username') {
      return res.status(409).json({ error: 'That username is already taken.' });
    }
    if (keyField === 'phone') {
      return res.status(409).json({ error: 'An account with that mobile number already exists.' });
    }
    return res.status(409).json({ error: 'An account with that email already exists.' });
  }
  if (err?.name === 'ValidationError') {
    const firstMsg = Object.values(err.errors || {})[0]?.message;
    return res.status(400).json({ error: firstMsg || 'Invalid user details.' });
  }
  return res.status(500).json({ error: fallbackMessage, details: err.message });
}

function sanitizeUsername(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');
}

async function generateUniqueUsername(preferred, email) {
  const baseRaw = sanitizeUsername(preferred) || sanitizeUsername(String(email || '').split('@')[0]) || 'user';
  let candidate = baseRaw;
  let suffix = 1;
  while (await User.exists({ username: candidate })) {
    candidate = `${baseRaw}${suffix}`;
    suffix += 1;
  }
  return candidate;
}

export async function login(req, res) {
  try {
    const { identifier, email, username, password } = req.body || {};
    const rawIdentifier = String(identifier || email || username || '').trim().toLowerCase();

    if (!rawIdentifier || !password || typeof password !== 'string') {
      return res.status(400).json({ error: 'Email or username and password are required.' });
    }

    const user = await User.findOne({
      $or: [{ email: rawIdentifier }, { username: rawIdentifier }]
    }).select('+passwordHash');

    if (!user || !user.isActive || !user.passwordHash) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const validPassword = await bcrypt.compare(password, user.passwordHash);
    if (!validPassword) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const token = jwt.sign({ sub: String(user._id) }, getJwtSecret(), { expiresIn: '12h' });
    res.cookie(AUTH_COOKIE_NAME, token, cookieOptions());

    return res.json({ user: toSafeUser(user), token });
  } catch (err) {
    return res.status(500).json({ error: 'Authentication failed.', details: err.message });
  }
}

export async function registerCustomer(req, res) {
  try {
    const { name, username, email, phone, password, role } = req.body || {};
    if (role !== undefined && role !== 'customer') {
      return res.status(403).json({
        error: 'Self-registration is only permitted for customer accounts.'
      });
    }
    if (!name || !email || !password || typeof name !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Name, email, and password are required.' });
    }
    if (!name.trim()) {
      return res.status(400).json({ error: 'Name cannot be empty.' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const existingEmail = await User.findOne({ email: normalizedEmail });
    if (existingEmail) {
      return res.status(409).json({ error: 'An account with that email already exists.' });
    }

    let normalizedPhone;
    if (phone !== undefined && String(phone).trim()) {
      normalizedPhone = normalizePhoneNumber(phone);
      if (!normalizedPhone) {
        return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number (or E.164 format).' });
      }
      if (await User.exists({ phone: normalizedPhone })) {
        return res.status(409).json({ error: 'An account with that mobile number already exists.' });
      }
    }

    let finalUsername;
    if (username && String(username).trim()) {
      finalUsername = sanitizeUsername(username);
      if (finalUsername.length < 2) {
        return res.status(400).json({ error: 'Username must contain at least 2 valid characters (letters, numbers, ., _, -).' });
      }
      const existingUsername = await User.findOne({ username: finalUsername });
      if (existingUsername) {
        return res.status(409).json({ error: 'That username is already taken.' });
      }
    } else {
      finalUsername = await generateUniqueUsername('', normalizedEmail);
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const created = await User.create({
      name: name.trim(),
      username: finalUsername,
      email: normalizedEmail,
      ...(normalizedPhone ? { phone: normalizedPhone } : {}),
      passwordHash,
      role: 'customer',
      isActive: true
    });

    const token = jwt.sign({ sub: String(created._id) }, getJwtSecret(), { expiresIn: '12h' });
    res.cookie(AUTH_COOKIE_NAME, token, cookieOptions());

    return res.status(201).json({ user: toSafeUser(created), token });
  } catch (err) {
    return handleUserWriteError(err, res, 'Registration failed.');
  }
}

export function logout(_req, res) {
  const prod = isProduction();
  res.clearCookie(AUTH_COOKIE_NAME, {
    httpOnly: true,
    sameSite: prod ? 'none' : 'lax',
    secure: prod,
    path: '/'
  });
  return res.json({ ok: true, message: 'Logged out successfully.' });
}

export function getMe(req, res) {
  return res.json({ user: req.user });
}

export async function getUserById(req, res) {
  const { id } = req.params;
  if (String(req.user.id) !== String(id) && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Access forbidden. You can only view your own account details.' });
  }
  const user = await User.findById(id).lean();
  if (!user) {
    return res.status(404).json({ error: 'User not found.' });
  }
  return res.json({ user: toSafeUser(user) });
}

export async function listUsers(_req, res) {
  const users = await User.find({}, 'name username email phone role isActive createdAt').sort({ createdAt: 1 }).lean();
  return res.json({
    users: users.map(toSafeUser)
  });
}

export async function createUser(req, res) {
  try {
    const { name, username, email, phone, password, role } = req.body || {};
    const normalizedRole = typeof role === 'string' ? role.trim().toLowerCase() : '';
    if (normalizedRole === 'admin') {
      return res.status(403).json({
        error: 'Admin accounts cannot be created through user management. Configure initial Admin via environment seeding.'
      });
    }
    if (
      !name ||
      !email ||
      !password ||
      typeof name !== 'string' ||
      typeof email !== 'string' ||
      typeof password !== 'string' ||
      !['customer', 'manager', 'staff'].includes(normalizedRole)
    ) {
      return res.status(400).json({ error: 'Valid name, email, password, and role (customer, manager, or staff) are required.' });
    }
    if (!name.trim()) {
      return res.status(400).json({ error: 'Name cannot be empty.' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }
    const normalizedEmail = email.trim().toLowerCase();
    const exists = await User.findOne({ email: normalizedEmail });
    if (exists) {
      return res.status(409).json({ error: 'An account with that email already exists.' });
    }

    let normalizedPhone;
    if (phone !== undefined && String(phone).trim()) {
      normalizedPhone = normalizePhoneNumber(phone);
      if (!normalizedPhone) {
        return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number (or E.164 format).' });
      }
      if (await User.exists({ phone: normalizedPhone })) {
        return res.status(409).json({ error: 'An account with that mobile number already exists.' });
      }
    }

    let finalUsername;
    if (username && String(username).trim()) {
      finalUsername = sanitizeUsername(username);
      if (finalUsername.length < 2) {
        return res.status(400).json({ error: 'Username must contain at least 2 valid characters (letters, numbers, ., _, -).' });
      }
      if (await User.exists({ username: finalUsername })) {
        return res.status(409).json({ error: 'That username is already taken.' });
      }
    } else {
      finalUsername = await generateUniqueUsername(name, normalizedEmail);
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const created = await User.create({
      name: name.trim(),
      username: finalUsername,
      email: normalizedEmail,
      ...(normalizedPhone ? { phone: normalizedPhone } : {}),
      passwordHash,
      role: normalizedRole,
      isActive: true
    });
    return res.status(201).json({
      user: toSafeUser(created)
    });
  } catch (err) {
    return handleUserWriteError(err, res, 'Failed to create user.');
  }
}

export async function updateUserRole(req, res) {
  try {
    const { id } = req.params;
    const { role } = req.body || {};
    if (String(req.user.id) === String(id)) {
      return res.status(403).json({ error: 'You cannot modify your own role.' });
    }
    if (!['customer', 'manager', 'staff'].includes(role)) {
      return res.status(400).json({ error: 'Role must be customer, manager, or staff.' });
    }
    const user = await User.findById(id);
    if (!user) return res.status(404).json({ error: 'User not found.' });
    if (user.role === 'admin') {
      return res.status(403).json({ error: 'Primary Admin role cannot be modified.' });
    }
    user.role = role;
    await user.save();
    return res.json({
      user: toSafeUser(user)
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update user role.', details: err.message });
  }
}

export async function toggleUserStatus(req, res) {
  const { id } = req.params;
  if (String(req.user.id) === String(id)) {
    return res.status(400).json({ error: 'You cannot deactivate your own admin account.' });
  }
  const user = await User.findById(id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  user.isActive = !user.isActive;
  await user.save();
  return res.json({
    user: toSafeUser(user)
  });
}

export async function updateMyPhone(req, res) {
  try {
    const rawPhone = req.body?.phone;
    const normalizedPhone = normalizePhoneNumber(rawPhone);
    if (!normalizedPhone) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number (or E.164 format).' });
    }
    const existing = await User.findOne({
      phone: normalizedPhone,
      _id: { $ne: req.user.id }
    }).lean();
    if (existing) {
      return res.status(409).json({ error: 'That mobile number is already linked to another account.' });
    }
    const updated = await User.findByIdAndUpdate(
      req.user.id,
      { $set: { phone: normalizedPhone } },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) return res.status(404).json({ error: 'User not found.' });
    return res.json({ user: toSafeUser(updated) });
  } catch (err) {
    return handleUserWriteError(err, res, 'Unable to update mobile number.');
  }
}

export async function updateUserPhoneByAdmin(req, res) {
  try {
    const { id } = req.params;
    const normalizedPhone = normalizePhoneNumber(req.body?.phone);
    if (!normalizedPhone) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number (or E.164 format).' });
    }
    const existing = await User.findOne({ phone: normalizedPhone, _id: { $ne: id } }).lean();
    if (existing) {
      return res.status(409).json({ error: 'That mobile number is already linked to another account.' });
    }
    const updated = await User.findByIdAndUpdate(
      id,
      { $set: { phone: normalizedPhone } },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) return res.status(404).json({ error: 'User not found.' });
    return res.json({ user: toSafeUser(updated) });
  } catch (err) {
    return handleUserWriteError(err, res, 'Unable to update user mobile number.');
  }
}

/**
 * Exposes public OAuth configuration (client ID only, never secrets) so the frontend
 * can initialize Google Identity Services even when only backend env vars were updated.
 */
export function getAuthConfig(_req, res) {
  const clientIds = getConfiguredGoogleClientIds();
  return res.json({
    googleClientId: clientIds[0] || '',
    googleEnabled: clientIds.length > 0
  });
}

/**
 * Verifies a Google Identity Services ID token sent by the frontend and issues an ADUKKALA JWT session.
 * - Creates new customer accounts with the non-privileged `'customer'` User role.
 * - Safely links existing local customer accounts by verified email without overwriting passwords/roles.
 * - Explicitly blocks privileged operational roles (`admin`, `manager`, `staff`).
 * @param {import('express').Request} req Request body containing `{ credential }` (or `{ idToken }`).
 * @param {import('express').Response} res JSON `{ user, token }` on success, or descriptive 4xx/503 error.
 */
export async function googleLogin(req, res) {
  try {
    const rawCredential = req.body?.credential || req.body?.idToken || '';
    const idToken = typeof rawCredential === 'string' ? rawCredential.trim() : '';

    if (!idToken) {
      return res.status(400).json({ error: 'Google ID token credential is required.' });
    }

    const clientIds = getConfiguredGoogleClientIds();
    if (clientIds.length === 0) {
      return res.status(503).json({
        error: 'Google Sign-In is not configured on the server yet (missing GOOGLE_CLIENT_ID).'
      });
    }

    // Verify signature, audience, issuer, and expiration via Google's official library
    let payload;
    try {
      const customVerifier = req.app?.locals?.verifyGoogleToken;
      if (typeof customVerifier === 'function') {
        payload = await customVerifier({ idToken, audience: clientIds });
      } else {
        const ticket = await getGoogleOAuthClient().verifyIdToken({
          idToken,
          audience: clientIds
        });
        payload = ticket.getPayload();
      }
    } catch {
      return res.status(401).json({
        error: 'Google sign-in token is invalid or expired. Please try again.'
      });
    }

    const issuer = String(payload?.iss || '');
    const audience = String(payload?.aud || '');
    const googleSub = String(payload?.sub || '').trim();
    const normalizedEmail = String(payload?.email || '').trim().toLowerCase();
    const expSeconds = Number(payload?.exp || 0);

    if (
      !payload ||
      !VALID_GOOGLE_ISSUERS.has(issuer) ||
      !clientIds.includes(audience) ||
      !googleSub ||
      !isValidEmail(normalizedEmail) ||
      payload.email_verified !== true ||
      !Number.isFinite(expSeconds) ||
      expSeconds * 1000 <= Date.now()
    ) {
      return res.status(401).json({
        error: 'Google token verification failed. Please use a verified Google account.'
      });
    }

    const [byGoogleId, byEmail] = await Promise.all([
      User.findOne({ googleId: googleSub }).select('+passwordHash'),
      User.findOne({ email: normalizedEmail }).select('+passwordHash')
    ]);

    if (byGoogleId && byEmail && String(byGoogleId._id) !== String(byEmail._id)) {
      return res.status(409).json({
        error: 'This Google account conflicts with an existing account.'
      });
    }

    let user = byGoogleId || byEmail;

    if (user) {
      if (!user.isActive) {
        return res.status(401).json({ error: 'This account is inactive. Please contact staff.' });
      }

      // Privileged roles cannot log in or bypass password controls using Google OAuth
      if (user.role !== 'customer') {
        return res.status(403).json({
          error: 'Google Sign-In is only for customers. Staff, Manager, and Admin accounts must sign in with email and password.'
        });
      }

      if (user.googleId && user.googleId !== googleSub) {
        return res.status(409).json({
          error: 'This email is already linked to a different Google account.'
        });
      }

      let modified = false;
      if (!user.googleId) {
        user.googleId = googleSub;
        user.authProvider = user.passwordHash ? 'both' : 'google';
        modified = true;
      } else if (!user.authProvider || user.authProvider === 'local') {
        user.authProvider = user.passwordHash ? 'both' : 'google';
        modified = true;
      }
      if (payload.picture && user.avatarUrl !== String(payload.picture)) {
        user.avatarUrl = String(payload.picture);
        modified = true;
      }
      if (modified) {
        await user.save();
      }
    } else {
      const displayName =
        String(payload.name || '').trim() ||
        normalizedEmail.split('@')[0] ||
        'ADUKKALA Guest';
      const generatedUsername = await generateUniqueUsername(displayName, normalizedEmail);

      user = await User.create({
        name: displayName,
        username: generatedUsername,
        email: normalizedEmail,
        googleId: googleSub,
        authProvider: 'google',
        ...(payload.picture ? { avatarUrl: String(payload.picture) } : {}),
        role: 'customer', // Standard ADUKKALA non-privileged User role for customer accounts
        isActive: true
      });
    }

    const token = jwt.sign({ sub: String(user._id) }, getJwtSecret(), { expiresIn: '12h' });
    res.cookie(AUTH_COOKIE_NAME, token, cookieOptions());

    return res.json({ user: toSafeUser(user), token });
  } catch (err) {
    return handleUserWriteError(err, res, 'Google authentication failed.');
  }
}
