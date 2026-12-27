'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { openSocialConnections } = require('../social-connections.js');

function cacheFixture() {
  const records = new Map();
  return {
    get: async key => records.get(key),
    set: async (key, value, options) => {
      assert.deepEqual(options, { expiration: { type: 'EX', value: 86400 } });
      records.set(key, value);
    },
    records,
  };
}

test('account verification keeps provider tokens out of responses and persisted statuses', async () => {
  const cache = cacheFixture();
  const channels = [{ id: 'tiktok', name: 'TikTok', status: 'pending' }, { id: 'facebook', name: 'Facebook', status: 'pending' }];
  let calls = 0;
  const request = async (url, options) => {
    calls += 1;
    assert.equal(url, 'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    assert.equal(options.redirect, 'error');
    return Response.json({ error: { code: 'ok' }, data: { user: { open_id: 'test-account', display_name: 'Sample café' } } });
  };
  const social = openSocialConnections(cache, 'test', { CAFE_TIKTOK_ACCESS_TOKEN: 'test-token' }, request);
  const initial = await social.withStatus(channels);
  assert.deepEqual(initial.map(channel => channel.status), ['ready_to_verify', 'pending']);
  await assert.rejects(social.verify('facebook'), { status: 409 });
  const report = await social.verify('tiktok');
  assert.equal(report.status, 'verified');
  assert.equal(report.account, 'Sample café');
  assert.equal((await social.withStatus(channels))[0].status, 'verified');
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify([report, [...cache.records]]), /test-token|test-account/);
  const rotated = openSocialConnections(cache, 'test', { CAFE_TIKTOK_ACCESS_TOKEN: 'rotated-token' }, request);
  assert.equal((await rotated.withStatus(channels))[0].status, 'ready_to_verify');
});

test('Meta verification rejects mismatched accounts and discards provider error details', async () => {
  const cache = cacheFixture();
  const definition = { CAFE_META_GRAPH_VERSION: 'v24.0', CAFE_INSTAGRAM_ACCOUNT_ID: '123', CAFE_INSTAGRAM_ACCESS_TOKEN: 'fake' };
  const social = openSocialConnections(cache, 'test', definition, async (url) => {
    assert.equal(url, 'https://graph.facebook.com/v24.0/123?fields=id,username');
    return Response.json({ id: '456', username: 'different-account' });
  });
  const report = await social.verify('instagram');
  assert.equal(report.status, 'error');
  assert.doesNotMatch(JSON.stringify(report), /different-account|456/);

  const denied = openSocialConnections(cache, 'test', definition, async () => new Response('Provider details', { status: 403 }));
  const failure = await denied.verify('instagram');
  assert.match(failure.message, /access token or account permissions/);
  assert.doesNotMatch(JSON.stringify(failure), /Provider details/);
});

test('Meta identity verification uses the selected account and endpoint for Facebook, Instagram, and WhatsApp', async () => {
  const cache = cacheFixture();
  const config = {
    CAFE_FACEBOOK_PAGE_ID: '101', CAFE_FACEBOOK_ACCESS_TOKEN: 'facebook-fixture-token',
    CAFE_INSTAGRAM_ACCOUNT_ID: '202', CAFE_INSTAGRAM_ACCESS_TOKEN: 'instagram-fixture-token',
    CAFE_WHATSAPP_PHONE_ID: '303', CAFE_WHATSAPP_ACCESS_TOKEN: 'whatsapp-fixture-token',
  };
  const providers = [
    { channel: 'facebook', url: 'https://graph.facebook.com/v24.0/101?fields=id,name', token: config.CAFE_FACEBOOK_ACCESS_TOKEN,
      profile: { id: '101', name: 'Café Page' }, label: 'Café Page' },
    { channel: 'instagram', url: 'https://graph.facebook.com/v24.0/202?fields=id,username', token: config.CAFE_INSTAGRAM_ACCESS_TOKEN,
      profile: { id: '202', username: 'cafe-instagram' }, label: 'cafe-instagram' },
    { channel: 'whatsapp', url: 'https://graph.facebook.com/v24.0/303?fields=id,verified_name', token: config.CAFE_WHATSAPP_ACCESS_TOKEN,
      profile: { id: '303', verified_name: 'Café WhatsApp' }, label: 'Café WhatsApp' },
  ];
  const request = async (url, options) => {
    const provider = providers.find(item => item.url === url);
    assert.ok(provider);
    assert.equal(options.headers.Authorization, 'Bearer ' + provider.token);
    assert.equal(options.redirect, 'error');
    return Response.json(provider.profile);
  };
  const social = openSocialConnections(cache, 'test', config, request);
  for (const provider of providers) {
    const summary = await social.verify(provider.channel);
    assert.equal(summary.status, 'verified');
    assert.equal(summary.account, provider.label);
  }
  const channels = providers.map(({ channel: id }) => ({ id, status: 'pending' }));
  assert.deepEqual((await social.withStatus(channels)).map(row => row.status), ['verified', 'verified', 'verified']);
  assert.doesNotMatch(JSON.stringify([...cache.records]), /(?:facebook|instagram|whatsapp)-fixture-token/);
});

