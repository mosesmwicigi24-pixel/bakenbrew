'use strict';

const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { createPaystackReference, openPaystack, PaystackError } = require('../paystack.js');

const secretKey = 'sk_test_fixtureonly';
const webhookSigningSecret = 'whsec_fixture-only';
const callbackUrl = 'https://cafe.example.test/payment/return';
const order = { reference: 'bb-test.1=retry', currency: 'KES', amount: 87550 };
const payer = { ...order, email: 'customer@example.test' };
const authorizationUrl = 'https://checkout.paystack.com/unit-test-checkout';
const harness = (request, config = {}) => openPaystack({ secretKey, callbackUrl, request, ...config });
const ok = data => Response.json({ status: true, data });
const denial = code => error => error instanceof PaystackError && error.code === code;

function verified(overrides = {}) {
  return { ...order, domain: 'test', status: 'success', id: 381, channel: 'mobile_money', ...overrides };
}

test('the configuration defaults to sandbox, keeps secrets out of errors, and makes valid random references', () => {
  assert.throws(() => openPaystack({ secretKey: 'sk_live_fixtureonly', callbackUrl }), error => {
    assert.doesNotMatch(String(error), /fixtureonly/);
    return denial('configuration')(error);
  });
  assert.doesNotThrow(() => harness(undefined, { secretKey: 'sk_live_fixtureonly', allowLive: true }));
  assert.throws(() => harness(undefined, { secretKey: 'sk_live_fixtureonly', allowLive: 'true' }), denial('configuration'));
  assert.throws(() => harness(undefined, { callbackUrl: 'http://cafe.example.test/return' }), denial('configuration'));
  assert.throws(() => harness(undefined, { callbackUrl: 'https://guest@example.test/return' }), denial('configuration'));
  assert.throws(() => harness(undefined, { callbackUrl: callbackUrl + '#fragment' }), denial('configuration'));
  assert.throws(() => harness(undefined, { webhookSigningSecret: 'sk_test_incorrectkeytype' }), denial('configuration'));
  const first = createPaystackReference();
  assert.match(first, /^bb-[a-f0-9]{32}$/);
  assert.notEqual(first, createPaystackReference());
});

test('initialization sends exact minor units and the configured callback to the hosted provider endpoint', async () => {
  const paystack = harness(async (url, options) => {
    assert.equal(url, 'https://api.paystack.co/transaction/initialize');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer ' + secretKey);
    assert.equal(options.headers['content-type'], 'application/json');
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(options.body), {
      reference: order.reference, amount: '87550', currency: 'KES', email: payer.email,
      channels: ['card', 'mobile_money'], callback_url: callbackUrl,
    });
    return ok({ authorization_url: authorizationUrl, reference: order.reference });
  });
  const response = await paystack.initialize({ ...payer, callbackUrl: 'https://unexpected.example.test/' });
  assert.deepEqual(response, { authorizationUrl, reference: order.reference });
});

test('initialization rejects invalid order fields, provider references, and untrusted checkout origins', async () => {
  let calls = 0;
  const paystack = harness(async () => {
    calls += 1;
    return ok({ reference: order.reference, authorization_url: authorizationUrl });
  });
  for (const invalid of [
    { reference: '..' }, { reference: 'invalid_reference' }, { currency: 'USD' }, { amount: 0 },
    { amount: '87550' }, { amount: 101.25 }, { email: 'wrong-email' }, { channels: ['bank'] },
    { channels: [,'card'] }, { channels: ['card', 'card'] }, { channels: [] },
  ]) {
    await assert.rejects(paystack.initialize({ ...payer, ...invalid }), denial('invalid_input'));
  }
  assert.equal(calls, 0);
  for (const data of [
    { authorization_url: authorizationUrl, reference: 'another-payment' },
    { authorization_url: 'https://checkout.paystack.com.example.test/link', reference: order.reference },
    { authorization_url: 'https://checkout.paystack.com@example.test/link', reference: order.reference },
    { authorization_url: 'https://guest@checkout.paystack.com/link', reference: order.reference },
    { authorization_url: 'http://checkout.paystack.com/link', reference: order.reference },
  ]) {
    await assert.rejects(harness(async () => ok(data)).initialize(payer), denial('invalid_response'));
  }
});

