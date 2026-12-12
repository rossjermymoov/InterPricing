const fs = require('fs');
const path = require('path');

// Auto-load local .env if present
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, 'utf8');
  envContent.split('\n').forEach(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const match = trimmed.match(/^([\w.-]+)\s*=\s*(.*)?$/);
    if (match) {
      const key = match[1];
      let value = (match[2] || '').trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  });
}

const express = require('express');
const cookieParser = require('cookie-parser');
const db = require('./db');
const auth = require('./auth');
const pricing = require('./pricing');
const { fetchPickups, fetchPickupsRaw } = require('./pickups');
const ups = require('./ups');
const emailService = require('./email');
const surcharges = require('./surcharges');
const countries = require('./countries');
const { nameToIso } = countries;
const crownClient = require('./lib/crownsds');
const sse = require('./lib/sse');
const billing = require('./lib/billing');
const returnLabel = require('./lib/returnLabel');
const invoiceGenerator = require('./lib/invoice');
const returnsManager = require('./lib/returnsManager');
const ratecardExporter = require('./lib/ratecardExporter');
const XLSX = require('./public/xlsx.full.min.js');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1); // Railway terminates TLS in front of us
app.use(express.json({ limit: '35mb' }));
app.use(cookieParser());
app.use(auth.attachUser);

const isEmail = (s) => typeof s === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s.trim());

app.get('/healthz', (req, res) => res.json({ ok: true, db: db.hasDb }));

