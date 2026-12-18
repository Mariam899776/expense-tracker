// Database layer: Postgres. The deployed app runs on a free Neon database; any Postgres
// works locally, and DATABASE_URL is the only thing that changes between the two.
'use strict';
const { Pool, types } = require('pg');

// COUNT(*) and SUM() come back as bigint/numeric, which node-postgres hands over as strings.
// This app does arithmetic on those numbers, so read them as numbers.
types.setTypeParser(20, (v) => Number(v)); // int8
types.setTypeParser(1700, (v) => Number(v)); // numeric

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
if (!connectionString) {
  throw new Error('DATABASE_URL is not set. Point it at a Postgres database, for example the one Neon gives you.');
}

const needsSsl = /neon\.tech|sslmode=require|render\.com|supabase/.test(connectionString);
const pool = new Pool({
  connectionString,
  max: Number(process.env.PGPOOL_MAX || 5),
  idleTimeoutMillis: 10_000,
  ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
});

// The queries below were written with ? placeholders. Postgres wants $1, $2, ..., so they are
// numbered here in one place rather than rewriting every query. Quoted strings are skipped so a
// literal question mark inside SQL text stays put.
function toPg(sql) {
  let out = '';
  let n = 0;
  let inString = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") { inString = !inString; out += ch; continue; }
    if (ch === '?' && !inString) { n += 1; out += '$' + n; continue; }
    out += ch;
  }
  return out;
}

const db = {
  prepare(sql) {
    const text = toPg(sql);
    return {
      async get(...args) {
        const r = await pool.query(text, args);
        return r.rows[0];
      },
      async all(...args) {
        const r = await pool.query(text, args);
        return r.rows;
      },
      async run(...args) {
        const r = await pool.query(text, args);
        return { changes: r.rowCount, lastInsertRowid: r.rows[0] ? r.rows[0].id : undefined };
      },
    };
  },
  // Multi-statement SQL, used by the reset and wipe routes.
  async exec(sql) {
    await pool.query(sql);
  },
  pool,
};

const DEFAULT_CATEGORIES = [
  // expenses
  ['Groceries', 'expense', '#10b981', 'cart'],
  ['Rent & Housing', 'expense', '#6366f1', 'home'],
  ['Transport', 'expense', '#f59e0b', 'car'],
  ['Dining Out', 'expense', '#ef4444', 'food'],
  ['Utilities', 'expense', '#0ea5e9', 'bolt'],
  ['Health', 'expense', '#ec4899', 'health'],
  ['Shopping', 'expense', '#8b5cf6', 'bag'],
  ['Entertainment', 'expense', '#14b8a6', 'film'],
  ['Education', 'expense', '#f97316', 'book'],
  ['Other', 'expense', '#64748b', 'tag'],
  // income
  ['Salary', 'income', '#22c55e', 'cash'],
  ['Freelance', 'income', '#84cc16', 'laptop'],
  ['Other Income', 'income', '#a3e635', 'tag'],
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('expense','income')),
  color TEXT NOT NULL DEFAULT '#0ea5e9',
  icon TEXT NOT NULL DEFAULT 'tag',
  UNIQUE(name, kind)
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('expense','income')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  category_id INTEGER NOT NULL REFERENCES categories(id),
  date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT 'cash' CHECK (method IN ('cash','wallet','bank','card')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date);
CREATE INDEX IF NOT EXISTS idx_tx_cat ON transactions(category_id);

