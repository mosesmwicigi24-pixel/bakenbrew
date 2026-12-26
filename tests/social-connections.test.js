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
    return Response.json({ data: { user: { open_id: 'test-account', display_name: 'Sample café' } } });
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
