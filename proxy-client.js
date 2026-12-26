'use strict';

const { isIP } = require('node:net');

function normalizeAddress(address) {
  const ipv4 = address?.match(/^::ffff:(.+)$/i)?.[1];
  return isIP(ipv4 ?? '') === 4 ? ipv4 : address;
}

function clientAddress(request, trustedProxy) {
  const peer = normalizeAddress(request.socket.remoteAddress) ?? '';
  const supplied = request.headers['x-real-ip'];
  if (trustedProxy && peer === normalizeAddress(trustedProxy) && typeof supplied === 'string' && isIP(supplied)) {
    return normalizeAddress(supplied);
  }
  return peer;
}

module.exports = { clientAddress };
