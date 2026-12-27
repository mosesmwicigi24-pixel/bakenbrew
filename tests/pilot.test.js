const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHmac, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { Client } = require('pg');
const { createClient } = require('redis');

const project = resolve(__dirname, '..');
const password = 'pilot-staff-test-password-2026';

test('signed social deliveries populate one private manager inbox and Hazel drafts stay internal', async t => {
  const appSecret = 'fixture-only-meta-app-secret';
  const metaToken = 'fixture-meta-verification';
  const relayToken = 'fixture-tiktok-relay';
  const start = await startFixture(t);
  const base = await start({
    CAFE_META_APP_SECRET: appSecret, CAFE_META_WEBHOOK_TOKEN: metaToken,
    CAFE_FACEBOOK_PAGE_ID: '19482', CAFE_TIKTOK_RELAY_TOKEN: relayToken,
  });
  const challenge = await fetch(base + '/api/social/meta/webhook?' + new URLSearchParams({
    'hub.mode': 'subscribe', 'hub.verify_token': metaToken, 'hub.challenge': '9876',
  }));
  assert.equal(challenge.status, 200);
  assert.equal(await challenge.text(), '9876');

  const payload = JSON.stringify({ object: 'page', entry: [{ id: '19482', messaging: [{
    sender: { id: 'fixture-messenger-contact' }, recipient: { id: '19482' },
    message: { mid: 'mid.fixture', text: 'Do you have a flat white?' },
  }] }] });
  const deliver = signature => fetch(base + '/api/social/meta/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signature }, body: payload,
  });
  assert.equal((await deliver('sha256=' + '0'.repeat(64))).status, 403);
  const signature = 'sha256=' + createHmac('sha256', appSecret).update(payload).digest('hex');
  assert.equal((await (await deliver(signature)).json()).accepted, 1);
  assert.equal((await (await deliver(signature)).json()).duplicates, 1);
  const relay = await fetch(base + '/api/social/tiktok/inbound', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + relayToken },
    body: JSON.stringify({ eventId: 'relay-event-1', senderId: 'fixture-tiktok-contact', text: 'Does the cake contain nuts?' }),
  });
  assert.equal(relay.status, 200);
  assert.equal((await relay.json()).accepted, 1);

  const path = base + '/api/staff/social-inbox';
  assert.equal((await fetch(path)).status, 401);
  const login = await fetch(base + '/api/staff/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
  });
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  const { messages } = await (await fetch(path, { headers })).json();
  assert.equal(messages.length, 2);
  assert.doesNotMatch(JSON.stringify(messages), /fixture-(messenger|tiktok)-contact/);
  const coffee = messages.find(message => message.channel === 'facebook');
  const alert = messages.find(message => message.channel === 'tiktok');
  const suggest = id => fetch(path + '/' + id + '/suggestion', { method: 'POST', headers });
  const coffeeReply = await suggest(coffee.id);
  assert.equal(coffeeReply.status, 200);
  assert.match((await coffeeReply.json()).reply, /Flat White is KES 350\.00/);
  const allergenReply = await suggest(alert.id);
  assert.equal(allergenReply.status, 200);
  assert.equal((await allergenReply.json()).handoff, true);
  const dashboard = await (await fetch(base + '/api/staff/dashboard', { headers })).json();
  assert.equal(dashboard.handoffs.length, 0);
  const reviewed = await fetch(path + '/' + coffee.id, { method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: '{"status":"reviewed"}' });
  assert.equal((await reviewed.json()).message.status, 'reviewed');
});

