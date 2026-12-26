'use strict';

const { createServer } = require('node:http');
const { createReadStream, statSync } = require('node:fs');
const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { isIP } = require('node:net');
const { join } = require('node:path');
const { Pool } = require('pg');
const { createClient } = require('redis');
const { openDomain, UserError, requireInput } = require('./domain.js');
const { openSocialConnections } = require('./social-connections.js');
const { openCafeSettings } = require('./cafe-settings.js');
const { openStaffAccounts } = require('./staff-accounts.js');
const { actor, authorize, staffOrder, staffDashboard } = require('./staff-access.js');
const { openPaystack } = require('./paystack.js');
const { openHostedPayments } = require('./payment-ledger.js');
const { openHostedCheckout } = require('./hosted-checkout.js');
const { openDraftCalendar } = require('./draft-calendar.js');
const { openSocialInbox } = require('./social-inbox.js');
const { dailySales } = require('./daily-sales.js');
const { clientAddress } = require('./proxy-client.js');

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
const staffPassword = process.env.STAFF_PASSWORD;
if (staffPassword && staffPassword.length < 12) throw new Error('STAFF_PASSWORD must contain at least 12 characters.');
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
if (!databaseUrl || !redisUrl) throw new Error('Set DATABASE_URL and REDIS_URL to start Cafe Management.');
const redisPrefix = process.env.REDIS_KEY_PREFIX ?? 'cafe-management';
const cookieName = 'cafe_management_session';
const secureCookie = process.env.SECURE_COOKIES === '1' ? '; Secure' : '';
const trustedProxy = process.env.CAFE_TRUSTED_PROXY_IP;
if (trustedProxy && !isIP(trustedProxy)) throw new Error('CAFE_TRUSTED_PROXY_IP must be a single IP address.');
const publicRoot = join(__dirname, 'public');
const sessionDuration = 8 * 60 * 60;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const staffPasswordDigest = staffPassword ? sha256(staffPassword) : null;

const increaseRateCounter = `
  local count = redis.call('INCR', KEYS[1])
  if count == 1 then redis.call('EXPIRE', KEYS[1], 60) end
  return count
`;

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/hub': ['hub.html', 'text/html; charset=utf-8'],
  '/hub/': ['hub.html', 'text/html; charset=utf-8'],
  '/hub/settings': ['settings.html', 'text/html; charset=utf-8'],
  '/settings.css': ['settings.css', 'text/css; charset=utf-8'],
  '/settings.js': ['settings.js', 'text/javascript; charset=utf-8'],
  '/hub/staff': ['staff.html', 'text/html; charset=utf-8'],
  '/staff.css': ['staff.css', 'text/css; charset=utf-8'],
  '/staff.js': ['staff.js', 'text/javascript; charset=utf-8'],
  '/hub/inbox': ['inbox.html', 'text/html; charset=utf-8'],
  '/inbox.css': ['inbox.css', 'text/css; charset=utf-8'],
  '/inbox.js': ['inbox.js', 'text/javascript; charset=utf-8'],
  '/hub/reports': ['reports.html', 'text/html; charset=utf-8'],
  '/reports.css': ['reports.css', 'text/css; charset=utf-8'],
  '/reports.js': ['reports.js', 'text/javascript; charset=utf-8'],
  '/payment/return': ['payment-return.html', 'text/html; charset=utf-8'],
  '/payment-return.js': ['payment-return.js', 'text/javascript; charset=utf-8'],
  '/site.css': ['site.css', 'text/css; charset=utf-8'],
  '/site.js': ['site.js', 'text/javascript; charset=utf-8'],
  '/hub.css': ['hub.css', 'text/css; charset=utf-8'],
  '/hub.js': ['hub.js', 'text/javascript; charset=utf-8'],
  '/planner.js': ['planner.js', 'text/javascript; charset=utf-8'],
  '/favicon.png': ['favicon.png', 'image/png'],
  '/fonts/dm-sans-latin.woff2': ['fonts/dm-sans-latin.woff2', 'font/woff2'],
  '/fonts/instrument-serif-latin.woff2': ['fonts/instrument-serif-latin.woff2', 'font/woff2'],
  '/fonts/instrument-serif-italic-latin.woff2': ['fonts/instrument-serif-italic-latin.woff2', 'font/woff2'],
  '/fonts/OFL-DM-Sans.txt': ['fonts/OFL-DM-Sans.txt', 'text/plain; charset=utf-8'],
  '/fonts/OFL-Instrument-Serif.txt': ['fonts/OFL-Instrument-Serif.txt', 'text/plain; charset=utf-8'],
  '/images/hero.webp': ['images/hero.webp', 'image/webp'],
  '/images/flat-white.webp': ['images/flat-white.webp', 'image/webp'],
  '/images/mocha.webp': ['images/mocha.webp', 'image/webp'],
  '/images/lemon-cake.webp': ['images/lemon-cake.webp', 'image/webp'],
  '/images/chocolate-cake.webp': ['images/chocolate-cake.webp', 'image/webp'],
};

