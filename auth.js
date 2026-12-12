// Auth helpers: bcrypt password hashing + JWT in an httpOnly cookie.
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('./db');

const COOKIE = 'token';
const CUST_COOKIE = 'moov_cust_sess';
const hashPassword = (pw) => bcrypt.hash(pw, 10);
const checkPassword = (pw, hash) => bcrypt.compare(pw, hash);

async function signToken(user) {
  const secret = await db.getSecret();
  return jwt.sign({ id: user.id, email: user.email, role: user.role, name: user.name }, secret, { expiresIn: '30d' });
}

async function signCustomerToken({ cardId, token, username, customer }) {
  const secret = await db.getSecret();
  return jwt.sign(
    { kind: 'customer_card', cardId: cardId || null, token, username: username || '', customer: customer || '' },
    secret,
    { expiresIn: '30d' }
  );
}

async function readToken(req) {
  const t = req.cookies && req.cookies[COOKIE];
  if (!t) return null;
  try {
    const secret = await db.getSecret();
    const p = jwt.verify(t, secret);
    if (p && p.kind === 'customer_card') return null;
    return p;
  } catch {
    return null;
  }
}

async function readCustomerToken(req) {
  const t = req.cookies && req.cookies[CUST_COOKIE];
  if (!t) return null;
  try {
    const secret = await db.getSecret();
    const p = jwt.verify(t, secret);
    return (p && p.kind === 'customer_card' && p.token) ? p : null;
  } catch {
    return null;
  }
}

function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 30 * 24 * 60 * 60 * 1000,
    path: '/',
  };
}

async function attachUser(req, _res, next) {
  const [userPayload, custPayload] = await Promise.all([readToken(req), readCustomerToken(req)]);
  req.user = userPayload || null;
  req.customerSession = custPayload || null;
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  next();
}

function getUserFromReq(req) {
  return (req && req.user) ? req.user : null;
}

module.exports = {
  COOKIE,
  CUST_COOKIE,
  hashPassword,
  checkPassword,
  signToken,
  signCustomerToken,
  readCustomerToken,
  cookieOptions,
  attachUser,
  requireAuth,
  requireAdmin,
  getUserFromReq,
};
