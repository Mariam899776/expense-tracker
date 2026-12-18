// Admin auth + handlers: first-run password setup (PBKDF2), bearer sessions.
'use strict';
const crypto = require('node:crypto');
const { db, getSetting, setSetting } = require('./db');

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

// stricter limiter for login attempts: ip -> {count, reset}
const loginBuckets = new Map();
function loginLimited(ip) {
  const now = Date.now();
  let b = loginBuckets.get(ip);
  if (!b || now > b.reset) { b = { count: 0, reset: now + 5 * 60_000 }; loginBuckets.set(ip, b); }
  b.count++;
  return b.count > 10;
}

function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex');
  return { salt, hash };
}

async function isSet() { return !!(await getSetting('admin_password_hash', '')); }

// The first password may only be created from this machine, or with the deployment's
// ADMIN_SETUP_TOKEN, so a fresh deployment cannot be claimed by its first visitor while a
// local run still works out of the box.
async function firstRunAllowed(ip, setupToken) {
  // From this machine: yes, so a fresh clone works out of the box. From anywhere else: only
  // with the deployment's ADMIN_SETUP_TOKEN.
  if (isLoopback(ip)) return true;
  const expected = process.env.ADMIN_SETUP_TOKEN || '';
  if (!expected) return false;
  const a = crypto.createHash('sha256').update(String(setupToken || '')).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function isLoopback(ip) {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

async function login(password, opts = {}) {
  if (!password || typeof password !== 'string' || password.length < 4 || password.length > 100) {
    return { error: 'Password must be 4-100 characters.' };
  }
  if (!(await isSet())) {
    if (!(await firstRunAllowed(opts.ip, opts.setupToken))) {
      return { status: 403, error: 'This deployment has no admin yet. Set ADMIN_SETUP_TOKEN and enter it, or create the password from this machine.' };
    }
    const { salt, hash } = hashPassword(password);
    await setSetting('admin_password_hash', hash);
    await setSetting('admin_password_salt', salt);
  }
  const salt = await getSetting('admin_password_salt', '');
  const expected = await getSetting('admin_password_hash', '');
  const { hash } = hashPassword(password, salt);
  const ok = crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(expected, 'hex'));
  if (!ok) return { error: 'Wrong password.' };
  const token = crypto.randomBytes(24).toString('hex');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  await db.prepare('INSERT INTO sessions (token, expires_at) VALUES (?, ?)').run(token, expiresAt);
  // Expired sessions are of no use to anyone; clear them out on each sign-in.
  await db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  return { token, firstRun: false };
}

async function check(req) {
  const h = req.headers['authorization'] || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return false;
  const row = await db.prepare('SELECT expires_at FROM sessions WHERE token = ?').get(token);
  if (!row) return false;
  if (Date.now() > Number(row.expires_at)) {
    await db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return false;
  }
  return true;
}

async function logout(req) {
  const h = req.headers['authorization'] || '';
  if (h.startsWith('Bearer ')) await db.prepare('DELETE FROM sessions WHERE token = ?').run(h.slice(7));
}

async function stats() {
  const tx = await db.prepare(`SELECT COUNT(*) AS n,
    COALESCE(SUM(CASE WHEN type='income' THEN amount_cents END),0) AS inc,
    COALESCE(SUM(CASE WHEN type='expense' THEN amount_cents END),0) AS exp,
    MIN(date) AS first_date, MAX(date) AS last_date FROM transactions`).get();
  const cats = (await db.prepare('SELECT COUNT(*) AS n FROM categories').get()).n;
  const budgets = (await db.prepare('SELECT COUNT(*) AS n FROM budgets').get()).n;
  const topCats = await db.prepare(`SELECT c.name, c.color, SUM(t.amount_cents) AS total
    FROM transactions t JOIN categories c ON c.id=t.category_id
    WHERE t.type='expense' GROUP BY c.id, c.name, c.color ORDER BY total DESC LIMIT 5`).all();
  const active = (await db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?').get(Date.now())).n;
  return {
    transactions: tx.n,
    income_cents: tx.inc,
    expense_cents: tx.exp,
    first_date: tx.first_date, last_date: tx.last_date,
    categories: cats, budgets,
    top_categories: topCats,
    active_sessions: active,
    started_at: STARTED_AT,
  };
}

const STARTED_AT = new Date().toISOString();

// Change the admin password from the dashboard: the current password has to match, so a
// borrowed session alone cannot lock the owner out of their own admin.
function changePassword(current, next) {
  if (!isSet()) return { status: 400, error: 'No admin password is set yet.' };
  if (typeof current !== 'string' || !current) return { status: 400, error: 'Enter the current password.' };
  if (typeof next !== 'string' || next.length < 4 || next.length > 100) {
    return { status: 400, error: 'The new password must be 4-100 characters.' };
  }
  const salt = getSetting('admin_password_salt', '');
  const expected = getSetting('admin_password_hash', '');
  const { hash } = hashPassword(current, salt);
  const a = Buffer.from(hash, 'hex'), b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { status: 401, error: 'Wrong password.' };
  const fresh = hashPassword(next);
  setSetting('admin_password_salt', fresh.salt);
  setSetting('admin_password_hash', fresh.hash);
  sessions.clear();
  return { ok: true };
}

module.exports = { login, check, logout, stats, isSet, loginLimited, firstRunAllowed, changePassword };