function standardHeaders(response) {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'same-origin');
  response.setHeader('Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; " +
    "img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
}

function json(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
}

function staticAsset(request, response, [path, type]) {
  const file = join(publicRoot, path);
  let size;
  try {
    size = statSync(file).size;
  } catch (error) {
    if (error.code === 'ENOENT') throw new UserError(404, 'This file is not available.');
    throw error;
  }

  response.writeHead(200, {
    'Content-Type': type,
    'Content-Length': size,
    'Cache-Control': type.startsWith('image/') ? 'public, max-age=3600' : 'no-cache',
  });
  if (request.method === 'HEAD') return response.end();
  createReadStream(file).on('error', () => response.destroy()).pipe(response);
}

async function readBytes(request, maxSize) {
  requireInput(Number(request.headers['content-length'] ?? 0) <= maxSize, 'Request is too large.', 413);
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length <= maxSize) chunks.push(chunk);
  }
  requireInput(length <= maxSize, 'Request is too large.', 413);
  return Buffer.concat(chunks);
}

async function body(request, limit = 24 * 1024) {
  requireInput(/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? ''), 'Send a JSON request.', 415);
  const bytes = await readBytes(request, limit);
  let data;
  try {
    data = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new UserError(400, 'The request contains invalid JSON.');
  }

  requireInput(data && typeof data === 'object' && !Array.isArray(data), 'Send a JSON object.');
  return data;
}

function sameOrigin(request) {
  requireInput(request.headers['sec-fetch-site'] !== 'cross-site', 'Cross-site requests are unavailable.', 403);
  const origin = request.headers.origin;
  if (!origin) return;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw new UserError(403, 'Invalid request origin.');
  }
  requireInput(['http:', 'https:'].includes(parsed.protocol) && parsed.host === request.headers.host,
    'Cross-site requests are unavailable.', 403);
}

async function rateLimit(cache, request, purpose, allowed) {
  const key = redisPrefix + ':rate:' + purpose + ':' + sha256(clientAddress(request, trustedProxy));
  const count = await cache.eval(increaseRateCounter, { keys: [key], arguments: [] });
  requireInput(count <= allowed, 'Too many requests. Try again in a minute.', 429);
}

function sessionToken(request) {
  const prefix = cookieName + '=';
  const cookie = (request.headers.cookie ?? '').split(';').map(part => part.trim()).find(part => part.startsWith(prefix));
  const token = cookie?.slice(prefix.length);
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : '';
}

