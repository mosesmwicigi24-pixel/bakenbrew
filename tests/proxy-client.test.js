'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { clientAddress } = require('../proxy-client.js');

const proxy = '172.24.0.1';

function request(peer, forwarded) {
  return { socket: { remoteAddress: peer }, headers: { 'x-real-ip': forwarded } };
}

test('only the configured proxy peer can supply the client address', () => {
  assert.equal(clientAddress(request('::ffff:172.24.0.1', '192.0.2.1'), proxy), '192.0.2.1');
  assert.equal(clientAddress(request(proxy, '2001:db8::2'), proxy), '2001:db8::2');
  assert.equal(clientAddress(request('192.0.2.3', '192.0.2.1'), proxy), '192.0.2.3');
  assert.equal(clientAddress(request(proxy, '192.0.2.1')), proxy);
});

test('ambiguous or invalid client headers keep the proxy peer for rate limits', () => {
  assert.equal(clientAddress(request(proxy, '192.0.2.1, 192.0.2.2'), proxy), proxy);
  assert.equal(clientAddress(request(proxy, ['192.0.2.1', '192.0.2.2']), proxy), proxy);
  assert.equal(clientAddress(request(proxy), proxy), proxy);
});
