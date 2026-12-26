'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const { Pool } = require('pg');
const { openCafeSettings } = require('../cafe-settings.js');
const { openDomain } = require('../domain.js');
const { createPaystackReference } = require('../paystack.js');
const { openHostedPayments } = require('../payment-ledger.js');

const authUrl = 'https://checkout.paystack.com/sandbox-fixture';

async function fixture(t, { cashBeforeMigration = false } = {}) {
  const databaseUrl = process.env.DATABASE_URL;
  assert.ok(databaseUrl, 'Set DATABASE_URL to a disposable PostgreSQL test service.');
  const schema = 'ledger_test_' + randomBytes(8).toString('hex');
  const admin = new Pool({ connectionString: databaseUrl });
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set('options', [scoped.searchParams.get('options'), `-c search_path=${schema}`].filter(Boolean).join(' '));
  const pools = Array.from({ length: 2 }, () => new Pool({ connectionString: scoped.href }));
  let schemaCreated = false;
  t.after(async () => {
    try {
      await Promise.all(pools.map(pool => pool.end()));
      if (schemaCreated) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  schemaCreated = true;
  const [pool] = pools;
  await openCafeSettings(pool);
  const domain = await openDomain(pool);
  async function createOrder(staff = false) {
    const { order } = await domain.createOrder({
      name: 'Sandbox fixture', service: 'dine_in', items: [{ id: 'flat-white', quantity: 1 }],
    }, createPaystackReference(), staff);
    return order;
  }
  let cashOrder;
  if (cashBeforeMigration) {
    cashOrder = await createOrder(true);
    await domain.updateShift({ action: 'open', amount: 10000 });
    await domain.updateOrder(cashOrder.code, 'collect');
    // Reproduce the original cash-only schema while retaining its real receipt.
    await pool.query(`ALTER TABLE payments DROP CONSTRAINT payments_tender_and_shift,
      DROP COLUMN tender, ALTER COLUMN shift_id SET NOT NULL`);
  }
  const [ledger, alternate] = await Promise.all(pools.map(openHostedPayments));
  return { pool, domain, ledger, alternate, createOrder, cashOrder };
}

function evidence(checkout, status = 'success', overrides = {}) {
  return {
    reference: checkout.reference, amount: checkout.amount, currency: 'KES', mode: 'test', status,
    successful: status === 'success', providerTransactionId: '18446744073709551615', ...overrides,
  };
}

test('reserves one checkout and writes one exact hosted receipt without a till shift', async t => {
  const { pool, domain, ledger, alternate, createOrder } = await fixture(t);
  const order = await createOrder();
  const reservations = await Promise.all([
    ledger.reserve(order.code, createPaystackReference()), alternate.reserve(order.code, createPaystackReference()),
  ]);
  const [checkout] = reservations;
  assert.equal(reservations.filter(item => item.created).length, 1);
  assert.equal(new Set(reservations.map(item => item.reference)).size, 1);
  assert.equal(checkout.status, 'initializing');
  assert.equal(checkout.amount, order.total);
  assert.equal(checkout.currency, 'KES');
  assert.equal(checkout.authorizationUrl, null);
  assert.equal(await ledger.lookupByReference('invalid-but-well-formed'), null);
  await assert.rejects(ledger.saveAuthorization(checkout.reference, 'https://checkout.paystack.com.example.test/fake'), { status: 502 });
  assert.equal((await ledger.saveAuthorization(checkout.reference, authUrl)).authorizationUrl, authUrl);
  assert.equal((await ledger.lookupByOrder(order.code)).status, 'pending');
  await assert.rejects(domain.updateOrder(order.code, 'collect'), { status: 409 });
  await assert.rejects(domain.updateOrder(order.code, 'cancel'), { status: 409 });
  await assert.rejects(ledger.recordVerification(evidence(checkout, 'success', { mode: 'live' })), { status: 400 });
  await assert.rejects(ledger.recordVerification(evidence(checkout, 'success', { amount: order.total + 1 })), { status: 409 });
  await assert.rejects(ledger.recordVerification(evidence(checkout, 'success', { providerTransactionId: null })), { status: 409 });
  assert.equal((await pool.query('SELECT * FROM payments')).rowCount, 0);

  const settled = await Promise.all([
    ledger.recordVerification(evidence(checkout)), alternate.recordVerification(evidence(checkout)),
  ]);
  assert(settled.every(item => item.status === 'succeeded' && item.authorizationUrl === null));
  const receipt = await pool.query('SELECT shift_id, kind, amount, tender FROM payments');
  assert.deepEqual(receipt.rows, [{ shift_id: null, kind: 'receipt', amount: order.total, tender: 'paystack_sandbox' }]);
  await assert.rejects(domain.updateOrder(order.code, 'refund'), { status: 409 });
  await domain.updateOrder(order.code, 'prepare');
  await domain.updateOrder(order.code, 'ready');
  await domain.updateOrder(order.code, 'complete');
  const { metrics } = await domain.dashboard();
  assert.equal(metrics.sales, 0);
  assert.equal(metrics.received, 0);
  assert.equal(metrics.sandboxReceived, order.total);
  const link = await pool.query(`SELECT paystack_checkouts.provider_transaction_id FROM paystack_checkouts
    JOIN payments ON payments.id = paystack_checkouts.payment_id AND payments.order_id = paystack_checkouts.order_id`);
  assert.deepEqual(link.rows, [{ provider_transaction_id: '18446744073709551615' }]);
  assert.equal((await pool.query("SELECT 1 FROM activity WHERE action = 'paystack_sandbox_received' AND actor = 'paystack_sandbox'")).rowCount, 1);
  assert.equal((await ledger.recordVerification(evidence(checkout, 'failed'))).status, 'succeeded');
  assert.equal((await ledger.recordVerification(evidence(checkout, 'reversed'))).status, 'succeeded');
  assert.equal((await pool.query("SELECT 1 FROM paystack_checkouts WHERE review_reason = 'provider_reversed_after_receipt'")).rowCount, 1);
  assert.equal((await ledger.reserve(order.code, createPaystackReference())).created, false);
});

test('ambiguous and stale states keep one intent until definitive failure and preserve any subsequent cash payment', async t => {
  const { pool, domain, ledger, createOrder, cashOrder } = await fixture(t, { cashBeforeMigration: true });
  assert.equal((await pool.query('SELECT tender FROM payments WHERE order_id = $1', [cashOrder.id])).rows[0].tender, 'cash');
  await assert.rejects(ledger.reserve(cashOrder.code, createPaystackReference()), { status: 409 });
  const order = await createOrder();
  const checkout = await ledger.reserve(order.code, createPaystackReference());
  assert.equal((await ledger.markReview(checkout.reference)).status, 'needs_review');
  assert.equal((await ledger.recordVerification(evidence(checkout, 'pending'))).status, 'needs_review');
  const failed = await ledger.recordVerification(evidence(checkout, 'abandoned'));
  assert.equal(failed.status, 'failed');
  assert.equal((await ledger.recordVerification(evidence(checkout, 'pending'))).status, 'failed');
  assert.equal((await ledger.saveAuthorization(checkout.reference, authUrl)).authorizationUrl, null);
  await domain.updateOrder(order.code, 'collect');
  await assert.rejects(ledger.recordVerification(evidence(checkout)), { status: 409 });
  await assert.rejects(ledger.recordVerification(evidence(checkout)), { status: 409 });
  assert.equal((await ledger.lookupByOrder(order.code)).status, 'needs_review');
  assert.equal((await ledger.recordVerification(evidence(checkout, 'failed'))).status, 'needs_review');
  assert.deepEqual((await pool.query('SELECT tender FROM payments WHERE order_id = $1', [order.id])).rows, [{ tender: 'cash' }]);
  assert.equal((await pool.query("SELECT 1 FROM activity WHERE action = 'paystack_sandbox_collection_conflict'")).rowCount, 1);
  await assert.rejects(pool.query("UPDATE payments SET shift_id = NULL WHERE order_id = $1", [order.id]), { code: '23514' });
  await assert.rejects(pool.query("UPDATE payments SET tender = 'paystack_sandbox' WHERE order_id = $1", [order.id]), { code: '23514' });
});

test('a cancelled order and a reused provider transaction cannot produce hosted receipts', async t => {
  const { domain, pool, ledger, alternate, createOrder } = await fixture(t);
  const order = await createOrder();
  const checkout = await ledger.reserve(order.code, createPaystackReference());
  await ledger.recordVerification(evidence(checkout, 'failed', { providerTransactionId: '41' }));
  await domain.updateOrder(order.code, 'cancel');
  await assert.rejects(ledger.recordVerification(evidence(checkout, 'success', { providerTransactionId: '41' })), { status: 409 });
  assert.equal((await ledger.lookupByReference(checkout.reference)).status, 'needs_review');
  const rows = await Promise.all([createOrder(), createOrder()]);
  const [first, second] = await Promise.all(rows.map(row => ledger.reserve(row.code, createPaystackReference())));
  const outcomes = await Promise.allSettled([
    ledger.recordVerification(evidence(first, 'success', { providerTransactionId: '12' })),
    alternate.recordVerification(evidence(second, 'success', { providerTransactionId: '12' })),
  ]);
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find(item => item.status === 'rejected').reason.status, 409);
  assert.equal((await pool.query("SELECT 1 FROM payments WHERE tender = 'paystack_sandbox'")).rowCount, 1);
  assert.equal((await pool.query("SELECT 1 FROM paystack_checkouts WHERE provider_transaction_id = '12'")).rowCount, 1);
  assert.equal((await pool.query('SELECT 1 FROM payments WHERE order_id = $1', [order.id])).rowCount, 0);
});
