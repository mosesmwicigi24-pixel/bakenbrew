'use strict';

const { UserError, requireInput } = require('./domain.js');
const { hostedPaymentSchema } = require('./hosted-payment-schema.js');

const referencePattern = /^[a-z0-9][a-z0-9.=-]{0,99}$/i;
const orderCodePattern = /^[a-z0-9-]{1,80}$/i;
const payableOrderStatuses = new Set(['submitted', 'preparing', 'ready']);
const terminalFailures = new Set(['abandoned', 'failed']);
const providerStatuses = new Set(['abandoned', 'failed', 'ongoing', 'pending', 'processing', 'queued', 'reversed', 'success']);
const maximumProviderId = '18446744073709551615';
const providerActor = 'paystack_sandbox';

async function one(connection, sql, values) {
  return (await connection.query(sql, values)).rows[0];
}

function checkoutForClient(row) {
  return row ? {
    reference: row.reference, orderCode: row.code, amount: row.expected_amount, currency: row.currency,
    status: row.status, authorizationUrl: row.status === 'pending' ? row.authorization_url : null,
  } : null;
}

function validateReference(value) {
  requireInput(typeof value === 'string' && referencePattern.test(value), 'Enter a valid payment reference.');
}

function validateOrderCode(value) {
  requireInput(typeof value === 'string' && orderCodePattern.test(value), 'Order not found.', 404);
}

function checkoutUrl(value) {
  let url;
  if (typeof value === 'string') {
    try { url = new URL(value); } catch { /* Invalid provider URL. */ }
  }
  requireInput(url?.origin === 'https://checkout.paystack.com' && !url.username && !url.password && url.pathname !== '/',
    'Paystack did not return a valid checkout link.', 502);
  return url.href;
}

function verifyEvidence(verified) {
  requireInput(verified && typeof verified === 'object' && verified.mode === 'test', 'Sandbox payment verification is required.');
  validateReference(verified.reference);
  requireInput(verified.currency === 'KES' && Number.isSafeInteger(verified.amount) && verified.amount > 0,
    'Paystack verification did not match the expected payment.', 409);
  requireInput(providerStatuses.has(verified.status) && verified.successful === (verified.status === 'success'),
    'Paystack verification did not return a recognized payment state.', 409);
  const id = verified.providerTransactionId ?? null;
  requireInput(id === null || (typeof id === 'string' && /^(0|[1-9]\d{0,19})$/.test(id) &&
    (id.length < maximumProviderId.length || id <= maximumProviderId)), 'Paystack returned an invalid transaction ID.', 409);
  requireInput(!verified.successful || id !== null, 'Paystack did not confirm the provider transaction ID.', 409);
  return id;
}

