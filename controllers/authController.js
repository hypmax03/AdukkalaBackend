import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { User } from '../models/User.js';
import { AUTH_COOKIE_NAME, getJwtSecret, toSafeUser } from '../middleware/auth.js';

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

    if (!user || !user.isActive) {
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
    const { name, username, email, password, role } = req.body || {};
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
  const users = await User.find({}, 'name username email role isActive createdAt').sort({ createdAt: 1 }).lean();
  return res.json({
    users: users.map(toSafeUser)
  });
}

export async function createUser(req, res) {
  try {
    const { name, username, email, password, role } = req.body || {};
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