// ---- auth / setup ----
app.get('/api/needs-setup', async (req, res) => {
  if (!db.hasDb) return res.json({ authEnabled: false, needsSetup: false });
  try {
    res.json({ authEnabled: true, needsSetup: (await db.countUsers()) === 0 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/setup', async (req, res) => {
  if (!db.hasDb) return res.status(400).json({ error: 'No database configured' });
  try {
    if ((await db.countUsers()) > 0) return res.status(409).json({ error: 'Setup already completed' });
    const { email, name, password } = req.body || {};
    if (!isEmail(email)) return res.status(400).json({ error: 'Valid email required' });
    if (!password || password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    const user = await db.createUser({ email, name, password_hash: await auth.hashPassword(password), role: 'admin' });
    res.cookie(auth.COOKIE, await auth.signToken(user), auth.cookieOptions());
    res.json({ user });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/login', async (req, res) => {
  if (!db.hasDb) return res.status(400).json({ error: 'No database configured' });
  try {
    const { email, password } = req.body || {};
    const u = await db.getUserByEmail((email || '').trim());
    if (!u || !(await auth.checkPassword(password || '', u.password_hash))) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    const user = { id: u.id, email: u.email, name: u.name, role: u.role };
    res.cookie(auth.COOKIE, await auth.signToken(user), auth.cookieOptions());
    res.json({ user });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/logout', (req, res) => {
  res.clearCookie(auth.COOKIE, { path: '/' });
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  res.json({ user: req.user });
});

app.post('/api/me/password', auth.requireAuth, async (req, res) => {
  try {
    const { current, next } = req.body || {};
    const u = await db.getUserById(req.user.id);
    if (!u || !(await auth.checkPassword(current || '', u.password_hash))) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }
    if (!next || next.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
    await db.updateUser(u.id, { password_hash: await auth.hashPassword(next) });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- config (locked behind auth when a DB is present) ----
app.get('/api/config', (req, res, next) => {
  if (db.hasDb && !req.user) return res.status(401).json({ error: 'Not authenticated' });
  next();
}, async (req, res) => {
  try { res.set('Cache-Control', 'no-store'); res.json(await db.getConfig()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- pricing/settings (admin only), persisted in the config ----
app.put('/api/settings', auth.requireAdmin, async (req, res) => {
  try {
    const cfg = await db.getConfig();
    cfg.settings = cfg.settings || {};
    const numify = (o) => {
      const r = {};
      for (const k in o) { const v = o[k]; r[k] = (v && typeof v === 'object') ? numify(v) : Number(v); }
      return r;
    };
    const { fuelByService, caps, accessorials, euCustomsDuty } = req.body || {};
    if (req.body && req.body.importMarkupPct != null) cfg.settings.importMarkupPct = Number(req.body.importMarkupPct) || 0;
    if (req.body && req.body.debugRaw != null) cfg.settings.debugRaw = !!req.body.debugRaw;
    if (req.body && req.body.hsFreeLines != null) cfg.settings.hsFreeLines = Math.max(0, Math.floor(Number(req.body.hsFreeLines) || 0));
    if (req.body && req.body.hsLineCharge != null) cfg.settings.hsLineCharge = Number(req.body.hsLineCharge) || 0;
    if (euCustomsDuty && typeof euCustomsDuty === 'object') {
      const cur = cfg.settings.euCustomsDuty || {};
      cfg.settings.euCustomsDuty = {
        enabled: euCustomsDuty.enabled != null ? !!euCustomsDuty.enabled : !!cur.enabled,
        eurPerGbp: euCustomsDuty.eurPerGbp != null ? Number(euCustomsDuty.eurPerGbp) : (cur.eurPerGbp || 0),
        perSku: euCustomsDuty.perSku != null ? Number(euCustomsDuty.perSku) : (cur.perSku != null ? cur.perSku : 3),
        thresholdEur: euCustomsDuty.thresholdEur != null ? Number(euCustomsDuty.thresholdEur) : (cur.thresholdEur || 150),
        label: 'EU customs duty',
      };
    }
    if (fuelByService) {
      cfg.settings.fuelByService = cfg.settings.fuelByService || {};
      for (const k of Object.keys(fuelByService)) {
        const cur = cfg.settings.fuelByService[k] || {};
        const inc = fuelByService[k] || {};
        cfg.settings.fuelByService[k] = {
          name: inc.name || cur.name || k,
          cost: inc.cost != null ? Number(inc.cost) : (cur.cost || 0),
          sell: inc.sell != null ? Number(inc.sell) : (cur.sell || 0),
        };
      }
    }
    if (caps) cfg.settings.caps = { ...cfg.settings.caps, ...numify(caps) };
    if (Array.isArray(accessorials)) {
      const cur = cfg.settings.accessorials || [];
      cfg.settings.accessorials = cur.map((a) => {
        const inc = accessorials.find((x) => x.key === a.key) || {};
        return {
          ...a,
          list: inc.list != null ? Number(inc.list) : a.list,
          disc: inc.disc != null ? Number(inc.disc) : a.disc,
          pct: inc.pct != null ? Number(inc.pct) : a.pct,
          min: inc.min != null ? Number(inc.min) : a.min,
          sell: inc.sell != null && inc.sell !== '' ? Number(inc.sell) : (a.sell != null ? a.sell : null),
          sellMin: inc.sellMin != null && inc.sellMin !== '' ? Number(inc.sellMin) : (a.sellMin != null ? a.sellMin : null),
          sellPct: inc.sellPct != null && inc.sellPct !== '' ? Number(inc.sellPct) : (a.sellPct != null ? a.sellPct : null),
        };
      });
    }
    await db.setConfig(cfg);
    res.json({ settings: cfg.settings });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- user management (admin only) ----
app.get('/api/users', auth.requireAdmin, async (req, res) => {
  try { res.json({ users: await db.listUsers() }); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/users', auth.requireAdmin, async (req, res) => {
  try {
    const { email, name, role, password } = req.body || {};
    if (!isEmail(email)) return res.status(400).json({ error: 'Valid email required' });
    if (!password || password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    if (await db.getUserByEmail(email)) return res.status(409).json({ error: 'A user with that email already exists' });
    const user = await db.createUser({ email, name, password_hash: await auth.hashPassword(password), role });
    res.json({ user });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/users/:id', auth.requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const target = await db.getUserById(id);
    if (!target) return res.status(404).json({ error: 'User not found' });
    const { name, role, password } = req.body || {};
    // Guard: don't allow removing the last admin
    if (role && role !== 'admin' && target.role === 'admin') {
      const admins = (await db.listUsers()).filter((u) => u.role === 'admin');
      if (admins.length <= 1) return res.status(400).json({ error: 'Cannot demote the last admin' });
    }
    const patch = {};
    if (name !== undefined) patch.name = name;
    if (role !== undefined) patch.role = role;
    if (password) {
      if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
      patch.password_hash = await auth.hashPassword(password);
    }
    res.json({ user: await db.updateUser(id, patch) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/users/:id', auth.requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own account' });
    const target = await db.getUserById(id);
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (target.role === 'admin') {
      const admins = (await db.listUsers()).filter((u) => u.role === 'admin');
      if (admins.length <= 1) return res.status(400).json({ error: 'Cannot delete the last admin' });
    }
    await db.deleteUser(id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- customer portal authentication & config sanitization helpers ----
function parseCardConf(card) {
  if (!card || !card.config) return {};
  if (typeof card.config === 'string') {
    try {
      const p = JSON.parse(card.config);
      return (typeof p === 'string') ? JSON.parse(p) : (p || {});
    } catch (_) { return {}; }
  }
  return card.config || {};
}

function cardRequiresCustomerLogin(card) {
  const conf = parseCardConf(card);
  const pa = conf.portalAuth;
  return Boolean(pa && pa.enabled !== false && pa.passwordHash);
}

function hasCardAccess(req, card) {
  if (!card || card.enabled === false) return false;
  if (req && req.user) return true; // Authenticated Moov Admin/Sales staff can always preview/manage
  if (!cardRequiresCustomerLogin(card)) return true;
  const cs = req && req.customerSession;
  if (!cs) return false;
  return Boolean(
    (card.token && cs.token && String(cs.token) === String(card.token)) ||
    (card.id != null && cs.cardId != null && Number(cs.cardId) === Number(card.id))
  );
}

function replyCustomerLoginRequired(res, card) {
  return res.status(401).json({
    ok: false,
    error: 'Please sign in with your Moov Parcel account credentials to access this portal.',
    code: 'CUSTOMER_LOGIN_REQUIRED',
    requiresLogin: true,
    customer: (card && card.customer) || 'Customer Portal',
  });
}

async function prepareCardConfigWithAuth(incomingConfig, existingCard) {
  const existingConf = parseCardConf(existingCard);
  const next = Object.assign({}, incomingConfig || {});

  if (next.addressBook === undefined && Array.isArray(existingConf.addressBook)) {
    next.addressBook = existingConf.addressBook;
  }
  if (next.savedProducts === undefined && Array.isArray(existingConf.savedProducts)) {
    next.savedProducts = existingConf.savedProducts;
  }

  const prevPa = (existingConf && existingConf.portalAuth && typeof existingConf.portalAuth === 'object')
    ? existingConf.portalAuth
    : {};
  const rawUsername = next.portalUsername !== undefined
    ? String(next.portalUsername || '').trim()
    : String(prevPa.username || '').trim();
  const rawPassword = typeof next.portalPassword === 'string' ? next.portalPassword.trim() : '';
  const clearPw = Boolean(next.clearPortalPassword);

  let passwordHash = clearPw ? '' : (prevPa.passwordHash || '');
  if (rawPassword) {
    if (rawPassword.length < 6) {
      throw new Error('Customer portal password must be at least 6 characters.');
    }
    passwordHash = await auth.hashPassword(rawPassword);
  }

  const requireLogin = next.requirePortalLogin !== undefined
    ? Boolean(next.requirePortalLogin)
    : (rawPassword ? true : (prevPa.enabled !== undefined ? Boolean(prevPa.enabled) : false));

  if (rawUsername || passwordHash) {
    next.portalAuth = {
      enabled: Boolean(requireLogin && passwordHash),
      username: rawUsername,
      passwordHash,
      updatedAt: rawPassword ? new Date().toISOString() : (prevPa.updatedAt || new Date().toISOString()),
    };
  } else {
    delete next.portalAuth;
  }

  delete next.portalPassword;
  delete next.clearPortalPassword;
  return next;
}

function sanitizeCardForAdmin(card) {
  if (!card) return card;
  const conf = Object.assign({}, parseCardConf(card));
  if (conf.portalAuth && typeof conf.portalAuth === 'object') {
    const hasPassword = Boolean(conf.portalAuth.passwordHash);
    conf.portalAuth = {
      enabled: Boolean(conf.portalAuth.enabled !== false && hasPassword),
      username: conf.portalAuth.username || '',
      hasPassword,
      updatedAt: conf.portalAuth.updatedAt || null,
    };
  }
  return Object.assign({}, card, { config: conf });
}

// Customer Portal Login / Logout / Session endpoints
app.post('/api/customer/login', async (req, res) => {
  try {
    const { username, password, token } = req.body || {};
    const cleanUser = String(username || '').trim();
    const cleanPass = String(password || '');
    if (!cleanUser || !cleanPass) {
      return res.status(400).json({ ok: false, error: 'Please enter both your username/email and password.' });
    }

    let card = null;
    const cleanToken = (token && token !== 'portal' && token !== 'customer-login' && token !== 'card' && token !== 'card.html')
      ? String(token).trim()
      : '';

    if (!db.hasDb) {
      if (cleanUser.toLowerCase() === 'demo' && cleanPass === 'demo1234') {
        const jwtStr = await auth.signCustomerToken({ cardId: 1, token: 'demo', username: 'demo', customer: 'Demo Customer' });
        res.cookie(auth.CUST_COOKIE, jwtStr, auth.cookieOptions());
        return res.json({ ok: true, token: 'demo', customer: 'Demo Customer', username: 'demo' });
      }
      return res.status(401).json({ ok: false, error: 'Invalid username or password.' });
    }

    if (cleanToken) {
      const byTok = await db.getCardByToken(cleanToken);
      if (byTok && byTok.enabled !== false) {
        const bConf = parseCardConf(byTok);
        const bUser = String((bConf.portalAuth && bConf.portalAuth.username) || bConf.email || '').trim().toLowerCase();
        if (!bUser || bUser === cleanUser.toLowerCase()) {
          card = byTok;
        }
      }
    }
    if (!card) {
      card = await db.getCardByPortalUsername(cleanUser);
    }

    if (!card || card.enabled === false) {
      return res.status(401).json({ ok: false, error: 'Invalid username or password.' });
    }

    const conf = parseCardConf(card);
    const pa = conf.portalAuth || {};
    const expectedUser = String(pa.username || conf.email || '').trim().toLowerCase();
    if (!pa.passwordHash || (expectedUser && expectedUser !== cleanUser.toLowerCase())) {
      return res.status(401).json({ ok: false, error: 'Invalid username or password.' });
    }

    const valid = await auth.checkPassword(cleanPass, pa.passwordHash);
    if (!valid) {
      return res.status(401).json({ ok: false, error: 'Invalid username or password.' });
    }

    const jwtStr = await auth.signCustomerToken({
      cardId: card.id,
      token: card.token,
      username: pa.username || cleanUser,
      customer: card.customer || '',
    });
    res.cookie(auth.CUST_COOKIE, jwtStr, auth.cookieOptions());
    res.json({
      ok: true,
      token: card.token,
      customer: card.customer || '',
      username: pa.username || cleanUser,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message || 'Sign-in failed' });
  }
});

app.post('/api/customer/logout', (req, res) => {
  res.clearCookie(auth.CUST_COOKIE, { path: '/' });
  res.json({ ok: true });
});

app.get('/api/customer/session', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    authenticated: Boolean(req.customerSession || req.user),
    isStaffPreview: Boolean(req.user),
    session: req.customerSession || null,
  });
});

// ---- shareable customer rate cards (admin/sales manage; customer login or token views) ----
app.post('/api/cards', auth.requireAuth, async (req, res) => {
  if (!db.hasDb) return res.status(400).json({ error: 'No database configured' });
  try {
    const { customer, config } = req.body || {};
    const preparedConfig = await prepareCardConfigWithAuth(config || {}, null);
    const card = await db.createCard({ customer, config: preparedConfig, created_by: req.user.id });
    res.json({ card: sanitizeCardForAdmin(card) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/cards', (req, res, next) => {
  if (db.hasDb && !req.user) return res.status(401).json({ error: 'Not authenticated' });
  next();
}, async (req, res) => {
  if (!db.hasDb) {
    return res.json({
      cards: [
        {
          id: 1,
          token: 'demo',
          customer: 'Demo Customer (Offline Mode)',
          enabled: true,
          created_at: new Date().toISOString(),
          views: 1,
          config: {
            title: 'International Rate Card',
            contactName: 'Operations Team',
            email: 'demo@moovparcel.co.uk',
            vatNumber: 'GB123456789',
            eoriNumber: 'GB123456789000',
            markup: { default: 10 },
            importMarkupPct: 15,
            importBookingEnabled: true,
            samedayEnabled: true,
            returnsEnabled: true,
            allowCustomerDdp: false,
            allowCustomerPva: false,
            defaultVatMode: 'receiver',
            deliveryAddress: {
              line1: 'Unit 4, Magna Way',
              city: 'Rotherham',
              postcode: 'S60 1FE',
              country: 'GB',
              vatNumber: 'GB123456789',
              eoriNumber: 'GB123456789000'
            }
          }
        },
        {
          id: 2,
          token: 'bessette',
          customer: 'Bessette',
          enabled: true,
          created_at: new Date().toISOString(),
          views: 12,
          config: {
            title: 'International Rate Card',
            contactName: 'Vanessa',
            email: 'vanessa@shopbessette.com',
            vatNumber: 'GB471791369',
            eoriNumber: 'GB471791369000',
            markup: { default: 10 },
            importMarkupPct: 25,
            importBookingEnabled: true,
            samedayEnabled: true,
            returnsEnabled: true,
            allowCustomerDdp: true,
            allowCustomerPva: true,
            defaultVatMode: 'pva',
            deliveryAddress: {
              line1: '237 Brompton Road',
              city: 'London',
              postcode: 'SW3 2EP',
              country: 'GB',
              vatNumber: 'GB471791369',
              eoriNumber: 'GB471791369000'
            }
          }
        }
      ]
    });
  }
  try { res.json({ cards: (await db.listCards()).map(sanitizeCardForAdmin) }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.patch('/api/cards/:id', auth.requireAuth, async (req, res) => {
  if (!db.hasDb) return res.status(400).json({ error: 'No database configured' });
  try {
    const id = parseInt(req.params.id, 10);
    const existing = await db.getCardById(id);
    if (!existing) return res.status(404).json({ error: 'Card not found' });
    const { customer, config, enabled } = req.body || {};
    const preparedConfig = config !== undefined
      ? await prepareCardConfigWithAuth(config, existing)
      : undefined;
    const updated = await db.updateCard(id, { customer, config: preparedConfig, enabled });
    res.json({ card: sanitizeCardForAdmin(updated) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete('/api/cards/:id', auth.requireAuth, async (req, res) => {
  if (!db.hasDb) return res.status(400).json({ error: 'No database configured' });
  try {
    const id = parseInt(req.params.id, 10);
    if (!(await db.getCardById(id))) return res.status(404).json({ error: 'Card not found' });
    await db.deleteCard(id); res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// EXPORT: Customer Rate Card as Excel (.xlsx) by Card ID (Admin/Staff)
app.get('/api/cards/:id/ratecard.xlsx', auth.requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const card = db.hasDb ? await db.getCardById(id) : null;
    if (!card) return res.status(404).json({ error: 'Card not found' });
    const cfg = await db.getConfig();
    const wb = ratecardExporter.buildRateCardWorkbook(cfg, card, {
      includeSurcharges: req.query.surcharges !== 'false',
      includeZoneGuide: req.query.zones !== 'false'
    });
    const cleanName = (card.customer || 'RateCard').replace(/[^a-zA-Z0-9_\- ]/g, '').trim().replace(/\s+/g, '_') || 'Rate_Card';
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="${cleanName}_Moov_Rate_Card.xlsx"`);
    res.set('Cache-Control', 'no-store');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// EXPORT: Customer Rate Card as Excel (.xlsx) by Public Token (Client/Customer)
app.get('/api/card/:token/ratecard.xlsx', async (req, res) => {
  try {
    let card = db.hasDb ? await db.getCardByToken(req.params.token) : null;
    if (!card && (!db.hasDb || req.params.token === 'demo' || req.params.token === 'card.html' || req.params.token === 'default')) {
      card = {
        id: 1,
        token: req.params.token,
        customer: 'Standard Customer',
        enabled: true,
        config: { title: 'International Rate Card', markup: { default: 10 } }
      };
    }
    if (!card || card.enabled === false) return res.status(404).json({ error: 'This rate card is not available.' });
    if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    const cfg = await db.getConfig();
    const wb = ratecardExporter.buildRateCardWorkbook(cfg, card, {
      includeSurcharges: req.query.surcharges !== 'false',
      includeZoneGuide: req.query.zones !== 'false'
    });
    const cleanName = (card.customer || 'RateCard').replace(/[^a-zA-Z0-9_\- ]/g, '').trim().replace(/\s+/g, '_') || 'Rate_Card';
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="${cleanName}_Moov_Rate_Card.xlsx"`);
    res.set('Cache-Control', 'no-store');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// EXPORT: Ad-hoc Rate Card Generator (Admin/Staff)
app.post('/api/ratecard/export.xlsx', auth.requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const cfg = await db.getConfig();
    const adhocCard = {
      customer: body.customerName || 'Standard Rates',
      config: {
        markup: (body.markups && typeof body.markups === 'object') ? body.markups : (body.markup != null ? Number(body.markup) : 10),
        services: Array.isArray(body.services) ? body.services : ['ux', 'us', 'edp', 'edu']
      }
    };
    const wb = ratecardExporter.buildRateCardWorkbook(cfg, adhocCard, {
      services: adhocCard.config.services,
      includeSurcharges: body.includeSurcharges !== false,
      includeZoneGuide: body.includeZoneGuide !== false
    });
    const cleanName = (adhocCard.customer || 'RateCard').replace(/[^a-zA-Z0-9_\- ]/g, '').trim().replace(/\s+/g, '_') || 'Rate_Card';
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="${cleanName}_Moov_Rate_Card.xlsx"`);
    res.set('Cache-Control', 'no-store');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
// PUBLIC: customer-facing payload (final prices only) — no auth.
app.get('/api/card/:token', async (req, res) => {
  try {
    let card = db.hasDb ? await db.getCardByToken(req.params.token) : null;
    if (!card && (!db.hasDb || req.params.token === 'demo' || req.params.token === 'bessette' || req.params.token === 'card.html' || req.params.token === 'default')) {
      const isBesDemo = String(req.params.token || '').toLowerCase() === 'bessette';
      card = {
        id: isBesDemo ? 2 : 1,
        token: req.params.token,
        customer: isBesDemo ? 'Bessette' : 'Standard Customer',
        enabled: true,
        config: {
          title: 'International Rate Card',
          markup: { default: 10 },
          importMarkupPct: isBesDemo ? 25 : 15,
          importBookingEnabled: true,
          samedayEnabled: true,
          returnsEnabled: true,
          allowCustomerDdp: isBesDemo,
          allowCustomerPva: isBesDemo,
          defaultVatMode: isBesDemo ? 'pva' : 'receiver',
          deliveryAddress: isBesDemo ? {
            company: 'Bessette',
            line1: '237 Brompton Road',
            city: 'London',
            postcode: 'SW3 2EP',
            country: 'GB',
            vatNumber: 'GB471791369',
            eoriNumber: 'GB471791369000'
          } : {
            company: 'Moov Customer Warehouse',
            line1: 'Unit 4, Magna Way',
            city: 'Rotherham',
            postcode: 'S60 1FE',
            country: 'GB',
            vatNumber: 'GB123456789',
            eoriNumber: 'GB123456789000'
          }
        }
      };
    }
    if (!card || card.enabled === false) return res.status(404).json({ error: 'This rate card is not available.' });
    if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    res.set('Cache-Control', 'no-store');
    const payload = pricing.buildCardPayload(await db.getConfig(), card);
    payload.viewer = {
      isStaffPreview: Boolean(req.user),
      isCustomerAuthenticated: Boolean(req.customerSession),
      requiresLogin: cardRequiresCustomerLogin(card),
      username: (req.customerSession && req.customerSession.username) || '',
    };
    const conf = (card && typeof card.config === 'string')
      ? (() => { try { return JSON.parse(card.config); } catch (_) { return {}; } })()
      : ((card && card.config) || {});
    const pc = conf.postcode || (conf.deliveryAddress && conf.deliveryAddress.postcode);
    if (pc) {
      try {
        const carriers = [...new Set((payload.services || []).map((s) => s.carrier))];
        const pk = await fetchPickups(pc, carriers.length ? carriers : undefined);
        if (pk) { payload.dropoffs = pk.dropoffs; payload.origin = pk.origin; payload.postcode = pc; }
      } catch (e) { console.error('[pickups]', e.message); }
    }
    res.json(payload);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUBLIC: Live parcel shop / drop-off points lookup (DPD Pickup Shops & UPS Access Points)
app.get('/api/pickups', async (req, res) => {
  try {
    const pc = String(req.query.postcode || '').trim() || 'S9 3AJ';
    const carrier = req.query.carrier ? [req.query.carrier] : undefined;
    const pk = await fetchPickups(pc, carrier);
    res.json(pk || { dropoffs: [], origin: null, postcode: pc });
  } catch (e) {
    res.status(500).json({ error: e.message, dropoffs: [] });
  }
});
app.post('/api/pickups', async (req, res) => {
  try {
    const { postcode, carriers } = req.body || {};
    const pc = String(postcode || '').trim() || 'S9 3AJ';
    const pk = await fetchPickups(pc, carriers);
    res.json(pk || { dropoffs: [], origin: null, postcode: pc });
  } catch (e) {
    res.status(500).json({ error: e.message, dropoffs: [] });
  }
});
// PUBLIC: the per-card sender address book (suppliers this customer imports from).
// Authorized by possession of the card token — the same token that shows the card.
app.put('/api/card/:token/addressbook', async (req, res) => {
  try {
    if (!db.hasDb) return res.status(400).json({ error: 'No database configured' });
    const card = await db.getCardByToken(req.params.token);
    if (!card || card.enabled === false) return res.status(404).json({ error: 'Rate card not available.' });
    if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    const clean = (s) => String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').slice(0, 120).trim();
    let list = Array.isArray(req.body && req.body.addressBook) ? req.body.addressBook : [];
    list = list.slice(0, 200).map((a) => ({
      company: clean(a.company), name: clean(a.name), country: clean(a.country).toUpperCase().slice(0, 2),
      line1: clean(a.line1), line2: clean(a.line2), city: clean(a.city), postcode: clean(a.postcode),
      phone: clean(a.phone), email: clean(a.email),
    })).filter((a) => a.company || a.line1 || a.postcode);
    const config = Object.assign({}, parseCardConf(card), { addressBook: list });
    await db.updateCard(card.id, { config });
    res.json({ ok: true, addressBook: list });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/card/:token/saved-products', async (req, res) => {
  try {
    if (!db.hasDb) return res.json({ ok: true, savedProducts: Array.isArray(req.body && req.body.savedProducts) ? req.body.savedProducts : [] });
    const card = await db.getCardByToken(req.params.token);
    if (!card || card.enabled === false) return res.status(404).json({ error: 'Rate card not available.' });
    if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    const clean = (s, max = 105) => String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').slice(0, max).trim();
    let list = Array.isArray(req.body && req.body.savedProducts) ? req.body.savedProducts : [];
    list = list.slice(0, 200).map((p) => ({
      description: clean(p.description, 105),
      hsCode: clean(String(p.hsCode || '').replace(/[^0-9.]/g, ''), 14),
      originCountry: clean(p.originCountry || 'GB', 2).toUpperCase() || 'GB',
      unitValue: Math.max(0, Number(p.unitValue) || 0),
      weight: Math.max(0.05, Number(p.weight) || 0.5),
      sku: clean(p.sku, 35),
    })).filter((p) => p.description && p.hsCode);
    const config = Object.assign({}, parseCardConf(card), { savedProducts: list });
    await db.updateCard(card.id, { config });
    res.json({ ok: true, savedProducts: list });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function resolveCardMarkup(card, serviceCode, originCountry, st) {
  const cfg = card ? ((typeof card.config === 'string') ? JSON.parse(card.config || '{}') : (card.config || {})) : {};
  const imp = cfg.importMarkupPct != null ? cfg.importMarkupPct : (cfg.importMarkup != null ? cfg.importMarkup : (cfg.returnMarkupPct != null ? cfg.returnMarkupPct : (cfg.returnMarkup != null ? cfg.returnMarkup : 70)));
  const n = Number(imp);
  return (isFinite(n) && n > 0) ? n : 70;
}

// PUBLIC: Live quote for customer returns (UPS International Returns with Returns Plus & DPD/Yodel domestic)
app.post('/api/card/:token/returns/quote', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (!db.hasDb) return res.status(400).json({ error: 'No database configured' });
    const card = await db.getCardByToken(req.params.token);
    if (!card || card.enabled === false) return res.status(404).json({ error: 'Rate card not available.' });
    if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);

    const cfg = card.config || {};
    const { shipFrom, sender, receiver, parcels, packages, returnServiceType, goodsValue, value, currency, hsLines, lineItems, reasonForExport, orderRef } = req.body || {};
    
    const origin = sender || shipFrom || {};
    if (!origin.country) origin.country = 'GB';
    const originCountry = (countries.nameToIso(origin.country) || (/^[A-Za-z]{2}$/.test(origin.country) ? String(origin.country).toUpperCase() : 'GB'));
    
    const da = cfg.deliveryAddress || cfg.receiver || {};
    const shipTo = {
      name: (receiver && (receiver.name || receiver.contactName)) || da.name || cfg.contactName || cfg.name || 'Returns Department',
      company: (receiver && receiver.company) || da.company || cfg.customer || card.customer || 'Warehouse',
      line1: (receiver && receiver.line1) || da.line1 || cfg.line1 || cfg.address || '',
      line2: (receiver && receiver.line2) || da.line2 || cfg.line2 || '',
      city: (receiver && receiver.city) || da.city || cfg.city || '',
      postcode: (receiver && receiver.postcode) || da.postcode || cfg.postcode || '',
      county: (receiver && receiver.county) || da.county || cfg.county || '',
      country: (receiver && receiver.country) || da.country || cfg.country || 'GB',
      phone: (receiver && receiver.phone) || da.phone || cfg.phone || '',
      email: (receiver && receiver.email) || da.email || cfg.email || '',
      vatNumber: (receiver && receiver.vatNumber) || da.vatNumber || cfg.vatNumber || cfg.vat || '',
      eoriNumber: (receiver && receiver.eoriNumber) || da.eoriNumber || cfg.eoriNumber || cfg.eori || '',
    };

    const pkgs = (Array.isArray(packages) && packages.length) ? packages : ((Array.isArray(parcels) && parcels.length) ? parcels : [{ weight: 1.5, l: 30, w: 20, h: 15, qty: 1 }]);
    const totalVal = Number(goodsValue != null ? goodsValue : (value != null ? value : 50));

    // Determine if International UPS Return vs Domestic Return
    const isInternational = originCountry !== 'GB' || (req.body && req.body.courier === 'UPS');

    let upsServices = [];
    let upsError = null;
    if (isInternational || originCountry !== 'GB' || req.body.includeUps) {
      try {
        const r = await ups.quoteRates({
          mode: 'intl_return',
          sender: { ...origin, country: originCountry },
          receiver: shipTo,
          packages: pkgs,
          value: totalVal,
          currency: currency || 'GBP',
          returnServiceType: returnServiceType || 'driver_brings_label',
        });

        if (r && r.enabled && Array.isArray(r.services) && r.services.length) {
          const globalCfg = await db.getConfig();
          const st = globalCfg.settings || {};

          // Return service accessorial fees:
          // - Driver Brings Label (UPS Returns Plus 1-Attempt): flat £5.65
          // - 3-Attempt Returns Plus: flat £7.95
          // - Customer Printed / Electronic Return Label: flat £1.75
          let returnsFee = 0;
          let returnsFeeName = '';
          if (returnServiceType === 'driver_brings_label' || returnServiceType === '1_attempt') {
            returnsFee = 5.65;
            returnsFeeName = 'UPS Returns Plus (Driver Brings Label)';
          } else if (returnServiceType === '3_attempts') {
            returnsFee = 7.95;
            returnsFeeName = 'UPS Returns Plus (3-Attempt)';
          } else if (returnServiceType === 'print_label' || returnServiceType === 'customer_prints' || returnServiceType === 'electronic_label' || returnServiceType === 'erl') {
            returnsFee = 1.75;
            returnsFeeName = 'UPS Return Label Surcharge';
          }

          const hsFree = Number.isFinite(Number(st.hsFreeLines)) ? Number(st.hsFreeLines) : 5;
          const hsPerLine = Number.isFinite(Number(st.hsLineCharge)) ? Number(st.hsLineCharge) : 2.95;
          const linesReq = Array.isArray(lineItems) ? lineItems.length : Math.max(0, Math.floor(Number(hsLines) || 1));
          const hsExtra = Math.max(0, linesReq - hsFree);
          const hsCharge = Math.round(hsExtra * hsPerLine * 100) / 100;

          upsServices = r.services
            .filter((s) => ALLOWED_UPS_CODES.has(String(s.code)))
            .map((s) => {
              const bd = s.breakdown || {};
              const markup = resolveCardMarkup(card, s.code, originCountry, st);
              const factor = 1 + markup / 100;
              const rawBase = Number((bd.base != null && bd.base > 0) ? bd.base : (s.cost || 0));
              const baseMarkedUp = Math.round(rawBase * factor * 100) / 100;
              const liveAcc = (bd.accessorials || []).map((a) => ({
                code: a.code,
                name: a.name,
                amt: Math.round((a.amt || 0) * 100) / 100,
                remote: !!a.remote,
              })).filter((a) => a.amt > 0);

              if (returnsFee > 0) {
                liveAcc.push({
                  code: 'RETURN_FEE',
                  name: returnsFeeName,
                  amt: returnsFee,
                });
              }

              if (hsCharge > 0) {
                liveAcc.push({
                  key: 'hs',
                  name: 'HS Customs Entry (' + hsExtra + ' extra line' + (hsExtra === 1 ? '' : 's') + ')',
                  amt: hsCharge,
                });
              }

              const surchargesTotal = liveAcc.reduce((t, x) => t + x.amt, 0);
              const isStandard = ['11', '011', '03'].includes(String(s.code));
              // Published fuel with 25% discount (0.75 multiplier): 25.50% Standard, 39.94% Express
              const fuelRate = isStandard ? (0.34 * 0.75) : (0.5325 * 0.75);

              const fuelAmount = Math.round((baseMarkedUp + surchargesTotal) * fuelRate * 100) / 100;
              const finalPrice = Math.round((baseMarkedUp + surchargesTotal + fuelAmount) * 100) / 100;

              return {
                code: s.code,
                name: s.name,
                carrier: 'UPS',
                days: s.days || 2,
                currency: s.currency || 'GBP',
                price: finalPrice,
                base: baseMarkedUp,
                fuel: fuelAmount,
                fuelRatePct: (fuelRate * 100).toFixed(2),
                surcharges: surchargesTotal,
                returnsPlusFee: returnsFee,
                returnsFee: returnsFee,
                returnsFeeName: returnsFeeName,
                accessorials: liveAcc,
                returnServiceType: returnServiceType || 'driver_brings_label',
              };
            });
        } else if (r && !r.enabled) {
          upsError = r.error || 'UPS returned no available services for this route';
        }
      } catch (upsErr) {
        upsError = upsErr.message;
        console.warn('[returns/quote UPS error]', upsErr.message);
      }
    }

    // If domestic UK origin, also check billing quotes (DPD only)
    let domesticServices = [];
    let dpdRes = null;
    if (originCountry === 'GB' && origin.postcode) {
      try {
        const quoteRes = await billing.fetchBillingQuote({
          clientName: 'Moov Parcel',
          customerDcId: cfg.billingCustomerDcId || process.env.BILLING_CUSTOMER_DC_ID,
          customerKey: cfg.billingCustomerKey || process.env.BILLING_CUSTOMER_KEY,
          authCompany: cfg.voilaAuthCompany || process.env.VOILA_AUTH_COMPANY,
          shipFrom: origin,
          shipTo,
          parcels: pkgs,
        });
        domesticServices = (quoteRes.services || []).filter(s => (s.carrier || s.courier || '').toUpperCase() !== 'YODEL');
        dpdRes = quoteRes.dpd;
      } catch (domErr) {
        console.warn('[returns/quote domestic billing error]', domErr.message);
      }
    }

    const allServices = [...upsServices, ...domesticServices];

    res.json({
      ok: true,
      services: allServices,
      ups: upsServices,
      upsError,
      dpd: dpdRes,
      destination: shipTo,
      isInternational,
      originCountry,
    });
  } catch (err) {
    console.error('[returns/quote error]', err.message);
    res.status(500).json({ error: err.message || 'Failed to fetch return quote' });
  }
});

// PUBLIC: Book an International or Domestic Return Label
app.post('/api/card/:token/returns/book', async (req, res) => {
  try {
    const token = req.params.token;
    if (!db.hasDb) return res.status(400).json({ error: 'No database configured' });
    const card = await db.getCardByToken(token);
    if (!card || card.enabled === false) return res.status(404).json({ error: 'Rate card not available.' });
    if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);

    const cfg = card.config || {};
    const {
      courier, serviceCode, serviceName, sellPrice,
      sender, receiver, parcels, packages, returnServiceType,
      lineItems, reasonForExport, orderRef, declarationStatement, goodsValue,
      rawQrImage, rawLabelImage
    } = req.body || {};

    const da = cfg.deliveryAddress || cfg.receiver || {};
    const shipTo = {
      name: (receiver && (receiver.name || receiver.contactName)) || da.name || cfg.contactName || cfg.name || 'Returns Department',
      company: (receiver && receiver.company) || da.company || card.customer || cfg.customer || 'Warehouse',
      line1: (receiver && receiver.line1) || da.line1 || cfg.line1 || cfg.address || '',
      line2: (receiver && receiver.line2) || da.line2 || cfg.line2 || '',
      city: (receiver && receiver.city) || da.city || cfg.city || '',
      postcode: (receiver && receiver.postcode) || da.postcode || cfg.postcode || '',
      county: (receiver && receiver.county) || da.county || cfg.county || '',
      country: (receiver && receiver.country) || da.country || cfg.country || 'GB',
      phone: (receiver && receiver.phone) || da.phone || cfg.phone || '',
      email: (receiver && receiver.email) || da.email || cfg.email || '',
      vatNumber: (receiver && receiver.vatNumber) || da.vatNumber || cfg.vatNumber || cfg.vat || '',
      eoriNumber: (receiver && receiver.eoriNumber) || da.eoriNumber || cfg.eoriNumber || cfg.eori || '',
    };

    const origin = sender || {};
    const originCountry = (countries.nameToIso(origin.country) || (/^[A-Za-z]{2}$/.test(origin.country) ? String(origin.country).toUpperCase() : 'GB'));
    const isInternationalReturn = originCountry !== 'GB';
    const pkgs = (Array.isArray(packages) && packages.length) ? packages : ((Array.isArray(parcels) && parcels.length) ? parcels : [{ weight: 1.5, l: 30, w: 20, h: 15, qty: 1 }]);
    const isUpsCourier = String(courier || '').toUpperCase() === 'UPS' || isInternationalReturn;

    if (isUpsCourier) {
      // Validate customer EORI for international return customs clearance
      const customerEori = String(req.body.ukEori || (receiver && (receiver.eoriNumber || receiver.eori)) || da.eoriNumber || da.eori || cfg.eoriNumber || cfg.eori || '').trim();
      if (isInternationalReturn && !customerEori) {
        return res.status(400).json({
          ok: false,
          error: 'EORI number is required for international customs clearance. Please enter a valid customer EORI number on the rate card.',
        });
      }

      // 1. Book via UPS Shipping API with ReturnService & Paperless Commercial Invoice
      const retType = returnServiceType || 'driver_brings_label';
      const actualSvcCode = serviceCode || '65';

      const shipResult = await ups.bookShipment({
        sender: { ...origin, country: originCountry },
        receiver: shipTo,
        packages: pkgs,
        serviceCode: actualSvcCode,
        isReturn: true,
        returnServiceType: retType,
        reasonForExport: reasonForExport || 'RETURN',
        lineItems: Array.isArray(lineItems) ? lineItems : [],
        originalOrderRef: orderRef || '',
        declarationStatement: declarationStatement || 'Returned merchandise being returned to the United Kingdom for refund/repair. Relief from customs import duty claimed (RGR CPC 61 23).',
        termsOfSale: req.body.termsOfSale || req.body.incoterms || 'DDP',
        incoterms: req.body.incoterms || req.body.termsOfSale || 'DDP',
        ukEori: customerEori,
        ukVat: req.body.ukVat || (receiver && receiver.vatNumber) || da.vatNumber || cfg.vatNumber || cfg.vat || '',
        senderTaxId: req.body.senderTaxId || '',
      });

      if (!shipResult.ok) {
        return res.status(400).json({
          ok: false,
          error: shipResult.error || 'UPS failed to book international return shipment.',
          raw: shipResult.raw,
          request: shipResult.request,
        });
      }

      const trackingNumber = shipResult.trackingNumber;
      const driverDispatched = retType === 'driver_brings_label' || retType === '1_attempt' || retType === '3_attempts';
      const totalWeight = pkgs.reduce((sum, p) => sum + (Math.max(1, parseInt(p.qty, 10) || 1) * (Number(p.weight) || 1.5)), 0);

      const compiledPackages = (shipResult.packages || []).map((sp, idx) => {
        const orig = pkgs[idx] || pkgs[0] || {};
        return {
          trackingNumber: sp.trackingNumber,
          labelGraphic: sp.labelGraphic,
          htmlImage: sp.htmlImage,
          weight: orig.weight || 1.5,
          l: orig.l || 30,
          w: orig.w || 20,
          h: orig.h || 15,
          packaging: 'custom',
        };
      });

      const labelBase64 = (shipResult.packages && shipResult.packages[0] && shipResult.packages[0].labelGraphic) || null;

      const shipmentRecord = {
        shipment_id: shipResult.shipmentId || ('ret_' + Date.now().toString(36)),
        tracking_number: trackingNumber,
        status: 'booked',
        mode: 'return',
        carrier: 'UPS',
        service_code: actualSvcCode,
        service_name: serviceName || ups.svcName(actualSvcCode) + ' Return',
        card_id: card.id,
        customer: card.customer,
        token: card.token,
        sender: origin,
        receiver: shipTo,
        packages: compiledPackages.length ? compiledPackages : pkgs,
        total_weight_kg: Math.round(totalWeight * 10) / 10,
        goods_value: Number(goodsValue) || 0,
        cost_price: shipResult.totalCost || 0,
        sell_price: Number(sellPrice) || null,
        original_cost_price: shipResult.totalCost || 0,
        original_sell_price: Number(sellPrice) || null,
        prn: null,
        label_base64: labelBase64,
        documents_attached: {
          commercialInvoice: true,
          reasonForExport: reasonForExport || 'RETURN',
          orderRef: orderRef || '',
          driverBringsLabel: driverDispatched,
          returnServiceType: retType,
          items: Array.isArray(lineItems) ? lineItems : [],
          lineItems: Array.isArray(lineItems) ? lineItems : [],
        },
        items: Array.isArray(lineItems) ? lineItems : [],
        response: {
          courier: 'UPS',
          serviceCode: actualSvcCode,
          serviceName: serviceName || ups.svcName(actualSvcCode) + ' Return',
          trackingNumber,
          returnServiceType: retType,
          driverDispatched,
          shipmentId: shipResult.shipmentId,
          created_at: new Date().toISOString(),
        },
        created_by: card.created_by || null,
      };

      const saved = await db.createShipmentRecord(shipmentRecord);
      
      // Auto-generate static invoice document directly from exact booking record
      try {
        const invHtml = invoiceGenerator.generateCommercialInvoiceHtml({
          trackingNumber,
          invoiceNumber: 'INV-' + trackingNumber.slice(-8),
          orderRef: orderRef || ('RET-' + trackingNumber.slice(-8)),
          goodsValue: Number(goodsValue) || 0,
          weight: Math.round(totalWeight * 10) / 10,
          currency: 'GBP',
          reasonForExport: reasonForExport || 'RETURN OF GOODS (CUSTOMER RETURN - CPC 61 23 F01)',
          termsOfSale: 'DDP',
          sender: origin,
          receiver: shipTo,
          items: Array.isArray(lineItems) && lineItems.length ? lineItems : [],
        });
      } catch (invErr) {
        console.error('[invoice generation notice]:', invErr.message);
      }
      sse.broadcast('shipment_booked', saved || shipmentRecord, { token });

      return res.json({
        ok: true,
        shipment: saved || shipmentRecord,
        trackingNumber,
        shipmentId: shipResult.shipmentId,
        labelBase64,
        packages: compiledPackages,
        driverDispatched,
        returnServiceType: retType,
      });
    }

    // 2. Domestic UK DPD Return Fallback
    const cName = 'DPD';
    const actualCode = serviceCode || 'DPD-12DROPQR';
    const actualName = serviceName || 'DPD Drop Off Next Day (QR & Label)';

    const trackingNumber = returnLabel.generateReturnTrackingNumber(cName);
    const totalWeight = pkgs.reduce((sum, p) => sum + (Number(p.weight || p.weightKg) || 1.5), 0);

    const labelSvg = returnLabel.generateReturnLabelSvg({
      courier: cName,
      trackingNumber,
      serviceName: actualName,
      serviceCode: actualCode,
      sender: origin || {},
      receiver: shipTo,
      weightKg: totalWeight,
      piece: 1,
      totalPieces: pkgs.length,
      rawQrImage: rawQrImage || null,
      rawLabelImage: rawLabelImage || null,
    });

    const labelBase64 = 'data:image/svg+xml;utf8,' + encodeURIComponent(labelSvg);

    const shipmentRecord = {
      shipment_id: 'ret_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 6),
      tracking_number: trackingNumber,
      status: 'booked',
      mode: 'return',
      carrier: cName,
      service_code: actualCode,
      service_name: actualName,
      card_id: card.id,
      customer: card.customer,
      token: card.token,
      sender: origin || {},
      receiver: shipTo,
      packages: pkgs.map((p, idx) => ({
        trackingNumber: trackingNumber,
        labelGraphic: labelBase64,
        weight: p.weight || p.weightKg || 1.5,
        l: p.l || 30,
        w: p.w || 20,
        h: p.h || 15,
        packaging: 'custom',
      })),
      total_weight_kg: totalWeight,
      goods_value: 0,
      cost_price: Number(sellPrice) || 5.0,
      sell_price: Number(sellPrice) || 5.75,
      prn: null,
      label_base64: labelBase64,
      documents_attached: null,
      response: {
        courier: cName,
        serviceCode: actualCode,
        serviceName: actualName,
        trackingNumber,
        qrCodeUrl: `https://track.moovparcel.com/r/${trackingNumber}`,
        created_at: new Date().toISOString(),
      },
      created_by: card.created_by || null,
    };

    const saved = await db.createShipmentRecord(shipmentRecord);
    sse.broadcast('shipment_booked', saved || shipmentRecord, { token });

    res.json({
      ok: true,
      shipment: saved || shipmentRecord,
      trackingNumber,
      labelBase64,
      labelSvg,
    });
  } catch (err) {
    console.error('[returns/book error]', err.message);
    res.status(500).json({ error: err.message || 'Failed to book return shipment' });
  }
});

// ---- RETURNS PAYLOAD & LABEL GENERATOR (Buffalo, Xplore, Bessette) ----
app.get('/api/returns/config', (req, res) => {
  const customers = Object.values(returnsManager.CUSTOMERS).map(c => ({
    id: c.id,
    name: c.name,
    auth_company: c.auth_company,
    default_service: c.default_service,
    ship_to: c.ship_to
  }));
  const services = Object.values(returnsManager.SERVICES);
  res.json({
    customers,
    services,
    collection_date: returnsManager.getCollectionDate()
  });
});

app.post('/api/returns/parse-text', (req, res) => {
  const { text } = req.body || {};
  const parsed = returnsManager.parseAddressText(text || '');
  res.json({ ok: true, parsed });
});

app.post('/api/returns/payload', (req, res) => {
  try {
    const { customerId, serviceCode, shipFrom, collectionDate, requestId, reference, reference2, deliveryInstructions, parcelWeight, dimensions } = req.body || {};
    if (!customerId) return res.status(400).json({ error: 'Customer ID required' });
    if (!shipFrom) return res.status(400).json({ error: 'Ship from details required' });

    const payload = returnsManager.buildPayload({
      customerId,
      serviceCode,
      shipFrom,
      collectionDate,
      requestId,
      reference,
      reference2,
      deliveryInstructions,
      parcelWeight,
      dimensions
    });

    res.json({ ok: true, payload });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/returns/create-label', async (req, res) => {
  try {
    const { customerId, serviceCode, payload: providedPayload, shipFrom, collectionDate, requestId, reference, reference2, deliveryInstructions } = req.body || {};
    if (!customerId) return res.status(400).json({ error: 'Customer ID required' });

    let payload = providedPayload;
    if (!payload && shipFrom) {
      payload = returnsManager.buildPayload({
        customerId,
        serviceCode,
        shipFrom,
        collectionDate,
        requestId,
        reference,
        reference2,
        deliveryInstructions
      });
    }
    if (!payload) return res.status(400).json({ error: 'Payload or shipFrom details required' });

    const result = await returnsManager.callCreateLabel({ customerId, payload });
    const labelInfo = returnsManager.extractLabelInfo(result.data);

    let brandedHtml = null;
    try {
      brandedHtml = returnsManager.generateBrandedReturnHtml({
        customerId,
        courier: serviceCode || 'DPD',
        trackingNumber: labelInfo.trackingNumber,
        barcodeRef: labelInfo.barcodeRef,
        barcodeSvg: labelInfo.barcodeSvg,
        qrCodeBase64: labelInfo.qrCodeBase64,
        qrCodeUrl: labelInfo.qrCodeUrl,
        shipFrom: payload.shipment?.ship_from || shipFrom,
        shipTo: payload.shipment?.ship_to
      });
    } catch (e) {
      console.error('Error generating branded return HTML:', e.message);
    }

    let savedBooking = null;
    if (result.ok || labelInfo.trackingNumber) {
      try {
        savedBooking = await returnsManager.saveReturnBooking({
          customer_id: customerId,
          service_code: serviceCode || 'DPD',
          tracking_number: labelInfo.trackingNumber,
          barcode_ref: labelInfo.barcodeRef,
          reference: reference || payload.shipment?.reference || '',
          ship_from: payload.shipment?.ship_from || shipFrom,
          ship_to: payload.shipment?.ship_to,
          label_url: labelInfo.labelUrl,
          label_pdf: labelInfo.labelPdf,
          qr_code_url: labelInfo.qrCodeUrl,
          qr_code_base64: labelInfo.qrCodeBase64,
          branded_html: brandedHtml
        });
      } catch (err) {
        console.error('Error saving return booking to history:', err.message);
      }
    }

    res.status(result.status || (result.ok ? 200 : 400)).json({
      ok: result.ok,
      status: result.status,
      data: result.data,
      trackingNumber: labelInfo.trackingNumber,
      barcodeRef: labelInfo.barcodeRef,
      labelPdf: labelInfo.labelPdf,
      labelUrl: labelInfo.labelUrl,
      qrCodeBase64: labelInfo.qrCodeBase64,
      qrCodeUrl: labelInfo.qrCodeUrl,
      brandedHtml,
      booking: savedBooking,
      payload
    });
  } catch (err) {
    console.error('[returns/create-label error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET list of return bookings history
app.get('/api/returns/history', async (req, res) => {
  try {
    const { search, customerId, limit } = req.query;
    const bookings = await returnsManager.listReturnBookings({ search, customerId, limit });
    res.json({ ok: true, bookings });
  } catch (err) {
    console.error('[returns/history error]', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET single return booking by ID or Tracking
app.get('/api/returns/history/:id', async (req, res) => {
  try {
    const booking = await returnsManager.getReturnBookingById(req.params.id);
    if (!booking) return res.status(404).json({ ok: false, error: 'Return booking not found' });
    res.json({ ok: true, booking });
  } catch (err) {
    console.error('[returns/history/:id error]', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// DELETE return booking from history
app.delete('/api/returns/history/:id', async (req, res) => {
  try {
    const deleted = await returnsManager.deleteReturnBooking(req.params.id);
    res.json({ ok: true, deleted });
  } catch (err) {
    console.error('[returns/history/:id delete error]', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET direct download of carrier PDF (proxied with Content-Disposition: attachment so browser does not navigate away)
app.get('/api/returns/download-pdf', async (req, res) => {
  try {
    const { url, id, filename } = req.query;
    let targetUrl = url;
    let fname = filename || 'return_label.pdf';

    if (!targetUrl && id) {
      const b = returnsManager.getReturnBookingById(id);
      if (b) {
        targetUrl = b.label_url;
        fname = `return_label_${b.tracking_number || b.id}.pdf`;
      }
    }

    if (!targetUrl) return res.status(400).send('No PDF URL or booking ID provided');

    const pdfRes = await fetch(targetUrl);
    if (!pdfRes.ok) return res.status(502).send('Failed to fetch courier PDF document');

    const buffer = Buffer.from(await pdfRes.arrayBuffer());
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fname.replace(/[^a-zA-Z0-9_.-]/g, '_')}"`);
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (err) {
    console.error('[returns/download-pdf error]', err.message);
    res.status(500).send('Error downloading PDF: ' + err.message);
  }
});

// GET & POST download custom Moov-branded 4x6 label PDF (native vector PDF via PDFKit)
const handleDownloadBrandedPdf = async (req, res) => {
  try {
    const id = req.query.id || req.query.tracking || (req.body && (req.body.id || req.body.tracking || (req.body.booking && (req.body.booking.id || req.body.booking.tracking_number))));
    let booking = (req.body && req.body.booking) ? req.body.booking : null;

    if (!booking && id) {
      booking = await returnsManager.getReturnBookingById(id);
    }

    if (!booking && id) {
      booking = {
        tracking_number: id,
        customer_id: req.query.customerId || (req.body && req.body.customerId) || 'buffalo',
        service_code: req.query.serviceCode || (req.body && req.body.serviceCode) || 'DPD',
        barcode_ref: req.query.barcodeRef || (req.body && req.body.barcodeRef) || '',
        qr_code_base64: req.query.qrCodeBase64 || (req.body && req.body.qrCodeBase64) || null
      };
    }

    if (!booking) {
      return res.status(400).send('Booking ID or Tracking number required');
    }

    const pdfBuffer = await returnsManager.generateBrandedReturnPdf(booking);
    const fname = `moov_return_label_${booking.tracking_number || booking.id || 'pass'}.pdf`.replace(/[^a-zA-Z0-9_.-]/g, '_');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.end(pdfBuffer);
  } catch (err) {
    console.error('[returns/download-branded-pdf error]:', err.message);
    res.status(500).send('Error generating branded label PDF: ' + err.message);
  }
};

app.get('/api/returns/download-branded-pdf', handleDownloadBrandedPdf);
app.post('/api/returns/download-branded-pdf', handleDownloadBrandedPdf);

// ADMIN: test a postcode against the courier pickup API (diagnose + reveal response shape).
app.post('/api/pickups-test', auth.requireAdmin, async (req, res) => {
  try {
    const { postcode, carriers } = req.body || {};
    if (!postcode) return res.status(400).json({ error: 'Postcode required' });
    res.json(await fetchPickupsRaw(postcode, carriers));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// UPS OAuth callback. Landed Cost uses the Client Credentials flow (client id + secret, no
// redirect), so this endpoint is not hit by that path — it exists so the redirect URI registered
// on the UPS app is valid, and to support the Authorization Code flow if we ever enable it.
app.get('/api/ups/callback', (req, res) => {
  const { code, error, error_description } = req.query || {};
  res.type('html');
  if (error) {
    return res.status(400).send('<!doctype html><meta charset="utf-8"><title>UPS authorization failed</title>'
      + '<body style="font-family:system-ui;padding:40px;max-width:640px;margin:auto">'
      + '<h2 style="color:#B91C1C">UPS authorization failed</h2><p>' + String(error_description || error).replace(/[<>]/g, '') + '</p></body>');
  }
  res.send('<!doctype html><meta charset="utf-8"><title>UPS connected</title>'
    + '<body style="font-family:system-ui;padding:40px;max-width:640px;margin:auto">'
    + '<h2 style="color:#0E9C63">UPS authorization received</h2><p>'
    + (code ? 'An authorization code was returned — you can close this window.' : 'This is the UPS OAuth callback endpoint for InterPricing. Nothing to do here.')
    + '</p></body>');
});

// Allowed UPS Services across export, import and return quoting:
// - UPS Standard ('11')
// - UPS Worldwide Saver ('65')
// - UPS Worldwide Express ('07' / '7')
// - UPS Worldwide Expedited ('08' / '8')
const ALLOWED_UPS_CODES = new Set(['11', '65', '07', '7', '08', '8', '011', '065', '007', '008']);

// PUBLIC: live import/export quotes via UPS. Returns marked-up sell prices only (never cost).
app.post('/api/import-quote', async (req, res) => {
  try {
    const { mode, sender, receiver, packages, value, currency, token, hsLines } = req.body || {};
    const r = await ups.quoteRates({ mode, sender, receiver, packages, value, currency });
    if (!r || !r.enabled) return res.json({ enabled: false, error: (r && r.error) || 'UPS rate call returned no rates', status: r && r.status, services: [] });
    const cfg = await db.getConfig();
    // Markup precedence: this customer's card → global import setting → env → 0.
    let markup = null, card = null;
    if (token && db.hasDb) {
      card = await db.getCardByToken(token);
      if (!card || card.enabled === false) {
        return res.status(404).json({ enabled: false, error: 'Rate card not available.', services: [] });
      }
      if (!hasCardAccess(req, card)) {
        return replyCustomerLoginRequired(res, card);
      }
      const cm = card && card.config && card.config.importMarkupPct;
      if (cm != null && isFinite(Number(cm))) markup = Number(cm);
    }
    if (markup == null) {
      const p = Number((cfg.settings || {}).importMarkupPct);
      markup = isFinite(p) ? p : (Number(process.env.UPS_IMPORT_MARKUP) || 0);
    }
    // HS / tariff-line charge: first N lines free, then a flat fee per extra line (full price, not marked up).
    const st = cfg.settings || {};
    const hsFree = Number.isFinite(Number(st.hsFreeLines)) ? Number(st.hsFreeLines) : 5;
    const hsPerLine = Number.isFinite(Number(st.hsLineCharge)) ? Number(st.hsLineCharge) : 2.95;
    const linesReq = Math.max(0, Math.floor(Number(hsLines) || 0));
    const hsExtra = Math.max(0, linesReq - hsFree);
    const hsCharge = Math.round(hsExtra * hsPerLine * 100) / 100;

    // Custom surcharges from settings (Disbursement fee, US merchant processing fee, etc.)
    const configuredAcc = Array.isArray(st.accessorials) ? st.accessorials : [];
    const isUsLane = (c) => {
      const u = String(c || '').trim().toUpperCase();
      return u === 'US' || u === 'USA' || u === 'UNITED STATES';
    };
    const isUsShipment = isUsLane(sender && sender.country) || isUsLane(receiver && receiver.country);

    const gv = Number(req.body && (req.body.value || req.body.goodsValue) || 0);
    const customSurcharges = [];
    configuredAcc.filter((a) => (a.applyTo || '').toLowerCase() === 'ups').forEach((a) => {
      let charge = 0;
      if (a.basis === 'pctValue') {
        const minVal = Number(a.min) || 14.35;
        const disc = Number(a.disc) || 0;
        const cost = Math.round(minVal * (1 - disc / 100) * 100) / 100;
        const customerMin = a.sellMin != null && a.sellMin !== '' ? Number(a.sellMin) : (a.sell != null && a.sell !== '' ? Number(a.sell) : minVal);
        charge = customerMin;
      } else {
        const cost = Math.round((a.list || 0) * (1 - (a.disc || 0) / 100) * 100) / 100;
        charge = a.sell != null && a.sell !== '' ? Number(a.sell) : cost;
      }
      if (a.cond === 'always') {
        customSurcharges.push({ key: a.key, name: a.name || 'Disbursement fee', amt: charge });
      }
    });
    const customSurTotal = customSurcharges.reduce((sum, x) => sum + x.amt, 0);

    const services = (r.services || [])
      .filter((s) => ALLOWED_UPS_CODES.has(String(s.code)))
      .map((s) => {
      const bd = s.breakdown || {};
      const markup = resolveCardMarkup(card, s.code, sender && sender.country, st);
      const factor = 1 + markup / 100;
      const rawBase = Number((bd.base != null && bd.base > 0) ? bd.base : (s.cost || 0));
      const baseMarkedUp = Math.round(rawBase * factor * 100) / 100;
      const liveAcc = (bd.accessorials || []).map((a) => ({
        code: a.code,
        name: a.name,
        amt: Math.round((a.amt || 0) * 100) / 100,
        remote: !!a.remote,
      })).filter((a) => a.amt > 0);

      const hasRemoteInLive = liveAcc.some((a) => a.remote || ['190', '195', '197', '199', '400', '401', '376'].includes(String(a.code)));
      if (!hasRemoteInLive && receiver && receiver.postcode) {
        const totalWeight = (packages || []).reduce((sum, p) => sum + (Number(p.weight) || 0) * (parseInt(p.qty, 10) || 1), 0) || 1;
        const totalQty = (packages || []).reduce((sum, p) => sum + (parseInt(p.qty, 10) || 1), 0) || 1;
        const destCountry = (receiver && (receiver.country || receiver.countryCode)) || 'GB';
        const eas = surcharges.lookupSurcharge({ country: destCountry, postcode: receiver.postcode, city: receiver.city, weight: totalWeight, qty: totalQty });
        if (eas) liveAcc.push(eas);
      }

      const allSurcharges = [...liveAcc, ...customSurcharges];
      if (hsCharge > 0) {
        allSurcharges.push({ key: 'hs', name: 'HS customs entry (' + hsExtra + ' extra line' + (hsExtra === 1 ? '' : 's') + ')', amt: hsCharge });
      }
      const surchargesTotal = allSurcharges.reduce((t, x) => t + x.amt, 0);
      const isStandard = ['11', '011', '03'].includes(String(s.code));
      // Published fuel: 34% Standard, 53.25% Express with 25% discount
      const fuelRate = isStandard ? (0.34 * 0.75) : (0.5325 * 0.75);

      const fuelAmount = Math.round((baseMarkedUp + surchargesTotal) * fuelRate * 100) / 100;
      const finalPrice = Math.round((baseMarkedUp + surchargesTotal + fuelAmount) * 100) / 100;

      return {
        code: s.code,
        name: s.name,
        days: s.days,
        currency: s.currency,
        price: finalPrice,
        base: baseMarkedUp,
        fuel: fuelAmount,
        fuelRatePct: (fuelRate * 100).toFixed(2),
        surcharges: allSurcharges,
        customSurcharges,
      };
    });
    res.json({ enabled: true, services, hs: { lines: linesReq, free: hsFree, extra: hsExtra, perLine: hsPerLine, charge: hsCharge } });

    // Log the quote (non-blocking; never affects the customer response).
    try {
      const pkgs = Array.isArray(packages) ? packages : [];
      const qtyOf = (p) => Math.max(1, Math.floor(Number(p.qty) || 1));
      const parcels = pkgs.reduce((n, p) => n + qtyOf(p), 0);
      const weight = pkgs.reduce((w, p) => w + qtyOf(p) * (Number(p.weight) || 0), 0);
      const cheapest = services.length ? Math.min.apply(null, services.map((s) => s.price)) : null;
      const logServices = (r.services || []).map((s, i) => ({ code: s.code, name: s.name, days: s.days, cost: s.cost, price: services[i] ? services[i].price : null }));
      // Keep the raw UPS request/response for diagnostics unless debug capture is switched off.
      const debug = ((cfg.settings || {}).debugRaw === false) ? null
        : { status: r.status, markupPct: markup, hs: { lines: linesReq, extra: hsExtra, charge: hsCharge }, request: r.request, raw: (r.raw || '').slice(0, 24000) };
      db.createQuoteLog({
        card_id: card ? card.id : null, token: token || null, customer: card ? card.customer : null, mode: mode || 'import',
        sender_country: (sender && sender.country) || null, sender_company: (sender && sender.company) || null,
        receiver_country: (receiver && receiver.country) || null, receiver_postcode: (receiver && receiver.postcode) || null,
        parcels, weight_kg: Math.round(weight * 10) / 10, goods_value: Number(value) || 0, currency: currency || 'GBP',
        cheapest, services: logServices, debug,
      }).catch((e) => console.error('[quotelog]', e.message));
    } catch (e) { console.error('[quotelog]', e.message); }
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Generate / download official Commercial Invoice (Customs Proforma Invoice)
app.get(['/api/invoice/:tracking', '/api/shipments/:tracking/invoice'], async (req, res) => {
  try {
    const rawTrkParam = String(req.params.tracking || '').trim();
    const trk = rawTrkParam.replace(/\s+/g, '');
    if (!trk) return res.status(400).send('<h1>Tracking number required</h1>');

    let shipment = null;
    let card = null;

    const parseJson = (val, def) => {
      if (!val) return def;
      if (typeof val === 'object') return val;
      try { return JSON.parse(val); } catch (_) { return def; }
    };

    if (db.hasDb) {
      try {
        shipment = await db.getShipmentByTracking(trk) || await db.getShipmentById(trk);
        if (shipment) {
          if (shipment.card_id) {
            card = await db.getCardById(shipment.card_id);
          } else if (shipment.token) {
            card = await db.getCardByToken(shipment.token);
          }
        }
      } catch (err) {
        console.error('[invoice route query error]:', err.message);
      }
    }

    if (db.hasDb && !shipment) {
      return res.status(404).send('<h1>Commercial Invoice Not Found</h1><p>No booked consignment matches this tracking reference.</p>');
    }

    if (card && !hasCardAccess(req, card)) {
      return res.status(401).send('<h1>Sign-In Required</h1><p>Please sign in to your Moov Parcel portal to view customs documents for this consignment.</p>');
    }

    const cardConf = parseCardConf(card);
    const cardDa = cardConf.deliveryAddress || cardConf.receiver || {};

    const recObj = (shipment && shipment.receiver) ? parseJson(shipment.receiver, {}) : {};
    const sendObj = (shipment && shipment.sender) ? parseJson(shipment.sender, {}) : {};
    const docs = (shipment && shipment.documents_attached) ? parseJson(shipment.documents_attached, {}) : {};
    const shipResp = (shipment && shipment.response) ? parseJson(shipment.response, {}) : {};
    const shipBilling = (shipResp && shipResp.billing) ? shipResp.billing : {};
    const isImportShipment = Boolean(shipment && shipment.mode === 'import');
    const usePva = Boolean(docs.usePva || shipBilling.usePva || shipBilling.dutyPaymentType === 'pva' || req.query.pva === '1');

    const senderCountry = sendObj.country || sendObj.countryCode || 'Origin Country';
    const senderCountryIso = (sendObj.countryCode || (senderCountry.length === 2 ? senderCountry : countries.nameToIso(senderCountry)) || 'GB').toUpperCase();

    const sender = {
      name: sendObj.name || sendObj.contactName || (sendObj.company ? '' : 'Sender'),
      company: sendObj.company || '',
      line1: sendObj.line1 || sendObj.address || sendObj.addressLine1 || sendObj.street || '',
      line2: sendObj.line2 || sendObj.addressLine2 || '',
      city: sendObj.city || sendObj.town || '',
      state: sendObj.state || sendObj.stateProvinceCode || sendObj.county || '',
      postcode: sendObj.postcode || sendObj.postalCode || sendObj.zip || '',
      country: senderCountry,
      countryCode: senderCountryIso,
      phone: sendObj.phone || sendObj.telephone || '',
      email: sendObj.email || '',
    };

    const receiverCountry = recObj.country || cardDa.country || cardConf.country || 'United Kingdom';
    const receiverCountryIso = (recObj.countryCode || cardDa.countryCode || (receiverCountry.length === 2 ? receiverCountry : countries.nameToIso(receiverCountry)) || 'GB').toUpperCase();

    const receiver = {
      name: recObj.name || recObj.contactName || cardDa.name || cardDa.contactName || cardConf.contactName || (isImportShipment ? 'Imports Department' : 'Returns Department'),
      company: docs.importerLegalName || shipBilling.importerLegalName || recObj.company || cardDa.company || card?.customer || cardConf.customer || shipment?.customer || 'UK Importer',
      line1: recObj.line1 || recObj.address || cardDa.line1 || cardDa.address || cardConf.line1 || cardConf.address || '',
      line2: recObj.line2 || cardDa.line2 || cardConf.line2 || '',
      city: recObj.city || cardDa.city || cardConf.city || '',
      state: recObj.state || recObj.county || cardDa.state || cardDa.county || cardConf.state || '',
      postcode: recObj.postcode || recObj.postalCode || cardDa.postcode || cardConf.postcode || '',
      country: receiverCountry,
      countryCode: receiverCountryIso,
      phone: recObj.phone || cardDa.phone || cardConf.phone || '',
      email: recObj.email || cardDa.email || cardConf.email || '',
      eoriNumber: docs.ukEori || shipBilling.ukEori || recObj.eoriNumber || recObj.eori || cardDa.eoriNumber || cardDa.eori || cardConf.eoriNumber || cardConf.eori || '',
      vatNumber: docs.ukVat || shipBilling.ukVat || recObj.vatNumber || recObj.vat || cardDa.vatNumber || cardDa.vat || cardConf.vatNumber || cardConf.vat || '',
    };

    const rawDate = shipment?.created_at || docs.bookingDate || docs.exportDate || docs.invoiceDate || shipment?.pickup_date;
    const exportDateUk = invoiceGenerator.formatUkDate ? invoiceGenerator.formatUkDate(rawDate || new Date()) : (rawDate ? String(rawDate).slice(0, 10) : new Date().toISOString().slice(0, 10));

    let rawItems = [];
    if (shipment && Array.isArray(shipment.items) && shipment.items.length) {
      rawItems = shipment.items;
    } else if (docs && Array.isArray(docs.items) && docs.items.length) {
      rawItems = docs.items;
    } else if (docs && Array.isArray(docs.lineItems) && docs.lineItems.length) {
      rawItems = docs.lineItems;
    }

    const goodsVal = shipment ? Number(shipment.goods_value || docs.declaredValue || 0) : 50.00;
    const weightVal = shipment ? Number(shipment.total_weight_kg || 1.5) : 1.5;

    if (!rawItems.length) {
      rawItems = [
        {
          description: shipment?.description || docs.description || (isImportShipment ? 'Commercial Consignment' : 'Returned Retail Merchandise'),
          qty: 1,
          unitValue: goodsVal || 50.00,
          hsCode: docs.hsCode || '',
          sku: isImportShipment ? 'ITEM-1' : 'RET-1',
          origin: senderCountryIso,
          weight: weightVal || 1.5,
        }
      ];
    }

    const displayTrk = (shipment && shipment.tracking_number) ? shipment.tracking_number : trk;
    const freightVal = req.query.freight != null
      ? Number(req.query.freight)
      : Number(shipment?.sell_price || (isImportShipment ? 0.00 : 25.00));

    const effectiveTerms = String(
      req.query.incoterms || docs.incoterms || shipBilling.incoterms || (usePva ? 'DAP' : 'DDP')
    ).toUpperCase();
    const effectiveCurrency = String(docs.currency || 'GBP').trim().toUpperCase().slice(0, 3) || 'GBP';

    const html = invoiceGenerator.generateCommercialInvoiceHtml({
      mode: isImportShipment ? 'import' : (shipment?.mode || 'return'),
      usePva,
      trackingNumber: displayTrk,
      invoiceNumber: docs.invoiceNumber || ('INV-' + displayTrk.slice(-8)),
      orderRef: docs.orderRef || docs.invoiceNumber || ((isImportShipment ? 'IMP-' : 'RET-') + displayTrk.slice(-8)),
      invoiceDate: exportDateUk,
      exportDate: exportDateUk,
      goodsValue: req.query.value != null ? Number(req.query.value) : goodsVal,
      freight: freightVal,
      weight: weightVal,
      currency: effectiveCurrency,
      reasonForExport: docs.reasonForExport || (isImportShipment ? 'COMMERCIAL IMPORT SALE' : 'RETURN OF GOODS (CUSTOMER RETURN - CPC 61 23 F01)'),
      termsOfSale: effectiveTerms,
      sender,
      receiver,
      items: rawItems,
    });

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
  } catch (err) {
    console.error('[invoice generation error]:', err.message);
    res.status(500).send('<h1>Error generating invoice</h1><p>' + err.message + '</p>');
  }
});

// PUBLIC: live outbound (export) UPS pricing for a customer's rate card. Token-authorized;
// returns the customer's SELL price (their per-service markup applied) plus a markup-scaled
// charge breakdown — never raw cost. Falls back to enabled:false so the card uses static rates.
const MOOV_ORIGIN = { country: 'GB', postcode: 'S9 3AJ', city: 'Sheffield', line1: 'Units 3-5 Kettlebridge Road', line2: 'Parkway Link', name: 'MOOV Logistics Solutions Limited' };
const CODE2KEY = {
  '01': 'u1', '1': 'u1',
  '02': 'u2', '2': 'u2',
  '03': 'ug', '3': 'ug',
  '07': 'ue', '7': 'ue', // Worldwide Express
  '08': 'ud', '8': 'ud', // Worldwide Expedited
  '11': 'us', '011': 'us', // Standard
  '12': 'u3', // 3 Day Select
  '54': 'up', // Worldwide Express Plus
  '65': 'ux', '065': 'ux', // Worldwide Saver
  '96': 'uf', // Worldwide Express Freight
};

function normalizeExportPackages(body, defaultDims = false) {
  const rawList = Array.isArray(body && body.packages) && body.packages.length
    ? body.packages
    : (Array.isArray(body && body.parcels) && body.parcels.length
        ? body.parcels
        : [{
            qty: 1,
            weight: Number(body && body.weight) || (defaultDims ? 5 : 0),
            l: Number(body && body.l) || (defaultDims ? 30 : 0),
            w: Number(body && body.w) || (defaultDims ? 20 : 0),
            h: Number(body && body.h) || (defaultDims ? 15 : 0),
          }]);

  let maxExceeded = false;
  let totalQty = 0;
  let totalChargeableWeight = 0;
  const packages = rawList.map((pk) => {
    const qty = Math.max(1, Math.floor(Number(pk && pk.qty) || 1));
    const weight = Math.max(0, Number(pk && pk.weight) || 0);
    const l = Math.max(0, Number(pk && pk.l) || 0);
    const w = Math.max(0, Number(pk && pk.w) || 0);
    const h = Math.max(0, Number(pk && pk.h) || 0);
    const sides = [l, w, h].filter((x) => x > 0).sort((a, b) => b - a);
    const longest = sides[0] || 0, second = sides[1] || 0, third = sides[2] || 0;
    const girth = (l > 0 && w > 0 && h > 0) ? (longest + 2 * second + 2 * third) : 0;
    if (weight > 70 || longest > 274 || girth > 400) {
      maxExceeded = true;
    }
    const vol = (l > 0 && w > 0 && h > 0) ? (l * w * h) / 5000 : 0;
    const chg = Math.max(weight, vol);
    totalQty += qty;
    totalChargeableWeight += qty * (chg || 1);
    return { qty, weight: weight || 1, l, w, h };
  });

  return {
    packages,
    maxExceeded,
    totalQty: Math.max(1, totalQty),
    totalChargeableWeight: Math.max(1, Math.round(totalChargeableWeight * 100) / 100),
  };
}

app.post('/api/card-rate', async (req, res) => {
  try {
    const { token, country, postcode, residential, value } = req.body || {};
    if (!country) return res.json({ enabled: false, services: [] });
    let card = null;
    if (token && db.hasDb) {
      try {
        card = await db.getCardByToken(token);
      } catch (e) {
        console.error('[card-rate] getCardByToken error:', e.message);
      }
    }
    if (card && card.enabled === false) return res.json({ enabled: false, services: [] });
    if (card && !hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    const iso = nameToIso(country);
    if (!iso) return res.json({ enabled: false, services: [] }); // unknown country name → card uses static

    const pkgInfo = normalizeExportPackages(req.body, false);
    if (pkgInfo.maxExceeded) {
      return res.json({ enabled: true, services: [], maxExceeded: true });
    }

    const cfg = await db.getConfig();
    const st = cfg.settings || {};
    const euCountries = (st.regions && st.regions.eu) || [];
    const isEu = euCountries.includes(country) || euCountries.includes(iso);
    const conf = (card && typeof card.config === 'string')
      ? (() => { try { return JSON.parse(card.config); } catch (_) { return {}; } })()
      : ((card && card.config) || {});
    const mkObj = conf.markup || {};
    const markupOf = (key, code) => {
      if (typeof mkObj === 'number') return mkObj;
      const regKey = isEu ? key + '_eu' : key + '_row';
      if (mkObj[regKey] != null && isFinite(Number(mkObj[regKey]))) return Number(mkObj[regKey]);
      if (['07', '08', '54', '65', 'ue', 'ud', 'up', 'ux'].includes(key) || ['07', '08', '54', '65'].includes(code)) {
        const uxReg = isEu ? 'ux_eu' : 'ux_row';
        if (mkObj[uxReg] != null && isFinite(Number(mkObj[uxReg]))) return Number(mkObj[uxReg]);
        if (mkObj['ux'] != null && isFinite(Number(mkObj['ux']))) return Number(mkObj['ux']);
      }
      if (key === 'us' || ['11', '011', '03'].includes(code)) {
        const usReg = isEu ? 'us_eu' : 'us_row';
        if (mkObj[usReg] != null && isFinite(Number(mkObj[usReg]))) return Number(mkObj[usReg]);
        if (mkObj['us'] != null && isFinite(Number(mkObj['us']))) return Number(mkObj['us']);
      }
      if (mkObj[key] != null && isFinite(Number(mkObj[key]))) return Number(mkObj[key]);
      if (mkObj.default != null && isFinite(Number(mkObj.default))) return Number(mkObj.default);
      return Number(st.importMarkupPct) || 0;
    };

    const goodsVal = Number(value) || 100;
    const r = await ups.quoteRates({
      mode: 'export', sender: MOOV_ORIGIN,
      receiver: { country: iso, postcode: postcode || '', residential: !!residential },
      packages: pkgInfo.packages, value: goodsVal, currency: 'GBP',
    });
    if (!r || !r.enabled) return res.json({ enabled: false, services: [] });

    const services = [];
    (r.services || []).filter((s) => ALLOWED_UPS_CODES.has(String(s.code))).forEach((s) => {
      const key = CODE2KEY[s.code] || ('ups_' + s.code);
      const mk = markupOf(key, s.code);
      const factor = 1 + mk / 100;
      const bd = s.breakdown || {};
      const baseMarkedUp = Math.round(bd.base * factor * 100) / 100;
      const accessorials = (bd.accessorials || []).map((a) => ({
        code: a.code,
        name: a.name,
        amt: Math.round((a.amt || 0) * 100) / 100,
        remote: !!a.remote,
      })).filter((a) => a.amt > 0);

      const hasRemoteInLive = accessorials.some((a) => a.remote || ['190', '195', '197', '199', '400', '401', '376'].includes(String(a.code)));
      if (!hasRemoteInLive && postcode) {
        const eas = surcharges.lookupSurcharge({
          country: iso || country,
          postcode,
          city: req.body && req.body.city,
          weight: pkgInfo.totalChargeableWeight,
          qty: pkgInfo.totalQty,
        });
        if (eas) accessorials.push(eas);
      }

      // Check for Surge Emergency Fee (in effect 20 Sept 2026 – 6 Feb 2027)
      const hasSurgeInLive = accessorials.some((a) => a.surge || ['430', 'surge'].includes(String(a.code).toLowerCase()) || String(a.name).toLowerCase().includes('surge'));
      if (!hasSurgeInLive) {
        const isDomestic = (iso === 'GB');
        const surgeFee = surcharges.calculateSurgeEmergencyFee({
          country: iso || country,
          isDomestic,
          isResidential: !!residential,
          weight: pkgInfo.totalChargeableWeight,
          qty: pkgInfo.totalQty,
          serviceKey: key,
          date: new Date(),
        });
        if (surgeFee) accessorials.push(surgeFee);
      }

      const surTotal = accessorials.reduce((t, x) => t + x.amt, 0);
      const fuelRate = (bd.base > 0 && bd.fuel > 0) ? (bd.fuel / bd.base) : 0;
      const fuelAmount = Math.round((baseMarkedUp + surTotal) * fuelRate * 100) / 100;

      services.push({
        key, code: s.code, name: s.name, days: s.days,
        price: Math.round((baseMarkedUp + fuelAmount + surTotal) * 100) / 100,
        base: baseMarkedUp, fuel: fuelAmount, fuelRate, accessorials,
        remote: accessorials.some((a) => a.remote),
      });
    });
    res.json({ enabled: true, postcodeUsed: !!(postcode && String(postcode).trim()), residentialUsed: !!residential, parcelsCount: pkgInfo.totalQty, services, surgeInfo: surcharges.getDemandSurcharges() });
  } catch (e) { res.json({ enabled: false, error: e.message, services: [] }); }
});

// PUBLIC/ADMIN: live quote endpoint for the main calculator (returns UPS Standard & Express Saver).
app.post('/api/calc-rate', async (req, res) => {
  try {
    const { country, postcode, residential, markup, value } = req.body || {};
    if (!country) return res.status(400).json({ error: 'Country is required' });
    const iso = nameToIso(country);
    if (!iso) return res.status(400).json({ error: 'Could not map country name to ISO code' });

    const pkgInfo = normalizeExportPackages(req.body, false);
    if (pkgInfo.maxExceeded) {
      return res.json({ enabled: true, services: [], maxExceeded: true });
    }

    const cfg = await db.getConfig();
    const st = cfg.settings || {};
    const globalMarkup = Number(st.importMarkupPct) || 0;
    const euCountries = (st.regions && st.regions.eu) || [];
    const isEu = euCountries.includes(country) || euCountries.includes(iso);
    const mkObj = (markup && typeof markup === 'object') ? markup : (typeof markup === 'number' ? markup : {});
    const markupOf = (key, code) => {
      if (typeof mkObj === 'number') return mkObj;
      const regKey = isEu ? key + '_eu' : key + '_row';
      if (mkObj[regKey] != null && isFinite(Number(mkObj[regKey]))) return Number(mkObj[regKey]);
      if (['07', '08', '54', '65', 'ue', 'ud', 'up', 'ux'].includes(key) || ['07', '08', '54', '65'].includes(code)) {
        const uxReg = isEu ? 'ux_eu' : 'ux_row';
        if (mkObj[uxReg] != null && isFinite(Number(mkObj[uxReg]))) return Number(mkObj[uxReg]);
        if (mkObj['ux'] != null && isFinite(Number(mkObj['ux']))) return Number(mkObj['ux']);
      }
      if (key === 'us' || ['11', '011', '03'].includes(code)) {
        const usReg = isEu ? 'us_eu' : 'us_row';
        if (mkObj[usReg] != null && isFinite(Number(mkObj[usReg]))) return Number(mkObj[usReg]);
        if (mkObj['us'] != null && isFinite(Number(mkObj['us']))) return Number(mkObj['us']);
      }
      if (mkObj[key] != null && isFinite(Number(mkObj[key]))) return Number(mkObj[key]);
      if (mkObj.default != null && isFinite(Number(mkObj.default))) return Number(mkObj.default);
      return globalMarkup;
    };

    const goodsVal = Number(value) || 100;
    const r = await ups.quoteRates({
      mode: 'export', sender: MOOV_ORIGIN,
      receiver: { country: iso, postcode: postcode || '', residential: !!residential },
      packages: pkgInfo.packages, value: goodsVal, currency: 'GBP',
    });
    if (!r || !r.enabled) {
      return res.json({
        enabled: false,
        error: r ? r.error : 'UPS rate call returned no rates',
        status: r ? r.status : null,
        raw: r ? r.raw : null,
        request: r ? r.request : null,
        services: []
      });
    }

    const services = [];
    (r.services || []).filter((s) => ALLOWED_UPS_CODES.has(String(s.code))).forEach((s) => {
      const key = CODE2KEY[s.code] || ('ups_' + s.code);
      const mk = markupOf(key, s.code);
      const factor = 1 + mk / 100;
      const bd = s.breakdown || {};
      const costBase = Math.round((bd.base || 0) * 100) / 100;
      const costFuel = Math.round((bd.fuel || 0) * 100) / 100;
      const sellBase = Math.round(costBase * factor * 100) / 100;

      const accessorials = (bd.accessorials || []).map((a) => ({
        code: a.code,
        name: a.name,
        costAmt: Math.round((a.amt || 0) * 100) / 100,
        amt: Math.round((a.amt || 0) * 100) / 100,
        remote: !!a.remote,
      })).filter((a) => a.amt > 0);

      const hasRemoteInLive = accessorials.some((a) => a.remote || ['190', '195', '197', '199', '400', '401', '376'].includes(String(a.code)));
      if (!hasRemoteInLive && postcode) {
        const eas = surcharges.lookupSurcharge({
          country: iso || country,
          postcode,
          city: req.body && req.body.city,
          weight: pkgInfo.totalChargeableWeight,
          qty: pkgInfo.totalQty,
        });
        if (eas) {
          accessorials.push({
            code: eas.code,
            name: eas.name,
            costAmt: eas.amt,
            amt: eas.amt,
            remote: true,
          });
        }
      }

      // Check for Surge Emergency Fee (in effect 20 Sept 2026 – 6 Feb 2027)
      const hasSurgeInLive = accessorials.some((a) => a.surge || ['430', 'surge'].includes(String(a.code).toLowerCase()) || String(a.name).toLowerCase().includes('surge'));
      if (!hasSurgeInLive) {
        const isDomestic = (iso === 'GB');
        const surgeFee = surcharges.calculateSurgeEmergencyFee({
          country: iso || country,
          isDomestic,
          isResidential: !!residential,
          weight: pkgInfo.totalChargeableWeight,
          qty: pkgInfo.totalQty,
          serviceKey: key,
          date: new Date(),
        });
        if (surgeFee) {
          accessorials.push({
            code: surgeFee.code,
            name: surgeFee.name,
            costAmt: surgeFee.costAmt,
            amt: surgeFee.amt,
            remote: false,
            surge: true,
          });
        }
      }

      const surTotal = accessorials.reduce((t, x) => t + x.amt, 0);
      const fuelRate = (costBase > 0 && costFuel > 0) ? (costFuel / costBase) : 0;
      const fuelRatePct = Math.round(fuelRate * 1000) / 10;
      const costFuelCalc = Math.round((costBase + surTotal) * fuelRate * 100) / 100;
      const sellFuel = Math.round((sellBase + surTotal) * fuelRate * 100) / 100;

      services.push({
        key, code: s.code, name: s.name, days: s.days,
        costPrice: Math.round((costBase + costFuelCalc + surTotal) * 100) / 100,
        costBase,
        costFuel: costFuelCalc,
        costFuelRate: fuelRate,
        fuelRatePct,
        sellPrice: Math.round((sellBase + sellFuel + surTotal) * 100) / 100,
        sellBase,
        sellFuel,
        sellFuelRate: fuelRate,
        markupPct: mk,
        markupAmt: Math.round(((sellBase + sellFuel) - (costBase + costFuelCalc)) * 100) / 100,
        accessorials,
        remote: accessorials.some((a) => a.remote),
      });
    });
    res.json({
      enabled: true,
      postcodeUsed: !!(postcode && String(postcode).trim()),
      residentialUsed: !!residential,
      parcelsCount: pkgInfo.totalQty,
      status: r.status,
      raw: r.raw,
      request: r.request,
      surgeInfo: surcharges.getDemandSurcharges(),
      services
    });
  } catch (e) {
    res.json({ enabled: false, error: e.message, services: [] });
  }
});

// PUBLIC/ADMIN: Live UPS Call Inspector (returns exact request JSON, endpoint URL, headers, and raw response)
app.post('/api/ups-inspect-rate', async (req, res) => {
  try {
    const { country, postcode, residential, value } = req.body || {};
    const iso = nameToIso(country) || country || 'US';
    const pkgInfo = normalizeExportPackages(req.body, true);
    const goodsVal = Number(value) || 100;
    const out = await ups.quoteRatesRaw({
      mode: 'export',
      sender: MOOV_ORIGIN,
      receiver: { country: iso, postcode: postcode || '', residential: !!residential },
      packages: pkgInfo.packages,
      value: goodsVal,
      currency: 'GBP',
    });
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ADMIN/SALES: quote reporting — the log and the daily stats.
app.get('/api/quotes', auth.requireAuth, async (req, res) => {
  try { res.json({ quotes: await db.listQuoteLogs({ q: req.query.q, from: req.query.from, to: req.query.to, limit: req.query.limit }) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/quotes/stats', auth.requireAuth, async (req, res) => {
  try { res.json(await db.quoteStats()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// AUTHENTICATED: Create a collection / pickup with UPS
app.post('/api/collections', auth.requireAuth, async (req, res) => {
  try {
    const payload = req.body || {};
    const { addressLine1, addressLine, address, city, postalCode, postcode, phone, email } = payload;
    const addr = addressLine1 || addressLine || address;
    const pc = postalCode || postcode;
    if (!addr || !city || !pc) {
      return res.status(400).json({ ok: false, error: 'Address line, city, and postal code are required.' });
    }
    if (!phone) {
      return res.status(400).json({ ok: false, error: 'Phone number is required for collections.' });
    }

    const r = await ups.createPickup(payload);

    let saved = null;
    try {
      saved = await db.createCollectionRecord({
        prn: r.prn,
        status: r.ok ? 'booked' : 'failed',
        company_name: payload.companyName || payload.company || payload.contactName,
        contact_name: payload.contactName || payload.companyName,
        phone: payload.phone,
        email: payload.email,
        address_line: addr + (payload.addressLine2 ? ', ' + payload.addressLine2 : ''),
        city: payload.city,
        postal_code: pc,
        country_code: payload.country || 'GB',
        pickup_date: payload.pickupDate,
        ready_time: payload.readyTime,
        close_time: payload.closeTime,
        parcels: payload.parcels,
        total_weight_kg: payload.weight || payload.totalWeight,
        tracking_number: payload.trackingNumber,
        special_instruction: payload.specialInstruction || payload.instructions,
        service_code: payload.serviceCode || '011',
        response: r,
        created_by: req.user ? req.user.id : null,
      });
    } catch (e) { console.error('[collections db]', e.message); }

    if (!r.ok) {
      return res.status(400).json({ ok: false, error: r.error, status: r.status, raw: r.raw, request: r.request, savedId: saved ? saved.id : null });
    }

    res.json({
      ok: true,
      prn: r.prn,
      rateStatus: r.rateStatus,
      savedId: saved ? saved.id : null,
      createdAt: saved ? saved.created_at : new Date().toISOString(),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// AUTHENTICATED / CARD TOKEN: Cancel a collection request with UPS
app.post('/api/collections/cancel', async (req, res) => {
  try {
    const { prn, token } = req.body || {};
    if (!prn) return res.status(400).json({ ok: false, error: 'PRN is required to cancel a pickup.' });

    let card = null;
    if (token) {
      card = db.hasDb ? await db.getCardByToken(token) : null;
      if (!card || card.enabled === false) return res.status(404).json({ ok: false, error: 'Rate card not available' });
      if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    } else if (!req.user) {
      return res.status(401).json({ ok: false, error: 'Authentication required' });
    }

    const existingCol = db.hasDb ? await db.getCollectionByPrn(prn) : null;
    if (token && existingCol && existingCol.token && existingCol.token !== token) {
      return res.status(403).json({ ok: false, error: 'Unauthorized: collection does not belong to this card token.' });
    }

    const cancelRes = await ups.cancelPickup(prn);

    if (db.hasDb) {
      await db.updateCollectionByPrn(prn, { status: 'cancelled', response: cancelRes });
    }

    res.json({
      ok: true,
      prn,
      status: 'cancelled',
      message: cancelRes.ok ? 'Collection successfully cancelled with UPS.' : 'Collection marked cancelled in Moov system.',
      upsNotice: cancelRes.ok ? null : cancelRes.error,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// AUTHENTICATED / CARD TOKEN: Reschedule a collection with UPS (cancels old PRN, books new date/time)
app.post('/api/collections/reschedule', async (req, res) => {
  try {
    const { oldPrn, token, pickupDate, readyTime, closeTime, instructions } = req.body || {};
    if (!oldPrn) return res.status(400).json({ ok: false, error: 'Current PRN is required to reschedule.' });
    if (!pickupDate) return res.status(400).json({ ok: false, error: 'New pickup date is required.' });

    if (token) {
      const card = db.hasDb ? await db.getCardByToken(token) : null;
      if (!card || card.enabled === false) return res.status(404).json({ ok: false, error: 'Rate card not available' });
      if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    } else if (!req.user) {
      return res.status(401).json({ ok: false, error: 'Authentication required' });
    }

    const existing = db.hasDb ? await db.getCollectionByPrn(oldPrn) : null;
    if (token && existing && existing.token && existing.token !== token) {
      return res.status(403).json({ ok: false, error: 'Unauthorized: collection does not belong to this card token.' });
    }

    // 1. Send Cancellation to UPS
    const cancelRes = await ups.cancelPickup(oldPrn);

    // 2. Build payload for new pickup
    const newPayload = {
      companyName: existing ? existing.company_name : req.body.companyName,
      contactName: existing ? existing.contact_name : req.body.contactName,
      phone: existing ? existing.phone : req.body.phone,
      email: existing ? existing.email : req.body.email,
      addressLine: existing ? existing.address_line : req.body.addressLine,
      city: existing ? existing.city : req.body.city,
      postcode: existing ? existing.postal_code : req.body.postcode,
      country: existing ? existing.country_code : (req.body.country || 'GB'),
      pickupDate: pickupDate,
      readyTime: readyTime || (existing ? existing.ready_time : '10:00'),
      closeTime: closeTime || (existing ? existing.close_time : '17:00'),
      parcels: existing ? existing.parcels : (req.body.parcels || 1),
      weight: existing ? existing.total_weight_kg : (req.body.weight || 1),
      trackingNumber: existing ? existing.tracking_number : req.body.trackingNumber,
      specialInstruction: instructions || (existing ? existing.special_instruction : ''),
      serviceCode: existing ? existing.service_code : (req.body.serviceCode || '011'),
    };

    const newPickup = await ups.createPickup(newPayload);
    if (!newPickup.ok) {
      return res.status(400).json({
        ok: false,
        error: 'Failed to book rescheduled pickup with UPS: ' + newPickup.error,
        cancelStatus: cancelRes.ok ? 'cancelled' : 'cancel_failed'
      });
    }

    // 3. Update DB
    if (db.hasDb) {
      await db.updateCollectionByPrn(oldPrn, {
        prn: newPickup.prn,
        status: 'rescheduled',
        pickup_date: pickupDate,
        ready_time: newPayload.readyTime,
        close_time: newPayload.closeTime,
        special_instruction: newPayload.specialInstruction,
        response: { cancel: cancelRes, newPickup },
      });
    }

    res.json({
      ok: true,
      oldPrn,
      newPrn: newPickup.prn,
      pickupDate,
      readyTime: newPayload.readyTime,
      closeTime: newPayload.closeTime,
      rateStatus: newPickup.rateStatus,
      message: 'Collection successfully rescheduled with UPS.',
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// PUBLIC / AUTH: Create / Book a pickup collection for an existing booked shipment
app.post('/api/collections/create-for-shipment', async (req, res) => {
  try {
    const { token, shipmentId, trackingNumber, pickupDate, readyTime, closeTime, instructions } = req.body || {};
    let card = null;
    if (token) {
      card = db.hasDb ? await db.getCardByToken(token) : null;
      if (!card) return res.status(404).json({ ok: false, error: 'Invalid card token' });
      if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    } else if (!req.user) {
      return res.status(401).json({ ok: false, error: 'Authorization required.' });
    }

    const sId = shipmentId || trackingNumber;
    if (!sId) return res.status(400).json({ ok: false, error: 'Shipment ID or tracking number required.' });

    let existing = null;
    if (db.hasDb) {
      existing = await db.getShipmentByTracking(sId) || await db.getShipmentById(sId);
    }
    if (!existing) {
      return res.status(404).json({ ok: false, error: 'Shipment record not found.' });
    }

    const sender = (typeof existing.sender === 'object' && existing.sender) ? existing.sender : {};
    const pkgs = Array.isArray(existing.packages) ? existing.packages : [];
    const totalWt = Number(existing.total_weight_kg) || pkgs.reduce((sum, p) => sum + (Number(p.weight) || 0) * (parseInt(p.qty, 10) || 1), 0) || 1;
    const totalPieces = pkgs.reduce((sum, p) => sum + (parseInt(p.qty, 10) || 1), 0) || 1;

    const pickupRes = await ups.createPickup({
      companyName: sender.company || sender.name || 'Sender',
      contactName: sender.name || sender.company || 'Sender',
      phone: sender.phone || '',
      email: sender.email || '',
      addressLine: sender.line1 || '1 Main Street',
      addressLine2: sender.line2 || '',
      city: sender.city || '',
      postcode: sender.postcode || '',
      country: sender.country || 'GB',
      destinationCountry: (existing.receiver && existing.receiver.country) || 'GB',
      pickupDate: pickupDate,
      readyTime: readyTime || '10:00',
      closeTime: closeTime || '17:00',
      parcels: totalPieces,
      weight: Math.round(totalWt * 10) / 10,
      trackingNumber: existing.tracking_number || trackingNumber,
      specialInstruction: instructions || '',
      serviceCode: existing.service_code || '065',
    });

    if (!pickupRes.ok) {
      return res.status(400).json({
        ok: false,
        error: 'UPS Collection Error: ' + pickupRes.error,
        raw: pickupRes.raw,
      });
    }

    if (db.hasDb) {
      await db.updateShipmentPrn(sId, pickupRes.prn);
      await db.createCollectionRecord({
        prn: pickupRes.prn,
        status: 'booked',
        carrier: 'UPS',
        service_code: existing.service_code || '065',
        card_id: existing.card_id || (card ? card.id : null),
        customer: existing.customer || (card ? card.customer : null),
        token: token || null,
        company_name: sender.company || sender.name || 'Sender',
        contact_name: sender.name || sender.company || 'Sender',
        phone: sender.phone || '',
        email: sender.email || '',
        address_line: sender.line1 || '',
        city: sender.city || '',
        postal_code: sender.postcode || '',
        country_code: sender.country,
        pickup_date: pickupDate,
        ready_time: readyTime || '10:00',
        close_time: closeTime || '17:00',
        parcels: totalPieces,
        total_weight_kg: Math.round(totalWt * 10) / 10,
        tracking_number: existing.tracking_number || trackingNumber,
        special_instruction: instructions || '',
        response: pickupRes.json,
      });
    }

    res.json({
      ok: true,
      prn: pickupRes.prn,
      pickupDate,
      readyTime: readyTime || '10:00',
      closeTime: closeTime || '17:00',
      message: 'Collection successfully booked with UPS. PRN: ' + pickupRes.prn,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Helper: Redact large Base64 blobs (label graphics / PDF files) while preserving 100% of JSON customs & billing fields
function redactLargeBlobs(val) {
  if (val == null) return val;
  if (typeof val === 'string') {
    if (val.length > 400 && /^[A-Za-z0-9+/=\s]+$/.test(val.replace(/^data:[^;]+;base64,/, ''))) {
      return `[BASE64_DATA_${val.length}_CHARS]`;
    }
    return val;
  }
  if (Array.isArray(val)) return val.map(redactLargeBlobs);
  if (typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val)) {
      if (['GraphicImage', 'HTMLImage', 'labelGraphic', 'htmlImage', 'label_base64', 'DocumentContent', 'UserCreatedFormFile', 'invoiceBase64', 'packingSlipBase64', 'base64', 'base64Content'].includes(k) && typeof val[k] === 'string' && val[k].length > 80) {
        out[k] = `[BASE64_${k}_${val[k].length}_CHARS]`;
      } else {
        out[k] = redactLargeBlobs(val[k]);
      }
    }
    return out;
  }
  return val;
}

function summarizeUpsBookingAudit(upsReq, upsResp, extra = {}) {
  const ship = (upsReq && upsReq.ShipmentRequest && upsReq.ShipmentRequest.Shipment) || {};
  const charges = (ship.PaymentInformation && ship.PaymentInformation.ShipmentCharge) || [];
  const chargeArr = Array.isArray(charges) ? charges : [charges].filter(Boolean);
  const dutyCharge = chargeArr.find(c => c && c.Type === '02') || null;
  const moovAcct = String(process.env.UPS_ACCOUNT_NUMBER || '').toUpperCase();
  const dutiesBilledToMoov = Boolean(
    dutyCharge && (
      (dutyCharge.BillShipper && (!moovAcct || String(dutyCharge.BillShipper.AccountNumber || '').toUpperCase() === moovAcct)) ||
      (dutyCharge.BillThirdParty && moovAcct && String(dutyCharge.BillThirdParty.AccountNumber || '').toUpperCase() === moovAcct)
    )
  );
  const intlForms = (ship.ShipmentServiceOptions && ship.ShipmentServiceOptions.InternationalForms) || {};
  const sResults = (upsResp && upsResp.ShipmentResponse && upsResp.ShipmentResponse.ShipmentResults) || {};
  return {
    timestamp: new Date().toISOString(),
    ...extra,
    dutiesBilledToMoov,
    dutyChargeNodeSent: dutyCharge || 'OMITTED (Defaults to Receiver / Consignee under DAP)',
    transportationChargeNodeSent: chargeArr.find(c => c && c.Type === '01') || null,
    incotermsSent: intlForms.TermsOfSale || null,
    pvaVendorCollectId0359Sent: (ship.ShipFrom && ship.ShipFrom.VendorInfo) || null,
    shipToImporter: ship.ShipTo ? {
      Name: ship.ShipTo.Name,
      TaxIdentificationNumber: ship.ShipTo.TaxIdentificationNumber,
      PostalCode: ship.ShipTo.Address && ship.ShipTo.Address.PostalCode,
      CountryCode: ship.ShipTo.Address && ship.ShipTo.Address.CountryCode,
    } : null,
    soldToImporter: (intlForms.Contacts && intlForms.Contacts.SoldTo) ? {
      Name: intlForms.Contacts.SoldTo.Name,
      TaxIdentificationNumber: intlForms.Contacts.SoldTo.TaxIdentificationNumber,
    } : null,
    electronicEdiFormTypeSent: intlForms.FormType || null,
    paperlessUserCreatedFormSent: intlForms.UserCreatedForm || null,
    invoiceCommentsSent: intlForms.Comments || null,
    declarationStatementSent: intlForms.DeclarationStatement || null,
    upsAlertsReturned: sResults.Alert || null,
    upsBillingChargesReturned: sResults.ShipmentCharges || null,
    upsEdiFormReturned: redactLargeBlobs(sResults.Form || null),
  };
}

const recentImportBookingAudits = [];
function pushImportBookingAudit(entry) {
  recentImportBookingAudits.unshift(entry);
  if (recentImportBookingAudits.length > 30) recentImportBookingAudits.length = 30;
  console.log('[IMPORT-BOOKING-AUDIT]', JSON.stringify(entry.summary || entry));
}

// PUBLIC / CARD-AUTHENTICATED: Book Import Shipment with UPS & Electronic Documents + Schedule Collection
app.post('/api/book-import', async (req, res) => {
  try {
    const {
      token, sender, receiver, packages, serviceCode, goodsValue, currency,
      invoiceBase64, invoiceFormat, packingSlipBase64, packingSlipFormat,
      invoiceFiles, packingSlipFiles,
      bookPickup, pickupDate, readyTime, closeTime, instructions,
      incoterms, dutyPaymentType, dutyAccountNumber, dutyPostalCode, dutyCountryCode,
      thirdPartyAccountNumber, thirdPartyPostalCode, thirdPartyCountryCode,
      usePva, importerLegalName, hsCode, sellPrice
    } = req.body || {};

    let card = null;
    let cardConf = {};
    if (token) {
      card = db.hasDb ? await db.getCardByToken(token) : null;
      if (!card || card.enabled === false) return res.status(404).json({ ok: false, error: 'Invalid or inactive card token' });
      if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
      cardConf = parseCardConf(card);
      if (cardConf.importBookingEnabled === false) {
        return res.status(403).json({ ok: false, error: 'Online booking is disabled for this rate card (quotations only).' });
      }
    } else if (!req.user) {
      return res.status(401).json({ ok: false, error: 'A valid customer card token or user login is required to book shipments.' });
    }

    if (!sender || !sender.country || !sender.city || !sender.line1) {
      return res.status(400).json({ ok: false, error: 'Origin sender collection address (line1, city, country) is required.' });
    }
    if (!receiver || !receiver.country || !receiver.city || !receiver.line1) {
      return res.status(400).json({ ok: false, error: 'Destination delivery address (line1, city, country) is required.' });
    }

    const cardDa = cardConf.deliveryAddress || cardConf.receiver || {};
    const customerEori = String(
      req.body.ukEori || req.body.customerEori || req.body.importerEori ||
      (receiver && (receiver.eoriNumber || receiver.eori)) ||
      cardDa.eoriNumber || cardDa.eori || cardConf.eoriNumber || cardConf.eori || ''
    ).replace(/\s+/g, '').toUpperCase();
    let customerVat = String(
      req.body.ukVat || req.body.customerVat || req.body.importerVat ||
      (receiver && (receiver.vatNumber || receiver.vat)) ||
      cardDa.vatNumber || cardDa.vat || cardConf.vatNumber || cardConf.vat || ''
    ).replace(/\s+/g, '').toUpperCase();
    if (/^\d{9}$/.test(customerVat)) {
      customerVat = 'GB' + customerVat;
    }

    const isPvaMode = Boolean(usePva || dutyPaymentType === 'pva' || dutyPaymentType === 'receiver_pva');
    const effectiveCompanyName = String(importerLegalName || (receiver && receiver.company) || cardDa.company || (card && card.customer) || '').trim();
    const destCountry = String((receiver && receiver.country) || 'GB').toUpperCase();
    const originCountry = String((sender && sender.country) || 'GB').toUpperCase();
    if (destCountry === 'GB' && originCountry !== 'GB') {
      if (!customerEori) {
        return res.status(400).json({ ok: false, error: 'Customer UK EORI number (e.g. GB123456789000) is mandatory for customs clearance into the United Kingdom.' });
      }
      if (isPvaMode) {
        if (!/^(GB|XI)\d{12,15}$/.test(customerEori)) {
          return res.status(400).json({ ok: false, error: 'For Postponed VAT Accounting (PVA), please enter a valid UK EORI number starting with GB (or XI) followed by 12 digits (e.g. GB123456789000).' });
        }
        if (!customerVat || !/^(GB|XI)\d{9}(\d{3})?$/.test(customerVat)) {
          return res.status(400).json({ ok: false, error: 'For Postponed VAT Accounting (PVA), please enter the customer\'s valid UK VAT number (e.g. GB123456789) so UPS clears Import VAT to her PVA account.' });
        }
        if (!effectiveCompanyName) {
          return res.status(400).json({ ok: false, error: 'For Postponed VAT Accounting (PVA), please enter the customer\'s exact VAT-registered Legal Company Name.' });
        }
      }
    }

    const isBessetteCard = /\bbessette\b/i.test(String((card && card.customer) || ''));
    const cardAllowDdp = cardConf.allowCustomerDdp != null ? Boolean(cardConf.allowCustomerDdp) : isBessetteCard;
    const cardAllowPva = cardConf.allowCustomerPva != null ? Boolean(cardConf.allowCustomerPva) : isBessetteCard;
    const fallbackIncoterms = (!req.user && card && !cardAllowDdp) ? 'EXW' : 'DDP';
    const fallbackDutyType = (!req.user && card && !cardAllowDdp) ? 'receiver' : 'shipper';

    const effectiveIncoterms = isPvaMode ? 'DAP' : String(incoterms || fallbackIncoterms).toUpperCase();
    const effectiveDutyPaymentType = isPvaMode
      ? 'pva'
      : (dutyPaymentType || (thirdPartyAccountNumber ? 'thirdParty' : fallbackDutyType));

    // Enforce per-card credit approvals for DDP (duties/VAT billed via Moov account) & PVA when booked by customer
    if (card && !req.user) {
      if (isPvaMode && !cardAllowPva) {
        return res.status(403).json({
          ok: false,
          error: 'Postponed VAT Accounting (PVA) is not approved on this account. Please select Receiver Pays Duties & VAT Directly (or contact your Moov Account Manager).',
        });
      }
      if (effectiveDutyPaymentType === 'shipper' && !cardAllowDdp) {
        return res.status(403).json({
          ok: false,
          error: 'DDP duty billing via Moov is not enabled on this account. Please select Receiver Pays Duties & VAT Directly (or PVA if approved), or contact your Moov Account Manager for credit approval.',
        });
      }
    }

    const enrichedReceiver = {
      ...receiver,
      ...(effectiveCompanyName ? { company: effectiveCompanyName } : {}),
      ...(customerEori ? { eoriNumber: customerEori } : {}),
      ...(customerVat ? { vatNumber: customerVat } : {}),
    };

    const pkgs = (Array.isArray(packages) && packages.length) ? packages : [{ weight: 1, qty: 1 }];

    const gVal = Number(goodsValue);
    if (!gVal || isNaN(gVal) || gVal <= 0) {
      return res.status(400).json({ ok: false, error: 'Declared goods value is required for customs clearance and Commercial Invoice declaration (not for courier insurance).' });
    }

    const cleanDesc = String(req.body.description || '').trim();
    const cleanInvNum = req.body.invoiceNumber ? String(req.body.invoiceNumber).trim() : null;
    const cleanHsCode = req.body.hsCode ? String(req.body.hsCode).trim() : null;
    const normInvFiles = Array.isArray(invoiceFiles) && invoiceFiles.length
      ? invoiceFiles.filter(f => f && (f.base64 || f.base64Content))
      : (invoiceBase64 ? [{ name: 'Commercial_Invoice', format: invoiceFormat || 'PDF', base64: invoiceBase64 }] : []);
    const normPsFiles = Array.isArray(packingSlipFiles) && packingSlipFiles.length
      ? packingSlipFiles.filter(f => f && (f.base64 || f.base64Content))
      : (packingSlipBase64 ? [{ name: 'Packing_Slip', format: packingSlipFormat || 'PDF', base64: packingSlipBase64 }] : []);
    if (normInvFiles.length + normPsFiles.length > 13) {
      return res.status(400).json({ ok: false, error: 'UPS Paperless Trade allows up to 13 total documents (Commercial Invoices + Packing Slips) per shipment.' });
    }

    const senderIsoForCustoms = (countries.nameToIso && sender && sender.country && countries.nameToIso(sender.country))
      || (sender && sender.country && String(sender.country).trim().length === 2 ? String(sender.country).trim().toUpperCase() : 'GB');
    const incomingLineItems = Array.isArray(req.body.lineItems) && req.body.lineItems.length
      ? req.body.lineItems
      : (Array.isArray(req.body.items) && req.body.items.length ? req.body.items : []);

    let validatedLineItems = [];
    if (incomingLineItems.length > 0) {
      const check = invoiceGenerator.validateCustomsLineItems(incomingLineItems, { defaultOrigin: senderIsoForCustoms });
      if (!check.ok) {
        return res.status(400).json({ ok: false, error: check.error });
      }
      validatedLineItems = check.items;
    } else if (normInvFiles.length === 0) {
      // No PDF uploaded AND no line items array: check if single description + real 6-10 digit HS code were supplied
      const singleCheck = invoiceGenerator.validateCustomsLineItems([{
        description: cleanDesc,
        hsCode: cleanHsCode,
        originCountry: senderIsoForCustoms,
        qty: 1,
        unitValue: gVal,
        weight: pkgs.reduce((s, pk) => s + ((Number(pk.weight) || 1) * Math.max(1, parseInt(pk.qty, 10) || 1)), 0),
      }], { defaultOrigin: senderIsoForCustoms });
      if (!singleCheck.ok) {
        return res.status(400).json({
          ok: false,
          error: 'UPS & Customs (HMRC CDS / EU ICS2) require item-level customs data (specific goods description, 6–10 digit HS code, quantity, and unit value) or an uploaded Commercial Invoice PDF. ' + singleCheck.error,
        });
      }
      validatedLineItems = singleCheck.items;
    }

    const effectiveGoodsVal = validatedLineItems.length > 0
      ? (Math.round(validatedLineItems.reduce((s, it) => s + (Number(it.lineTotal) || (Number(it.qty || 1) * Number(it.unitValue || 0))), 0) * 100) / 100 || gVal)
      : gVal;
    const summaryDesc = validatedLineItems.length > 0
      ? validatedLineItems.map(it => it.description).join(', ').slice(0, 50)
      : (cleanDesc || 'International Consignment');

    const cleanCurrency = String(currency || 'GBP').trim().toUpperCase().slice(0, 3) || 'GBP';
    // 1. Book the shipment with UPS (Step 1)
    const shipResult = await ups.bookShipment({
      mode: 'import',
      isReturn: false,
      usePva: isPvaMode,
      importerLegalName: effectiveCompanyName,
      reasonForExport: req.body.reasonForExport || 'SALE',
      description: summaryDesc,
      invoiceNumber: cleanInvNum,
      hsCode: validatedLineItems[0] ? validatedLineItems[0].hsCode : cleanHsCode,
      lineItems: validatedLineItems,
      sender,
      receiver: enrichedReceiver,
      packages: pkgs,
      serviceCode: serviceCode || '65',
      goodsValue: effectiveGoodsVal,
      currency: cleanCurrency,
      incoterms: effectiveIncoterms,
      dutyPaymentType: effectiveDutyPaymentType,
      dutyAccountNumber: dutyAccountNumber || thirdPartyAccountNumber,
      dutyPostalCode: dutyPostalCode || thirdPartyPostalCode,
      dutyCountryCode: dutyCountryCode || thirdPartyCountryCode || 'GB',
      thirdPartyAccountNumber: thirdPartyAccountNumber || dutyAccountNumber,
      thirdPartyPostalCode: thirdPartyPostalCode || dutyPostalCode,
      thirdPartyCountryCode: thirdPartyCountryCode || dutyCountryCode || 'GB',
      ukEori: customerEori,
      ukVat: customerVat,
      token,
      invoiceFiles: normInvFiles,
      packingSlipFiles: normPsFiles,
      invoiceBase64: normInvFiles[0] ? normInvFiles[0].base64 : invoiceBase64,
      invoiceFormat: normInvFiles[0] ? normInvFiles[0].format : invoiceFormat,
      packingSlipBase64: normPsFiles[0] ? normPsFiles[0].base64 : packingSlipBase64,
      packingSlipFormat: normPsFiles[0] ? normPsFiles[0].format : packingSlipFormat,
    });

    const redactedUpsRequest = redactLargeBlobs(shipResult.request);
    const redactedUpsResponse = redactLargeBlobs(shipResult.json || shipResult.raw);
    const auditSummary = summarizeUpsBookingAudit(redactedUpsRequest, shipResult.json, {
      ok: !!shipResult.ok,
      trackingNumber: shipResult.trackingNumber || null,
      customer: card ? card.customer : effectiveCompanyName,
      usePva: isPvaMode,
      ukEori: customerEori,
      ukVat: customerVat,
      paperlessUploads: shipResult.paperlessUploads || [],
      splitConsignments: shipResult.splitConsignments || null,
      attemptHistory: shipResult.attemptHistory || null,
      error: shipResult.ok ? null : shipResult.error,
    });
    pushImportBookingAudit({
      id: 'aud_' + Date.now().toString(36),
      token: token || null,
      trackingNumber: shipResult.trackingNumber || null,
      summary: auditSummary,
      upsRequest: redactedUpsRequest,
      upsResponse: redactedUpsResponse,
    });

    const isStaff = Boolean(req.user && (req.user.role === 'admin' || req.user.role === 'sales'));
    if (!shipResult.ok) {
      return res.status(400).json({
        ok: false,
        error: shipResult.error || 'UPS failed to book shipment consignment.',
        ...(isStaff ? { auditSummary, raw: shipResult.raw, request: redactedUpsRequest } : {}),
      });
    }

    const trackingNumber = shipResult.trackingNumber;
    let prn = null;
    let pickupResult = null;

    // 2. Automatically schedule collection (Step 2: made sequentially with tracking number)
    if (bookPickup !== false && trackingNumber) {
      // Brief pause to ensure UPS registers tracking number in its transaction ledger
      await new Promise(r => setTimeout(r, 600));
      try {
        const totalWt = pkgs.reduce((sum, p) => sum + (Math.max(1, parseInt(p.qty, 10) || 1) * (Number(p.weight) || 1)), 0);
        const totalPieces = pkgs.reduce((sum, p) => sum + Math.max(1, parseInt(p.qty, 10) || 1), 0);

        pickupResult = await ups.createPickup({
          companyName: sender.company || sender.name || 'Sender',
          contactName: sender.name || sender.company || 'Sender',
          phone: sender.phone || '',
          email: sender.email || '',
          addressLine: sender.line1 || '1 Main Street',
          addressLine2: sender.line2 || '',
          city: sender.city || '',
          postcode: sender.postcode || '',
          country: sender.country,
          destinationCountry: receiver.country || 'GB',
          pickupDate: pickupDate,
          readyTime: readyTime || '10:00',
          closeTime: closeTime || '17:00',
          parcels: totalPieces,
          weight: Math.round(totalWt * 10) / 10,
          trackingNumber: trackingNumber,
          specialInstruction: instructions || '',
          serviceCode: serviceCode || '065',
        });
        if (pickupResult && pickupResult.ok) {
          prn = pickupResult.prn;
          if (db.hasDb) {
            try {
              await db.createCollectionRecord({
                prn: pickupResult.prn,
                status: 'booked',
                carrier: 'UPS',
                service_code: serviceCode || '065',
                card_id: card ? card.id : null,
                customer: card ? card.customer : (req.user ? req.user.email : null),
                token: token || null,
                company_name: sender.company || sender.name || 'Sender',
                contact_name: sender.name || sender.company || 'Sender',
                phone: sender.phone || '',
                email: sender.email || '',
                address_line: sender.line1 || '',
                city: sender.city || '',
                postal_code: sender.postcode || '',
                country_code: sender.country,
                pickup_date: pickupDate,
                ready_time: readyTime || '10:00',
                close_time: closeTime || '17:00',
                parcels: totalPieces,
                total_weight_kg: Math.round(totalWt * 10) / 10,
                tracking_number: trackingNumber,
                special_instruction: instructions || '',
                response: pickupResult.json,
              });
            } catch (cdbErr) {
              console.error('[book-import collection db error]', cdbErr.message);
            }
          }
        } else {
          console.error('[book-import pickup error]', pickupResult ? pickupResult.error : 'Unknown pickup error');
        }
      } catch (e) {
        console.error('[book-import pickup error]', e.message);
      }
    }

    // 3. Save booking into database
    const totalWt = pkgs.reduce((sum, p) => sum + (Math.max(1, parseInt(p.qty, 10) || 1) * (Number(p.weight) || 1)), 0);
    const compiledPackages = (shipResult.packages || []).map((sp, idx) => {
      const orig = pkgs[idx] || pkgs[0] || {};
      return {
        trackingNumber: sp.trackingNumber,
        labelGraphic: sp.labelGraphic,
        htmlImage: sp.htmlImage,
        weight: orig.weight || 1,
        l: orig.l || 10,
        w: orig.w || 10,
        h: orig.h || 10,
        packaging: orig.packaging || 'custom',
      };
    });

    let saved = null;
    try {
      saved = await db.createShipmentRecord({
        shipment_id: shipResult.shipmentId,
        tracking_number: trackingNumber,
        status: 'booked',
        mode: 'import',
        carrier: 'UPS',
        service_code: serviceCode || '65',
        service_name: ups.svcName(serviceCode || '65'),
        card_id: card ? card.id : null,
        customer: card ? card.customer : (req.user ? req.user.email : null),
        token: token || null,
        sender,
        receiver: enrichedReceiver,
        packages: compiledPackages.length ? compiledPackages : pkgs,
        total_weight_kg: Math.round(totalWt * 10) / 10,
        goods_value: effectiveGoodsVal,
        cost_price: shipResult.totalCost,
        sell_price: sellPrice != null ? Number(sellPrice) : null,
        prn: prn,
        label_base64: (shipResult.packages && shipResult.packages[0] && shipResult.packages[0].labelGraphic) || null,
        documents_attached: {
          invoice: normInvFiles.length > 0 || validatedLineItems.length > 0,
          packingSlip: normPsFiles.length > 0,
          invoiceCount: normInvFiles.length || (validatedLineItems.length > 0 ? 1 : 0),
          packingSlipCount: normPsFiles.length,
          invoiceFileNames: normInvFiles.length ? normInvFiles.map(f => f.name || f.fileName).filter(Boolean) : (validatedLineItems.length ? ['Commercial_Invoice_LineItems.pdf'] : []),
          packingSlipFileNames: normPsFiles.map(f => f.name || f.fileName).filter(Boolean),
          usePva: isPvaMode,
          currency: cleanCurrency,
          incoterms: effectiveIncoterms,
          ukEori: customerEori,
          ukVat: customerVat,
          importerLegalName: effectiveCompanyName,
          description: summaryDesc,
          invoiceNumber: cleanInvNum,
          hsCode: validatedLineItems[0] ? validatedLineItems[0].hsCode : cleanHsCode,
          lineItems: validatedLineItems,
          items: validatedLineItems,
          reasonForExport: 'COMMERCIAL IMPORT SALE',
        },
        response: {
          upsRequest: redactedUpsRequest,
          auditSummary,
          paperlessUploads: shipResult.paperlessUploads || [],
          splitConsignments: shipResult.splitConsignments || null,
          shipment: shipResult.json,
          pickup: pickupResult ? pickupResult.json : null,
          billing: {
            usePva: isPvaMode,
            incoterms: effectiveIncoterms,
            dutyPaymentType: effectiveDutyPaymentType,
            dutyAccountNumber: (dutyAccountNumber || thirdPartyAccountNumber || null),
            ukEori: customerEori || null,
            ukVat: customerVat || null,
            importerLegalName: effectiveCompanyName || null,
          }
        },
        created_by: req.user ? req.user.id : null,
      });
    } catch (e) {
      console.error('[book-import db error]', e.message);
    }

    res.json({
      ok: true,
      shipmentId: shipResult.shipmentId,
      trackingNumber,
      prn,
      usePva: isPvaMode,
      incoterms: effectiveIncoterms,
      ukEori: customerEori,
      ukVat: customerVat,
      importerLegalName: effectiveCompanyName,
      ...(isStaff ? {
        auditSummary,
        auditUrl: trackingNumber ? ('/api/shipments/' + encodeURIComponent(trackingNumber) + '/audit') : null,
      } : {}),
      invoiceUrl: trackingNumber ? ('/api/invoice/' + encodeURIComponent(trackingNumber)) : null,
      packages: compiledPackages.length ? compiledPackages : shipResult.packages,
      documentsAttached: {
        invoice: normInvFiles.length > 0,
        packingSlip: normPsFiles.length > 0,
        invoiceCount: normInvFiles.length,
        packingSlipCount: normPsFiles.length,
      },
      pickupBooked: !!prn,
      pickupError: (pickupResult && !pickupResult.ok) ? pickupResult.error : null,
      savedId: saved ? saved.id : null,
      createdAt: saved ? saved.created_at : new Date().toISOString(),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// DIAGNOSTIC / AUDIT: Inspect exact outgoing UPS Request & incoming UPS Response for a booked shipment (Moov Admin / Sales ONLY — never exposed to customers)
app.get('/api/shipments/:tracking/audit', async (req, res) => {
  try {
    const trk = String(req.params.tracking || '').trim();
    const isAdminOrSales = Boolean(req.user && (req.user.role === 'admin' || req.user.role === 'sales'));
    if (!isAdminOrSales) {
      return res.status(401).json({ ok: false, error: 'Moov staff authentication required to inspect raw UPS carrier payloads and buy costs.' });
    }

    // 1. Check in-memory recent audit buffer first
    const memHit = recentImportBookingAudits.find(a => a.trackingNumber === trk || a.id === trk);

    // 2. Check database shipment record
    let dbShip = null;
    if (db.hasDb && trk) {
      dbShip = await db.getShipmentByTracking(trk) || await db.getShipmentById(trk);
    }

    if (!memHit && !dbShip) {
      return res.status(404).json({ ok: false, error: 'No booking audit found for ' + trk });
    }

    const parsedResp = dbShip && typeof dbShip.response === 'string'
      ? JSON.parse(dbShip.response || '{}')
      : ((dbShip && dbShip.response) || {});
    const upsReq = (memHit && memHit.upsRequest) || redactLargeBlobs(parsedResp.upsRequest) || null;
    const upsResp = (memHit && memHit.upsResponse) || redactLargeBlobs(parsedResp.shipment) || null;
    const summary = (memHit && memHit.summary) || parsedResp.auditSummary || summarizeUpsBookingAudit(upsReq, parsedResp.shipment, {
      trackingNumber: (dbShip && dbShip.tracking_number) || trk,
      billing: parsedResp.billing || null,
    });

    res.json({
      ok: true,
      trackingNumber: (dbShip && dbShip.tracking_number) || trk,
      status: (dbShip && dbShip.status) || 'recent',
      summary,
      billing: parsedResp.billing || null,
      documentsAttached: (dbShip && dbShip.documents_attached) || null,
      upsRequest: upsReq,
      upsResponse: upsResp,
      pickupResponse: redactLargeBlobs(parsedResp.pickup || null),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ADMIN DIAGNOSTIC: View last 30 import booking attempts (both succeeded and failed)
app.get('/api/admin/import-booking-audits', (req, res) => {
  if (!req.user || (req.user.role !== 'admin' && req.user.role !== 'sales')) {
    return res.status(401).json({ ok: false, error: 'Admin or Sales login required.' });
  }
  res.json({ ok: true, count: recentImportBookingAudits.length, audits: recentImportBookingAudits });
});

// PUBLIC / AUTH: Void / Cancel a booked UPS shipment AND its associated collection simultaneously
app.post('/api/shipments/cancel', async (req, res) => {
  try {
    const { token, shipmentId, trackingNumber, prn } = req.body || {};
    let card = null;
    if (token) {
      card = db.hasDb ? await db.getCardByToken(token) : null;
      if (!card) return res.status(404).json({ ok: false, error: 'Invalid card token' });
      if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    } else if (!req.user) {
      return res.status(401).json({ ok: false, error: 'Authorization required to cancel shipment.' });
    }

    const sId = shipmentId || trackingNumber;
    if (!sId && !prn) {
      return res.status(400).json({ ok: false, error: 'Tracking number or PRN required to cancel.' });
    }

    // Lookup any associated PRN or splitConsignments from the database shipment record if not explicitly provided
    let targetPrn = prn;
    let extraSplitIds = [];
    if (db.hasDb && sId) {
      const existing = await db.getShipmentByTracking(sId) || (shipmentId ? await db.getShipmentById(shipmentId) : null);
      if (existing) {
        if (token && existing.token && existing.token !== token) {
          return res.status(403).json({ ok: false, error: 'Unauthorized: shipment does not belong to this card token.' });
        }
        if (existing.prn) {
          targetPrn = existing.prn;
        }
        const exResp = typeof existing.response === 'string'
          ? (() => { try { return JSON.parse(existing.response); } catch (_) { return {}; } })()
          : (existing.response || {});
        if (Array.isArray(exResp.splitConsignments)) {
          extraSplitIds = exResp.splitConsignments.filter(x => x && x !== sId);
        }
      }
    }

    // 1. Cancel / Void shipment(s) with UPS
    let voidResult = { ok: true };
    if (sId) {
      voidResult = await ups.voidShipment({ shipmentId: sId, trackingNumber });
      for (const siblingId of extraSplitIds) {
        try { await ups.voidShipment({ shipmentId: siblingId, trackingNumber: siblingId }); } catch (_) {}
      }
    }

    // 2. Simultaneously cancel driver pickup collection with UPS
    let pickupResult = { ok: true };
    if (targetPrn) {
      pickupResult = await ups.cancelPickup(targetPrn);
    }

    // 3. Mark both cancelled in database
    if (db.hasDb) {
      if (sId) await db.updateShipmentStatus(sId, 'cancelled');
      if (targetPrn) await db.updateCollectionByPrn(targetPrn, { status: 'cancelled' });
    }

    res.json({
      ok: true,
      voided: voidResult.ok,
      pickupCancelled: pickupResult.ok,
      prnCancelled: targetPrn || null,
      message: 'Shipment ' + (sId || '') + (targetPrn ? (' and collection PRN ' + targetPrn) : '') + ' cancelled successfully.',
      upsNotice: (!voidResult.ok ? voidResult.error : null) || (!pickupResult.ok ? pickupResult.error : null),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// PUBLIC / AUTH: Un-cancel / Restore a cancelled shipment back to booked / in-transit
app.post('/api/shipments/uncancel', async (req, res) => {
  try {
    const { token, id, trackingNumber, status } = req.body || {};
    let card = null;
    if (token) {
      card = db.hasDb ? await db.getCardByToken(token) : null;
      if (!card) return res.status(404).json({ ok: false, error: 'Invalid card token' });
      if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    } else if (!req.user) {
      return res.status(401).json({ ok: false, error: 'Authorization required.' });
    }

    const sId = id || trackingNumber;
    if (!sId) return res.status(400).json({ ok: false, error: 'Shipment ID or tracking number required.' });

    if (db.hasDb) {
      const existing = await db.getShipmentByTracking(sId) || await db.getShipmentById(sId);
      if (existing && token && existing.token && existing.token !== token) {
        return res.status(403).json({ ok: false, error: 'Unauthorized: shipment does not belong to this card token.' });
      }
    }

    let updated = null;
    if (db.hasDb) {
      updated = await db.updateShipmentStatus(sId, status || 'booked');
    }

    res.json({
      ok: true,
      shipment: updated,
      message: 'Shipment ' + sId + ' has been marked as ' + (status || 'booked') + '.',
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// PUBLIC / AUTH: Live Tracking query with activity timeline, collection milestone, and POD / signature (supports single & multi-piece shipments)
app.get('/api/shipments/:tracking/track', async (req, res) => {
  try {
    const { tracking } = req.params;
    if (!tracking) return res.status(400).json({ ok: false, error: 'Tracking number or shipment ID required' });

    // 1. Check if tracking identifier corresponds to a database shipment record
    let shipment = null;
    if (db.hasDb) {
      shipment = await db.getShipmentByTracking(tracking) || await db.getShipmentById(tracking);
    }

    const pkgList = (shipment && Array.isArray(shipment.packages) && shipment.packages.length)
      ? shipment.packages
      : [{ trackingNumber: tracking }];

    // If multi-piece shipment, query tracking for all packages in parallel
    const parcelResults = await Promise.all(
      pkgList.map(async (pkg, idx) => {
        const trk = pkg.trackingNumber || tracking;
        const resObj = await ups.trackShipment(trk);
        return {
          parcelIndex: idx + 1,
          totalParcels: pkgList.length,
          trackingNumber: trk,
          weight: pkg.weight || null,
          dimensions: (pkg.l && pkg.w && pkg.h) ? `${pkg.l} × ${pkg.w} × ${pkg.h} cm` : null,
          packaging: pkg.packaging || 'custom',
          ok: resObj.ok,
          statusCode: resObj.statusCode || '',
          statusDescription: resObj.statusDescription || (resObj.ok ? 'Active' : (resObj.error || 'Pending Scans')),
          isCollected: !!resObj.isCollected,
          isDelivered: !!resObj.isDelivered,
          stage: resObj.stage || (resObj.isDelivered ? 7 : (resObj.isCollected ? 1 : 0)),
          uiStage: resObj.uiStage || (resObj.isDelivered ? 7 : (resObj.isCollected ? 2 : 1)),
          stageName: resObj.stageName || (resObj.isDelivered ? 'Delivered' : (resObj.isCollected ? 'Collected' : 'Booked')),
          stageDesc: resObj.stageDesc || '',
          stageTimestamps: resObj.stageTimestamps || {},
          lastScan: resObj.latestScan || null,
          lastLocation: resObj.lastLocation || '',
          activities: resObj.activities || [],
          delivery: resObj.delivery || {},
          error: resObj.error || null,
          raw: resObj.raw || null,
        };
      })
    );

    // Primary parcel result (or first successful one)
    const primary = parcelResults.find(p => p.ok) || parcelResults[0];

    // Aggregated overall shipment status across parcels
    const anyCollected = parcelResults.some(p => p.isCollected);
    const allDelivered = parcelResults.length > 0 && parcelResults.every(p => p.isDelivered);
    const anyDelivered = parcelResults.some(p => p.isDelivered);
    const maxStage = parcelResults.reduce((max, p) => Math.max(max, p.stage || 0), (allDelivered ? 7 : (anyCollected ? 1 : 0)));
    const maxUiStage = parcelResults.reduce((max, p) => Math.max(max, p.uiStage || 1), (allDelivered ? 7 : (anyCollected ? 2 : 1)));

    // Merge stageTimestamps across parcels (primary parcel takes precedence) + guarantee Stage 1 (Booked) has booking date/time
    const mergedStageTimestamps = {};
    parcelResults.forEach(p => {
      if (p && p.stageTimestamps) {
        Object.keys(p.stageTimestamps).forEach(k => {
          if (!mergedStageTimestamps[k]) mergedStageTimestamps[k] = p.stageTimestamps[k];
        });
      }
    });
    if (primary && primary.stageTimestamps) {
      Object.assign(mergedStageTimestamps, primary.stageTimestamps);
    }
    if (!mergedStageTimestamps[1] && shipment && shipment.created_at) {
      const bd = new Date(shipment.created_at);
      if (!isNaN(bd.getTime())) {
        const shortTs = bd.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'Europe/London' }) + ', ' +
                        bd.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
        mergedStageTimestamps[1] = {
          timestamp: shortTs,
          shortTimestamp: shortTs,
          location: 'Label Created',
          statusText: 'Order Booked',
        };
      }
    }

    const calculatedDbStatus = allDelivered ? 'delivered' : (anyCollected ? 'in_transit' : (shipment && shipment.status ? shipment.status : 'booked'));
    if (shipment && db.hasDb && shipment.status !== 'cancelled' && shipment.status !== calculatedDbStatus) {
      try {
        await db.updateShipmentStatus(shipment.id, calculatedDbStatus);
      } catch (err) {
        console.error('[track] status update error:', err.message);
      }
    }

    res.json({
      ok: parcelResults.some(p => p.ok),
      shipmentId: (shipment && (shipment.shipment_id || shipment.id)) || null,
      bookedAt: (shipment && shipment.created_at) || null,
      trackingNumber: tracking,
      masterTracking: (shipment && shipment.tracking_number) || tracking,
      statusCode: primary.statusCode || (allDelivered ? 'D' : (anyCollected ? 'IT' : 'M')),
      statusDescription: allDelivered ? 'Delivered' : (anyDelivered ? 'Partially Delivered' : (anyCollected ? (primary.statusDescription || 'In Transit') : 'Manifest Registered')),
      isCollected: anyCollected,
      isDelivered: allDelivered,
      anyDelivered: anyDelivered,
      stage: maxStage,
      uiStage: maxUiStage,
      stageName: primary.stageName || (allDelivered ? 'Delivered' : (anyCollected ? 'In Transit' : 'Booked')),
      stageDesc: primary.stageDesc || '',
      stageTimestamps: mergedStageTimestamps,
      lastLocation: primary.lastLocation || '',
      activities: primary.activities || [],
      delivery: primary.delivery || {},
      parcels: parcelResults,
      multiPiece: parcelResults.length > 1,
      error: (!parcelResults.some(p => p.ok)) ? primary.error : null,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// AUTH / CARD-AUTHORIZED: Delete / Remove a specific cancelled shipment record
app.all(['/api/shipments/:id/delete', '/api/shipments/delete'], async (req, res) => {
  try {
    const { token, id, trackingNumber, shipmentId } = { ...req.query, ...req.body, ...req.params };
    const target = id || trackingNumber || shipmentId;
    if (!target) return res.status(400).json({ ok: false, error: 'Shipment identifier required to delete.' });

    const isStaff = Boolean(req.user && (req.user.role === 'admin' || req.user.role === 'sales'));
    if (!isStaff) {
      if (!token) return res.status(401).json({ ok: false, error: 'Authentication required to delete shipments.' });
      const card = db.hasDb ? await db.getCardByToken(token) : null;
      if (!card || card.enabled === false) return res.status(404).json({ ok: false, error: 'Invalid card token.' });
      if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
      if (db.hasDb) {
        const existing = await db.getShipmentById(target) || await db.getShipmentByTracking(target);
        if (!existing) return res.status(404).json({ ok: false, error: 'Shipment not found.' });
        if (existing.token && existing.token !== token) {
          return res.status(403).json({ ok: false, error: 'Unauthorized: shipment does not belong to this account.' });
        }
        if (String(existing.status || '').toLowerCase() !== 'cancelled') {
          return res.status(400).json({ ok: false, error: 'Only cancelled shipments can be removed from history. Void the shipment first.' });
        }
      }
    }

    if (db.hasDb) {
      const deleted = await db.deleteShipment(target);
      return res.json({ ok: true, deleted, message: 'Shipment removed from history.' });
    }
    res.json({ ok: true, message: 'Shipment removed.' });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// PUBLIC (with token) / ADMIN: Purge cancelled shipments
app.post('/api/shipments/purge-cancelled', async (req, res) => {
  try {
    const { token } = req.body || {};
    const isAdmin = req.user && (req.user.role === 'admin' || req.user.role === 'sales');
    if (!isAdmin && !token) {
      return res.status(401).json({ ok: false, error: 'Authentication or card token required to purge cancelled shipments.' });
    }
    if (token) {
      const card = db.hasDb ? await db.getCardByToken(token) : null;
      if (!card) return res.status(404).json({ ok: false, error: 'Invalid card token' });
      if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    }
    if (db.hasDb) {
      const count = await db.deleteCancelledShipments({ token: token || (isAdmin ? undefined : '__none__') });
      return res.json({ ok: true, purgedCount: count, message: `Removed ${count} cancelled shipment(s) from history.` });
    }
    res.json({ ok: true, purgedCount: 0 });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Email configuration status
app.get('/api/email/status', (req, res) => {
  res.json({
    ok: true,
    configured: emailService.isConfigured(),
    sender: process.env.EMAIL_FROM || '"MOOV Parcel Team" <service@moovparcel.co.uk>',
    replyTo: process.env.EMAIL_REPLY_TO || 'service@moovparcel.co.uk',
  });
});

// PUBLIC (with card token) / AUTH: Email shipping labels and collection details
app.post('/api/shipments/:id/email-labels', async (req, res) => {
  try {
    const { id } = req.params;
    const { token, to, cc, customMessage, pdfBase64, pdfFilename } = req.body || {};

    let card = null;
    if (token) {
      card = db.hasDb ? await db.getCardByToken(token) : null;
      if (!card || card.enabled === false) return res.status(404).json({ ok: false, error: 'Rate card not available' });
      if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    } else if (!req.user) {
      return res.status(401).json({ ok: false, error: 'Authentication required' });
    }

    let shipment = null;
    if (db.hasDb) {
      shipment = await db.getShipmentById(id) || await db.getShipmentByTracking(id);
    }
    if (!shipment) {
      return res.status(404).json({ ok: false, error: 'Shipment record not found' });
    }
    if (token && shipment.token && shipment.token !== token) {
      return res.status(403).json({ ok: false, error: 'Unauthorized: shipment does not belong to this card token.' });
    }

    const toEmail = (to || '').trim() || (shipment.sender && shipment.sender.email) || (shipment.receiver && shipment.receiver.email);
    if (!toEmail) {
      return res.status(400).json({ ok: false, error: 'Recipient email address is required.' });
    }

    if (!emailService.isConfigured()) {
      return res.status(400).json({
        ok: false,
        error: 'Google Workspace email is not active yet. Please configure GMAIL_APP_PASSWORD in environment variables.',
      });
    }

    await emailService.sendShipmentLabelsEmail({
      to: toEmail,
      cc: (cc || '').trim(),
      shipment,
      customMessage,
      pdfBase64,
      pdfFilename,
    });

    res.json({
      ok: true,
      sentTo: toEmail,
      message: `Labels and collection details successfully sent to ${toEmail}`,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// PUBLIC (with card token) / AUTH: Upload / Attach post-shipment customs documents (Commercial Invoice / Packing List)
app.post('/api/shipments/:id/documents', async (req, res) => {
  try {
    const { id } = req.params;
    const { token, documentType, fileName, base64, format, files } = req.body || {};

    let card = null;
    if (token) {
      card = db.hasDb ? await db.getCardByToken(token) : null;
      if (!card || card.enabled === false) return res.status(404).json({ ok: false, error: 'Rate card not available' });
      if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    } else if (!req.user) {
      return res.status(401).json({ ok: false, error: 'Authentication required' });
    }

    const batchFiles = Array.isArray(files) && files.length
      ? files.filter(f => f && (f.base64 || f.base64Content))
      : (base64 ? [{ fileName, base64, format, documentType }] : []);

    if (!batchFiles.length) {
      return res.status(400).json({ ok: false, error: 'At least one document file (Base64) is required.' });
    }
    if (batchFiles.length > 13) {
      return res.status(400).json({ ok: false, error: 'UPS Paperless Trade allows up to 13 documents per upload.' });
    }

    let shipment = null;
    if (db.hasDb) {
      shipment = await db.getShipmentById(id) || await db.getShipmentByTracking(id);
    }
    if (!shipment) {
      return res.status(404).json({ ok: false, error: 'Shipment record not found' });
    }
    if (token && shipment.token && shipment.token !== token) {
      return res.status(403).json({ ok: false, error: 'Unauthorized: shipment does not belong to this card token.' });
    }

    const docType = documentType || '002'; // 002 = Commercial Invoice, 004/010 = Packing List, 001 = Auth Form
    const docFmt = (format || 'PDF').toUpperCase();

    if (!shipment.tracking_number) {
      return res.status(400).json({ ok: false, error: 'Cannot push document to UPS Paperless Trade: shipment has no UPS 1Z tracking number.' });
    }

    // Collect all parcel 1Z tracking numbers in this consignment (multi-piece safe)
    const rawPkgs = typeof shipment.packages === 'string'
      ? (() => { try { return JSON.parse(shipment.packages); } catch (_) { return []; } })()
      : (Array.isArray(shipment.packages) ? shipment.packages : []);
    const allTrackingNumbers = [...new Set([
      shipment.tracking_number,
      ...rawPkgs.map(p => p && (p.trackingNumber || p.TrackingNumber)).filter(Boolean),
    ])];

    // 1. Transmit all file(s) to UPS Paperless Document API (Step 1: /upload -> DocumentIDs, Step 2: /image PushToImageRepository)
    const upsDocResult = await ups.uploadPaperlessDocument({
      trackingNumber: shipment.tracking_number,
      trackingNumbers: allTrackingNumbers,
      shipmentId: shipment.shipment_id || shipment.tracking_number,
      shipmentCreatedAt: shipment.created_at,
      documentType: docType,
      fileName: fileName || (docType === '002' ? 'Commercial_Invoice' : (docType === '001' ? 'PVA_Authorization' : 'Packing_Slip')),
      base64Content: base64,
      format: docFmt,
      files: batchFiles.map((f, idx) => ({
        documentType: f.documentType || docType,
        fileName: f.fileName || f.name || ((docType === '002' ? 'Commercial_Invoice_' : (docType === '001' ? 'PVA_Authorization_' : 'Packing_Slip_')) + (idx + 1)),
        base64: f.base64 || f.base64Content,
        format: (f.format || docFmt || 'PDF').toUpperCase(),
      })),
    });

    console.log('[PAPERLESS-POST-UPLOAD]', JSON.stringify({
      trackingNumber: shipment.tracking_number,
      shipmentId: shipment.shipment_id || shipment.tracking_number,
      docType,
      filesCount: batchFiles.length,
      ok: upsDocResult.ok,
      step: upsDocResult.step || 'completed',
      documentIds: upsDocResult.documentIds || (upsDocResult.documentId ? [upsDocResult.documentId] : []),
      formsGroupId: upsDocResult.formsGroupId || null,
      error: upsDocResult.error || null,
    }));

    // Strictly fail if UPS rejected either Step 1 (/upload) or Step 2 (/image PushToImageRepository) — never show a false-positive green success!
    if (!upsDocResult.ok) {
      return res.status(400).json({
        ok: false,
        upsPaperless: false,
        step: upsDocResult.step || null,
        documentId: upsDocResult.documentId || null,
        documentIds: upsDocResult.documentIds || null,
        error: 'UPS Paperless Trade rejected the document upload: ' + (upsDocResult.error || 'Unknown UPS error'),
      });
    }

    const returnedDocIds = upsDocResult.documentIds || (upsDocResult.documentId ? [upsDocResult.documentId] : []);
    const uploadedItems = Array.isArray(upsDocResult.uploadedItems) ? upsDocResult.uploadedItems : [];

    // 2. Update local database record with confirmed UPS DocumentID(s) & FormsGroupID
    let updatedShipment = null;
    if (db.hasDb) {
      const existingDocs = typeof shipment.documents_attached === 'string'
        ? (() => { try { return JSON.parse(shipment.documents_attached); } catch (_) { return {}; } })()
        : ((typeof shipment.documents_attached === 'object' && shipment.documents_attached) ? shipment.documents_attached : {});
      const prevUploads = Array.isArray(existingDocs.paperlessHistory) ? existingDocs.paperlessHistory : [];
      const newRecords = (uploadedItems.length ? uploadedItems : [{
        documentType: docType,
        upsDocumentType: upsDocResult.documentType,
        fileName: fileName || ('Document.' + docFmt.toLowerCase()),
        documentId: upsDocResult.documentId,
      }]).map(u => ({
        documentType: u.documentType || docType,
        upsDocumentType: u.upsDocumentType || upsDocResult.documentType,
        fileName: u.fileName,
        documentId: u.documentId,
        formsGroupId: upsDocResult.formsGroupId || null,
        trackingNumbers: allTrackingNumbers,
        pushedAt: new Date().toISOString(),
      }));
      const hasAnyInv = newRecords.some(r => r.documentType === '002');
      const hasAnyPs = newRecords.some(r => r.documentType === '004' || r.documentType === '010');
      const hasAnyAuth = newRecords.some(r => r.documentType === '001');
      const updatedDocs = {
        ...existingDocs,
        invoice: hasAnyInv ? true : existingDocs.invoice,
        packingSlip: hasAnyPs ? true : existingDocs.packingSlip,
        pvaAuthLetter: hasAnyAuth ? true : existingDocs.pvaAuthLetter,
        invoiceFileName: hasAnyInv ? newRecords.filter(r => r.documentType === '002').map(r => r.fileName).join(', ') : existingDocs.invoiceFileName,
        packingSlipFileName: hasAnyPs ? newRecords.filter(r => r.documentType === '004' || r.documentType === '010').map(r => r.fileName).join(', ') : existingDocs.packingSlipFileName,
        lastUpsDocumentId: returnedDocIds[0] || null,
        lastUpsDocumentIds: returnedDocIds,
        lastUpsFormsGroupId: upsDocResult.formsGroupId || null,
        paperlessHistory: [...newRecords, ...prevUploads].slice(0, 30),
        uploadedAt: new Date().toISOString(),
      };
      updatedShipment = await db.updateShipmentDocuments(shipment.id || id, updatedDocs);
    }

    const labelMap = {
      '002': 'Commercial Invoice',
      '004': 'Packing List',
      '010': 'Packing List',
      '001': 'PVA / Customs Authorization Letter',
    };
    res.json({
      ok: true,
      upsPaperless: true,
      count: returnedDocIds.length,
      documentId: returnedDocIds[0] || null,
      documentIds: returnedDocIds,
      uploadedItems,
      formsGroupId: upsDocResult.formsGroupId || null,
      trackingNumbers: allTrackingNumbers,
      shipment: req.user ? (updatedShipment || shipment) : sanitizeShipmentForCustomer(updatedShipment || shipment),
      message: `${returnedDocIds.length} ${labelMap[docType] || 'Document'} file${returnedDocIds.length === 1 ? '' : 's'} uploaded & linked to UPS Paperless Image Repository (Document ID${returnedDocIds.length === 1 ? '' : 's'}: ${returnedDocIds.join(', ')}).`,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// PUBLIC (with card token) / AUTH: Post-Shipment Structured Line-Item Customs Data Submission
// Validates HS codes, quantities, descriptions & values, generates an official itemized Commercial Invoice PDF,
// and pushes it live to UPS Paperless Image Repository against the ShipmentIdentifier & all 1Z tracking numbers.
app.post('/api/shipments/:id/customs-data', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      token,
      invoiceNumber,
      invoiceDate,
      currency,
      incoterms,
      usePva,
      ukEori,
      ukVat,
      importerLegalName,
      reasonForExport,
      freightFee,
      customsNotes,
      senderOverride,
      receiverOverride,
      totalPackagesOverride,
      grossWeightOverride,
      lineItems,
      items,
    } = req.body || {};

    let card = null;
    if (token) {
      card = db.hasDb ? await db.getCardByToken(token) : null;
      if (!card || card.enabled === false) return res.status(404).json({ ok: false, error: 'Rate card not available' });
      if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    } else if (!req.user) {
      return res.status(401).json({ ok: false, error: 'Authentication required' });
    }

    let shipment = null;
    if (db.hasDb) {
      shipment = await db.getShipmentById(id) || await db.getShipmentByTracking(id);
    }
    if (!shipment) {
      return res.status(404).json({ ok: false, error: 'Shipment record not found' });
    }
    if (token && shipment.token && shipment.token !== token) {
      return res.status(403).json({ ok: false, error: 'Unauthorized: shipment does not belong to this card token.' });
    }
    if (!shipment.tracking_number) {
      return res.status(400).json({ ok: false, error: 'Shipment has no UPS 1Z tracking number.' });
    }

    const senderObj = typeof shipment.sender === 'string'
      ? (() => { try { return JSON.parse(shipment.sender); } catch (_) { return {}; } })()
      : (shipment.sender || {});
    const receiverObj = typeof shipment.receiver === 'string'
      ? (() => { try { return JSON.parse(shipment.receiver); } catch (_) { return {}; } })()
      : (shipment.receiver || {});
    const existingDocs = typeof shipment.documents_attached === 'string'
      ? (() => { try { return JSON.parse(shipment.documents_attached); } catch (_) { return {}; } })()
      : ((typeof shipment.documents_attached === 'object' && shipment.documents_attached) ? shipment.documents_attached : {});
    const rawPkgs = typeof shipment.packages === 'string'
      ? (() => { try { return JSON.parse(shipment.packages); } catch (_) { return []; } })()
      : (Array.isArray(shipment.packages) ? shipment.packages : []);

    const allTrackingNumbers = [...new Set([
      shipment.tracking_number,
      ...rawPkgs.map(p => p && (p.trackingNumber || p.TrackingNumber)).filter(Boolean),
    ])];

    const senderIso = (countries.nameToIso && senderObj.country && countries.nameToIso(senderObj.country))
      || (senderObj.country && String(senderObj.country).trim().length === 2 ? String(senderObj.country).trim().toUpperCase() : 'GB');

    const rawList = Array.isArray(lineItems) && lineItems.length ? lineItems : (Array.isArray(items) ? items : []);
    const validation = invoiceGenerator.validateCustomsLineItems(rawList, {
      defaultOrigin: senderIso,
      isReturn: shipment.mode === 'return',
    });
    if (!validation.ok) {
      return res.status(400).json({ ok: false, error: validation.error });
    }

    const effUsePva = usePva != null ? !!usePva : !!existingDocs.usePva;
    const effCurrency = String(currency || existingDocs.currency || 'GBP').trim().toUpperCase().slice(0, 3) || 'GBP';
    const effIncoterms = String(incoterms || existingDocs.incoterms || (effUsePva ? 'DAP' : 'DDP')).trim().toUpperCase();
    const effEori = String(ukEori || existingDocs.ukEori || receiverObj.eoriNumber || receiverObj.eori || '').replace(/\s+/g, '').toUpperCase();
    const effVat = String(ukVat || existingDocs.ukVat || receiverObj.vatNumber || receiverObj.vat || '').replace(/\s+/g, '').toUpperCase();
    const effImporter = String(importerLegalName || existingDocs.importerLegalName || receiverObj.company || receiverObj.name || shipment.customer || 'Importer').trim();
    const effInvNum = String(invoiceNumber || existingDocs.invoiceNumber || ('INV-' + shipment.tracking_number.slice(-8))).trim();
    const effReason = String(reasonForExport || existingDocs.reasonForExport || 'COMMERCIAL SALE').trim().toUpperCase();

    const totalPcs = Number(totalPackagesOverride) || rawPkgs.reduce((s, pk) => s + Math.max(1, parseInt(pk.qty, 10) || 1), 0) || allTrackingNumbers.length || 1;
    const totalGrossWt = Number(grossWeightOverride) || Number(shipment.total_weight_kg) || rawPkgs.reduce((s, pk) => s + ((Number(pk.weight) || 1) * Math.max(1, parseInt(pk.qty, 10) || 1)), 0) || validation.totalWeight;
    const mergedSender = (senderOverride && typeof senderOverride === 'object')
      ? { ...senderObj, ...senderOverride }
      : senderObj;
    const mergedReceiver = {
      ...receiverObj,
      ...((receiverOverride && typeof receiverOverride === 'object') ? receiverOverride : {}),
      company: effImporter,
      ...(effEori ? { eoriNumber: effEori } : {}),
      ...(effVat ? { vatNumber: effVat } : {}),
    };

    // 1. Generate official itemized A4 Commercial Invoice PDF
    const pdfBuf = await invoiceGenerator.generateCommercialInvoicePdfBuffer({
      trackingNumber: shipment.tracking_number,
      trackingNumbers: allTrackingNumbers,
      invoiceNumber: effInvNum,
      invoiceDate: invoiceDate || new Date(),
      currency: effCurrency,
      usePva: effUsePva,
      incoterms: effIncoterms,
      reasonForExport: effReason,
      freightFee: Number(freightFee) || 0,
      customsNotes: customsNotes || '',
      sender: mergedSender,
      receiver: mergedReceiver,
      importerLegalName: effImporter,
      ukEori: effEori,
      ukVat: effVat,
      lineItems: validation.items,
      totalPackages: totalPcs,
      grossWeight: totalGrossWt,
    });

    const pdfBase64 = pdfBuf.toString('base64');
    const generatedFileName = `Commercial_Invoice_${effInvNum.replace(/[^A-Za-z0-9_-]/g, '')}_${shipment.tracking_number}.pdf`;

    // 2. If re-submitting/overwriting customs data, delete any previously pushed generated Commercial Invoice DocumentIDs from UPS Forms History
    const deletedOldDocIds = [];
    if (req.body.replacePrevious !== false) {
      const prevHist = Array.isArray(existingDocs.paperlessHistory) ? existingDocs.paperlessHistory : [];
      const prevIdsToDelete = [...new Set(
        prevHist
          .filter(h => h && h.documentId && (h.lineItemsCount || String(h.fileName || '').startsWith('Commercial_Invoice_')))
          .map(h => String(h.documentId))
      )];
      for (const oldId of prevIdsToDelete) {
        const delRes = await ups.deletePaperlessDocument(oldId);
        if (delRes.ok) deletedOldDocIds.push(oldId);
      }
    }

    // 3. Upload & Push new invoice directly to UPS Paperless Image Repository (Form 002 Commercial Invoice)
    const upsDocResult = await ups.uploadPaperlessDocument({
      trackingNumber: shipment.tracking_number,
      trackingNumbers: allTrackingNumbers,
      shipmentId: shipment.shipment_id || shipment.tracking_number,
      shipmentCreatedAt: shipment.created_at,
      documentType: '002',
      fileName: generatedFileName,
      base64Content: pdfBase64,
      format: 'PDF',
      files: [{
        documentType: '002',
        fileName: generatedFileName,
        base64: pdfBase64,
        format: 'PDF',
      }],
    });

    console.log('[PAPERLESS-POST-CUSTOMS-DATA]', JSON.stringify({
      trackingNumber: shipment.tracking_number,
      lineItemsCount: validation.items.length,
      totalValue: validation.totalValue,
      currency: effCurrency,
      ok: upsDocResult.ok,
      documentIds: upsDocResult.documentIds || (upsDocResult.documentId ? [upsDocResult.documentId] : []),
      formsGroupId: upsDocResult.formsGroupId || null,
      error: upsDocResult.error || null,
    }));

    if (!upsDocResult.ok) {
      return res.status(400).json({
        ok: false,
        upsPaperless: false,
        step: upsDocResult.step || null,
        error: 'UPS Paperless Trade rejected the generated customs invoice: ' + (upsDocResult.error || 'Unknown UPS error'),
        pdfBase64,
        fileName: generatedFileName,
      });
    }

    const returnedDocIds = upsDocResult.documentIds || (upsDocResult.documentId ? [upsDocResult.documentId] : []);
    let updatedShipment = null;
    if (db.hasDb) {
      const prevUploads = Array.isArray(existingDocs.paperlessHistory) ? existingDocs.paperlessHistory : [];
      const newRecord = {
        documentType: '002',
        upsDocumentType: '002',
        fileName: generatedFileName,
        documentId: returnedDocIds[0] || null,
        formsGroupId: upsDocResult.formsGroupId || null,
        trackingNumbers: allTrackingNumbers,
        lineItemsCount: validation.items.length,
        totalValue: validation.totalValue,
        currency: effCurrency,
        pushedAt: new Date().toISOString(),
      };
      const cleanedPrevUploads = prevUploads.map(h =>
        (h && h.documentId && deletedOldDocIds.includes(String(h.documentId)))
          ? { ...h, superseded: true }
          : h
      );
      const updatedDocs = {
        ...existingDocs,
        invoice: true,
        invoiceFileName: generatedFileName,
        invoiceNumber: effInvNum,
        currency: effCurrency,
        incoterms: effIncoterms,
        usePva: effUsePva,
        ukEori: effEori,
        ukVat: effVat,
        importerLegalName: effImporter,
        reasonForExport: effReason,
        description: validation.items.map(i => i.description).join(', ').slice(0, 80),
        hsCode: validation.items[0].hsCode,
        lineItems: validation.items,
        items: validation.items,
        declaredValue: validation.totalValue,
        lastUpsDocumentId: returnedDocIds[0] || null,
        lastUpsDocumentIds: returnedDocIds,
        lastUpsFormsGroupId: upsDocResult.formsGroupId || null,
        paperlessHistory: [newRecord, ...cleanedPrevUploads].slice(0, 30),
        uploadedAt: new Date().toISOString(),
      };
      updatedShipment = await db.updateShipmentDocuments(shipment.id || id, updatedDocs);
    }

    return res.json({
      ok: true,
      upsPaperless: true,
      documentId: returnedDocIds[0] || null,
      documentIds: returnedDocIds,
      deletedOldDocIds,
      formsGroupId: upsDocResult.formsGroupId || null,
      trackingNumbers: allTrackingNumbers,
      lineItemsCount: validation.items.length,
      totalQty: validation.totalQty,
      totalValue: validation.totalValue,
      currency: effCurrency,
      fileName: generatedFileName,
      pdfBase64,
      shipment: req.user ? (updatedShipment || shipment) : sanitizeShipmentForCustomer(updatedShipment || shipment),
      message: `Itemized Commercial Invoice (${validation.items.length} line item${validation.items.length === 1 ? '' : 's'}, ${effCurrency} ${validation.totalValue.toFixed(2)}) generated & pushed to UPS Paperless Image Repository (Doc ID: ${returnedDocIds.join(', ')}).`,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ADMIN ONLY: List all booked shipments
app.get('/api/shipments', auth.requireAdmin, async (req, res) => {
  try {
    const list = await db.listShipments({ limit: req.query.limit });
    res.json({ shipments: list });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Helper to recalculate a shipment based on verified dims, weights, and collection surcharges
async function calculateVerifiedShipmentPricing(shipment, { actualPackages, addPrintedLabel, collectionType } = {}) {
  let card = null;
  if (shipment.card_id) card = await db.getCardById(shipment.card_id);
  else if (shipment.token) card = await db.getCardByToken(shipment.token);
  if (!card && shipment.customer) {
    const cards = await db.listCards();
    card = cards.find(c => c.customer && c.customer.toLowerCase() === shipment.customer.toLowerCase());
  }

  const sender = (typeof shipment.sender === 'object' && shipment.sender) ? shipment.sender : parseJson(shipment.sender, {});
  const receiver = (typeof shipment.receiver === 'object' && shipment.receiver) ? shipment.receiver : parseJson(shipment.receiver, {});

  // 1. Calculate original billable weight from booking snapshot
  const origPkgs = (Array.isArray(shipment.packages) && shipment.packages.length) ? shipment.packages : [{ weight: Number(shipment.total_weight_kg) || 1.5, l: 30, w: 20, h: 10 }];
  let origDeadWeight = 0;
  let origVolWeight = 0;
  origPkgs.forEach(p => {
    const qty = Math.max(1, parseInt(p.qty, 10) || 1);
    const dead = Math.max(0.1, Number(p.weight || p.deadWeight) || 1.5);
    const l = Math.max(0, Number(p.l) || 0);
    const w = Math.max(0, Number(p.w) || 0);
    const h = Math.max(0, Number(p.h) || 0);
    const vol = (l && w && h) ? Math.round((l * w * h / 5000) * 100) / 100 : 0;
    origDeadWeight += dead * qty;
    origVolWeight += vol * qty;
  });
  const origBilledWeight = Math.round(Math.max(origDeadWeight, origVolWeight, 0.5) * 100) / 100;

  // 2. Calculate actual billable weight from invoiced measurements
  const pkgs = (Array.isArray(actualPackages) && actualPackages.length) ? actualPackages : origPkgs;
  let totalDeadWeight = 0;
  let totalVolWeight = 0;

  const processedPackages = pkgs.map((p, idx) => {
    const dead = Math.max(0.1, Number(p.weight || p.deadWeight) || 0);
    const l = Math.max(0, Number(p.l) || 0);
    const w = Math.max(0, Number(p.w) || 0);
    const h = Math.max(0, Number(p.h) || 0);
    const vol = (l && w && h) ? Math.round((l * w * h / 5000) * 100) / 100 : 0;
    const billable = Math.max(dead, vol);
    totalDeadWeight += dead;
    totalVolWeight += vol;
    return {
      pieceIndex: idx + 1,
      deadWeight: Math.round(dead * 100) / 100,
      volWeight: vol,
      billableWeight: Math.round(billable * 100) / 100,
      l, w, h,
      packaging: p.packaging || 'custom'
    };
  });

  const totalBilledWeight = Math.round(Math.max(totalDeadWeight, totalVolWeight, 0.5) * 100) / 100;
  const originCountry = (sender && (sender.country || sender.countryCode)) || 'US';
  const svcCode = shipment.service_code || '65';

  const globalCfg = await db.getConfig();
  const st = globalCfg.settings || {};
  const markup = resolveCardMarkup(card, svcCode, originCountry, st);
  const factor = 1 + markup / 100;
  const isStandard = ['11', '011', '03'].includes(String(svcCode));
  // Discounted contract fuel (0.75 multiplier): 25.50% Standard, 39.94% Express
  const fuelRate = isStandard ? (0.34 * 0.75) : (0.5325 * 0.75);

  // 3. Weight Differential: If invoiced measurements match booking, weight delta is zero
  let courierBaseDiff = 0;
  if (Math.abs(totalBilledWeight - origBilledWeight) >= 0.05) {
    try {
      const [qActual, qOrig] = await Promise.all([
        ups.quoteRates({
          mode: 'intl_return',
          sender,
          receiver,
          packages: pkgs.map(p => ({ weight: p.weight || p.deadWeight || 1.5, l: p.l, w: p.w, h: p.h, qty: 1 })),
          value: Number(shipment.goods_value) || 100,
          currency: 'GBP',
        }),
        ups.quoteRates({
          mode: 'intl_return',
          sender,
          receiver,
          packages: origPkgs.map(p => ({ weight: p.weight || p.deadWeight || 1.5, l: p.l, w: p.w, h: p.h, qty: 1 })),
          value: Number(shipment.goods_value) || 100,
          currency: 'GBP',
        }),
      ]);

      if (qActual && qActual.enabled && qOrig && qOrig.enabled && Array.isArray(qActual.services) && Array.isArray(qOrig.services)) {
        const actSvc = qActual.services.find(s => String(s.code).replace(/^0+/, '') === String(svcCode).replace(/^0+/, '')) || qActual.services[0];
        const origSvc = qOrig.services.find(s => String(s.code).replace(/^0+/, '') === String(svcCode).replace(/^0+/, '')) || qOrig.services[0];
        const actBase = Number((actSvc && actSvc.breakdown && (actSvc.breakdown.negBase || actSvc.breakdown.base)) || (actSvc && actSvc.cost) || 0);
        const origBase = Number((origSvc && origSvc.breakdown && (origSvc.breakdown.negBase || origSvc.breakdown.base)) || (origSvc && origSvc.cost) || 0);
        if (actBase > 0 && origBase > 0) {
          courierBaseDiff = Math.round((actBase - origBase) * 100) / 100;
        }
      }
    } catch (err) {
      console.warn('[verify-preview UPS diff quote error]', err.message);
    }

    // Fallback if live quote not available: estimate from original cost and weight ratio
    if (courierBaseDiff === 0) {
      const origCost = Number(shipment.original_cost_price || shipment.cost_price || 15);
      const ratio = totalBilledWeight / Math.max(origBilledWeight, 0.5);
      courierBaseDiff = Math.round((origCost * 0.75 * (ratio - 1)) * 100) / 100;
    }
  }

  const customerBaseWeightDiff = Math.round(courierBaseDiff * factor * 100) / 100;
  const customerFuelWeightDiff = Math.round(customerBaseWeightDiff * fuelRate * 100) / 100;
  const totalWeightAdjustment = Math.round((customerBaseWeightDiff + customerFuelWeightDiff) * 100) / 100;

  // 4. Collection / Return Method True-Up
  const docs = (typeof shipment.documents_attached === 'object' && shipment.documents_attached) ? shipment.documents_attached : {};
  const isDriverColBooked = !!(docs.driverBringsLabel || docs.returnServiceType === 'driver_brings_label' || shipment.prn);

  // Baseline collection fee included at booking time (£5.65, £4.25 legacy, or £0)
  let origColFee = 0;
  if (isDriverColBooked) {
    if (docs.returnsFee === 5.65 || (shipment.created_at && new Date(shipment.created_at) >= new Date('2026-10-20T11:16:00Z'))) {
      origColFee = 5.65;
    } else {
      origColFee = 4.25; // Legacy quote rate
    }
  } else if (docs.returnServiceType === 'printed_label' || docs.returnServiceType === 'electronic_label' || docs.returnsFee === 1.75) {
    origColFee = 1.75;
  }

  let effectiveColType = collectionType;
  if (!effectiveColType) {
    if (addPrintedLabel) effectiveColType = 'printed_label';
    else if (isDriverColBooked) effectiveColType = 'driver_brings_label';
    else effectiveColType = 'none';
  }

  let newColFee = 0;
  let newColName = 'Standard Drop-off';
  if (effectiveColType === 'driver_brings_label' || effectiveColType === '1_attempt') {
    newColFee = 5.65;
    newColName = 'UPS Returns Plus (Driver Brings Label)';
  } else if (effectiveColType === '3_attempts') {
    newColFee = 7.95;
    newColName = 'UPS Returns Plus (3-Attempt)';
  } else if (effectiveColType === 'printed_label' || effectiveColType === 'electronic_label' || addPrintedLabel) {
    newColFee = 1.75;
    newColName = 'UPS Return Label Surcharge';
  } else {
    newColFee = 0;
    newColName = 'Standard Drop-off';
  }

  const colFeeDiff = Math.round((newColFee - origColFee) * 100) / 100;
  const colFuelDiff = Math.round(colFeeDiff * fuelRate * 100) / 100;
  const totalCollectionTrueUp = Math.round((colFeeDiff + colFuelDiff) * 100) / 100;

  const originalSellPrice = Number(shipment.original_sell_price || shipment.sell_price || 0);
  const originalCostPrice = Number(shipment.original_cost_price || shipment.cost_price || 0);

  let newSellPrice;
  if (originalSellPrice > 0) {
    newSellPrice = Math.round((originalSellPrice + totalWeightAdjustment + totalCollectionTrueUp) * 100) / 100;
  } else {
    // If no quote price recorded on shipment record, baseline calculation
    const fallbackBase = Math.round(15 * factor * 100) / 100;
    const fallbackFuel = Math.round((fallbackBase + newColFee) * fuelRate * 100) / 100;
    newSellPrice = Math.round((fallbackBase + newColFee + fallbackFuel) * 100) / 100;
  }

  const newCostPrice = Math.round((originalCostPrice + courierBaseDiff + colFeeDiff) * 100) / 100;
  const variance = Math.round((newSellPrice - originalSellPrice) * 100) / 100;

  return {
    originalSellPrice,
    originalCostPrice,
    newSellPrice,
    newCostPrice,
    variance,
    origBilledWeight,
    totalBilledWeight,
    totalDeadWeight: Math.round(totalDeadWeight * 100) / 100,
    totalVolWeight: Math.round(totalVolWeight * 100) / 100,
    processedPackages,
    breakdown: {
      origBilledWeight,
      totalBilledWeight,
      courierBaseDiff,
      customerBaseWeightDiff,
      customerFuelWeightDiff,
      totalWeightAdjustment,
      isDriverColBooked,
      origColFee,
      newColFee,
      newColName,
      effectiveColType,
      colFeeDiff,
      colFuelDiff,
      totalCollectionTrueUp,
      markupPct: markup,
      fuelRatePct: (fuelRate * 100).toFixed(2),
      newSellPrice,
      newCostPrice,
      originalSellPrice,
      originalCostPrice,
      variance,
    }
  };
}

// Sanitize shipment record for customer portal views so internal buy costs, markups & raw UPS billing nodes never leak
function sanitizeShipmentForCustomer(sh) {
  if (!sh || typeof sh !== 'object') return sh;
  const out = Object.assign({}, sh);
  delete out.cost_price;
  delete out.original_cost_price;
  delete out.verification_breakdown;
  if (out.response) {
    let resp = out.response;
    if (typeof resp === 'string') {
      try { resp = JSON.parse(resp); } catch (_) { resp = null; }
    }
    if (resp && typeof resp === 'object') {
      const safeResp = {};
      if (resp.billing) safeResp.billing = resp.billing;
      if (resp.returnServiceType) safeResp.returnServiceType = resp.returnServiceType;
      if (resp.driverDispatched != null) safeResp.driverDispatched = resp.driverDispatched;
      if (resp.qrCodeUrl) safeResp.qrCodeUrl = resp.qrCodeUrl;
      // Preserve only label graphics inside PackageResults if packages[] didn't already carry them
      const sr = (resp.shipment && resp.shipment.ShipmentResponse && resp.shipment.ShipmentResponse.ShipmentResults)
        || (resp.ShipmentResponse && resp.ShipmentResponse.ShipmentResults)
        || resp.ShipmentResults;
      if (sr && sr.PackageResults) {
        safeResp.ShipmentResults = { PackageResults: sr.PackageResults };
      }
      out.response = safeResp;
    } else {
      delete out.response;
    }
  }
  return out;
}

// STAFF ONLY: Live preview calculation for verifying a shipment (never accessible via customer card tokens)
app.post('/api/shipments/:id/verify-preview', auth.requireAuth, async (req, res) => {
  try {
    const shipment = await db.getShipmentById(req.params.id) || await db.getShipmentByTracking(req.params.id);
    if (!shipment) return res.status(404).json({ ok: false, error: 'Shipment not found' });

    const { actualPackages, addPrintedLabel, collectionType } = req.body || {};
    const result = await calculateVerifiedShipmentPricing(shipment, { actualPackages, addPrintedLabel, collectionType });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[verify-preview error]', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// STAFF ONLY: Commit verification and update billed prices with audit trail
app.post('/api/shipments/:id/verify', auth.requireAuth, async (req, res) => {
  try {
    const shipment = await db.getShipmentById(req.params.id) || await db.getShipmentByTracking(req.params.id);
    if (!shipment) return res.status(404).json({ ok: false, error: 'Shipment not found' });

    const { actualPackages, addPrintedLabel, collectionType, verifiedBy } = req.body || {};
    const pricing = await calculateVerifiedShipmentPricing(shipment, { actualPackages, addPrintedLabel, collectionType });

    const auditor = verifiedBy || (req.user && (req.user.name || req.user.email)) || 'Accounts Team';
    const updated = await db.verifyShipmentRecord(shipment.id, {
      verified_by: auditor,
      sell_price: pricing.newSellPrice,
      cost_price: pricing.newCostPrice,
      actual_weight_kg: pricing.totalBilledWeight,
      actual_packages: pricing.processedPackages,
      verification_breakdown: pricing.breakdown,
    });

    res.json({
      ok: true,
      message: `Shipment ${shipment.tracking_number || shipment.id} verified by ${auditor}. Customer billed: £${pricing.newSellPrice.toFixed(2)}`,
      shipment: updated,
      pricing
    });
  } catch (err) {
    console.error('[verify-confirm error]', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// CARD TOKEN: List shipments for a specific customer card (both International & Same-Day)
app.get('/api/card/:token/shipments', async (req, res) => {
  try {
    const isDemo = (!db.hasDb && (req.params.token === 'demo' || req.params.token === 'card.html' || req.params.token === 'default'));
    const card = db.hasDb ? await db.getCardByToken(req.params.token) : (isDemo ? { customer: 'Standard Customer', enabled: true } : null);
    if (!card || card.enabled === false) return res.status(404).json({ error: 'Rate card not available' });
    if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    const intlList = db.hasDb ? await db.listShipments({ token: req.params.token, limit: req.query.limit || 200 }) : [];
    const sdList = db.hasDb ? await db.listSamedayJobs({ token: req.params.token, limit: req.query.limit || 200 }) : [];

    const combined = [
      ...intlList.map(x => ({ ...x, _kind: 'intl' })),
      ...sdList.map(j => {
        const st = Array.isArray(j.stations) ? j.stations : [];
        const pick = st.find(s => s.type === 'P') || st[0] || {};
        const drop = st.slice().reverse().find(s => s.type === 'D') || st[st.length - 1] || {};
        return {
          id: j.id,
          tracking_number: j.job_ref,
          shipment_id: j.job_ref,
          status: (j.status || 'BOOKED').toLowerCase(),
          mode: 'sameday',
          carrier: 'SAME-DAY',
          service_code: j.van_size,
          service_name: `Same-Day Courier (${j.van_size || 'Van'})`,
          customer: j.company_name || card.customer || '',
          token: req.params.token,
          order_ref: j.customer_reference || '',
          customer_reference: j.customer_reference || '',
          sender: {
            company: pick.company_name || 'Collection Site',
            name: pick.contactname || '',
            city: pick.city || '',
            postcode: pick.postcode || '',
            line1: pick.addressLine1 || '',
            line2: pick.addressLine2 || '',
            phone: pick.phone || '',
            email: pick.email || '',
            country: 'GB'
          },
          receiver: {
            company: drop.company_name || 'Delivery Site',
            name: drop.contactname || '',
            city: drop.city || '',
            postcode: drop.postcode || '',
            line1: drop.addressLine1 || '',
            line2: drop.addressLine2 || '',
            phone: drop.phone || '',
            email: drop.email || '',
            country: 'GB'
          },
          packages: [{
            qty: j.no_of_item || 1,
            packaging: j.van_size || 'van',
            weight: 0,
            trackingNumber: j.job_ref,
            description: j.item_des || 'Freight'
          }],
          parcels: j.no_of_item || 1,
          total_weight_kg: 0,
          goods_value: null,
          sell_price: j.customer_price || j.price,
          cost_price: j.price,
          prn: null,
          created_at: j.created_at,
          stations: j.stations,
          van_size: j.van_size,
          item_des: j.item_des,
          cancel_reason: j.cancel_reason,
          _kind: 'sameday'
        };
      })
    ].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

    if (isDemo && combined.length === 0) {
      combined.push(
        {
          id: 'demo-pva-1',
          tracking_number: '1ZH2908X9118504138',
          status: 'collected',
          mode: 'import',
          carrier: 'UPS',
          service_name: 'UPS Standard Import',
          order_ref: 'INV-544646',
          prn: '29863D36E9D',
          sell_price: 184.50,
          goods_value: 2303.00,
          total_weight_kg: 28.0,
          parcels: 4,
          is_verified: true,
          verified_by: 'Accounts Team',
          created_at: '2026-12-08T21:32:28.095Z',
          sender: { company: 'Paulville AB', name: 'Jessica Mugavero', line1: 'Eriksbergsgatan 10', city: 'Stockholm', postcode: '11430', country: 'SE' },
          receiver: { company: 'Bessette', name: 'Vanessa', line1: '237 Brompton Road', city: 'London', postcode: 'SW3 2EP', country: 'GB' },
          documents_attached: { usePva: true, invoice: true, packingSlip: true, ukEori: 'GB471791369000', ukVat: 'GB471791369' },
          packages: [
            { qty: 1, weight: 7, l: 60, w: 40, h: 40, trackingNumber: '1ZH2908X9118504138' },
            { qty: 1, weight: 7, l: 60, w: 40, h: 40, trackingNumber: '1ZH2908X9105799345' },
            { qty: 1, weight: 7, l: 60, w: 40, h: 40, trackingNumber: '1ZH2908X9112664155' },
            { qty: 1, weight: 7, l: 60, w: 40, h: 40, trackingNumber: '1ZH2908X9101594564' }
          ],
          _kind: 'intl'
        },
        {
          id: 'demo-exp-2',
          tracking_number: '15504938201944',
          status: 'in_transit',
          mode: 'export',
          carrier: 'DPD',
          service_name: 'DPD Classic Road',
          order_ref: 'ORD-6702',
          prn: null,
          sell_price: 24.80,
          goods_value: 115.00,
          total_weight_kg: 12.0,
          parcels: 2,
          created_at: '2026-12-09T14:24:19.000Z',
          sender: { company: 'Bessette', name: 'Vanessa', city: 'London', postcode: 'SW3 2EP', country: 'GB' },
          receiver: { company: 'Studio Mitte', name: 'Lukas Weber', line1: 'Torstrasse 94', city: 'Berlin', postcode: '10115', country: 'DE' },
          documents_attached: { invoice: true },
          packages: [{ qty: 2, weight: 6, l: 40, w: 30, h: 20, trackingNumber: '15504938201944' }],
          _kind: 'intl'
        },
        {
          id: 'demo-ret-3',
          tracking_number: '1ZH2908X9844102931',
          status: 'booked',
          mode: 'return',
          carrier: 'UPS',
          service_name: 'UPS Express Saver Return',
          order_ref: 'RET-4873',
          prn: null,
          sell_price: 34.90,
          goods_value: 140.00,
          total_weight_kg: 1.5,
          parcels: 1,
          created_at: '2026-12-09T19:12:51.000Z',
          sender: { company: '', name: 'Sarah Jenkins', line1: '42 Mercer St', city: 'New York', postcode: '10013', country: 'US' },
          receiver: { company: 'Bessette', name: 'Returns Desk', line1: '237 Brompton Road', city: 'London', postcode: 'SW3 2EP', country: 'GB' },
          documents_attached: { invoice: true, driverBringsLabel: true },
          packages: [{ qty: 1, weight: 1.5, l: 30, w: 20, h: 15, trackingNumber: '1ZH2908X9844102931' }],
          _kind: 'intl'
        }
      );
    }

    const outputList = req.user ? combined : combined.map(sanitizeShipmentForCustomer);
    res.json({ shipments: outputList });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// CARD TOKEN: Purge cancelled shipments & sameday jobs
app.delete('/api/card/:token/shipments/cancelled', async (req, res) => {
  try {
    const card = db.hasDb ? await db.getCardByToken(req.params.token) : null;
    if (!card || card.enabled === false) return res.status(404).json({ error: 'Rate card not available' });
    if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    const countIntl = await db.deleteCancelledShipments({ token: req.params.token });
    const countSd = await db.deleteCancelledSamedayJobs({ token: req.params.token });
    res.json({ success: true, count: countIntl + countSd });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Helper to inject customer/job reference into Crown SDS parameters array
function buildCrownParameters(existingParams, reference) {
  const params = Array.isArray(existingParams) ? [...existingParams] : [];
  const refStr = reference ? String(reference).trim() : '';
  if (refStr) {
    const hasJobRef = params.some(p => p && (p.name === 'Job Reference' || p.name === 'Job Ref'));
    if (!hasJobRef) {
      params.push({
        name: 'Job Reference',
        description: 'Customer Job Reference',
        value: refStr
      });
    }
    const hasRef = params.some(p => p && p.name === 'Reference');
    if (!hasRef) {
      params.push({
        name: 'Reference',
        description: 'Customer Reference',
        value: refStr
      });
    }
  }
  return params;
}

// CARD TOKEN: Customer Same-Day Quote
app.post('/api/card/:token/sameday/quotes', async (req, res) => {
  try {
    const card = db.hasDb ? await db.getCardByToken(req.params.token) : null;
    if (!card || card.enabled === false) return res.status(404).json({ error: 'Rate card not available' });
    if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    const conf = card.config || {};
    if (conf.samedayEnabled === false) {
      return res.status(403).json({ error: 'Same-day courier service is not enabled for this customer account.' });
    }

    const { vanSize, noOfItem, itemDes, stations, parameters, reference, customerReference } = req.body;
    if (!stations || !Array.isArray(stations) || stations.length < 2) {
      return res.status(400).json({ error: 'At least one collection and one delivery station are required.' });
    }

    const ref = (reference || customerReference || '').trim();
    const crownParams = buildCrownParameters(parameters, ref);

    const todayStr = new Date().toISOString().split('T')[0];
    const pStop = stations.find(s => s.type === 'P') || stations[0];
    const dStop = stations.slice().reverse().find(s => s.type === 'D') || stations[stations.length - 1];
    const pDate = pStop.from_date || todayStr;
    const pTime = (pStop.from_time || '09:00:00').slice(0, 5);
    const dDate = dStop.until_date || todayStr;
    const dTime = (dStop.until_time || '17:00:00').slice(0, 5);

    const pDT = new Date(`${pDate}T${pTime}:00`);
    const dDT = new Date(`${dDate}T${dTime}:00`);
    const now = new Date();

    if (dDT < new Date(now.getTime() - 5 * 60 * 1000)) {
      return res.status(400).json({ error: 'Delivery date & time cannot be in the past. Please select a valid future date & time.' });
    }
    if (dDT <= pDT) {
      return res.status(400).json({ error: 'Delivery date & time must be strictly after collection date & time.' });
    }

    const masterAccountCode = process.env.CROWN_CUSTOMER_ID || 'C/MOOV01';
    const crownPayload = {
      customerID: masterAccountCode,
      vanSize: vanSize || 'SWB',
      NoOfItem: String(noOfItem || '1'),
      ItemDes: itemDes || 'General Freight',
      parameters: crownParams,
      stations: stations.map((s, idx) => ({
        type: s.type,
        order_sequence: s.order_sequence || (idx + 1),
        contactname: s.contactname || '',
        email: s.email || '',
        phone: s.phone || '',
        company_name: s.company_name || '',
        addressLine1: s.addressLine1 || '',
        addressLine2: s.addressLine2 || '',
        addressLine3: s.addressLine3 || '',
        postcode: s.postcode || '',
        city: s.city || '',
        region: s.region || '',
        from_date: s.from_date || todayStr,
        from_time: s.from_time || '09:00:00',
        until_date: s.until_date || todayStr,
        until_time: s.until_time || '17:00:00',
        instructions: s.instructions || ''
      }))
    };

    const crownResponse = await crownClient.requestQuote(crownPayload);
    const basePrice = parseFloat(crownResponse.price) || 0;
    const markupPct = conf.samedayMarkupPct != null ? Number(conf.samedayMarkupPct) : (typeof conf.markup === 'number' ? conf.markup : (conf.markup && conf.markup.default != null ? conf.markup.default : 10));
    const marginAmount = (basePrice * (markupPct / 100)).toFixed(2);
    const customerPrice = (basePrice * (1 + markupPct / 100)).toFixed(2);

    const pickupStation = stations.find(s => s.type === 'P') || stations[0];
    const deliveryStation = stations.slice().reverse().find(s => s.type === 'D') || stations[stations.length - 1];

    const savedQuote = await db.createSamedayQuote({
      user_id: req.params.token,
      customer_email: conf.email || null,
      company_name: card.customer || '',
      pickup_postcode: pickupStation ? pickupStation.postcode : '',
      delivery_postcode: deliveryStation ? deliveryStation.postcode : '',
      base_price: basePrice.toFixed(2),
      margin_amount: marginAmount,
      customer_price: customerPrice,
      markup_percent: markupPct,
      van_size: crownPayload.vanSize,
      no_of_item: crownPayload.NoOfItem,
      item_des: crownPayload.ItemDes,
      stations: crownPayload.stations,
      parameters: crownPayload.parameters,
      customer_reference: ref || null,
      crown_quote_ref: crownResponse.reference || null
    });

    const safeQuote = Object.assign({}, savedQuote);
    if (!req.user) {
      delete safeQuote.base_price;
      delete safeQuote.margin_amount;
      delete safeQuote.markup_percent;
    }

    res.json({
      success: true,
      quoteId: savedQuote.id,
      quoteRef: savedQuote.quote_ref,
      crownQuoteRef: crownResponse.reference || null,
      crownReference: crownResponse.reference || null,
      price: customerPrice,
      distanceMiles: crownResponse.distanceMiles,
      quote: safeQuote
    });
  } catch (err) {
    console.error('Error calculating customer same-day quote:', err);
    res.status(500).json({ error: err.message || 'Failed to calculate quote' });
  }
});

// CARD TOKEN: Customer Same-Day Job Booking
app.post('/api/card/:token/sameday/jobs', async (req, res) => {
  try {
    const card = db.hasDb ? await db.getCardByToken(req.params.token) : null;
    if (!card || card.enabled === false) return res.status(404).json({ error: 'Rate card not available' });
    if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);
    const conf = card.config || {};
    if (conf.samedayEnabled === false) {
      return res.status(403).json({ error: 'Same-day courier service is not enabled for this customer account.' });
    }

    const { quoteId, vanSize, noOfItem, itemDes, stations, parameters, customerPrice, basePrice, reference, customerReference } = req.body;
    let jobStations = stations;
    let jobVanSize = vanSize;
    let jobNoOfItem = noOfItem;
    let jobItemDes = itemDes;
    let jobCustomerPrice = customerPrice;
    let jobBasePrice = basePrice;
    let jobParameters = parameters || [];
    let jobCustRef = (reference || customerReference || '').trim();

    if (quoteId) {
      const quote = await db.getSamedayQuoteByIdOrRef(quoteId);
      if (quote) {
        jobStations = quote.stations;
        jobVanSize = quote.van_size;
        jobNoOfItem = quote.no_of_item;
        jobItemDes = quote.item_des;
        jobCustomerPrice = quote.customer_price;
        jobBasePrice = quote.base_price;
        if (!jobCustRef && quote.customer_reference) {
          jobCustRef = quote.customer_reference;
        }
        if ((!jobParameters || !jobParameters.length) && quote.parameters) {
          jobParameters = quote.parameters;
        }
      }
    }

    if (!jobStations || !Array.isArray(jobStations) || jobStations.length < 2) {
      return res.status(400).json({ error: 'At least one collection and one delivery station are required.' });
    }

    const masterAccountCode = process.env.CROWN_CUSTOMER_ID || 'C/MOOV01';
    const crownPayload = {
      customerID: masterAccountCode,
      vanSize: jobVanSize || 'SWB',
      NoOfItem: String(jobNoOfItem || '1'),
      ItemDes: jobItemDes || 'General Freight',
      parameters: buildCrownParameters(jobParameters, jobCustRef),
      stations: jobStations.map((s, idx) => ({
        type: s.type,
        order_sequence: s.order_sequence || (idx + 1),
        contactname: s.contactname || '',
        email: s.email || '',
        phone: s.phone || '',
        company_name: s.company_name || '',
        addressLine1: s.addressLine1 || '',
        addressLine2: s.addressLine2 || '',
        addressLine3: s.addressLine3 || '',
        postcode: s.postcode || '',
        city: s.city || '',
        region: s.region || '',
        from_date: s.from_date || new Date().toISOString().split('T')[0],
        from_time: s.from_time || '09:00:00',
        until_date: s.until_date || new Date().toISOString().split('T')[0],
        until_time: s.until_time || '17:00:00',
        instructions: s.instructions || ''
      }))
    };

    const crownResponse = await crownClient.createJob(crownPayload);
    const crownJobRef = crownResponse.reference || crownResponse.Reference || crownResponse.job_ref;

    const savedJob = await db.createSamedayJob({
      job_ref: String(crownJobRef || ('CRW-' + Math.floor(10000000 + Math.random() * 90000000))),
      crown_job_ref: crownJobRef ? String(crownJobRef) : null,
      user_id: req.params.token,
      portal_slug: req.params.token,
      customer_email: conf.email || null,
      company_name: card.customer || '',
      van_size: crownPayload.vanSize,
      no_of_item: crownPayload.NoOfItem,
      item_des: crownPayload.ItemDes,
      status: 'BOOKED',
      price: jobBasePrice || '0.00',
      customer_price: jobCustomerPrice || '0.00',
      stations: crownPayload.stations,
      parameters: crownPayload.parameters,
      customer_reference: jobCustRef || null
    });

    if (quoteId) {
      await db.markSamedayQuoteBooked(quoteId);
    }

    sse.broadcast('job_created', savedJob);

    const safeJob = Object.assign({}, savedJob);
    if (!req.user) {
      delete safeJob.price;
    }

    res.json({
      success: true,
      jobRef: savedJob.job_ref,
      crownJobRef: savedJob.crown_job_ref || savedJob.job_ref,
      crownReference: savedJob.crown_job_ref || savedJob.job_ref,
      job: safeJob
    });
  } catch (err) {
    console.error('Error booking customer same-day job:', err);
    res.status(500).json({ error: err.message || 'Failed to book transport job' });
  }
});

// CARD TOKEN: Cancel customer Same-Day Job
app.post('/api/card/:token/sameday/jobs/:jobRef/cancel', async (req, res) => {
  try {
    const card = db.hasDb ? await db.getCardByToken(req.params.token) : null;
    if (!card || card.enabled === false) return res.status(404).json({ error: 'Rate card not available' });
    if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);

    const job = await db.getSamedayJobByRef(req.params.jobRef);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (String(job.portal_slug) !== String(req.params.token) && String(job.user_id) !== String(req.params.token)) {
      return res.status(403).json({ error: 'Unauthorized to cancel this job' });
    }

    const { reason } = req.body;
    const cancelledJob = await db.cancelSamedayJob(req.params.jobRef, reason || 'Cancelled by customer');

    sse.broadcast('event_webhook_received', {
      jobRef: req.params.jobRef,
      event: {
        pdeType: 'CANCELLED',
        delSignedBy: 'Cancelled by customer',
        delDateTime: new Date().toISOString()
      },
      job: cancelledJob
    });

    const safeCancelled = Object.assign({}, cancelledJob);
    if (!req.user) delete safeCancelled.price;

    res.json({
      success: true,
      message: `Job ${req.params.jobRef} has been cancelled successfully.`,
      job: safeCancelled
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// CARD TOKEN: Tracking telemetry for Same-Day Job
app.get('/api/card/:token/sameday/jobs/:jobRef', async (req, res) => {
  try {
    const card = db.hasDb ? await db.getCardByToken(req.params.token) : null;
    if (!card || card.enabled === false) return res.status(404).json({ error: 'Rate card not available' });
    if (!hasCardAccess(req, card)) return replyCustomerLoginRequired(res, card);

    const job = await db.getSamedayJobByRef(req.params.jobRef);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (String(job.portal_slug) !== String(req.params.token) && String(job.user_id) !== String(req.params.token)) {
      return res.status(403).json({ error: 'Unauthorized to view this job' });
    }

    const events = await db.getSamedayTrackingEvents(req.params.jobRef);
    const pings = await db.getSamedayGpsPings(req.params.jobRef);
    const latestGps = pings.length > 0 ? pings[pings.length - 1] : null;

    const safeJob = Object.assign({}, job);
    if (!req.user) delete safeJob.price;

    res.json({
      job: safeJob,
      events,
      pings,
      latestGps
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// AUTHENTICATED: List previous collection requests
app.get('/api/collections', auth.requireAuth, async (req, res) => {
  try {
    const list = await db.listCollections({ limit: req.query.limit });
    res.json({ collections: list });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ADMIN: raw UPS rating test — confirm credentials + response shape against CIE/production.
app.post('/api/ups-test', auth.requireAdmin, async (req, res) => {
  try { res.json(await ups.quoteRatesRaw(req.body || {})); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// PUBLIC: import/export quote page (clean URL; also served as /import-quote by static).
app.get('/import', (req, res) => res.sendFile(path.join(__dirname, 'public', 'import-quote.html')));

// PUBLIC: customer portal login & branded card page.
app.get(['/portal', '/customer-login'], (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  if (req.customerSession && req.customerSession.token) {
    return res.redirect('/card/' + encodeURIComponent(req.customerSession.token));
  }
  res.sendFile(path.join(__dirname, 'public', 'card.html'));
});
app.get(['/card', '/card.html'], (req, res) => {
  if (req.customerSession && req.customerSession.token) {
    return res.redirect('/card/' + encodeURIComponent(req.customerSession.token));
  }
  if (!db.hasDb) return res.redirect('/card/demo');
  return res.redirect('/portal');
});
app.get('/card/:token', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.sendFile(path.join(__dirname, 'public', 'card.html'));
});

// ==========================================
// REAL-TIME SSE STREAM
// ==========================================
app.get('/api/stream', (req, res) => {
  sse.addClient(req, res, req.user || null);
});

// ==========================================
// SAME-DAY COURIER API ENDPOINTS
// ==========================================

// 1. Same-Day Request Quote
app.post('/api/sameday/quotes', auth.requireAuth, async (req, res) => {
  try {
    const { vanSize, noOfItem, itemDes, stations, parameters, customMarkupPercent, reference, customerReference } = req.body;

    if (!stations || !Array.isArray(stations) || stations.length < 2) {
      return res.status(400).json({ error: 'At least one collection and one delivery station are required.' });
    }

    const ref = (reference || customerReference || '').trim();
    const crownParams = buildCrownParameters(parameters, ref);

    const todayStr = new Date().toISOString().split('T')[0];
    const pStop = stations.find(s => s.type === 'P') || stations[0];
    const dStop = stations.slice().reverse().find(s => s.type === 'D') || stations[stations.length - 1];
    const pDate = pStop.from_date || todayStr;
    const pTime = (pStop.from_time || '09:00:00').slice(0, 5);
    const dDate = dStop.until_date || todayStr;
    const dTime = (dStop.until_time || '17:00:00').slice(0, 5);

    const pDT = new Date(`${pDate}T${pTime}:00`);
    const dDT = new Date(`${dDate}T${dTime}:00`);
    const now = new Date();

    if (dDT < new Date(now.getTime() - 5 * 60 * 1000)) {
      return res.status(400).json({ error: 'Delivery date & time cannot be in the past. Please select a valid future date & time.' });
    }
    if (dDT <= pDT) {
      return res.status(400).json({ error: 'Delivery date & time must be strictly after collection date & time.' });
    }

    const masterAccountCode = process.env.CROWN_CUSTOMER_ID || 'C/MOOV01';

    const crownPayload = {
      customerID: masterAccountCode,
      vanSize: vanSize || 'SWB',
      NoOfItem: String(noOfItem || '1'),
      ItemDes: itemDes || 'General Freight',
      parameters: crownParams,
      stations: stations.map((s, idx) => ({
        type: s.type,
        order_sequence: s.order_sequence || (idx + 1),
        contactname: s.contactname || '',
        email: s.email || '',
        phone: s.phone || '',
        company_name: s.company_name || '',
        addressLine1: s.addressLine1 || '',
        addressLine2: s.addressLine2 || '',
        addressLine3: s.addressLine3 || '',
        postcode: s.postcode || '',
        city: s.city || '',
        region: s.region || '',
        from_date: s.from_date || todayStr,
        from_time: s.from_time || '09:00:00',
        until_date: s.until_date || todayStr,
        until_time: s.until_time || '17:00:00',
        instructions: s.instructions || ''
      }))
    };

    const crownResponse = await crownClient.requestQuote(crownPayload);

    const basePrice = parseFloat(crownResponse.price) || 0;
    const markupPct = req.user && req.user.role === 'admin'
      ? (customMarkupPercent != null ? Number(customMarkupPercent) : 0)
      : (req.user && req.user.markup_percent != null ? Number(req.user.markup_percent) : 0);
    const marginAmount = (basePrice * (markupPct / 100)).toFixed(2);
    const customerPrice = (basePrice * (1 + markupPct / 100)).toFixed(2);

    const pickupStation = stations.find(s => s.type === 'P') || stations[0];
    const deliveryStation = stations.slice().reverse().find(s => s.type === 'D') || stations[stations.length - 1];

    const savedQuote = await db.createSamedayQuote({
      user_id: req.user ? String(req.user.id) : null,
      customer_email: req.user ? req.user.email : null,
      company_name: req.user ? (req.user.name || req.user.email) : '',
      pickup_postcode: pickupStation ? pickupStation.postcode : '',
      delivery_postcode: deliveryStation ? deliveryStation.postcode : '',
      base_price: basePrice.toFixed(2),
      margin_amount: marginAmount,
      customer_price: customerPrice,
      markup_percent: markupPct,
      van_size: crownPayload.vanSize,
      no_of_item: crownPayload.NoOfItem,
      item_des: crownPayload.ItemDes,
      stations: crownPayload.stations,
      parameters: crownPayload.parameters,
      customer_reference: ref || null,
      crown_quote_ref: crownResponse.reference || null
    });

    const isAdmin = req.user && req.user.role === 'admin';

    res.json({
      success: true,
      quoteId: savedQuote.id,
      quoteRef: savedQuote.quote_ref,
      crownQuoteRef: crownResponse.reference || null,
      crownReference: crownResponse.reference || null,
      price: customerPrice,
      distanceMiles: crownResponse.distanceMiles,
      basePrice: isAdmin ? basePrice.toFixed(2) : undefined,
      marginAmount: isAdmin ? marginAmount : undefined,
      markupPercent: isAdmin ? markupPct : undefined,
      quote: savedQuote
    });
  } catch (err) {
    console.error('Error calculating same-day quote:', err);
    res.status(500).json({ error: err.message || 'Failed to calculate same-day quote' });
  }
});

// 2. Same-Day List Quotes
app.get('/api/sameday/quotes', auth.requireAuth, async (req, res) => {
  try {
    const userId = req.user.role === 'admin' ? null : req.user.id;
    const quotes = await db.listSamedayQuotes({ userId, limit: req.query.limit });
    res.json({ quotes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Same-Day Book Live Courier Job
app.post('/api/sameday/jobs', auth.requireAuth, async (req, res) => {
  try {
    const { quoteId, vanSize, noOfItem, itemDes, stations, parameters, customerPrice, basePrice, reference, customerReference } = req.body;
    let jobStations = stations;
    let jobVanSize = vanSize;
    let jobNoOfItem = noOfItem;
    let jobItemDes = itemDes;
    let jobCustomerPrice = customerPrice;
    let jobBasePrice = basePrice;
    let jobParameters = parameters || [];
    let jobCustRef = (reference || customerReference || '').trim();

    if (quoteId) {
      const quote = await db.getSamedayQuoteByIdOrRef(quoteId);
      if (quote) {
        jobStations = quote.stations;
        jobVanSize = quote.van_size;
        jobNoOfItem = quote.no_of_item;
        jobItemDes = quote.item_des;
        jobCustomerPrice = quote.customer_price;
        jobBasePrice = quote.base_price;
        if (!jobCustRef && quote.customer_reference) {
          jobCustRef = quote.customer_reference;
        }
        if ((!jobParameters || !jobParameters.length) && quote.parameters) {
          jobParameters = quote.parameters;
        }
      }
    }

    if (!jobStations || !Array.isArray(jobStations) || jobStations.length < 2) {
      return res.status(400).json({ error: 'At least one collection and one delivery station are required.' });
    }

    const masterAccountCode = process.env.CROWN_CUSTOMER_ID || 'C/MOOV01';

    const crownPayload = {
      customerID: masterAccountCode,
      vanSize: jobVanSize || 'SWB',
      NoOfItem: String(jobNoOfItem || '1'),
      ItemDes: jobItemDes || 'General Freight',
      parameters: buildCrownParameters(jobParameters, jobCustRef),
      stations: jobStations.map((s, idx) => ({
        type: s.type,
        order_sequence: s.order_sequence || (idx + 1),
        contactname: s.contactname || '',
        email: s.email || '',
        phone: s.phone || '',
        company_name: s.company_name || '',
        addressLine1: s.addressLine1 || '',
        addressLine2: s.addressLine2 || '',
        addressLine3: s.addressLine3 || '',
        postcode: s.postcode || '',
        city: s.city || '',
        region: s.region || '',
        from_date: s.from_date || new Date().toISOString().split('T')[0],
        from_time: s.from_time || '09:00:00',
        until_date: s.until_date || new Date().toISOString().split('T')[0],
        until_time: s.until_time || '17:00:00',
        instructions: s.instructions || ''
      }))
    };

    const crownResponse = await crownClient.createJob(crownPayload);
    const crownJobRef = crownResponse.reference || crownResponse.Reference || crownResponse.job_ref;

    const savedJob = await db.createSamedayJob({
      job_ref: String(crownJobRef || ('CRW-' + Math.floor(10000000 + Math.random() * 90000000))),
      crown_job_ref: crownJobRef ? String(crownJobRef) : null,
      user_id: req.user.id,
      customer_email: req.user.email,
      company_name: req.user.name,
      van_size: crownPayload.vanSize,
      no_of_item: crownPayload.NoOfItem,
      item_des: crownPayload.ItemDes,
      status: 'BOOKED',
      price: jobBasePrice || '0.00',
      customer_price: jobCustomerPrice || '0.00',
      stations: crownPayload.stations,
      parameters: crownPayload.parameters,
      customer_reference: jobCustRef || null
    });

    if (quoteId) {
      await db.markSamedayQuoteBooked(quoteId);
    }

    sse.broadcast('job_created', savedJob);

    res.json({
      success: true,
      jobRef: savedJob.job_ref,
      crownJobRef: savedJob.crown_job_ref || savedJob.job_ref,
      crownReference: savedJob.crown_job_ref || savedJob.job_ref,
      job: savedJob
    });
  } catch (err) {
    console.error('Error booking same-day job:', err);
    res.status(500).json({ error: err.message || 'Failed to book transport job' });
  }
});

// 4. Same-Day List Jobs
app.get('/api/sameday/jobs', auth.requireAuth, async (req, res) => {
  try {
    const userId = req.user.role === 'admin' ? null : req.user.id;
    const jobs = await db.listSamedayJobs({ userId, limit: req.query.limit });
    res.json({ jobs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Same-Day Get Specific Job & Tracking Details
app.get('/api/sameday/jobs/:jobRef', auth.requireAuth, async (req, res) => {
  try {
    const job = await db.getSamedayJobByRef(req.params.jobRef);
    if (!job) return res.status(404).json({ error: 'Job not found' });

    if (req.user.role !== 'admin' && String(job.user_id) !== String(req.user.id)) {
      return res.status(403).json({ error: 'Unauthorized to view this job' });
    }

    const events = await db.getSamedayTrackingEvents(req.params.jobRef);
    const pings = await db.getSamedayGpsPings(req.params.jobRef);
    const latestGps = pings.length > 0 ? pings[pings.length - 1] : null;

    res.json({
      job,
      events,
      pings,
      latestGps
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Same-Day Cancel Job
app.post('/api/sameday/jobs/:jobRef/cancel', auth.requireAuth, async (req, res) => {
  try {
    const job = await db.getSamedayJobByRef(req.params.jobRef);
    if (!job) return res.status(404).json({ error: 'Job not found' });

    if (req.user.role !== 'admin' && String(job.user_id) !== String(req.user.id)) {
      return res.status(403).json({ error: 'Unauthorized to cancel this job' });
    }

    const { reason } = req.body;
    const cancelledJob = await db.cancelSamedayJob(req.params.jobRef, reason || 'Cancelled by user');

    sse.broadcast('event_webhook_received', {
      jobRef: req.params.jobRef,
      event: {
        pdeType: 'CANCELLED',
        delSignedBy: 'Cancelled by user',
        delDateTime: new Date().toISOString()
      },
      job: cancelledJob
    });

    res.json({
      success: true,
      message: `Job ${req.params.jobRef} has been cancelled successfully.`,
      job: cancelledJob
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// CROWN SDS WEBHOOK INGESTION
// ==========================================
app.post('/webhooks/crown-sds/events', async (req, res) => {
  try {
    const payload = req.body;
    console.log('[Webhook: Event Received]', JSON.stringify(payload, null, 2));

    const jobRef = payload.JOBREF || payload.Jobref || payload.jobRef;
    if (!jobRef) {
      return res.status(400).json({ success: false, message: 'Missing JOBREF in payload' });
    }

    const savedEvent = await db.saveSamedayTrackingEvent(payload);
    const job = await db.getSamedayJobByRef(jobRef);

    sse.broadcast('event_webhook_received', {
      jobRef,
      event: savedEvent,
      job
    });

    res.status(200).json({
      success: true,
      message: 'Event processed successfully',
      eventId: savedEvent ? savedEvent.id : null
    });
  } catch (err) {
    console.error('Error processing event webhook:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/webhooks/crown-sds/tracking', async (req, res) => {
  try {
    const payload = req.body;
    console.log('[Webhook: GPS Tracking Received]', JSON.stringify(payload, null, 2));

    const jobRef = payload.Jobref || payload.JOBREF || payload.jobRef;
    if (!jobRef) {
      return res.status(400).json({ success: false, message: 'Missing Jobref in payload' });
    }

    const savedPing = await db.saveSamedayGpsPing(payload);
    const job = await db.getSamedayJobByRef(jobRef);

    sse.broadcast('tracking_webhook_received', {
      jobRef,
      gps: savedPing,
      job
    });

    res.status(200).json({
      success: true,
      message: 'GPS tracking position recorded',
      pingId: savedPing ? savedPing.id : null
    });
  } catch (err) {
    console.error('Error processing live tracking webhook:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Dedicated Standalone Same-Day Customer Portal View
app.get('/portal/:slug', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'portal.html'));
});

// ---- static front end + SPA fallback ----
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

initDbAndListen();
async function initDbAndListen() {
  try {
    await db.initDb();
    if (process.env.ADMIN_PASSWORD && db.hasDb) {
      const adminEmail = (process.env.ADMIN_EMAIL || 'ross@moovparcel.com').trim().toLowerCase();
      const existing = await db.getUserByEmail(adminEmail);
      const password_hash = await auth.hashPassword(process.env.ADMIN_PASSWORD);
      if (existing) {
        await db.updateUser(existing.id, { password_hash, role: 'admin' });
        console.log(`[auth] Reset admin password for ${adminEmail} via ADMIN_PASSWORD.`);
      } else {
        await db.createUser({ email: adminEmail, name: 'Ross Jermy', password_hash, role: 'admin' });
        console.log(`[auth] Created admin user ${adminEmail} via ADMIN_PASSWORD.`);
      }
    }
  } catch (e) { console.error('[server] initDb error:', e.message); }
  app.listen(PORT, () => console.log('International Rate Calculator listening on port ' + PORT));
}
