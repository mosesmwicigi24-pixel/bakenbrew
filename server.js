'use strict';

const { createServer } = require('node:http');
const { createReadStream, statSync } = require('node:fs');
const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { join } = require('node:path');
const { Pool } = require('pg');
const { createClient } = require('redis');
const { openDomain, UserError, requireInput } = require('./domain.js');
const { openSocialConnections } = require('./social-connections.js');
const { openCafeSettings } = require('./cafe-settings.js');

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
  '/site.css': ['site.css', 'text/css; charset=utf-8'],
  '/site.js': ['site.js', 'text/javascript; charset=utf-8'],
  '/hub.css': ['hub.css', 'text/css; charset=utf-8'],
  '/hub.js': ['hub.js', 'text/javascript; charset=utf-8'],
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

async function body(request) {
  requireInput(/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? ''), 'Send a JSON request.', 415);
  const maxSize = 24 * 1024;
  requireInput(Number(request.headers['content-length'] ?? 0) <= maxSize, 'Request is too large.', 413);
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length <= maxSize) chunks.push(chunk);
  }
  requireInput(length <= maxSize, 'Request is too large.', 413);
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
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
  const key = redisPrefix + ':rate:' + purpose + ':' + sha256(request.socket.remoteAddress ?? '');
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

async function login(cache, password, previousToken) {
  requireInput(staffPasswordDigest, 'Set STAFF_PASSWORD to enable the Bake and Brew Hub.', 503);
  const candidate = sha256(typeof password === 'string' ? password : '');
  requireInput(timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(staffPasswordDigest, 'hex')),
    'Incorrect staff password.', 401);
  const token = randomBytes(32).toString('base64url');
  const operations = cache.multi().set(sessionKey(token), sessionSignature(token), {
    expiration: { type: 'EX', value: sessionDuration },
  });
  if (previousToken) operations.del(sessionKey(previousToken));
  await operations.exec();
  return token;
}

async function route(request, response, cafe, cache, settings, social) {
  const { pathname } = new URL(request.url, 'http://localhost');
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

  if (method !== 'GET' && method !== 'HEAD' && pathname.startsWith('/api/')) sameOrigin(request);
  if (method === 'GET' && pathname === '/api/menu') {
    const [items, location] = await Promise.all([cafe.menu(), settings.get()]);
    return json(response, 200, { items, location: { ...cafe.location, ...location }, currency: 'KES', demo: true });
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

  if (method === 'POST' && pathname === '/api/hazel') {
    await rateLimit(cache, request, 'hazel', 25);
    return json(response, 200, await cafe.hazel(await body(request), await settings.get()));
  }

  if (method === 'POST' && pathname === '/api/staff/login') {
    await rateLimit(cache, request, 'staff-login', 12);
    const token = await login(cache, (await body(request)).password, sessionToken(request));
    setSessionCookie(response, token, sessionDuration);
    return json(response, 200, { ok: true });
  }

  if (pathname.startsWith('/api/staff/')) {
    const token = sessionToken(request);
    const validSession = token && staffPasswordDigest && await cache.get(sessionKey(token)) === sessionSignature(token);
    requireInput(validSession, 'Sign in to Bake and Brew Hub.', 401);
    if (method === 'POST' && pathname === '/api/staff/logout') {
      await cache.del(sessionKey(token));
      setSessionCookie(response, '', 0);
      return json(response, 200, { ok: true });
    }
    if (method === 'GET' && pathname === '/api/staff/dashboard') {
      const dashboard = await cafe.dashboard();
      return json(response, 200, { ...dashboard, channels: await social.withStatus(dashboard.channels) });
    }
    if (pathname === '/api/staff/settings') {
      if (method === 'GET') return json(response, 200, { settings: await settings.get() });
      if (method === 'PUT') return json(response, 200, { settings: await settings.update(await body(request)) });
    }
    if (method === 'POST' && pathname === '/api/staff/orders') {
      const { order, replay } = await cafe.createOrder(await body(request), request.headers['idempotency-key'], true);
      return json(response, replay ? 200 : 201, { order });
    }
    if (method === 'POST' && pathname === '/api/staff/shift') {
      return json(response, 200, { metrics: await cafe.updateShift(await body(request)) });
    }
    if (method === 'POST' && pathname === '/api/staff/drafts') {
      return json(response, 201, { draft: await cafe.createDraft(await body(request)) });
    }
    if (method === 'POST' && pathname === '/api/staff/menu') {
      return json(response, 201, { item: await cafe.createMenu(await body(request)) });
    }
    if (method === 'POST' && pathname === '/api/staff/ingredients') {
      return json(response, 201, { ingredient: await cafe.saveIngredient(null, await body(request)) });
    }
    if (method === 'POST') {
      const verification = pathname.match(/^\/api\/staff\/integrations\/([a-z]+)\/verify$/);
      if (verification) {
        await rateLimit(cache, request, 'account-verification', 12);
        return json(response, 200, { connection: await social.verify(verification[1]) });
      }
      const waste = pathname.match(/^\/api\/staff\/menu\/([a-zA-Z0-9-]+)\/waste$/);
      if (waste) return json(response, 200, { item: await cafe.recordMenuWaste(waste[1], await body(request)) });
      const movement = pathname.match(/^\/api\/staff\/ingredients\/([a-zA-Z0-9-]+)\/movements$/);
      if (movement) return json(response, 200, { ingredient: await cafe.recordIngredientMovement(movement[1], await body(request)) });
    }
    if (method === 'PUT') {
      const recipe = pathname.match(/^\/api\/staff\/menu\/([a-zA-Z0-9-]+)\/recipe$/);
      if (recipe) return json(response, 200, { item: await cafe.saveRecipe(recipe[1], await body(request)) });
    }
    if (method === 'PATCH') {
      const match = pathname.match(/^\/api\/staff\/(orders|menu|ingredients|handoffs|drafts)\/([a-zA-Z0-9-]+)$/);
      if (match) {
        const [, section, id] = match;
        const data = await body(request);
        if (section === 'orders') return json(response, 200, { order: await cafe.updateOrder(id, data.action) });
        if (section === 'menu') return json(response, 200, { item: await cafe.updateMenu(id, data) });
        if (section === 'ingredients') return json(response, 200, { ingredient: await cafe.saveIngredient(id, data) });
        if (section === 'handoffs') return json(response, 200, { handoff: await cafe.resolveHandoff(id, data.status) });
        return json(response, 200, { draft: await cafe.approveDraft(id, data.status) });
      }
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
  try {
    await cache.connect();
    settings = await openCafeSettings(pool);
    cafe = await openDomain(pool);
  } catch (error) {
    if (cache.isOpen) cache.destroy();
    await pool.end();
    throw error;
  }

  const social = openSocialConnections(cache, redisPrefix);
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (request, response) => {
    standardHeaders(response);
    try {
      await route(request, response, cafe, cache, settings, social);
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