CREATE TABLE IF NOT EXISTS budgets (
  month TEXT NOT NULL,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  PRIMARY KEY (month, category_id)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Sessions live in the database, not in the process, because the deployed app runs as
-- short-lived functions: an in-memory session would be forgotten between requests.
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  expires_at BIGINT NOT NULL
);
`;

function monthKey(d) { return d.slice(0, 7); }

async function seedCategories() {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM categories').get();
  if (row.n > 0) return;
  for (const c of DEFAULT_CATEGORIES) {
    await db.prepare('INSERT INTO categories (name, kind, color, icon) VALUES (?,?,?,?)').run(...c);
  }
}

// Deterministic-ish demo data so a fresh deploy looks alive.
async function seedDemoData() {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM transactions').get();
  if (row.n > 0) return;
  const cats = await db.prepare('SELECT id, name, kind FROM categories').all();
  const byName = Object.fromEntries(cats.map(c => [c.name, c.id]));
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const rand = mulberry32(20261203);
  const pick = arr => arr[Math.floor(rand() * arr.length)];

  const expenseSeeds = [
    ['Groceries', [900, 4200], ['Carrefour run', 'Weekly groceries', 'Vegetables & fruit', 'Bakery & dairy'], ['cash', 'card']],
    ['Rent & Housing', [650000, 650000], ['Monthly rent'], ['bank']],
    ['Transport', [3000, 22000], ['Uber ride', 'Metro & microbus', 'Fuel top-up'], ['cash', 'wallet']],
    ['Dining Out', [4500, 38000], ['Dinner with friends', 'Coffee & snacks', 'Friday lunch'], ['card', 'wallet', 'cash']],
    ['Utilities', [15000, 62000], ['Electricity bill', 'Home internet', 'Mobile recharge', 'Water & gas'], ['wallet', 'card']],
    ['Health', [8000, 55000], ['Pharmacy', 'Dentist visit', 'Lab tests'], ['cash', 'card']],
    ['Shopping', [12000, 95000], ['New running shoes', 'T-shirts', 'Phone case'], ['card']],
    ['Entertainment', [5000, 30000], ['Cinema tickets', 'Streaming subscription', 'PlayStation top-up'], ['card', 'wallet']],
    ['Education', [10000, 80000], ['Online course', 'Technical books'], ['card']],
  ];

  // One transaction for the whole seed, so a half-filled demo month is never visible.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ins = 'INSERT INTO transactions (type, amount_cents, category_id, date, note, method) VALUES ($1,$2,$3,$4,$5,$6)';
    const add = (...args) => client.query(ins, args);

    for (let m = 5; m >= 0; m--) {
      const d = new Date(now.getFullYear(), now.getMonth() - m, 1);
      const y = d.getFullYear(), mo = d.getMonth();
      const daysInMonth = new Date(y, mo + 1, 0).getDate();
      const maxDay = m === 0 ? now.getDate() : daysInMonth;

      // salary on the 1st
      await add('income', 2850000, byName['Salary'], `${y}-${pad(mo + 1)}-01`, 'Monthly salary', 'bank');
      if (rand() > 0.5) await add('income', Math.round((30000 + rand() * 90000) / 50) * 50, byName['Freelance'], `${y}-${pad(mo + 1)}-${pad(Math.min(maxDay, 3 + Math.floor(rand() * 20)))}`, 'Freelance project', 'bank');

      await add('expense', 650000, byName['Rent & Housing'], `${y}-${pad(mo + 1)}-02`, 'Monthly rent', 'bank');

      for (const [cat, [lo, hi], notes, methods] of expenseSeeds) {
        if (cat === 'Rent & Housing') continue;
        const n = 2 + Math.floor(rand() * 5);
        for (let i = 0; i < n; i++) {
          const day = 1 + Math.floor(rand() * maxDay);
          const amt = Math.round((lo + rand() * (hi - lo)) / 50) * 50;
          await add('expense', amt, byName[cat], `${y}-${pad(mo + 1)}-${pad(day)}`, pick(notes), pick(methods));
        }
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Tiny seeded PRNG so demo data is stable across fresh deploys.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function getSetting(key, fallback) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

async function setSetting(key, value) {
  await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

// The schema and the demo data are set up once per cold start, and every request waits on this
// same promise, so the first request after a deploy is the only one that pays for it.
let readyPromise = null;
function ready() {
  if (!readyPromise) {
    readyPromise = (async () => {
      await db.exec(SCHEMA);
      await seedCategories();
      if (process.env.SEED_DEMO !== '0') await seedDemoData();
    })().catch((err) => {
      readyPromise = null; // let the next request try again
      throw err;
    });
  }
  return readyPromise;
}

module.exports = { db, pool, ready, monthKey, getSetting, setSetting, seedCategories, seedDemoData };