async function openHostedPayments(pool) {
  async function transaction(work) {
    const connection = await pool.connect();
    let rollbackError;
    try {
      await connection.query('BEGIN');
      const result = await work(connection);
      await connection.query('COMMIT');
      return result;
    } catch (error) {
      try { await connection.query('ROLLBACK'); } catch (failure) { rollbackError = failure; }
      throw error;
    } finally {
      connection.release(rollbackError);
    }
  }

  await transaction(async connection => {
    await connection.query('SELECT pg_advisory_xact_lock(455403, 0)');
    await connection.query(hostedPaymentSchema);
  });

  function audit(connection, code, action) {
    return connection.query('INSERT INTO activity (subject, action, actor) VALUES ($1, $2, $3)', [code, action, providerActor]);
  }

  function findCheckout(connection, orderId) {
    return one(connection, 'SELECT * FROM paystack_checkouts WHERE order_id = $1', [orderId]);
  }

  function orderHasPayment(connection, orderId) {
    return one(connection, 'SELECT 1 FROM payments WHERE order_id = $1 LIMIT 1', [orderId]);
  }

  async function lockCheckout(connection, reference) {
    const identifier = await one(connection, 'SELECT order_id FROM paystack_checkouts WHERE reference = $1', [reference]);
    requireInput(identifier, 'Payment checkout not found.', 404);
    const order = await one(connection, 'SELECT id, code, total, status, channel FROM orders WHERE id = $1 FOR UPDATE', [identifier.order_id]);
    // Re-read after taking the order lock. Every checkout mutation and cash decision shares it.
    const checkout = await findCheckout(connection, order.id);
    return { order, checkout };
  }

  async function changeCheckout(connection, checkout, patch) {
    const next = { ...checkout, ...patch };
    return one(connection, `UPDATE paystack_checkouts SET status = $1, authorization_url = $2,
      provider_status = $3, provider_transaction_id = $4, review_reason = $5, payment_id = $6, updated_at = clock_timestamp()
      WHERE order_id = $7 RETURNING *`, [next.status, next.authorization_url, next.provider_status,
      next.provider_transaction_id, next.review_reason, next.payment_id, checkout.order_id]);
  }

  async function reserve(orderCode, generatedReference) {
    validateOrderCode(orderCode);
    validateReference(generatedReference);
    return transaction(async connection => {
      const order = await one(connection, 'SELECT id, code, total, status, channel FROM orders WHERE code = $1 FOR UPDATE', [orderCode]);
      requireInput(order, 'Order not found.', 404);
      const existing = await findCheckout(connection, order.id);
      if (existing) return { ...checkoutForClient({ ...existing, code: order.code }), created: false };
      requireInput(order.channel === 'web' && payableOrderStatuses.has(order.status) && !await orderHasPayment(connection, order.id),
        'This order is ineligible for hosted checkout.', 409);
      const checkout = await one(connection, `INSERT INTO paystack_checkouts (order_id, reference, expected_amount, status)
        VALUES ($1, $2, $3, 'initializing') ON CONFLICT (reference) DO NOTHING RETURNING *`, [order.id, generatedReference, order.total]);
      requireInput(checkout, 'This payment reference is already in use.', 409);
      return { ...checkoutForClient({ ...checkout, code: order.code }), created: true };
    });
  }

  async function saveAuthorization(reference, url) {
    validateReference(reference);
    const authorization = checkoutUrl(url);
    return transaction(async connection => {
      const { order, checkout } = await lockCheckout(connection, reference);
      const canSave = checkout.status === 'initializing' || checkout.status === 'pending';
      if (!canSave) return checkoutForClient({ ...checkout, code: order.code });
      requireInput(!checkout.authorization_url || checkout.authorization_url === authorization,
        'A different checkout link is already recorded for this payment.', 409);
      const next = checkout.authorization_url === authorization ? checkout :
        await changeCheckout(connection, checkout, { status: 'pending', authorization_url: authorization });
      return checkoutForClient({ ...next, code: order.code });
    });
  }

  async function markReview(reference) {
    validateReference(reference);
    return transaction(async connection => {
      const { order, checkout } = await lockCheckout(connection, reference);
      if (checkout.status !== 'initializing') return checkoutForClient({ ...checkout, code: order.code });
      const next = await changeCheckout(connection, checkout, { status: 'needs_review', review_reason: 'initialization_outcome_unknown' });
      await audit(connection, order.code, 'paystack_sandbox_initialization_review');
      return checkoutForClient({ ...next, code: order.code });
    });
  }

  async function lookupByOrder(code) {
    validateOrderCode(code);
    const row = await one(pool, `SELECT paystack_checkouts.*, orders.code FROM paystack_checkouts
      JOIN orders ON orders.id = paystack_checkouts.order_id WHERE orders.code = $1`, [code]);
    return checkoutForClient(row);
  }

  async function lookupByReference(reference) {
    validateReference(reference);
    const row = await one(pool, `SELECT paystack_checkouts.*, orders.code FROM paystack_checkouts
      JOIN orders ON orders.id = paystack_checkouts.order_id WHERE paystack_checkouts.reference = $1`, [reference]);
    return checkoutForClient(row);
  }

  async function recognizeSuccess(connection, order, checkout, details) {
    if (checkout.review_reason === 'provider_reversed_before_receipt') return { checkout, conflict: true };
    if (!payableOrderStatuses.has(order.status) || order.channel !== 'web' || await orderHasPayment(connection, order.id)) {
      if (checkout.review_reason === 'collection_conflict') return { checkout, conflict: true };
      const next = await changeCheckout(connection, checkout, { ...details, status: 'needs_review', review_reason: 'collection_conflict' });
      await audit(connection, order.code, 'paystack_sandbox_collection_conflict');
      return { checkout: next, conflict: true };
    }
    const payment = await one(connection, `INSERT INTO payments (order_id, shift_id, kind, amount, tender, created_at)
      VALUES ($1, NULL, 'receipt', $2, 'paystack_sandbox', clock_timestamp()) RETURNING id`, [order.id, checkout.expected_amount]);
    const next = await changeCheckout(connection, checkout,
      { ...details, status: 'succeeded', payment_id: payment.id, review_reason: null });
    await audit(connection, order.code, 'paystack_sandbox_received');
    return { checkout: next, conflict: false };
  }

  async function reconcile(connection, order, checkout, verified, providerId) {
    requireInput(checkout.expected_amount === order.total && verified.amount === checkout.expected_amount && verified.currency === checkout.currency,
      'Paystack verification did not match the expected payment.', 409);
    requireInput(!checkout.provider_transaction_id || !providerId || checkout.provider_transaction_id === providerId,
      'Paystack returned a different transaction for this payment.', 409);
    const details = { provider_status: verified.status, provider_transaction_id: providerId ?? checkout.provider_transaction_id };
    const output = next => ({ checkout: next, conflict: false });
    if (checkout.status === 'succeeded') {
      if (verified.status !== 'reversed' || checkout.review_reason === 'provider_reversed_after_receipt') return output(checkout);
      const next = await changeCheckout(connection, checkout, { ...details, review_reason: 'provider_reversed_after_receipt' });
      await audit(connection, order.code, 'paystack_sandbox_reversal_review');
      return output(next);
    }
    if (verified.successful) return recognizeSuccess(connection, order, checkout, details);
    if (checkout.review_reason === 'collection_conflict' || checkout.review_reason === 'provider_reversed_before_receipt') {
      return output(checkout);
    }
    if (verified.status === 'reversed') {
      const next = await changeCheckout(connection, checkout, { ...details, status: 'needs_review', review_reason: 'provider_reversed_before_receipt' });
      await audit(connection, order.code, 'paystack_sandbox_reversal_review');
      return output(next);
    }
    if (checkout.status === 'failed') return output(checkout);
    if (terminalFailures.has(verified.status)) {
      const next = await changeCheckout(connection, checkout, { ...details, status: 'failed', review_reason: null });
      await audit(connection, order.code, 'paystack_sandbox_failed');
      return output(next);
    }
    const status = checkout.status === 'initializing' ? 'pending' : checkout.status;
    if (status === checkout.status && details.provider_status === checkout.provider_status &&
        details.provider_transaction_id === checkout.provider_transaction_id) return output(checkout);
    return output(await changeCheckout(connection, checkout, { ...details, status }));
  }

  async function recordVerification(verified) {
    const providerId = verifyEvidence(verified);
    try {
      const result = await transaction(async connection => {
        const { order, checkout } = await lockCheckout(connection, verified.reference);
        const outcome = await reconcile(connection, order, checkout, verified, providerId);
        return { checkout: checkoutForClient({ ...outcome.checkout, code: order.code }), conflict: outcome.conflict };
      });
      // Commit the provider evidence of a double-collection conflict before reporting it.
      requireInput(!result.conflict, 'This payment needs review before it can be recorded.', 409);
      return result.checkout;
    } catch (error) {
      if (error.code === '23505' && error.constraint === 'paystack_checkouts_provider_transaction_id_key') {
        throw new UserError(409, 'This provider transaction is already associated with another payment.');
      }
      throw error;
    }
  }

  return { reserve, saveAuthorization, markReview, lookupByOrder, lookupByReference, recordVerification };
}

module.exports = { openHostedPayments };
