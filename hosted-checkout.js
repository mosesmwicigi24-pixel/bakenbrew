'use strict';

const { UserError, requireInput } = require('./domain.js');
const { createPaystackReference } = require('./paystack.js');

function visible(intent) {
  const { reference, orderCode, status, authorizationUrl } = intent;
  return { reference, orderCode, status, authorizationUrl: authorizationUrl ?? null };
}

function openHostedCheckout(adapter, ledger) {
  async function begin(orderCode, email) {
    requireInput(typeof email === 'string' && email.trim().length <= 254 &&
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()), 'Enter an email address for sandbox checkout.');
    const intent = await ledger.reserve(orderCode, createPaystackReference());
    if (!intent.created) return visible(intent);

    let checkout;
    try {
      checkout = await adapter.initialize({
        reference: intent.reference, email: email.trim(), amount: intent.amount,
        currency: 'KES', channels: ['card', 'mobile_money'],
      });
    } catch {
      await ledger.markReview(intent.reference);
      throw new UserError(502, 'Sandbox checkout could not be confirmed. Check the existing payment before trying to pay again.');
    }

    return visible(await ledger.saveAuthorization(intent.reference, checkout.authorizationUrl));
  }

  async function reconcile(intent) {
    if (intent.status === 'succeeded') return visible(intent);
    let result;
    try {
      result = await adapter.verify({ reference: intent.reference, amount: intent.amount, currency: 'KES' });
    } catch {
      throw new UserError(502, 'Sandbox payment verification is temporarily unavailable. Try checking it again.');
    }
    return visible(await ledger.recordVerification(result));
  }

  async function verify(reference) {
    const intent = await ledger.lookupByReference(reference);
    requireInput(intent, 'Sandbox checkout not found.', 404);
    return reconcile(intent);
  }

  async function webhook(rawBody, signature) {
    requireInput(adapter.verifyWebhook(rawBody, signature), 'Invalid payment notification signature.', 401);
    let event;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new UserError(400, 'Invalid payment notification.');
    }
    const reference = event?.data?.reference;
    if (event?.event !== 'charge.success' || typeof reference !== 'string' || reference.length > 100) return;
    const intent = await ledger.lookupByReference(reference);
    if (intent) await reconcile(intent);
  }

  return { begin, verify, webhook, webhookHeader: adapter.webhookHeader };
}

module.exports = { openHostedCheckout };