function setSessionCookie(response, token, duration) {
  response.setHeader('Set-Cookie', cookieName + '=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + duration + secureCookie);
}

const sessionKey = token => redisPrefix + ':session:' + sha256(token);
const sessionSignature = token => createHmac('sha256', staffPasswordDigest).update(token).digest('hex');
const bootstrap = { username: 'bootstrap-manager', displayName: 'Bootstrap manager', role: 'manager' };

async function login(cache, accounts, { username, password }, previousToken) {
  requireInput(username === undefined || typeof username === 'string', 'Enter a staff username.');
  const named = Boolean(username?.trim());
  const token = randomBytes(32).toString('base64url');
  let session;
  if (named) {
    const account = await accounts.authenticate(username, password);
    requireInput(account, 'Incorrect staff username or password.', 401);
    session = JSON.stringify({ username: account.username, revision: account.credentialRevision });
  } else {
    requireInput(staffPasswordDigest, 'Enter your named staff username.', 401);
    const candidate = sha256(typeof password === 'string' ? password : '');
    requireInput(timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(staffPasswordDigest, 'hex')),
      'Incorrect staff username or password.', 401);
    session = sessionSignature(token);
  }
  const operations = cache.multi().set(sessionKey(token), session, {
    expiration: { type: 'EX', value: sessionDuration },
  });
  if (previousToken) operations.del(sessionKey(previousToken));
  await operations.exec();
  return token;
}

async function loggedInAccount(cache, accounts, token) {
  if (!token) return null;
  const cached = await cache.get(sessionKey(token));
  if (!cached) return null;
  if (staffPasswordDigest && cached === sessionSignature(token)) return bootstrap;
  let session;
  try {
    session = JSON.parse(cached);
  } catch {
    return null;
  }
  if (typeof session?.username !== 'string' || !Number.isSafeInteger(session.revision)) return null;
  const account = await accounts.lookup(session.username);
  return account?.enabled && account.credentialRevision === session.revision ? account : null;
}

async function route(request, response, { cafe, cache, settings, social, accounts, checkout, calendar, inbox, readSales }) {
  const { pathname, searchParams } = new URL(request.url, 'http://localhost');
  const method = request.method;
  if (method === 'GET' || method === 'HEAD') {
    if (pathname === '/healthz') {
      const checks = await Promise.allSettled([cafe.health(), cache.ping()]);
      const ok = checks[0].status === 'fulfilled' && checks[0].value === true &&
        checks[1].status === 'fulfilled' && checks[1].value === 'PONG';
      return json(response, ok ? 200 : 503, { ok });
    }
    if (Object.hasOwn(assets, pathname)) return staticAsset(request, response, assets[pathname]);
  }

  if (pathname === '/api/social/meta/webhook') {
    if (method === 'GET') {
      const challenge = inbox.metaChallenge(searchParams);
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return response.end(challenge);
    }
    if (method === 'POST') {
      const bytes = await readBytes(request, 256 * 1024);
      return json(response, 200, await inbox.ingestMeta(bytes, request.headers['x-hub-signature-256']));
    }
  }
  if (method === 'POST' && pathname === '/api/social/tiktok/inbound') {
    return json(response, 200, await inbox.ingestTikTok(await body(request, 12 * 1024), request.headers.authorization));
  }

  if (method === 'POST' && pathname === '/api/payments/paystack/webhook') {
    requireInput(checkout, 'Sandbox checkout is unavailable.', 404);
    const bytes = await readBytes(request, 128 * 1024);
    await checkout.webhook(bytes, request.headers[checkout.webhookHeader]);
    return json(response, 200, { ok: true });
  }

  if (method !== 'GET' && method !== 'HEAD' && pathname.startsWith('/api/')) sameOrigin(request);
  if (method === 'GET' && pathname === '/api/menu') {
    const [items, location] = await Promise.all([cafe.menu(), settings.get()]);
    return json(response, 200, {
      items, location: { ...cafe.location, ...location }, currency: 'KES', demo: true,
      onlinePayment: checkout ? 'paystack_sandbox' : null,
    });
  }

  if (method === 'POST' && pathname === '/api/orders') {
    await rateLimit(cache, request, 'order', 45);
    const { order, replay } = await cafe.createOrder(await body(request), request.headers['idempotency-key']);
    return json(response, replay ? 200 : 201, { order });
  }

  const publicOrder = pathname.match(/^\/api\/orders\/(BB-[0-9A-F]{12})$/);
  if (method === 'GET' && publicOrder) {
    await rateLimit(cache, request, 'order-lookup', 90);
    return json(response, 200, { order: await cafe.orderByCode(publicOrder[1]) });
  }
  if (method === 'POST') {
    const startPayment = pathname.match(/^\/api\/orders\/(BB-[0-9A-F]{12})\/paystack$/);
    if (startPayment) {
      requireInput(checkout, 'Sandbox checkout is unavailable.', 404);
      await rateLimit(cache, request, 'sandbox-checkout', 15);
      return json(response, 200, { checkout: await checkout.begin(startPayment[1], (await body(request)).email) });
    }
    const checkPayment = pathname.match(/^\/api\/payments\/paystack\/([A-Za-z0-9.=-]{6,100})\/verify$/);
    if (checkPayment) {
      requireInput(checkout, 'Sandbox checkout is unavailable.', 404);
      await rateLimit(cache, request, 'sandbox-verification', 25);
      return json(response, 200, { checkout: await checkout.verify(checkPayment[1]) });
    }
  }

  if (method === 'POST' && pathname === '/api/hazel') {
    await rateLimit(cache, request, 'hazel', 25);
    return json(response, 200, await cafe.hazel(await body(request), await settings.get()));
  }

  if (method === 'POST' && pathname === '/api/staff/login') {
    await rateLimit(cache, request, 'staff-login', 12);
    const token = await login(cache, accounts, await body(request), sessionToken(request));
    setSessionCookie(response, token, sessionDuration);
    return json(response, 200, { ok: true });
  }

  if (pathname.startsWith('/api/staff/')) {
    const token = sessionToken(request);
    const account = await loggedInAccount(cache, accounts, token);
    requireInput(account, 'Sign in to Bake and Brew Hub.', 401);
    return actor.run(account.username, () => routeStaff(request, response, pathname, {
      cafe, cache, settings, social, accounts, account, token, calendar, inbox, searchParams, readSales,
    }));
  }

  throw new UserError(404, 'Page not found.');
}