test('named staff access restricts data and actions and revoked sessions lose access', async t => {
  const startPilot = await startFixture(t);
  const base = await startPilot();
  async function api(path, { method = 'GET', data, cookie, key } = {}) {
    const headers = {};
    if (data) headers['Content-Type'] = 'application/json';
    if (cookie) headers.Cookie = cookie;
    if (key) headers['Idempotency-Key'] = key;
    const response = await fetch(base + path, { method, headers, body: data && JSON.stringify(data) });
    return {
      status: response.status, data: await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  }

  const manager = (await api('/api/staff/login', { method: 'POST', data: { password } })).cookie;
  assert.ok(manager);
  const personalPassword = 'named-staff-fixture-password';
  for (const [username, role] of [['floor.manager', 'manager'], ['takeaway', 'cashier'], ['barista', 'barista']]) {
    const added = await api('/api/staff/users', { method: 'POST', cookie: manager,
      data: { username, displayName: username, role, password: personalPassword } });
    assert.equal(added.status, 201);
    assert.deepEqual(Object.keys(added.data.user).sort(), ['credentialRevision', 'displayName', 'enabled', 'role', 'username']);
  }
  const lockout = await api('/api/staff/users/floor.manager', {
    method: 'PATCH', cookie: manager, data: { enabled: false },
  });
  assert.equal(lockout.status, 409);

  const cashier = (await api('/api/staff/login', {
    method: 'POST', data: { username: 'takeaway', password: personalPassword },
  })).cookie;
  const barista = (await api('/api/staff/login', {
    method: 'POST', data: { username: 'barista', password: personalPassword },
  })).cookie;
  assert.ok(cashier && barista);
  assert.equal((await api('/api/staff/users', { cookie: cashier })).status, 403);
  const reportPath = '/api/staff/reports/sales?from=2026-01-01&to=2026-01-01';
  assert.equal((await api(reportPath, { cookie: cashier })).status, 403);
  const report = await api(reportPath, { cookie: manager });
  assert.equal(report.status, 200);
  assert.equal(report.data.report.days.length, 1);
  assert.equal(report.data.report.timezone, 'Africa/Nairobi');
  assert.equal((await api('/api/staff/settings', { cookie: barista })).status, 403);
  assert.equal((await api('/api/staff/shift', { method: 'POST', cookie: barista, data: { action: 'open', amount: 0 } })).status, 403);

  const order = await api('/api/staff/orders', { method: 'POST', cookie: cashier, key: 'cashier-test-order',
    data: { name: 'Dine-in Guest', service: 'dine_in', items: [{ id: 'flat-white', quantity: 1, modifiers: ['oat-milk'] }] } });
  assert.equal(order.status, 201);
  const reference = order.data.order.code;
  assert.equal(order.data.order.total, 40000);
  const queue = (await api('/api/staff/dashboard', { cookie: barista })).data;
  assert.deepEqual(queue.staff.permissions, ['order:prepare', 'order:ready']);
  assert.deepEqual(queue.metrics, {});
  assert.equal(queue.orders[0].total, undefined);
  assert.equal(queue.orders[0].name, undefined);
  assert.equal(queue.orders[0].items[0].modifiers[0].price, undefined);
  assert.equal((await api('/api/staff/orders/' + reference, {
    method: 'PATCH', cookie: barista, data: { action: 'collect' },
  })).status, 403);
  const prepared = await api('/api/staff/orders/' + reference, {
    method: 'PATCH', cookie: barista, data: { action: 'prepare' },
  });
  assert.equal(prepared.status, 200);
  assert.equal(prepared.data.order.status, 'preparing');
  assert.equal(prepared.data.order.total, undefined);
  const rescope = await api('/api/staff/users/barista', {
    method: 'PATCH', cookie: manager, data: { role: 'cashier' },
  });
  assert.equal(rescope.status, 200);
  assert.equal((await api('/api/staff/dashboard', { cookie: barista })).status, 401);
});

test('pickup settings close new website orders while preserving successful checkout replays', async t => {
  const startPilot = await startFixture(t);
  const baseUrl = await startPilot();
  const login = await fetch(baseUrl + '/api/staff/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const orderBody = JSON.stringify({ name: 'Pickup test', items: [{ id: 'flat-white', quantity: 1 }] });
  const place = key => fetch(baseUrl + '/api/orders', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: orderBody,
  });

  const order = await place('pickup-before-pause');
  assert.equal(order.status, 201);
  const reference = (await order.json()).order.code;
  const settings = {
    pickupEnabled: false, pickupMessage: 'Pickup resumes tomorrow.',
    address: 'Test address', hours: 'Daily · 10:00 am–5:00 pm',
  };
  const update = await fetch(baseUrl + '/api/staff/settings', {
    method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  });
  assert.equal(update.status, 200);
  const publicMenu = await (await fetch(baseUrl + '/api/menu')).json();
  assert.equal(publicMenu.location.pickupEnabled, false);
  assert.equal(publicMenu.location.address, settings.address);
  const hazel = await fetch(baseUrl + '/api/hazel', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'Can I order for pickup?' }),
  });
  assert.match((await hazel.json()).reply, /Pickup resumes tomorrow\./);

  const refused = await place('pickup-after-pause');
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, settings.pickupMessage);
  const retry = await place('pickup-before-pause');
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).order.code, reference);
  const counter = await fetch(baseUrl + '/api/staff/orders', {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'Idempotency-Key': 'counter-during-pause' },
    body: JSON.stringify({ ...JSON.parse(orderBody), service: 'dine_in' }),
  });
  assert.equal(counter.status, 201);
});

