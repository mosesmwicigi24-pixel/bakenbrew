'use strict';

const assert = require('node:assert/strict');
const { createHmac, randomBytes } = require('node:crypto');
const { test } = require('node:test');
const { Pool } = require('pg');
const { openDomain } = require('../domain.js');
const { openSocialInbox } = require('../social-inbox.js');

const config = {
  CAFE_META_APP_SECRET: 'fake-meta-app-secret-for-fixtures',
  CAFE_META_WEBHOOK_TOKEN: 'fake-meta-verify-token-for-fixtures',
  CAFE_FACEBOOK_PAGE_ID: '123456789012345',
  CAFE_INSTAGRAM_ACCOUNT_ID: '178412345678901',
  CAFE_WHATSAPP_PHONE_ID: '235678901234567',
  CAFE_TIKTOK_RELAY_TOKEN: 'fake-tiktok-relay-token-for-fixtures',
};
const relayHeader = 'Bearer ' + config.CAFE_TIKTOK_RELAY_TOKEN;
const demoSender = '254700000000';

async function fixture(t) {
  const databaseUrl = process.env.DATABASE_URL;
  assert.ok(databaseUrl, 'Set DATABASE_URL to a disposable PostgreSQL test service.');
  const schema = 'inbox_test_' + randomBytes(8).toString('hex');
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
  await openDomain(pools[0]);
  const [inbox, other] = await Promise.all(pools.map(pool => openSocialInbox(pool, config)));
  return { pool: pools[0], inbox, other };
}

function sign(raw) {
  return 'sha256=' + createHmac('sha256', config.CAFE_META_APP_SECRET).update(raw).digest('hex');
}

function send(inbox, payload) {
  const raw = Buffer.from(JSON.stringify(payload, null, 2) + '\n');
  return inbox.ingestMeta(raw, sign(raw));
}

function message(account, id, text, sender = demoSender) {
  return { sender: { id: sender }, recipient: { id: account }, message: { mid: id, text } };
}

function page(events) {
  return { object: 'page', entry: [{ id: config.CAFE_FACEBOOK_PAGE_ID, messaging: events }] };
}

function whatsapp(phone, rows) {
  return { field: 'messages', value: { metadata: { phone_number_id: phone }, messages: rows,
    contacts: [{ profile: { name: 'Fixture contact profile' }, wa_id: demoSender }] } };
}

function challenge(verifyToken = config.CAFE_META_WEBHOOK_TOKEN) {
  return new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': verifyToken, 'hub.challenge': '123456789' });
}

test('Meta verification requires exact configuration, a valid subscription challenge and signed raw UTF-8 bytes', async t => {
  const { inbox, pool } = await fixture(t);
  assert.equal(inbox.metaChallenge(challenge()), '123456789');
  assert.throws(() => inbox.metaChallenge(challenge('bad-token')), { status: 403 });
  const ambiguous = challenge();
  ambiguous.append('hub.verify_token', config.CAFE_META_WEBHOOK_TOKEN);
  assert.throws(() => inbox.metaChallenge(ambiguous), { status: 403 });
  const disconnected = await openSocialInbox(pool, { CAFE_META_APP_SECRET: config.CAFE_META_APP_SECRET });
  assert.throws(() => disconnected.metaChallenge(challenge()), { status: 503 });
  await assert.rejects(disconnected.ingestMeta(Buffer.from('{}'), sign(Buffer.from('{}'))), { status: 503 });
  await assert.rejects(disconnected.ingestTikTok({}, relayHeader), { status: 503 });

  const payload = page([message(config.CAFE_FACEBOOK_PAGE_ID, 'mid.raw-check', 'Fresh coffee?')]);
  const rawWithWhitespace = Buffer.from(JSON.stringify(payload, null, 2));
  const normalized = Buffer.from(JSON.stringify(payload));
  await assert.rejects(inbox.ingestMeta(normalized, sign(rawWithWhitespace)), { status: 403 });
  await assert.rejects(inbox.ingestMeta(rawWithWhitespace, 'sha256=' + '0'.repeat(64)), { status: 403 });
  const invalidJson = Buffer.from('{');
  await assert.rejects(inbox.ingestMeta(invalidJson, sign(invalidJson)), { status: 400 });
  const invalidUtf8 = Buffer.from([123, 34, 0xff, 34, 58, 49, 125]);
  await assert.rejects(inbox.ingestMeta(invalidUtf8, sign(invalidUtf8)), { status: 400 });
  const oversized = Buffer.alloc(256 * 1024 + 1, 32);
  await assert.rejects(inbox.ingestMeta(oversized, sign(oversized)), { status: 413 });
  await assert.rejects(send(inbox, page(Array.from({ length: 101 }, (_, i) => message(config.CAFE_FACEBOOK_PAGE_ID, `mid.limit-${i}`, 'Coffee')))),
    { status: 413 });
  assert.deepEqual(await inbox.list(), []);
});

