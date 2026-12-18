'use strict';
// The tests run against a real Postgres database, the same engine the deployed app uses.
// Point TEST_DATABASE_URL at a throwaway database: every run drops the tables and rebuilds them.
const { pool } = require('../src/db');

async function resetDatabase() {
  await pool.query('DROP TABLE IF EXISTS sessions, settings, budgets, transactions, categories CASCADE');
}

async function closePool() {
  await pool.end();
}

module.exports = { resetDatabase, closePool };