test('verification separates provider request success from payment success and preserves exact provider IDs', async () => {
  const paystack = harness(async (url, options) => {
    assert.equal(url, 'https://api.paystack.co/transaction/verify/bb-test.1%3Dretry');
    assert.equal(options.method, 'GET');
    assert.equal(options.body, undefined);
    const data = JSON.stringify(verified()).replace('"id":381', '"id":18446744073709551615');
    return new Response(`{"status":true,"data":${data}}`);
  });
  assert.deepEqual(await paystack.verify(order), {
    ...order, mode: 'test', status: 'success', successful: true, providerTransactionId: '18446744073709551615', channel: 'mobile_money',
  });
  const unsettled = harness(async () => ok(verified({ status: 'pending' })));
  assert.equal((await unsettled.verify(order)).successful, false);
  const reversed = harness(async () => ok(verified({ status: 'reversed' })));
  assert.equal((await reversed.verify(order)).successful, false);
});

test('verification fails closed on identity or environment differences and unknown provider statuses', async () => {
  for (const mismatch of [
    { amount: 87551 }, { amount: '87550' }, { currency: 'USD' }, { reference: 'another-payment' },
    { domain: 'live' }, { domain: undefined },
  ]) {
    const paystack = harness(async () => ok(verified(mismatch)));
    await assert.rejects(paystack.verify(order), denial('verification_mismatch'));
  }
  for (const invalid of [{ status: 'paid' }, { id: '18446744073709551616' }]) {
    await assert.rejects(harness(async () => ok(verified(invalid))).verify(order), denial('invalid_response'));
  }
  const rejected = harness(async () => Response.json({ status: false, data: verified() }));
  await assert.rejects(rejected.verify(order), denial('invalid_response'));
});

test('HTTP and timeout errors do not leak provider messages, credentials, or customer data', async () => {
  const notPresent = harness(async () => new Response(secretKey + payer.email, { status: 404 }));
  await assert.rejects(notPresent.verify(order), error => {
    assert.doesNotMatch(String(error), /fixtureonly|customer@example/);
    return denial('not_found')(error);
  });
  const networkFailure = harness(async () => { throw new Error(secretKey + payer.email); });
  await assert.rejects(networkFailure.initialize(payer), error => {
    assert.doesNotMatch(String(error), /fixtureonly|customer@example/);
    return denial('unavailable')(error);
  });
  const stalled = harness(async (_, { signal }) => delay(1000, new Response(), { signal }), { timeoutMs: 10 });
  await assert.rejects(stalled.initialize(payer), denial('timeout'));
});

test('legacy webhook HMAC verifies exact raw bytes and rejects malformed signatures', () => {
  const paystack = harness(async () => assert.fail('webhook verification must not call the provider'));
  const raw = Buffer.from('{ "event":"charge.success", "label":"Caffee ☕" }\n');
  const signature = createHmac('sha512', secretKey).update(raw).digest('hex');
  assert.equal(paystack.webhookHeader, 'x-paystack-signature');
  assert.equal(paystack.verifyWebhook(raw, signature), true);
  assert.equal(paystack.verifyWebhook(Buffer.from(JSON.stringify(JSON.parse(raw))), signature), false);
  assert.equal(paystack.verifyWebhook(raw.toString(), signature), false);
  assert.equal(paystack.verifyWebhook(raw, [signature]), false);
  assert.equal(paystack.verifyWebhook(raw, signature.slice(1)), false);
  assert.equal(paystack.verifyWebhook(raw, 'z'.repeat(128)), false);
});

test('timestamped webhook HMAC uses the dedicated secret and rejects replay beyond five minutes', () => {
  const paystack = harness(async () => assert.fail('webhook verification must not call the provider'), { webhookSigningSecret });
  const raw = new Uint8Array(Buffer.from('{ "event":"charge.success" }'));
  const now = Math.floor(Date.now() / 1000);
  const sign = (timestamp, secret = webhookSigningSecret) =>
    createHmac('sha512', secret).update(timestamp + '.').update(raw).digest('hex');
  const valid = `t=${now},v1=whk_old:${'0'.repeat(128)},v2=ignored,v1=whk_current:${sign(now)}`;
  assert.equal(paystack.webhookHeader, 'paystack-signature');
  assert.equal(paystack.verifyWebhook(raw, valid), true);
  assert.equal(paystack.verifyWebhook(Buffer.from('{}'), valid), false);
  assert.equal(paystack.verifyWebhook(raw, `t=${now + 1},${valid}`), false);
  assert.equal(paystack.verifyWebhook(raw, createHmac('sha512', secretKey).update(raw).digest('hex')), false);
  assert.equal(paystack.verifyWebhook(raw, `t=${now},v1=whk_current:${sign(now, secretKey)}`), false);
  for (const timestamp of [now - 301, now + 302]) {
    assert.equal(paystack.verifyWebhook(raw, `t=${timestamp},v1=whk_current:${sign(timestamp)}`), false);
  }
});