async function routeStaff(request, response, pathname, {
  cafe, cache, settings, social, accounts, account, token, calendar, inbox, searchParams, readSales,
}) {
  const method = request.method;
  if (method === 'POST' && pathname === '/api/staff/logout') {
    await cache.del(sessionKey(token));
    setSessionCookie(response, '', 0);
    return json(response, 200, { ok: true });
  }
  if (method === 'GET' && pathname === '/api/staff/dashboard') {
    const dashboard = staffDashboard(await cafe.dashboard(), account);
    if (account.role === 'manager') dashboard.channels = await social.withStatus(dashboard.channels);
    return json(response, 200, dashboard);
  }
  if (method === 'GET' && pathname === '/api/staff/reports/sales') {
    authorize(account, 'reports:read');
    requireInput(searchParams.getAll('from').length === 1 && searchParams.getAll('to').length === 1,
      'Choose one start date and one end date.');
    return json(response, 200, { report: await readSales({ from: searchParams.get('from'), to: searchParams.get('to') }) });
  }
  if (pathname === '/api/staff/settings') {
    authorize(account, 'settings:manage');
    if (method === 'GET') return json(response, 200, { settings: await settings.get() });
    if (method === 'PUT') return json(response, 200, { settings: await settings.update(await body(request)) });
  }
  if (pathname === '/api/staff/users') {
    authorize(account, 'staff:manage');
    if (method === 'GET') return json(response, 200, { users: await accounts.list() });
    if (method === 'POST') return json(response, 201, { user: await accounts.create(await body(request), account.username) });
  }
  if (method === 'POST' && pathname === '/api/staff/orders') {
    authorize(account, 'counter:write');
    const { order, replay } = await cafe.createOrder(await body(request), request.headers['idempotency-key'], true);
    return json(response, replay ? 200 : 201, { order });
  }
  if (method === 'POST' && pathname === '/api/staff/shift') {
    authorize(account, 'shift:write');
    const metrics = await cafe.updateShift(await body(request));
    if (account.role === 'manager') return json(response, 200, { metrics });
    const { shiftOpen, expectedCash, actualCash, variance } = metrics;
    return json(response, 200, { metrics: { shiftOpen, expectedCash, actualCash, variance } });
  }
  if (method === 'POST' && pathname === '/api/staff/drafts') {
    authorize(account, 'social:manage');
    return json(response, 201, { draft: await cafe.createDraft(await body(request)) });
  }
  if (method === 'POST' && pathname === '/api/staff/menu') {
    authorize(account, 'catalog:manage');
    return json(response, 201, { item: await cafe.createMenu(await body(request)) });
  }
  if (method === 'POST' && pathname === '/api/staff/ingredients') {
    authorize(account, 'catalog:manage');
    return json(response, 201, { ingredient: await cafe.saveIngredient(null, await body(request)) });
  }
  if (method === 'GET' && pathname === '/api/staff/social-inbox') {
    authorize(account, 'social:manage');
    return json(response, 200, { messages: await inbox.list() });
  }
  if (method === 'POST') {
    const suggestion = pathname.match(/^\/api\/staff\/social-inbox\/(\d+)\/suggestion$/);
    if (suggestion) {
      authorize(account, 'social:manage');
      await rateLimit(cache, request, 'inbox-suggestion', 25);
      const message = await inbox.get(suggestion[1]);
      if (message.text.length > 600) return json(response, 200, {
        reply: 'Review the full message and reply personally.', handoff: true,
      });
      const { reply, handoff } = await cafe.hazel({ message: message.text }, await settings.get(), { recordHandoff: false });
      return json(response, 200, { reply, handoff });
    }
    const verification = pathname.match(/^\/api\/staff\/integrations\/([a-z]+)\/verify$/);
    if (verification) {
      authorize(account, 'social:manage');
      await rateLimit(cache, request, 'account-verification', 12);
      return json(response, 200, { connection: await social.verify(verification[1]) });
    }
    const waste = pathname.match(/^\/api\/staff\/menu\/([a-zA-Z0-9-]+)\/waste$/);
    if (waste) {
      authorize(account, 'catalog:manage');
      return json(response, 200, { item: await cafe.recordMenuWaste(waste[1], await body(request)) });
    }
    const movement = pathname.match(/^\/api\/staff\/ingredients\/([a-zA-Z0-9-]+)\/movements$/);
    if (movement) {
      authorize(account, 'catalog:manage');
      return json(response, 200, { ingredient: await cafe.recordIngredientMovement(movement[1], await body(request)) });
    }
  }
  if (method === 'PUT') {
    const planned = pathname.match(/^\/api\/staff\/drafts\/(\d+)\/schedule$/);
    if (planned) {
      authorize(account, 'social:manage');
      return json(response, 200, { draft: await calendar.setSchedule(planned[1], await body(request), account.username) });
    }
    const recipe = pathname.match(/^\/api\/staff\/menu\/([a-zA-Z0-9-]+)\/recipe$/);
    if (recipe) {
      authorize(account, 'catalog:manage');
      return json(response, 200, { item: await cafe.saveRecipe(recipe[1], await body(request)) });
    }
  }
  if (method === 'PATCH') {
    const review = pathname.match(/^\/api\/staff\/social-inbox\/(\d+)$/);
    if (review) {
      authorize(account, 'social:manage');
      requireInput((await body(request)).status === 'reviewed', 'Choose the reviewed status.');
      return json(response, 200, { message: await inbox.markReviewed(review[1], account.username) });
    }
    const user = pathname.match(/^\/api\/staff\/users\/([a-zA-Z0-9._-]+)$/);
    if (user) {
      authorize(account, 'staff:manage');
      return json(response, 200, { user: await accounts.update(user[1], await body(request), account.username) });
    }
    const match = pathname.match(/^\/api\/staff\/(orders|menu|ingredients|handoffs|drafts)\/([a-zA-Z0-9-]+)$/);
    if (match) {
      const [, section, id] = match;
      const data = await body(request);
      if (section === 'orders') {
        authorize(account, 'order:' + data.action);
        return json(response, 200, { order: staffOrder(await cafe.updateOrder(id, data.action), account) });
      }
      authorize(account, { menu: 'catalog:manage', ingredients: 'catalog:manage', handoffs: 'handoff:manage', drafts: 'social:manage' }[section]);
      if (section === 'menu') return json(response, 200, { item: await cafe.updateMenu(id, data) });
      if (section === 'ingredients') return json(response, 200, { ingredient: await cafe.saveIngredient(id, data) });
      if (section === 'handoffs') return json(response, 200, { handoff: await cafe.resolveHandoff(id, data.status) });
      return json(response, 200, { draft: await cafe.approveDraft(id, data.status) });
    }
  }
  throw new UserError(404, 'Page not found.');
}