test('an error or missing success marker in a provider envelope cannot verify an account', async () => {
  const cache = cacheFixture();
  const user = { open_id: 'private-provider-id', display_name: 'Unverified name' };
  for (const error of [{ code: 'scope_not_authorized', message: 'private-provider-details' }, undefined]) {
    const tiktok = openSocialConnections(cache, 'test', { CAFE_TIKTOK_ACCESS_TOKEN: 'fixture-only-token' },
      async () => Response.json({ data: { user }, error }));
    const result = await tiktok.verify('tiktok');
    assert.equal(result.status, 'error');
    assert.doesNotMatch(JSON.stringify(result), /private-provider|Unverified name|fixture-only-token/);
  }
  const facebook = openSocialConnections(cache, 'test', { CAFE_FACEBOOK_PAGE_ID: '101', CAFE_FACEBOOK_ACCESS_TOKEN: 'fixture-only-token' },
    async () => Response.json({ id: '101', name: 'Unverified Page', error: { message: 'private-provider-details' } }));
  const result = await facebook.verify('facebook');
  assert.equal(result.status, 'error');
  assert.doesNotMatch(JSON.stringify(result), /private-provider|Unverified Page/);
});

test('damaged or unreadable verification cache entries leave social channels and the dashboard available', async () => {
  const cache = cacheFixture();
  const config = { CAFE_TIKTOK_ACCESS_TOKEN: 'fixture-only-token' };
  const request = async () => Response.json({ error: { code: 'ok' }, data: { user: { open_id: 'test-account', display_name: 'Cafe' } } });
  const social = openSocialConnections(cache, 'test', config, request);
  const channels = [{ id: 'tiktok', name: 'TikTok', status: 'pending' }, { id: 'facebook', name: 'Facebook', status: 'pending' }];
  const unverified = await social.withStatus(channels);
  const summary = await social.verify('tiktok');
  const [key] = cache.records.keys();
  cache.records.set(key, '{bad json');
  assert.deepEqual(await social.withStatus(channels), unverified);
  cache.records.set(key, JSON.stringify({ ...summary, id: 'unexpected', name: 'unexpected', token: 'private-cache-value' }));
  const status = await social.withStatus(channels);
  assert.deepEqual(status[0], { ...unverified[0], status: 'verified', account: 'Cafe', checkedAt: summary.checkedAt });
  const unavailableCache = { ...cache, get: async () => { throw new Error('Optional status lookup failed'); } };
  const unavailable = openSocialConnections(unavailableCache, 'test', config, request);
  assert.deepEqual(await unavailable.withStatus(channels), unverified);
});

test('inbox setup reports per-channel callback prerequisites independently of identity verification', async () => {
  const cache = cacheFixture();
  const channels = ['facebook', 'instagram', 'whatsapp', 'tiktok'].map(id => ({ id, status: 'pending' }));
  const notConfigured = openSocialConnections(cache, 'test', {});
  const pending = await notConfigured.withStatus(channels);
  assert.deepEqual(pending.map(channel => channel.inbox.missing), [
    ['Facebook Page ID', 'Meta app secret', 'Meta verification token'],
    ['Instagram professional account ID', 'Meta app secret', 'Meta verification token'],
    ['WhatsApp Cloud API phone number ID', 'Meta app secret', 'Meta verification token'],
    ['TikTok relay bearer token'],
  ]);

  const config = {
    CAFE_FACEBOOK_PAGE_ID: '102345', CAFE_WHATSAPP_PHONE_ID: 'invalid phone ID',
    CAFE_META_APP_SECRET: 'private-meta-app-secret', CAFE_META_WEBHOOK_TOKEN: 'private-meta-verify-token',
    CAFE_TIKTOK_ACCESS_TOKEN: 'private-tiktok-identity-token',
  };
  let requests = 0;
  const social = openSocialConnections(cache, 'test', config, async () => {
    requests++;
    return Response.json({ error: { code: 'ok' }, data: { user: { open_id: 'private-tiktok-id', display_name: 'Cafe' } } });
  });
  await social.verify('tiktok');
  const [facebook, instagram, whatsapp, tiktok] = await social.withStatus(channels);
  assert.equal(facebook.status, 'pending');
  assert.deepEqual(facebook.inbox, { callbackPath: '/api/social/meta/webhook', missing: [] });
  assert.deepEqual(instagram.inbox.missing, ['Instagram professional account ID']);
  assert.deepEqual(whatsapp.inbox.missing, ['WhatsApp Cloud API phone number ID']);
  assert.equal(tiktok.status, 'verified');
  assert.deepEqual(tiktok.inbox, { callbackPath: '/api/social/tiktok/inbound', missing: ['TikTok relay bearer token'] });
  assert.equal(requests, 1);
  assert.doesNotMatch(JSON.stringify([facebook, instagram, whatsapp, tiktok]), /private-|102345/);

  const relayOnly = openSocialConnections(cache, 'test', { CAFE_TIKTOK_RELAY_TOKEN: 'private-relay-token' });
  const [relay] = await relayOnly.withStatus([channels[3]]);
  assert.equal(relay.status, 'pending');
  assert.deepEqual(relay.inbox, { callbackPath: '/api/social/tiktok/inbound', missing: [] });
  assert.doesNotMatch(JSON.stringify(relay), /private-relay-token/);
});
