// Cloudflare Worker entry: same HTTP + WebSocket API as server/index.js.
import { stunOnly, turnEnabled, turnConfigured } from './ice.js';
import { ipHash, limitCheck } from './limiter.js';
import { trackBuffered, originOf, agentOf, statsEnabled } from './stats.js';
import { renderStats } from './stats-page.js';
import release from './sdk-release.json';
export { Room } from './room.js';
export { Stats } from './stats.js';
export { Limiter } from './limiter.js';

const ROOM_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// path -> [asset, content type, usage event]
const STATIC = {
  '/': ['/index.html', 'text/html; charset=utf-8', 'home_view'],
  '/demo': ['/demo.html', 'text/html; charset=utf-8', 'demo_view'],
  '/signup': ['/signup.html', 'text/html; charset=utf-8', 'signup_view'],
  '/security': ['/security.html', 'text/html; charset=utf-8', 'security_view'],
  '/privacy': ['/privacy.html', 'text/html; charset=utf-8', 'privacy_view'],
  '/terms': ['/terms.html', 'text/html; charset=utf-8', 'terms_view'],
  '/robots.txt': ['/robots.txt', 'text/plain; charset=utf-8', null],
  '/sitemap.xml': ['/sitemap.xml', 'application/xml; charset=utf-8', null],
  '/_style.css': ['/_style.css', 'text/css; charset=utf-8', null],
  '/favicon.svg': ['/favicon.svg', 'image/svg+xml', null],
  '/og.png': ['/og.png', 'image/png', null],
  '/sdk.js': ['/sdk.js', 'text/javascript; charset=utf-8', 'sdk_load'],
  '/sdk.mjs': ['/sdk.mjs', 'text/javascript; charset=utf-8', 'sdk_load'],
  '/llms.txt': ['/llms.txt', 'text/plain; charset=utf-8', 'docs_read'],
  '/llms-full.txt': ['/llms-full.txt', 'text/plain; charset=utf-8', 'docs_full_read'],
  '/vendor/qrcode.js': ['/vendor/qrcode.js', 'text/javascript; charset=utf-8', null],
  '/.well-known/security.txt': ['/.well-known/security.txt', 'text/plain; charset=utf-8', null],
};

// Headers on every response.
const BASE_HEADERS = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