async function start() {
  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5000, query_timeout: 10000 });
  pool.on('error', error => console.error('PostgreSQL connection error', error.code ?? error.name));
  let connectedBefore = false;
  const cache = createClient({
    url: redisUrl,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: 5000,
      reconnectStrategy: (retries) => !connectedBefore && retries > 6 ? false : Math.min(100 * 2 ** retries, 2000),
    },
  });
  cache.on('error', error => console.error('Redis connection error', error.code ?? error.name));
  cache.on('ready', () => { connectedBefore = true; });
  let cafe;
  let settings;
  let accounts;
  let checkout;
  let calendar;
  let inbox;
  try {
    await cache.connect();
    settings = await openCafeSettings(pool);
    cafe = await openDomain(pool, { currentActor: () => actor.getStore() ?? 'system' });
    accounts = await openStaffAccounts(pool);
    calendar = await openDraftCalendar(pool);
    inbox = await openSocialInbox(pool);
    const secretKey = process.env.CAFE_PAYSTACK_TEST_SECRET_KEY;
    const callbackUrl = process.env.CAFE_PAYSTACK_CALLBACK_URL;
    if (secretKey || callbackUrl) {
      if (!secretKey || !callbackUrl) throw new Error('Set both Paystack sandbox configuration values.');
      const adapter = openPaystack({
        secretKey, callbackUrl, webhookSigningSecret: process.env.CAFE_PAYSTACK_WEBHOOK_SIGNING_SECRET || undefined,
      });
      checkout = openHostedCheckout(adapter, await openHostedPayments(pool));
    }
  } catch (error) {
    if (cache.isOpen) cache.destroy();
    await pool.end();
    throw error;
  }

  const social = openSocialConnections(cache, redisPrefix);
  const services = { cafe, cache, settings, social, accounts, checkout, calendar, inbox,
    readSales: range => dailySales(pool, range),
  };
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (request, response) => {
    standardHeaders(response);
    try {
      await route(request, response, services);
    } catch (error) {
      if (response.headersSent) return response.destroy();
      if (error instanceof UserError) return json(response, error.status, { error: error.message });
      console.error('Cafe request failed', error.code ?? error.name);
      return json(response, 500, { error: 'The café system could not complete that request.' });
    }
  });

  server.on('error', (error) => {
    console.error('Cafe HTTP listener failed', error.code ?? error.name);
    process.exitCode = 1;
    if (cache.isOpen) cache.destroy();
    void pool.end();
  });
  const stop = () => server.close(async () => {
    if (cache.isOpen) cache.destroy();
    await pool.end();
  });
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  server.listen(port, host, () => console.log('Cafe Management listening on ' + host + ':' + server.address().port));
}

start().catch((error) => {
  console.error('Cafe startup failed', error.code ?? error.name);
  process.exitCode = 1;
});
