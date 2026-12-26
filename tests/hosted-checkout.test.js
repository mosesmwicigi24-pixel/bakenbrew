'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { openHostedCheckout } = require('../hosted-checkout.js');

test('checkout reuses a single durable intent and sends only the recorded order total', async () => {
  const orderCode = 'BB-123456789ABC';
  let intent;
  let initializations = 0;
  const ledger = {
    async reserve(code, reference) {
      assert.equal(code, orderCode);
      if (intent) return { ...intent, created: false };
      intent = { reference, orderCode, amount: 42000, status: 'initializing' };
      return { ...intent, created: true };
    },
    async saveAuthorization(reference, authorizationUrl) {
      assert.equal(reference, intent.reference);
      intent = { ...intent, status: 'pending', authorizationUrl };
      return intent;
    },
  };
  const adapter = {
    async initialize(request) {
      initializations += 1;
      assert.equal(request.amount, 42000);
      assert.equal(request.currency, 'KES');
      assert.equal(request.email, 'fixture@example.test');
      return { reference: request.reference, authorizationUrl: 'https://checkout.paystack.com/sample' };
    },
  };
  const checkout = openHostedCheckout(adapter, ledger);
  const first = await checkout.begin(orderCode, 'fixture@example.test');
  const retry = await checkout.begin(orderCode, 'fixture@example.test');
  assert.equal(initializations, 1);
  assert.deepEqual(retry, first);
  assert.equal(first.status, 'pending');
  assert.equal(Object.hasOwn(first, 'email'), false);
});

test('payment notifications establish origin then require server verification', async () => {
  const original = { reference: 'test-reference', orderCode: 'BB-123456789ABC', amount: 42000, status: 'pending' };
  let receipt;
  let lookups = 0;
  const expected = { reference: original.reference, amount: 42000, currency: 'KES' };
  const adapter = {
    webhookHeader: 'x-paystack-signature',
    verifyWebhook: (bytes, signature) => Buffer.isBuffer(bytes) && signature === 'fixture-signature',
    async verify(request) {
      assert.deepEqual(request, expected);
      return { status: 'success', successful: true, ...expected };
    },
  };
  const ledger = {
    async lookupByReference(reference) {
      lookups += 1;
      return reference === original.reference ? receipt ?? original : null;
    },
    async recordVerification(result) {
      assert.equal(result.amount, original.amount);
      receipt = { ...original, status: 'succeeded' };
      return receipt;
    },
  };
  const checkout = openHostedCheckout(adapter, ledger);
  const event = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: original.reference, amount: 1 } }));
  await assert.rejects(checkout.webhook(event, 'invalid'), { status: 401 });
  assert.equal(lookups, 0);
  await checkout.webhook(event, 'fixture-signature');
  const status = await checkout.verify(original.reference);
  assert.equal(status.status, 'succeeded');
});