// Extra headers for our own HTML pages: strict CSP (inline scripts need the
// per-request nonce), no framing, camera/mic only for this site.
function pageHeaders(nonce, base) {
  const ws = base.replace(/^http/, 'ws');
  return {
    'content-security-policy': [
      "default-src 'self'",
      `script-src 'self' 'nonce-${nonce}'`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      `connect-src 'self' ${ws}`,
      "media-src 'self' blob: mediastream:",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
    'x-frame-options': 'DENY',
    'permissions-policy': 'camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=()',
    'cross-origin-opener-policy': 'same-origin',
  };
}

const withNonce = (html, nonce) => html.replace(/<script(?=[\s>])/g, `<script nonce="${nonce}"`);

const CORS = {
  ...BASE_HEADERS,
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' } });

const randomId = (bytes = 16) => {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const usage = (event, extra) =>
      trackBuffered(env, ctx, { event, origin: originOf(request), agent: agentOf(request), country: request.cf?.country || '', ...extra });
    const base = (env.PUBLIC_URL || url.origin).replace(/\/$/, '');
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const origin = originOf(request);

    // Kill switch for abusive integrations: BLOCKED_ORIGINS="https://a.com,https://b.net"
    const blocked = String(env.BLOCKED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (blocked.length && blocked.includes(origin)) {
      usage('blocked_origin');
      return json(403, { error: 'origin_blocked', contact: 'https://github.com/doxy-me-labs-team/hipaartc/blob/main/SECURITY.md' });
    }

    // Per-IP request limit on every HTTP endpoint (WebSockets have their own).
    if (env.HTTP_LIMITER && !url.pathname.startsWith('/v1/rooms/')) {
      const { success } = await env.HTTP_LIMITER.limit({ key: ip });
      if (!success) {
        usage('rate_limited', { agent: 'http' });
        return json(429, { error: 'too_many_requests' });
      }
    }

    const ws = url.pathname.match(/^\/v1\/rooms\/([^/]+)\/ws$/);
    if (ws) {
      if (request.headers.get('upgrade') !== 'websocket') return json(426, { error: 'expected_websocket' });
      const roomId = decodeURIComponent(ws[1]);
      if (!ROOM_ID_RE.test(roomId)) return json(400, { error: 'bad_room_id' });
      const peerId = url.searchParams.get('peerId') || randomId(9);
      const session = url.searchParams.get('session') || randomId(9);
      if (!ID_RE.test(peerId) || !ID_RE.test(session)) return json(400, { error: 'bad_peer_id' });

      // Per-IP connection limit: the Cloudflare binding plus our own
      // backstop (the binding alone didn't hold in the chaos tests).
      const ih = await ipHash(env, ip);
      const lim = await limitCheck(env, ih, {
        binding: env.CONNECT_LIMITER, bucket: 'ws', limit: Number(env.CONNECTS_PER_MINUTE || 100),
      });
      if (lim.wouldBlock) usage('rate_limit_would_block', { agent: 'ws' });
      if (!lim.ok) {
        usage('rate_limited', { agent: 'ws-' + lim.by });
        return json(429, { error: 'too_many_connections' });
      }
      const v = url.searchParams.get('v') || '';
      const rt = url.searchParams.get('rt') || '';
      if ((v && !/^[0-9]{1,3}$/.test(v)) || (rt && !ID_RE.test(rt))) return json(400, { error: 'bad_params' });

      // Durable Object named by a hash of the room ID, so the raw ID isn't
      // what Cloudflare stores as the object name.
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(roomId));
      const name = btoa(String.fromCharCode(...new Uint8Array(digest)));
      const stub = env.ROOMS.get(env.ROOMS.idFromName(name));
      const fwd = new URL('https://room/ws');
      fwd.searchParams.set('peerId', peerId);
      fwd.searchParams.set('session', session);
      // Passed to the room for call counts: site origin + country only.
      fwd.searchParams.set('o', originOf(request));
      fwd.searchParams.set('c', request.cf?.country || '');
      // Salted IP hash: lets the room apply the per-IP relay limit when it
      // actually mints credentials. Held only in the socket's attachment.
      fwd.searchParams.set('ih', ih);
      if (v) fwd.searchParams.set('v', v);
      if (rt) fwd.searchParams.set('rt', rt);
      return stub.fetch(new Request(fwd, request));
    }

    if (url.pathname === '/healthz') {
      return json(200, {
        ok: true,
        turn: turnConfigured(env) && turnEnabled(env),
        stats: !!env.STATS_KEY && statsEnabled(env),
      });
    }

    // Private usage dashboard. 404 unless the STATS_KEY secret is set and given.
    if (url.pathname === '/stats' || url.pathname === '/stats.json') {
      const key = url.searchParams.get('key') || '';
      if (!env.STATS_KEY || !(await safeEqual(key, env.STATS_KEY))) return json(404, { error: 'not_found' });
      const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 30));
      const data = await env.STATS.get(env.STATS.idFromName('global')).summary(days);
      if (url.pathname === '/stats.json') return json(200, data);
      const nonce = randomId(16);
      const guard = { cap: Number(env.TURN_DAILY_CAP || 2000), turnEnabled: turnEnabled(env), blocked };
      return new Response(withNonce(renderStats(data, days, guard), nonce), {
        headers: { ...BASE_HEADERS, ...pageHeaders(nonce, base), 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
      });
    }

    if (url.pathname === '/v1/rooms' && request.method === 'POST') {
      const roomId = randomId(16);
      usage('api_room_create');
      return json(201, {
        roomId,
        websocketUrl: `${base.replace(/^http/, 'ws')}/v1/rooms/${roomId}/ws`,
        demoUrl: `${base}/demo#${roomId}`,
      });
    }

    // STUN only. Relay (TURN) credentials are issued only inside a room with
    // two people, so they can't be harvested from a public endpoint.
    if (url.pathname === '/v1/ice' && request.method === 'GET') {
      usage('api_ice');
      return json(200, { iceServers: stunOnly(), note: 'TURN relay credentials are issued over the room WebSocket once two people are in the room.' });
    }

    const isGet = request.method === 'GET' || request.method === 'HEAD';

    if (url.pathname === '/hipaa') return Response.redirect(`${base}/security#hipaa`, 301);
    if (url.pathname === '/favicon.ico') return Response.redirect(`${base}/favicon.svg`, 301);

    // Versioned SDK: immutable, served byte-for-byte so SRI hashes match.
    const versioned = url.pathname.match(/^\/v\/(\d+\.\d+\.\d+)\/sdk\.m?js$/);
    if (versioned && isGet) {
      const asset = await env.ASSETS.fetch(new Request(new URL(url.pathname, url.origin)));
      if (!asset.ok) return json(404, { error: 'unknown_version', latest: release.version });
      if (request.method === 'GET') usage('sdk_load');
      return new Response(request.method === 'HEAD' ? null : asset.body, {
        headers: {
          ...CORS,
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'public, max-age=31536000, immutable',
          'cross-origin-resource-policy': 'cross-origin',
        },
      });
    }

    const file = STATIC[url.pathname];
    if (file && isGet) {
      const asset = await env.ASSETS.fetch(new Request(new URL(file[0], url.origin)));
      if (!asset.ok) return json(500, { error: 'asset_missing' });
      if (request.method === 'GET' && file[2]) usage(file[2]);
      if (!/^text\/|xml/.test(file[1])) {
        // Binary/static assets: served as-is, cached for a day.
        return new Response(request.method === 'HEAD' ? null : asset.body, {
          headers: { ...CORS, 'content-type': file[1], 'cache-control': 'public, max-age=86400', 'cross-origin-resource-policy': 'cross-origin' },
        });
      }
      let body = (await asset.text())
        .replaceAll('{{BASE_URL}}', base)
        .replaceAll('{{SDK_VERSION}}', release.version)
        .replaceAll('{{SDK_URL}}', `${base}/v/${release.version}/sdk.js`)
        .replaceAll('{{SDK_SRI}}', release.sri);
      let headers = { ...CORS, 'content-type': file[1], 'cache-control': 'public, max-age=300' };
      if (file[1].startsWith('text/html')) {
        const nonce = randomId(16);
        body = withNonce(body, nonce);
        headers = { ...headers, ...pageHeaders(nonce, base), 'cache-control': 'no-cache' };
      } else if (file[1].startsWith('text/javascript')) {
        headers['cross-origin-resource-policy'] = 'cross-origin';
      }
      return new Response(request.method === 'HEAD' ? null : body, { headers });
    }

    return json(404, { error: 'not_found', docs: `${base}/llms.txt` });
  },
};

async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}
