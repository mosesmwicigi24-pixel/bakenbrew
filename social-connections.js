'use strict';

const { createHash } = require('node:crypto');
const { requireInput } = require('./domain.js');
const { socialInboxSetup } = require('./social-inbox.js');

const statusRetention = 60 * 60 * 24;
const messages = {
  denied: 'The provider rejected the access token or account permissions.',
  unconfirmed: 'The provider did not confirm the selected account.',
  unavailable: 'The provider could not be reached. Try verifying again.',
};
const verificationMessages = new Set(Object.values(messages));

function accountDefinitions(config) {
  const graphVersion = config.CAFE_META_GRAPH_VERSION || 'v24.0';
  const versionValid = /^v\d{1,3}\.\d{1,2}$/.test(graphVersion);
  function meta(id, token, fields) {
    return {
      token, id,
      url: versionValid && /^\d{1,30}$/.test(id ?? '')
        ? 'https://graph.facebook.com/' + graphVersion + '/' + id + '?fields=' + fields
        : '',
    };
  }

  return {
    facebook: meta(config.CAFE_FACEBOOK_PAGE_ID, config.CAFE_FACEBOOK_ACCESS_TOKEN, 'id,name'),
    instagram: meta(config.CAFE_INSTAGRAM_ACCOUNT_ID, config.CAFE_INSTAGRAM_ACCESS_TOKEN, 'id,username'),
    whatsapp: meta(config.CAFE_WHATSAPP_PHONE_ID, config.CAFE_WHATSAPP_ACCESS_TOKEN, 'id,verified_name'),
    tiktok: {
      token: config.CAFE_TIKTOK_ACCESS_TOKEN,
      url: 'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name',
    },
  };
}

function cachedSummary(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let summary;
  try {
    summary = JSON.parse(value);
  } catch {
    return null;
  }
  const checkedAt = summary?.checkedAt;
  if (typeof checkedAt !== 'string' || !Number.isFinite(Date.parse(checkedAt))) return null;
  if (summary.status === 'verified' && typeof summary.account === 'string' && summary.account.length <= 100) {
    return { status: 'verified', account: summary.account, checkedAt };
  }
  if (summary.status === 'error' && verificationMessages.has(summary.message)) {
    return { status: 'error', message: summary.message, checkedAt };
  }
  return null;
}

function openSocialConnections(cache, prefix, config = process.env, request = fetch) {
  const definitions = accountDefinitions(config);
  const inboxSetup = socialInboxSetup(config);
  const ready = definition => Boolean(definition?.token && definition.url);
  const key = (id) => {
    const { url, token } = definitions[id];
    const fingerprint = createHash('sha256').update(url).update('\0').update(token).digest('hex');
    return prefix + ':social-check:v2:' + id + ':' + fingerprint;
  };

  async function verify(id) {
    requireInput(Object.hasOwn(definitions, id), 'Choose a supported account.', 404);
    const definition = definitions[id];
    requireInput(ready(definition), 'Configure the café’s account credentials before verifying this channel.', 409);
    const summary = { status: 'error', checkedAt: new Date().toISOString() };
    try {
      const response = await request(definition.url, {
        headers: { Authorization: 'Bearer ' + definition.token, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (response.ok) {
        const data = await response.json().catch(() => null);
        const profile = id === 'tiktok' ? data?.data?.user : data;
        const identity = id === 'tiktok' ? profile?.open_id : profile?.id;
        const label = profile?.username ?? profile?.name ?? profile?.verified_name ?? profile?.display_name;
        const identityConfirmed = id === 'tiktok' ? data?.error?.code === 'ok' : !data?.error && identity === definition.id;
        if (identityConfirmed && typeof identity === 'string' && identity.trim()) {
          summary.status = 'verified';
          summary.account = typeof label === 'string' ? label.slice(0, 100) : '';
        }
      }
      if (summary.status === 'error') {
        summary.message = response.status === 401 || response.status === 403
          ? messages.denied : messages.unconfirmed;
      }
    } catch {
      summary.message = messages.unavailable;
    }
    await cache.set(key(id), JSON.stringify(summary), { expiration: { type: 'EX', value: statusRetention } });
    return { id, ...summary };
  }

  async function withStatus(channels) {
    return Promise.all(channels.map(async (channel) => {
      if (!Object.hasOwn(definitions, channel.id)) return channel;
      const details = { ...channel, inbox: inboxSetup[channel.id] };
      if (!ready(definitions[channel.id])) return details;
      const stored = await cache.get(key(channel.id)).catch(() => null);
      return { ...details, ...(cachedSummary(stored) ?? { status: 'ready_to_verify' }) };
    }));
  }

  return { verify, withStatus };
}

module.exports = { openSocialConnections };