test('optional customer phone stays public and follows saved Hazel cases only while configured', async t => {
  const startPilot = await startFixture(t);
  const baseUrl = await startPilot();
  const json = { 'Content-Type': 'application/json' };
  const login = await fetch(baseUrl + '/api/staff/login', {
    method: 'POST', headers: json, body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  const staff = { ...json, Cookie: login.headers.get('set-cookie').split(';')[0] };
  const settings = {
    hours: 'Daily · 10:00 am–5:00 pm', address: 'Test address', pickupEnabled: true, pickupMessage: '',
  };
  const update = body => fetch(baseUrl + '/api/staff/settings', {
    method: 'PUT', headers: staff, body: JSON.stringify(body),
  });
  const publicPhone = async () => (await (await fetch(baseUrl + '/api/menu')).json()).location.customerPhone;
  const askHazel = async message => {
    const response = await fetch(baseUrl + '/api/hazel', {
      method: 'POST', headers: json, body: JSON.stringify({ message }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };

  assert.equal(await publicPhone(), '');
  const invalid = await update({ ...settings, customerPhone: 'https://example.test' });
  assert.equal(invalid.status, 400);
  const saved = await update({ ...settings, customerPhone: '(020) 000-0000' });
  assert.equal(saved.status, 200);
  const normalized = '+254200000000';
  assert.equal((await saved.json()).settings.customerPhone, normalized);
  assert.equal(await publicPhone(), normalized);
  assert.equal((await update(settings)).status, 200);
  assert.equal(await publicPhone(), normalized);

  const handoff = await askHazel('My order is missing.');
  assert.equal(handoff.handoff, true);
  assert.match(handoff.caseCode, /^HZ-[0-9A-F]{12}$/);
  assert.ok(handoff.reply.includes(handoff.caseCode));
  assert.ok(handoff.reply.includes(normalized));
  const routineAnswer = await askHazel('Which cakes are available?');
  assert.equal(routineAnswer.handoff, false);
  assert.equal(routineAnswer.reply.includes(normalized), false);

  assert.equal((await update({ ...settings, customerPhone: '' })).status, 200);
  assert.equal(await publicPhone(), '');
  const allergenQuestion = await askHazel('Is the cake safe for a nut allergy?');
  assert.equal(allergenQuestion.handoff, true);
  assert.ok(allergenQuestion.reply.includes(allergenQuestion.caseCode));
  assert.equal(allergenQuestion.reply.includes(normalized), false);
});

test('Hazel recommends available items and pairs within a KES budget', async t => {
  const startPilot = await startFixture(t);
  const baseUrl = await startPilot();
  const headers = { 'Content-Type': 'application/json' };
  const ask = async message => {
    const response = await fetch(baseUrl + '/api/hazel', {
      method: 'POST', headers, body: JSON.stringify({ message }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };

  const pair = await ask('Can I get coffee and cake for KES 700?');
  assert.deepEqual(pair.items, ['flat-white', 'lemon-cake']);
  assert.match(pair.reply, /KES 670\.00/);
  const overBudgetPair = await ask('Coffee and cake under KES 670.');
  assert.deepEqual(overBudgetPair.items, []);
  assert.match(overBudgetPair.reply, /couldn’t find.*under KES 670\.00/);
  const namedPair = await ask('Mocha and Chocolate Layer Cake with a budget of KES 1,000.50');
  assert.deepEqual(namedPair.items, ['mocha', 'chocolate-cake']);
  assert.match(namedPair.reply, /KES 870\.00/);

  const oat = await ask('I need coffee with oat milk up to KSh 400.00');
  assert.deepEqual(oat.items, ['flat-white']);
  assert.match(oat.reply, /oat milk.*KES 400\.00/);
  assert.deepEqual((await ask('Coffee with oat milk under KSh 400')).items, []);
  assert.deepEqual((await ask('Cheapest coffee')).items, ['flat-white']);
  assert.match((await ask('I’m on a budget')).reply, /spending limit in KES/);
  assert.deepEqual((await ask('My 400 KES budget for coffee')).items, ['flat-white']);
  assert.match((await ask('Coffee under USD 500')).reply, /spending limit in KES/);
  assert.match((await ask('Dark Chocolate Mocha')).reply, /KES 420\.00/);
  assert.deepEqual((await ask('Do you have oat milk?')).items, ['flat-white', 'mocha']);
  const pickup = await ask('Can I pick up within 10 minutes?');
  assert.match(pickup.reply, /Website orders are for pickup/);
  assert.doesNotMatch(pickup.reply, /KES/);
  const timeQuestion = await ask('Do you serve coffee under 5 minutes?');
  assert.doesNotMatch(timeQuestion.reply, /KES/);
  assert.deepEqual(timeQuestion.items, ['flat-white', 'mocha']);
  const quantityQuestion = await ask('What coffee can I order for 2 people?');
  assert.doesNotMatch(quantityQuestion.reply, /KES/);
  const allergy = await ask('I have a nut allergy and a budget of KES 700');
  assert.equal(allergy.handoff, true);
  assert.deepEqual(allergy.items, []);

  const login = await fetch(baseUrl + '/api/staff/login', {
    method: 'POST', headers, body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  const staff = { ...headers, Cookie: login.headers.get('set-cookie').split(';')[0] };
  const changeMenu = async (id, body) => {
    const response = await fetch(baseUrl + '/api/staff/menu/' + id, {
      method: 'PATCH', headers: staff, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
  };
  await changeMenu('flat-white', { stock: 0 });
  const alternative = await ask('Coffee for under 500');
  assert.deepEqual(alternative.items, ['mocha']);
  assert.match(alternative.reply, /KES 420\.00/);
  await changeMenu('mocha', { price: 51000 });
  assert.deepEqual((await ask('Coffee for under 500')).items, []);
});

async function openPort() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((resolveClose, rejectClose) => {
    socket.close(error => error ? rejectClose(error) : resolveClose());
  });
  return port;
}

async function startFixture(t) {
  const { DATABASE_URL, REDIS_URL } = process.env;
  assert.ok(DATABASE_URL && REDIS_URL, 'Set DATABASE_URL and REDIS_URL to disposable pilot test services.');

  const fixtureId = randomBytes(10).toString('hex');
  const schema = `cafe_test_${fixtureId}`;
  const keyPrefix = `cafe-management-test-${fixtureId}`;
  const database = new Client({ connectionString: DATABASE_URL });
  const workers = [];
  let schemaCreated = false;

  t.after(async () => {
    const stopped = await Promise.allSettled(workers.map(stop => stop()));
    const cleaned = await Promise.allSettled([
      (async () => {
        try {
          if (schemaCreated) await database.query(`DROP SCHEMA "${schema}" CASCADE`);
        } finally {
          await database.end();
        }
      })(),
      workers.length ? clearRedisNamespace(REDIS_URL, keyPrefix) : Promise.resolve(),
    ]);
    const errors = [...stopped, ...cleaned].filter(result => result.status === 'rejected');
    if (errors.length) throw new AggregateError(errors.map(result => result.reason), 'Pilot fixture cleanup failed.');
  });

  await database.connect();
  await database.query(`CREATE SCHEMA "${schema}"`);
  schemaCreated = true;

  const databaseUrl = new URL(DATABASE_URL);
  const options = [databaseUrl.searchParams.get('options'), `-c search_path=${schema}`].filter(Boolean);
  databaseUrl.searchParams.set('options', options.join(' '));
  return (featureEnvironment = {}) => startPilot(workers, {
    DATABASE_URL: databaseUrl.href,
    REDIS_URL,
    REDIS_KEY_PREFIX: keyPrefix,
    ...featureEnvironment,
  });
}

async function clearRedisNamespace(url, keyPrefix) {
  const client = createClient({ url, socket: { connectTimeout: 2500, reconnectStrategy: false } });
  client.on('error', () => {});
  try {
    await client.connect();
    for await (const keys of client.scanIterator({ MATCH: `${keyPrefix}*` })) {
      if (keys.length) await client.del(keys);
    }
  } finally {
    if (client.isOpen) client.destroy();
  }
}

async function startPilot(workers, connections) {
  const port = await openPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: project,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      SECURE_COOKIES: '0',
      CAFE_FACEBOOK_ACCESS_TOKEN: '',
      CAFE_INSTAGRAM_ACCESS_TOKEN: '',
      CAFE_WHATSAPP_ACCESS_TOKEN: '',
      CAFE_TIKTOK_ACCESS_TOKEN: '',
      CAFE_PAYSTACK_TEST_SECRET_KEY: '',
      CAFE_PAYSTACK_CALLBACK_URL: '',
      CAFE_PAYSTACK_WEBHOOK_SIGNING_SECRET: '',
      CAFE_META_APP_SECRET: '',
      CAFE_META_WEBHOOK_TOKEN: '',
      CAFE_TIKTOK_RELAY_TOKEN: '',
      ...connections,
      STAFF_PASSWORD: password,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  for (const output of [child.stdout, child.stderr]) {
    output.on('data', buffer => { serverLog += buffer; });
  }
  const stopped = once(child, 'close');
  workers.push(async () => {
    child.kill('SIGTERM');
    const killTimeout = setTimeout(() => child.kill('SIGKILL'), 2500);
    killTimeout.unref();
    try {
      await stopped;
    } finally {
      clearTimeout(killTimeout);
    }
  });
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline && child.exitCode === null) {
    const health = await fetch(`${baseUrl}/healthz`).catch(() => null);
    if (health?.ok) return baseUrl;
    await delay(50);
  }
  assert.fail(`The isolated café server failed to start.\n${serverLog}`);
}

test('café pilot uses one ledger for pickup, POS, preparation, stock and cash reconciliation', async t => {
  const startPilot = await startFixture(t);
  const baseUrl = await startPilot();
  const replicaUrl = await startPilot();
  let staffCookie;

  async function request(path, { method = 'GET', body, staff, key, expected, origin = baseUrl } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (staff) headers.Cookie = staffCookie;
    if (key) headers['Idempotency-Key'] = key;
    const response = await fetch(`${origin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await response.json();
    if (expected) {
      assert.ok(expected.includes(response.status), `${method} ${path}: ${response.status} ${JSON.stringify(payload)}`);
    } else {
      assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(payload)}`);
    }
    return { payload, status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }

  const dashboard = async () => (await request('/api/staff/dashboard', { staff: true })).payload;
  const shift = (action, amount) => request('/api/staff/shift', { method: 'POST', staff: true, body: { action, amount } });
  const changeOrder = (code, action, expected) => request(`/api/staff/orders/${code}`, {
    method: 'PATCH', staff: true, body: { action }, expected,
  });
  const orderBody = (id, modifiers = []) => ({ name: 'Pilot Guest', items: [{ id, quantity: 2, modifiers }] });

  await request('/api/staff/dashboard', { expected: [401] });
  assert.equal((await fetch(`${baseUrl}/.env`)).status, 404);
  for (const path of ['/', '/site.js', '/hub', '/hub.js', '/api/menu']) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.ok(response.ok, `${path} is available before sign-in`);
    assert.equal((await response.text()).includes(password), false, `${path} keeps the staff password private`);
  }
  await request('/api/staff/login', { method: 'POST', body: { password: 'incorrect-pilot-test' }, expected: [401] });
  const login = await request('/api/staff/login', { method: 'POST', body: { password } });
  assert.ok(login.cookie);
  staffCookie = login.cookie;
  await request('/api/staff/dashboard', { staff: true, origin: replicaUrl });

  const { payload: menu } = await request('/api/menu');
  assert.equal(menu.currency, 'KES');
  assert.equal(menu.demo, true);
  assert.ok(menu.items.every(row => !Object.hasOwn(row, 'stock') && !Object.hasOwn(row, 'enabled')));
  const item = menu.items.find(row => row.available && row.modifiers?.length) ?? menu.items.find(row => row.available);
  assert.ok(item, 'sample menu includes a sellable item');
  const modifier = item.modifiers[0];
  const modifiers = modifier ? [modifier.id] : [];
  const expectedTotal = 2 * (item.price + (modifier?.price ?? 0));
  const initialStock = 8;
  await request(`/api/staff/menu/${item.id}`, { method: 'PATCH', staff: true, body: { stock: initialStock, available: true } });

  const payload = orderBody(item.id, modifiers);
  await request('/api/orders', { method: 'POST', body: payload, expected: [400, 422] });
  const [first, duplicate] = await Promise.all([
    request('/api/orders', { method: 'POST', key: 'pilot-pickup-001', body: payload }),
    request('/api/orders', { method: 'POST', key: 'pilot-pickup-001', body: payload, origin: replicaUrl }),
  ]);
  assert.deepEqual([first.status, duplicate.status].sort(), [200, 201]);
  const order = first.payload.order;
  assert.equal(order.code, duplicate.payload.order.code);
  assert.equal(order.total, expectedTotal);
  await request('/api/orders', {
    method: 'POST', key: 'pilot-pickup-001', body: { ...payload, name: 'Different Guest' }, expected: [409],
  });
  const tracked = (await request(`/api/orders/${order.code}`)).payload.order;
  assert.equal(tracked.code, order.code);
  assert.equal(Object.hasOwn(tracked, 'name'), false);
  const afterOrder = await dashboard();
  assert.equal(afterOrder.orders.filter(row => row.code === order.code).length, 1);
  assert.equal(afterOrder.menu.find(row => row.id === item.id).stock, initialStock - 2);

  await changeOrder(order.code, 'collect', [400, 409, 422]);
  const openingCash = 50000;
  await shift('open', openingCash);
  await changeOrder(order.code, 'prepare');
  await changeOrder(order.code, 'ready');
  await changeOrder(order.code, 'complete', [400, 409, 422]);
  await changeOrder(order.code, 'collect');
  await changeOrder(order.code, 'complete');
  const paidDashboard = await dashboard();
  assert.equal(paidDashboard.metrics.received, expectedTotal);
  assert.equal(paidDashboard.metrics.expectedCash, openingCash + expectedTotal);
  await changeOrder(order.code, 'refund');
  const refundedDashboard = await dashboard();
  assert.equal(refundedDashboard.metrics.refunds, expectedTotal);
  assert.equal(refundedDashboard.metrics.expectedCash, openingCash);

  const counter = await request('/api/staff/orders', {
    method: 'POST', staff: true, key: 'pilot-counter-001', body: { ...orderBody(item.id), service: 'dine_in' },
  });
  const counterOrder = counter.payload.order;
  const counterStock = (await dashboard()).menu.find(row => row.id === item.id).stock;
  await changeOrder(counterOrder.code, 'cancel');
  assert.equal((await dashboard()).menu.find(row => row.id === item.id).stock, counterStock + 2);
  await request(`/api/staff/menu/${item.id}`, { method: 'PATCH', staff: true, body: { stock: 0 } });
  await request('/api/orders', { method: 'POST', key: 'pilot-sold-out-001', body: payload, expected: [400, 409, 422] });

  const countingDifference = 125;
  await shift('close', openingCash - countingDifference);
  const closed = (await dashboard()).metrics;
  assert.equal(closed.shiftOpen, false);
  assert.equal(closed.variance, -countingDifference);

  await request(`/api/staff/menu/${item.id}`, { method: 'PATCH', staff: true, body: { stock: 2 } });
  const attempts = await Promise.all([
    request('/api/orders', { method: 'POST', key: 'pilot-final-stock-a', body: payload, expected: [201, 409] }),
    request('/api/orders', { method: 'POST', key: 'pilot-final-stock-b', body: payload, expected: [201, 409], origin: replicaUrl }),
  ]);
  assert.deepEqual(attempts.map(attempt => attempt.status).sort(), [201, 409]);
  const winner = attempts.find(attempt => attempt.status === 201).payload.order;
  const afterRace = await dashboard();
  assert.equal(afterRace.orders.filter(row => row.code === winner.code).length, 1);
  assert.equal(afterRace.orders.length, 3);
  assert.equal(afterRace.menu.find(row => row.id === item.id).stock, 0);
});

test('Hazel routes an allergen enquiry to staff and social approval stays inside the hub', async t => {
  const startPilot = await startFixture(t);
  const baseUrl = await startPilot();
  const json = { 'Content-Type': 'application/json' };
  const hazel = await fetch(`${baseUrl}/api/hazel`, {
    method: 'POST', headers: json, body: JSON.stringify({ message: 'I have a severe nut allergy. Is the cake safe for me?' }),
  });
  assert.ok(hazel.ok);
  const answer = await hazel.json();
  assert.equal(answer.handoff, true);
  assert.ok(answer.caseCode);

  const login = await fetch(`${baseUrl}/api/staff/login`, {
    method: 'POST', headers: json, body: JSON.stringify({ password }),
  });
  assert.ok(login.ok);
  const staff = { ...json, Cookie: login.headers.get('set-cookie').split(';')[0] };
  const dashboard = async () => {
    const response = await fetch(`${baseUrl}/api/staff/dashboard`, { headers: staff });
    assert.ok(response.ok);
    return response.json();
  };
  const initial = await dashboard();
  assert.ok(initial.handoffs.some(item => item.code === answer.caseCode));
  assert.equal(initial.channels.length, 4);
  assert.ok(initial.channels.every(channel => channel.status !== 'connected'));
  const handled = await fetch(`${baseUrl}/api/staff/handoffs/${answer.caseCode}`, {
    method: 'PATCH', headers: staff, body: JSON.stringify({ status: 'resolved' }),
  });
  assert.ok(handled.ok);

  const body = 'Try a freshly brewed coffee with a slice of cake.';
  const created = await fetch(`${baseUrl}/api/staff/drafts`, {
    method: 'POST', headers: staff, body: JSON.stringify({ channel: initial.channels[0].id, body }),
  });
  assert.ok(created.ok);
  const draft = (await dashboard()).drafts.find(item => item.body === body);
  assert.equal(draft.status, 'draft');
  const approved = await fetch(`${baseUrl}/api/staff/drafts/${draft.id}`, {
    method: 'PATCH', headers: staff, body: JSON.stringify({ status: 'approved' }),
  });
  assert.ok(approved.ok);
  const final = await dashboard();
  assert.equal(final.drafts.find(item => item.id === draft.id).status, 'approved');
  assert.equal(final.handoffs.find(item => item.code === answer.caseCode).status, 'resolved');
});
