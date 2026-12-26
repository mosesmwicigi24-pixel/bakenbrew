'use strict';

const { createHash } = require('node:crypto');
const { requireInput } = require('./domain.js');

const statusRetention = 60 * 60 * 24;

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

function openSocialConnections(cache, prefix, config = process.env, request = fetch) {
  const definitions = accountDefinitions(config);
  const ready = definition => Boolean(definition?.token && definition.url);
  const key = (id) => {
    const { url, token } = definitions[id];
    const fingerprint = createHash('sha256').update(url).update('\0').update(token).digest('hex');
    return prefix + ':social-check:' + id + ':' + fingerprint;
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
        const data = await response.json();
        const profile = id === 'tiktok' ? data?.data?.user : data;
        const identity = id === 'tiktok' ? profile?.open_id : profile?.id;
        const label = profile?.username ?? profile?.name ?? profile?.verified_name ?? profile?.display_name;
        if (typeof identity === 'string' && identity && (id === 'tiktok' || identity === definition.id)) {
          summary.status = 'verified';
          summary.account = typeof label === 'string' ? label.slice(0, 100) : '';
        }
      }
      if (summary.status === 'error') {
        summary.message = response.status === 401 || response.status === 403
          ? 'The provider rejected the access token or account permissions.'
          : 'The provider did not confirm the selected account.';
      }
    } catch {
      summary.message = 'The provider could not be reached. Try verifying again.';
    }
    await cache.set(key(id), JSON.stringify(summary), { expiration: { type: 'EX', value: statusRetention } });
    return { id, ...summary };
  }

  async function withStatus(channels) {
    return Promise.all(channels.map(async (channel) => {
      if (!ready(definitions[channel.id])) return channel;
      const stored = await cache.get(key(channel.id));
      return stored ? { ...channel, ...JSON.parse(stored) } : { ...channel, status: 'ready_to_verify' };
    }));
  }

  return { verify, withStatus };
}

module.exports = { openSocialConnections };
