'use strict';

const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');

const transactionEndpoint = 'https://api.paystack.co/transaction';
const checkoutOrigin = 'https://checkout.paystack.com';
const paymentChannels = new Set(['card', 'mobile_money']);
const transactionStatuses = new Set([
  'abandoned', 'failed', 'ongoing', 'pending', 'processing', 'queued', 'reversed', 'success',
]);
const referencePattern = /^[A-Za-z0-9][A-Za-z0-9.=-]{0,99}$/;
const hexDigest = /^[a-f0-9]{128}$/i;
const largestProviderId = '18446744073709551615';

class PaystackError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PaystackError';
    this.code = code;
  }
}

function createPaystackReference() {
  return 'bb-' + randomBytes(16).toString('hex');
}

function httpsUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function validateExpectedTransaction({ reference, amount, currency }) {
  if (typeof reference !== 'string' || !referencePattern.test(reference)) {
    throw new PaystackError('invalid_input', 'A saved payment reference is required.');
  }
  if (!Number.isSafeInteger(amount) || amount < 1 || currency !== 'KES') {
    throw new PaystackError('invalid_input', 'Provide the exact order amount in KES minor units.');
  }
}

function providerId(id) {
  if (id === undefined || id === null) return null;
  if (typeof id !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(id) ||
      (id.length === largestProviderId.length && id > largestProviderId)) {
    throw new PaystackError('invalid_response', 'Paystack returned an invalid transaction ID.');
  }
  return id;
}

function parseProviderJson(json) {
  return JSON.parse(json, (key, value, context) => {
    // Paystack IDs are unsigned 64-bit integers. Keep the JSON token before number rounding.
    if (key === 'id' && typeof value === 'number' && /^\d+$/.test(context?.source ?? '')) {
      return context.source;
    }
    return value;
  });
}

function verifyTimestampedWebhook(rawBody, header, signingSecret) {
  const timestamps = [];
  const signatures = [];
  for (const entry of header.split(',')) {
    const part = entry.trim();
    if (part.startsWith('t=')) timestamps.push(part.slice(2));
    const candidate = /^v1=whk_[A-Za-z0-9_-]+:([0-9a-f]{128})$/.exec(part);
    if (candidate) signatures.push(candidate[1]);
  }
  const [timestamp] = timestamps;
  if (timestamps.length !== 1 || !/^\d{1,13}$/.test(timestamp) || !signatures.length) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
  const digest = createHmac('sha512', signingSecret).update(timestamp + '.').update(rawBody).digest();
  return signatures.some(signature => timingSafeEqual(digest, Buffer.from(signature, 'hex')));
}

