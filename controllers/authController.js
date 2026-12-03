import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { User } from '../models/User.js';
import { AUTH_COOKIE_NAME, getJwtSecret } from '../middleware/auth.js';

const cookieOptions = () => ({
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production',
  path: '/',
  maxAge: 1000 * 60 * 60 * 12 // 12 hours
});

export async function login(req, res) {
  try {
    const { email, password } = req.body || {};
    if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const user = await User.findOne({ email: email.trim().toLowerCase() }).select('+passwordHash');
    if (!user || !user.isActive) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const validPassword = await bcrypt.compare(password, user.passwordHash);
    if (!validPassword) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const token = jwt.sign({ sub: String(user._id) }, getJwtSecret(), { expiresIn: '12h' });
    res.cookie(AUTH_COOKIE_NAME, token, cookieOptions());

    return res.json({
      user: {
        id: String(user._id),
        name: user.name,
        email: user.email,
        role: user.role
      }
    });
  } catch (err) {
    return res.status(500).json({ error: 'Authentication failed.', details: err.message });
  }
}

export function logout(_req, res) {
  res.clearCookie(AUTH_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/'
  });
  return res.json({ ok: true, message: 'Logged out successfully.' });
}

export function getMe(req, res) {
  return res.json({ user: req.user });
}

export async function listUsers(_req, res) {
  const users = await User.find({}, 'name email role isActive createdAt').sort({ createdAt: 1 }).lean();
  return res.json({
    users: users.map((u) => ({
      id: String(u._id),
      name: u.name,
      email: u.email,
      role: u.role,
      isActive: u.isActive,
      createdAt: u.createdAt
    }))
  });
}

export async function createUser(req, res) {
  try {
    const { name, email, password, role } = req.body || {};
    if (role === 'admin') {
      return res.status(403).json({
        error: 'Admin accounts cannot be created through user management. Configure initial Admin via environment seeding.'
      });
    }
    if (!name || !email || !password || !['manager', 'staff'].includes(role)) {
      return res.status(400).json({ error: 'Valid name, email, password, and role (manager or staff) are required.' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }
    const normalizedEmail = email.trim().toLowerCase();
    const exists = await User.findOne({ email: normalizedEmail });
    if (exists) {
      return res.status(409).json({ error: 'An account with that email already exists.' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const created = await User.create({
      name: name.trim(),
      email: normalizedEmail,
      passwordHash,
      role
    });
    return res.status(201).json({
      user: {
        id: String(created._id),
        name: created.name,
        email: created.email,
        role: created.role,
        isActive: created.isActive
      }
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to create user.', details: err.message });
  }
}

export async function updateUserRole(req, res) {
  try {
    const { id } = req.params;
    const { role } = req.body || {};
    if (String(req.user.id) === String(id)) {
      return res.status(403).json({ error: 'You cannot modify your own role.' });
    }
    if (!['manager', 'staff'].includes(role)) {
      return res.status(400).json({ error: 'Role must be manager or staff.' });
    }
    const user = await User.findById(id);
    if (!user) return res.status(404).json({ error: 'User not found.' });
    if (user.role === 'admin') {
      return res.status(403).json({ error: 'Primary Admin role cannot be modified.' });
    }
    user.role = role;
    await user.save();
    return res.json({
      user: {
        id: String(user._id),
        name: user.name,
        email: user.email,
        role: user.role,
        isActive: user.isActive
      }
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
    user: {
      id: String(user._id),
      name: user.name,
      email: user.email,
      role: user.role,
      isActive: user.isActive
    }
  });
}
