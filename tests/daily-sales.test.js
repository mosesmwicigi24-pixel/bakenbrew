'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const { Pool } = require('pg');
const { openDomain } = require('../domain.js');
const { dailySales } = require('../daily-sales.js');

async function fixture(t) {
  const databaseUrl = process.env.DATABASE_URL;
  assert.ok(databaseUrl, 'Set DATABASE_URL to a disposable PostgreSQL test service.');
  const schema = 'sales_report_test_' + randomBytes(8).toString('hex');
  const admin = new Pool({ connectionString: databaseUrl });
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set('options', [scoped.searchParams.get('options'),
    `-c search_path=${schema}`, '-c timezone=America/Los_Angeles'].filter(Boolean).join(' '));
  const pool = new Pool({ connectionString: scoped.href });
  let schemaCreated = false;
  t.after(async () => {
    try {
      await pool.end();
      if (schemaCreated) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  schemaCreated = true;
  await openDomain(pool);
  const { rows: [shift] } = await pool.query('INSERT INTO shifts (opening) VALUES (0) RETURNING id');
  return { pool, shift };
}

async function insertOrder(pool, shift, {
  code, channel = 'web', total, tender = 'cash', receivedAt, completedAt = [], refundedAt,
}) {
  const { rows: [order] } = await pool.query(`INSERT INTO orders (code, name, channel, service, status, total, idempotency_key, fingerprint)
    VALUES ($1, 'customer-name-sentinel', $2, 'pickup', $3, $4, $1, 'fixture') RETURNING id`,
  [code, channel, completedAt.length ? 'completed' : refundedAt ? 'cancelled' : 'submitted', total]);
  if (receivedAt) {
    await pool.query(`INSERT INTO payments (order_id, shift_id, kind, amount, created_at, tender)
      VALUES ($1, $2, 'receipt', $3, $4, $5)`, [order.id, tender === 'cash' ? shift.id : null, total, receivedAt, tender]);
  }
  for (const stamp of completedAt) {
    await pool.query("INSERT INTO activity (subject, action, created_at) VALUES ($1, 'order_complete', $2)", [code, stamp]);
  }
  if (refundedAt) {
    await pool.query(`INSERT INTO payments (order_id, shift_id, kind, amount, created_at, tender)
      VALUES ($1, $2, 'refund', $3, $4, 'cash')`, [order.id, shift.id, total, refundedAt]);
  }
}

const zero = {
  completedOrders: 0, recognizedGross: 0, recognizedRefunds: 0, recognizedNet: 0,
  cashReceipts: 0, cashRefunds: 0, cashNet: 0, sandboxReceipts: 0, sandboxReceiptCount: 0,
};

test('validates real inclusive dates and caps the reporting period at 93 days', async () => {
  const noQuery = { query() { assert.fail('Invalid dates should not query PostgreSQL.'); } };
  for (const invalid of [
    { from: '2026-02-29', to: '2026-03-01' }, { from: '2026-4-01', to: '2026-04-01' },
    { from: '0000-01-01', to: '0000-01-01' }, { from: '2027-01-02', to: '2027-01-01' },
    { from: '2027-01-01', to: '2027-04-04' }, { from: '2027-01-01T00:00:00Z', to: '2027-01-01' },
  ]) {
    await assert.rejects(dailySales(noQuery, invalid), { status: 400 });
  }
  const emptyPool = { query: async () => ({ rows: [] }) };
  const report = await dailySales(emptyPool, { from: '2027-01-01', to: '2027-04-03' });
  assert.equal(report.days.length, 93);
  assert.deepEqual(report.days.at(-1), { date: '2027-04-03', ...zero });
  assert.deepEqual(report.byChannel, [{ channel: 'web', ...zero }, { channel: 'counter', ...zero }]);
  assert.equal((await dailySales(emptyPool, { from: '2028-02-29', to: '2028-02-29' })).days.length, 1);
});

test('Nairobi report separates first completion, cash receipt, refund, and sandbox activity', async t => {
  const { pool, shift } = await fixture(t);
  const insert = fields => insertOrder(pool, shift, fields);
  await insert({ code: 'BB-fixture-website', total: 35000, receivedAt: '2026-12-20T20:59:00Z',
    completedAt: ['2026-12-22T07:00:00Z', '2026-12-20T21:02:00Z'], refundedAt: '2026-12-21T21:05:00Z' });
  await insert({ code: 'BB-fixture-unfulfilled', channel: 'counter', total: 18000, receivedAt: '2026-12-20T21:00:00Z',
    refundedAt: '2026-12-21T03:00:00Z' });
  await insert({ code: 'BB-fixture-historical', channel: 'counter', total: 32000, receivedAt: '2026-12-19T17:00:00Z',
    completedAt: ['2026-12-19T23:00:00Z', '2026-12-21T23:30:00Z'], refundedAt: '2026-12-21T22:00:00Z' });
  await insert({ code: 'BB-fixture-sandbox', tender: 'paystack_sandbox', total: 45000, receivedAt: '2026-12-20T21:03:00Z',
    completedAt: ['2026-12-21T10:00:00Z'] });
  await insert({ code: 'BB-fixture-counter', channel: 'counter', total: 22000, receivedAt: '2026-12-21T21:00:00Z',
    completedAt: ['2026-12-21T21:01:00Z'] });
  await insert({ code: 'BB-fixture-upper-bound', total: 10000, receivedAt: '2026-12-23T21:00:00Z',
    completedAt: ['2026-12-23T21:01:00Z'] });
  await insert({ code: 'BB-fixture-missing-cash', total: 1000, completedAt: ['2026-12-21T19:00:00Z'] });

  const report = await dailySales(pool, { from: '2026-12-21', to: '2026-12-23' });
  assert.deepEqual(report, {
    from: '2026-12-21', to: '2026-12-23', timezone: 'Africa/Nairobi', currency: 'KES',
    totals: {
      completedOrders: 2, recognizedGross: 57000, recognizedRefunds: 67000, recognizedNet: -10000,
      cashReceipts: 40000, cashRefunds: 85000, cashNet: -45000, sandboxReceipts: 45000, sandboxReceiptCount: 1,
    },
    days: [
      { date: '2026-12-21', ...zero, completedOrders: 1, recognizedGross: 35000, recognizedNet: 35000,
        cashReceipts: 18000, cashRefunds: 18000, sandboxReceipts: 45000, sandboxReceiptCount: 1 },
      { date: '2026-12-22', ...zero, completedOrders: 1, recognizedGross: 22000, recognizedRefunds: 67000,
        recognizedNet: -45000, cashReceipts: 22000, cashRefunds: 67000, cashNet: -45000 },
      { date: '2026-12-23', ...zero },
    ],
    byChannel: [
      { channel: 'web', ...zero, completedOrders: 1, recognizedGross: 35000, recognizedRefunds: 35000,
        cashRefunds: 35000, cashNet: -35000, sandboxReceipts: 45000, sandboxReceiptCount: 1 },
      { channel: 'counter', ...zero, completedOrders: 1, recognizedGross: 22000, recognizedRefunds: 32000,
        recognizedNet: -10000, cashReceipts: 40000, cashRefunds: 50000, cashNet: -10000 },
    ],
  });
  assert.doesNotMatch(JSON.stringify(report), /customer-name-sentinel|BB-fixture/);
});