function openPaystack({
  secretKey, callbackUrl, request = globalThis.fetch, allowLive = false, timeoutMs = 8000, webhookSigningSecret,
} = {}) {
  if (typeof secretKey !== 'string' || !/^sk_(test|live)_[A-Za-z0-9]+$/.test(secretKey)) {
    throw new PaystackError('configuration', 'Configure a Paystack secret key.');
  }
  const mode = secretKey.startsWith('sk_live_') ? 'live' : 'test';
  if (mode === 'live' && allowLive !== true) {
    throw new PaystackError('configuration', 'Paystack live mode requires explicit configuration.');
  }
  const callback = httpsUrl(callbackUrl);
  if (!callback || callback.hash) {
    throw new PaystackError('configuration', 'Configure a valid HTTPS checkout callback URL.');
  }
  if (typeof request !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) {
    throw new PaystackError('configuration', 'Configure a valid Paystack request timeout.');
  }
  if (webhookSigningSecret !== undefined &&
      (typeof webhookSigningSecret !== 'string' || !/^whsec_[A-Za-z0-9_-]+$/.test(webhookSigningSecret))) {
    throw new PaystackError('configuration', 'Configure a valid Paystack webhook signing secret.');
  }

  async function transactionRequest(path, { method = 'GET', body } = {}) {
    const headers = { authorization: 'Bearer ' + secretKey, accept: 'application/json' };
    const signal = AbortSignal.timeout(timeoutMs);
    const options = { method, headers, redirect: 'error', signal };
    if (body) {
      headers['content-type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    let response;
    let raw;
    try {
      response = await request(transactionEndpoint + path, options);
      if (response.ok) raw = await response.text();
    } catch {
      if (signal.aborted) throw new PaystackError('timeout', 'The Paystack request timed out.');
      throw new PaystackError('unavailable', 'Paystack could not be reached.');
    }
    if (!response.ok) {
      if (method === 'GET' && response.status === 404) {
        throw new PaystackError('not_found', 'Paystack did not find this payment reference.');
      }
      throw new PaystackError('unavailable', 'Paystack did not accept the request.');
    }
    let payload;
    try {
      payload = parseProviderJson(raw);
    } catch {
      throw new PaystackError('invalid_response', 'Paystack returned an invalid response.');
    }
    if (payload?.status !== true || !payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) {
      throw new PaystackError('invalid_response', 'Paystack returned an invalid response.');
    }
    return payload.data;
  }

  async function initialize({ reference, amount, currency, email, channels = [...paymentChannels] } = {}) {
    validateExpectedTransaction({ reference, amount, currency });
    const customerEmail = typeof email === 'string' ? email.trim() : '';
    if (customerEmail.length > 254 || /[\u0000-\u001f\u007f]/.test(customerEmail) ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      throw new PaystackError('invalid_input', 'A valid customer email is required.');
    }
    if (!Array.isArray(channels) || !channels.length || channels.length > paymentChannels.size ||
        new Set(channels).size !== channels.length || !Array.from(channels).every(channel => paymentChannels.has(channel))) {
      throw new PaystackError('invalid_input', 'Choose card, mobile money, or both.');
    }
    const result = await transactionRequest('/initialize', {
      method: 'POST', body: {
        reference, amount: String(amount), currency, email: customerEmail, channels, callback_url: callback.href,
      },
    });
    const checkout = httpsUrl(result.authorization_url);
    if (result.reference !== reference || checkout?.origin !== checkoutOrigin || checkout.pathname === '/') {
      throw new PaystackError('invalid_response', 'Paystack did not return the expected checkout.');
    }
    return { authorizationUrl: checkout.href, reference };
  }

  async function verify({ reference, amount, currency } = {}) {
    validateExpectedTransaction({ reference, amount, currency });
    const result = await transactionRequest('/verify/' + encodeURIComponent(reference));
    if (result.reference !== reference || result.currency !== currency || result.amount !== amount || result.domain !== mode) {
      throw new PaystackError('verification_mismatch', 'Paystack verification did not match the expected payment.');
    }
    if (!transactionStatuses.has(result.status)) {
      throw new PaystackError('invalid_response', 'Paystack returned an unknown payment status.');
    }
    return {
      reference, amount, currency, mode, status: result.status, successful: result.status === 'success',
      providerTransactionId: providerId(result.id), channel: paymentChannels.has(result.channel) ? result.channel : null,
    };
  }

  function verifyWebhook(rawBody, signature) {
    if (!(rawBody instanceof Uint8Array) || !rawBody.length || typeof signature !== 'string' || signature.length > 8192) return false;
    if (webhookSigningSecret) return verifyTimestampedWebhook(rawBody, signature, webhookSigningSecret);
    if (!hexDigest.test(signature)) return false;
    const digest = createHmac('sha512', secretKey).update(rawBody).digest();
    return timingSafeEqual(digest, Buffer.from(signature, 'hex'));
  }

  return {
    initialize, verify, verifyWebhook,
    webhookHeader: webhookSigningSecret ? 'paystack-signature' : 'x-paystack-signature',
  };
}

module.exports = { createPaystackReference, openPaystack, PaystackError };