test('only allowlisted Meta private text is retained and senders are pseudonymized per channel', async t => {
  const { inbox } = await fixture(t);
  const account = config.CAFE_FACEBOOK_PAGE_ID;
  const first = message(account, 'mid.facebook', 'How late is pickup?');
  const duplicate = message(account, 'mid.facebook', 'This retry cannot change the message.');
  const echo = message(account, 'mid.echo', 'Outbound message');
  echo.message.is_echo = true;
  const attachment = message(account, 'mid.attachment', 'Media caption');
  attachment.message.attachments = [{ title: 'private.png' }];
  const mismatch = message('999', 'mid.mismatch', 'Wrong recipient');
  const self = message(account, 'mid.self', 'Own message', account);
  const payload = page([first, duplicate, echo, attachment, mismatch, self, { read: { watermark: 23 } }]);
  payload.entry.push({ id: '999', messaging: [message('999', 'mid.other-page', 'Wrong page')] });
  const facebook = await send(inbox, payload);
  assert.deepEqual(facebook, { accepted: 1, duplicates: 1, ignored: 6 });
  assert.equal((await send(inbox, payload)).duplicates, 2);

  const instagram = config.CAFE_INSTAGRAM_ACCOUNT_ID;
  assert.equal((await send(inbox, { object: 'instagram', entry: [{ id: instagram,
    messaging: [message(instagram, 'mid.instagram', 'Do you have lemon cake?')] }] })).accepted, 1);
  assert.equal((await send(inbox, { object: 'instagram', entry: [{ id: account, messaging: [first] }] })).accepted, 0);
  const phone = config.CAFE_WHATSAPP_PHONE_ID;
  const whatsappDelivery = { object: 'whatsapp_business_account', entry: [{ id: 'business-fixture', changes: [
    whatsapp(phone, [
      { id: 'wamid.allowed=', from: demoSender, type: 'text', text: { body: '  Can I order two mochas?  ' } },
      { id: 'wamid.image', from: demoSender, type: 'image', image: { caption: 'Ignored media' } },
    ]),
    whatsapp('999', [{ id: 'wamid.wrong', from: demoSender, type: 'text', text: { body: 'Wrong number' } }]),
    { field: 'messages', value: { metadata: { phone_number_id: phone }, statuses: [{ id: 'wamid.sent' }] } },
  ] }] };
  assert.deepEqual(await send(inbox, whatsappDelivery), { accepted: 1, duplicates: 0, ignored: 3 });
  assert.equal((await send(inbox, { object: 'unknown', entry: payload.entry })).accepted, 0);

  const rows = await inbox.list();
  assert.deepEqual(rows.map(row => row.channel), ['whatsapp', 'instagram', 'facebook']);
  assert.deepEqual(rows.map(row => row.text), ['Can I order two mochas?', 'Do you have lemon cake?', 'How late is pickup?']);
  assert(rows.every(row => row.senderKey.length === 64 && row.status === 'new' && row.receivedAt instanceof Date));
  assert.equal(new Set(rows.map(row => row.senderKey)).size, 3);
  assert.doesNotMatch(JSON.stringify(rows), /254700000000|Fixture contact profile|private\.png/);
  assert.deepEqual(await inbox.get(String(rows[0].id)), rows[0]);
  await assert.rejects(inbox.get(2147483648), { status: 404 });
});

test('TikTok relay deduplicates concurrent deliveries and the first manager review is audited once', async t => {
  const { pool, inbox, other } = await fixture(t);
  const relay = { eventId: 'relay-1', senderId: demoSender, text: 'Do you make iced coffee?', senderProfile: 'Do not retain this field' };
  await assert.rejects(inbox.ingestTikTok(relay, 'Bearer wrong-token'), { status: 403 });
  await assert.rejects(inbox.ingestTikTok({ ...relay, text: 'x'.repeat(2001) }, relayHeader), { status: 400 });
  await assert.rejects(inbox.ingestTikTok({ ...relay, text: '\ud800' }, relayHeader), { status: 400 });
  const outcomes = await Promise.all([inbox.ingestTikTok(relay, relayHeader), other.ingestTikTok(relay, relayHeader)]);
  assert.equal(outcomes.reduce((sum, outcome) => sum + outcome.accepted, 0), 1);
  assert.equal(outcomes.reduce((sum, outcome) => sum + outcome.duplicates, 0), 1);

  const [received] = await inbox.list();
  assert.equal(received.channel, 'tiktok');
  assert.equal(received.externalEventId, 'relay-1');
  assert.equal(received.reviewedBy, null);
  assert.doesNotMatch(JSON.stringify(received), /254700000000|Do not retain this field/);
  const reviewed = await Promise.all([inbox.markReviewed(received.id, 'manager-one'), other.markReviewed(received.id, 'manager-two')]);
  assert(reviewed.every(row => row.status === 'reviewed' && row.reviewedBy === reviewed[0].reviewedBy));
  assert.deepEqual(await inbox.get(received.id), reviewed[0]);
  const audit = await pool.query("SELECT actor FROM activity WHERE subject = $1 AND action = 'social_inbox_reviewed'", ['social-inbox-' + received.id]);
  assert.deepEqual(audit.rows, [{ actor: reviewed[0].reviewedBy }]);
  await assert.rejects(inbox.markReviewed(received.id + 50000, 'manager-one'), { status: 404 });
});

test('concurrent overlapping Meta batches insert each ID once and the queue shows the newest 100', async t => {
  const { inbox, other } = await fixture(t);
  const account = config.CAFE_FACEBOOK_PAGE_ID;
  const messages = Array.from({ length: 100 }, (_, i) => message(account, `mid.queue-${String(i).padStart(3, '0')}`, 'Menu enquiry'));
  const outcomes = await Promise.all([send(inbox, page(messages)), send(other, page([...messages].reverse()))]);
  assert.equal(outcomes.reduce((sum, outcome) => sum + outcome.accepted, 0), 100);
  assert.equal(outcomes.reduce((sum, outcome) => sum + outcome.duplicates, 0), 100);
  await send(inbox, page([message(account, 'mid.newest', 'New enquiry')]));
  const newest = await inbox.list();
  assert.equal(newest.length, 100);
  assert.equal(newest[0].externalEventId, 'mid.newest');
  assert.equal(newest.some(row => row.externalEventId === 'mid.queue-000'), false);
});
