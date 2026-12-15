// ICE servers for the Worker deployment, in priority order:
// 1. Cloudflare Realtime TURN (TURN_KEY_ID + TURN_KEY_API_TOKEN secrets)
// 2. Self-hosted coturn with a shared secret (TURN_SECRET + TURN_URLS)
// 3. STUN only
const CF_STUN = { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] };

/** STUN only: free, enough for most home and mobile networks. */
export function stunOnly() {
  return [CF_STUN];
}

/** TURN relay is on unless the TURN_ENABLED kill switch is set to "off". */
export function turnEnabled(env) {
  return String(env.TURN_ENABLED || 'on').toLowerCase() !== 'off';
}

/** A relay is configured: Cloudflare Realtime TURN or a coturn shared secret. */
export function turnConfigured(env) {
  return !!((env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) || (env.TURN_SECRET && env.TURN_URLS));
}

export const SIGNUP_URL = 'https://hipaartc.com/signup';

const NOTICES = {
  trial_ended: (o, n) =>
    `Free relay (TURN) trial used up for ${o} (${n} relayed calls). Peer-to-peer calls keep working, but people on strict networks (some hospitals, corporate VPNs) may not be able to connect. Sign up to keep using the relay: ${SIGNUP_URL}`,
  no_origin: () =>
    `Relay (TURN) isn't available for local files, localhost or non-browser clients. Peer-to-peer calls work; deploy your app to an https:// address to try the relay. ${SIGNUP_URL}`,
  ip_limit: () => `Too many relay (TURN) requests from this network right now. Peer-to-peer calls still work; try again in a minute.`,
  daily_cap: () => `The relay (TURN) is temporarily unavailable. Peer-to-peer calls still work.`,
  turn_disabled: () => `The relay (TURN) is temporarily unavailable. Peer-to-peer calls still work.`,
};

/**
 * ICE config for a call. Peer-to-peer (signaling + STUN) is free and
 * unlimited. The TURN relay costs money per GB, so it is:
 *  - off when TURN_ENABLED=off (kill switch)
 *  - never given to localhost / no-Origin clients
 *  - a free trial per website: TURN_TRIAL_CALLS relayed calls (default 25),
 *    unlimited for hipaartc.com itself and TURN_UNLIMITED_ORIGINS
 *  - capped globally per day (TURN_DAILY_CAP, default 2000)
 * Returns { servers, turn, reason, notice? } where notice is a message for
 * the developer's console.
 */
export async function guardedIce(env, origin) {
  const deny = (reason, ...args) => ({ servers: stunOnly(), turn: false, reason, notice: { code: 'relay_' + reason, message: NOTICES[reason](...args), signupUrl: SIGNUP_URL } });
  if (!turnEnabled(env)) return deny('turn_disabled');
  if (!origin || !/^https?:\/\//.test(origin)) return deny('no_origin');
  const own = env.PUBLIC_URL ? new URL(env.PUBLIC_URL).origin : '';
  const unlimitedList = String(env.TURN_UNLIMITED_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean);
  const unlimited = origin === own || unlimitedList.includes(origin);
  const trialLimit = Number(env.TURN_TRIAL_CALLS || 25);
  if (env.STATS) {
    let r = { ok: true };
    try {
      r = await env.STATS.get(env.STATS.idFromName('global')).turnAllow({ dailyCap: Number(env.TURN_DAILY_CAP || 2000), origin, trialLimit, unlimited });
    } catch {}
    if (!r.ok) return deny(r.reason, origin, trialLimit);
  }
  const servers = await iceServers(env);
  return { servers, turn: servers.some((x) => x.username), reason: 'ok' };
}

export async function iceServers(env) {
  const ttl = Number(env.TURN_TTL_SECONDS || 4 * 60 * 60);

  if (env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) {
    try {
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({ ttl }),
        },
      );
      if (res.ok) {
        const { iceServers } = await res.json();
        // Drop port-53 URLs: browsers block them and they just add timeouts.
        return iceServers.map((s) => ({ ...s, urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)) }));
      }
    } catch {}
    // Fall through to STUN-only rather than failing the join.
  }

  if (env.TURN_SECRET && env.TURN_URLS) {
    const username = `${Math.floor(Date.now() / 1000) + ttl}:${crypto.randomUUID().slice(0, 8)}`;
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.TURN_SECRET), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(username));
    const credential = btoa(String.fromCharCode(...new Uint8Array(sig)));
    return [CF_STUN, { urls: env.TURN_URLS.split(','), username, credential }];
  }

  return [CF_STUN];
}
