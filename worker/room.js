import { DurableObject } from 'cloudflare:workers';
import { guardedIce, stunOnly, turnEnabled, SIGNUP_URL } from './ice.js';
import { track } from './stats.js';
import { limitCheck, distinctCheck } from './limiter.js';

// One Durable Object per room. Uses the WebSocket Hibernation API so idle
// rooms cost nothing. Same wire protocol as server/index.js (Node).
//
// Privacy rule: never console.log room IDs, peer IDs, IPs, or message data.
export class Room extends DurableObject {
  // Relay credentials are issued once per call and shared by both people and
  // any reconnects, so reloads and refresh-ice requests can't burn the budget.
  // Held in memory only (lost if the room goes idle and hibernates).
  #turn = null; // { ice, at }

  // Peers whose socket dropped without a deliberate leave (network blip,
  // proxy reset, max-session close). Their peer-left is held for
  // PEER_LEFT_GRACE_MS so a quick reconnect keeps the call's live
  // RTCPeerConnection. In memory only (never storage), so nothing about the
  // call is persisted. peerId -> { timer, m, at }
  #pendingLeft = new Map();

  constructor(ctx, env) {
    super(ctx, env);
    // SDK keepalive pings are answered by the runtime without waking the
    // room, so they cost nothing while the room hibernates.
    try {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
    } catch {}
  }

  // Relay credentials for this room: reuse the room's, else mint new ones if
  // allowed. The per-IP relay limits are charged only here, when credentials
  // are actually minted (not on every connect, reload or 4003 rejection).
  async #roomIce(origin, ih, allowNew = true) {
    const ttlMs = Number(this.env.TURN_TTL_SECONDS || 14400) * 1000;
    if (this.#turn && Date.now() - this.#turn.at < ttlMs - 10 * 60 * 1000) return { ...this.#turn.ice, reused: true };
    if (!allowNew) return { servers: stunOnly(), turn: false, reason: 'throttled', quiet: true };
    if (turnEnabled(this.env)) {
      const perMin = await limitCheck(this.env, ih, {
        binding: this.env.TURN_LIMITER, bucket: 'turn', limit: Number(this.env.TURN_PER_MINUTE || 20),
      });
      // One network forging many site origins to farm free trials.
      const sites = perMin.ok
        ? await distinctCheck(this.env, ih, { bucket: 'turn-sites', value: origin, limit: Number(this.env.TURN_SITES_PER_IP_PER_DAY || 5), windowMs: 86400000 })
        : perMin;
      if (perMin.wouldBlock || sites.wouldBlock) track(this.env, this.ctx, { event: 'rate_limit_would_block', origin, agent: 'turn' });
      if (!sites.ok) return ipLimited();
    }
    const ice = await guardedIce(this.env, origin);
    if (ice.turn) this.#turn = { ice, at: Date.now() };
    return ice;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const peerId = url.searchParams.get('peerId');
    const session = url.searchParams.get('session');
    const origin = url.searchParams.get('o') || '(none)';
    const country = url.searchParams.get('c') || '';
    const maxPeers = Number(this.env.MAX_PEERS_PER_ROOM || 2);
    const ih = url.searchParams.get('ih') || '';
    const v = Number(url.searchParams.get('v') || 0); // SDK protocol: 2 = 0.2.4+
    const rtIn = url.searchParams.get('rt') || '';

    // Reconnect token: SDK 0.2.4+ sends a secret it generated itself (kept
    // per tab, never broadcast to the other side) and must show the same one
    // to take over its own slot (a reconnect while the old socket still looks
    // alive, or within the grace window). Otherwise anyone who learned a
    // participant's peerId could evict them and receive the other side's
    // signaling. Client-chosen, so a dropped welcome can't desync it.
    // Sockets from older SDKs have no token and work as before.
    // RECONNECT_TOKEN=enforce (default) | log | off
    const mode = tokenMode(this.env);
    const sameSock = this.ctx.getWebSockets().find((ws) => meta(ws)?.peerId === peerId);
    const pending = this.#pendingLeft.get(peerId);
    const owner = sameSock ? meta(sameSock) : pending?.m;
    if (owner?.rt && mode !== 'off' && rtIn !== owner.rt) {
      track(this.env, this.ctx, { event: 'takeover_blocked', origin, country, agent: mode });
      if (mode === 'enforce') {
        if (sameSock) send(sameSock, { type: 'pong' }); // flush a dead socket sooner
        const [c, srv] = Object.values(new WebSocketPair());
        srv.accept();
        send(srv, { type: 'error', code: 'peer_in_use', message: 'This participant is already connected.' });
        srv.close(4009, 'peer_in_use'); // older SDKs retry on unknown codes
        return new Response(null, { status: 101, webSocket: c });
      }
    }
    const rt = v >= 2 && rtIn ? rtIn : undefined;

    // Same peer back within the grace window: the other side never hears
    // that it left, so both keep their connection.
    if (pending) {
      clearTimeout(pending.timer);
      this.#pendingLeft.delete(peerId);
    }

    // Relay (TURN) credentials cost money per GB, so they're only issued once
    // a room actually has two people, to callers under the per-IP limit, and
    // within the daily budget. A lone joiner gets STUN; when the second person
    // arrives, both receive the same TURN credentials.
    // Decide before touching room state: awaiting a network call between
    // accept and welcome would let other events interleave.
    const before = this.ctx.getWebSockets().filter((ws) => meta(ws) && meta(ws).peerId !== peerId);
    let ice = { servers: stunOnly(), turn: false, reason: 'alone' };
    if (before.length >= 1 && before.length < maxPeers) {
      ice = await this.#roomIce(origin, ih);
      if (!ice.reused) track(this.env, this.ctx, { event: ice.turn ? 'turn_issued' : 'turn_denied', origin, country, agent: ice.reason });
    }

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);

    const existing = this.ctx.getWebSockets().filter((ws) => ws !== server);
    const replaced = existing.find((ws) => meta(ws)?.peerId === peerId);
    const others = existing.filter((ws) => ws !== replaced && meta(ws));

    if (!replaced && others.length >= maxPeers) {
      send(server, { type: 'error', code: 'room_full', message: `This room already has ${maxPeers} participants.` });
      server.close(4003, 'room_full');
      return new Response(null, { status: 101, webSocket: client });
    }

    server.serializeAttachment({ peerId, session, origin, country, ih, v, rt, joinedAt: Date.now(), tokens: rate(this.env), last: Date.now() });
    if (replaced) {
      replaced.serializeAttachment(null); // mark as evicted so close is silent
      replaced.close(4001, 'replaced');
    }

    send(server, {
      type: 'welcome',
      peerId,
      peers: others.map((ws) => ({ peerId: meta(ws).peerId, session: meta(ws).session })),
      iceServers: ice.servers,
      maxPeers,
      ...(ice.notice ? { notice: ice.notice } : {}),
      ...sdkFeatures(this.env),
    });
    for (const ws of others) {
      // Relay credentials first, so the existing peer builds its connection with them.
      if (ice.turn) send(ws, { type: 'ice-servers', iceServers: ice.servers });
      if (ice.notice) send(ws, { type: 'notice', ...ice.notice });
      send(ws, { type: 'peer-joined', peerId, session });
    }

    // Usage: a "call" starts when the room first has two people. The start
    // time lives only on the connected sockets (nothing written to storage).
    // Stats are fire-and-forget so they never delay a join.
    track(this.env, this.ctx, { event: 'room_join', origin, country });
    if (others.length >= 1) {
      const existingStart = others.map((ws) => meta(ws)?.callStart).find(Boolean);
      const callStart = existingStart || Date.now();
      for (const ws of [server, ...others]) {
        const wm = meta(ws);
        if (wm && !wm.callStart) ws.serializeAttachment({ ...wm, callStart });
      }
      if (!existingStart) track(this.env, this.ctx, { event: 'call_started', origin, country });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    const m = meta(ws);
    if (!m) return;

    // Token-bucket rate limit, persisted in the attachment across hibernation.
    const now = Date.now();
    const max = rate(this.env);
    m.tokens = Math.min(max, m.tokens + ((now - m.last) / 1000) * max);
    m.last = now;
    if (m.tokens < 1) {
      ws.serializeAttachment(m);
      return send(ws, { type: 'error', code: 'rate_limited', message: 'Slow down.' });
    }
    m.tokens -= 1;
    ws.serializeAttachment(m);

    if (typeof raw !== 'string') return;
    if (raw.length > Number(this.env.MAX_MESSAGE_BYTES || 65536)) {
      return send(ws, { type: 'error', code: 'too_large', message: 'Message too large.' });
    }
    if (now - m.joinedAt > Number(this.env.MAX_SESSION_SECONDS || 14400) * 1000) {
      return ws.close(4008, 'max_session_length');
    }

    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return send(ws, { type: 'error', code: 'bad_json', message: 'Messages must be JSON.' });
    }
    if (msg?.type === 'ping') return send(ws, { type: 'pong' });
    if (msg?.type === 'refresh-ice') {
      // Only a room with two people can get relay credentials; at most one
      // refresh per socket per 30s, and the room's credentials are reused.
      const paired = this.ctx.getWebSockets().filter((o) => meta(o)).length >= 2;
      const allowNew = paired && now - (m.lastRefresh || 0) > 30000;
      ws.serializeAttachment({ ...m, lastRefresh: now });
      const ice = paired ? await this.#roomIce(m.origin, m.ih, allowNew) : { servers: stunOnly(), turn: false };
      if (paired && allowNew && !ice.reused && !ice.quiet) track(this.env, this.ctx, { event: ice.turn ? 'turn_issued' : 'turn_denied', origin: m.origin, country: m.country, agent: ice.reason });
      if (ice.notice) send(ws, { type: 'notice', ...ice.notice });
      return send(ws, { type: 'ice-servers', iceServers: ice.servers });
    }
    if (msg?.type !== 'signal') return send(ws, { type: 'error', code: 'unknown_type', message: 'Expected type "signal".' });

    // Opaque relay: `data` is never inspected or stored.
    for (const other of this.ctx.getWebSockets()) {
      const om = other === ws ? null : meta(other);
      if (!om || (msg.to && om.peerId !== msg.to)) continue;
      send(other, { type: 'signal', from: m.peerId, data: msg.data });
    }
  }

  async webSocketClose(ws, code) {
    await this.#left(ws, code);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
    } catch {}
  }

  async webSocketError(ws) {
    await this.#left(ws, 1006);
  }

  async #left(ws, code) {
    const m = meta(ws);
    if (!m) return; // evicted by a same-peerId reconnect, or never admitted
    ws.serializeAttachment(null);
    const stillHere = this.ctx.getWebSockets().some((o) => o !== ws && meta(o)?.peerId === m.peerId);
    if (stillHere) return;
    // 1000 = SDK leave(), 1001 = tab closed or navigated: the person left on
    // purpose, so tell the other side now. Anything else may be a blip.
    const deliberate = code === 1000 || code === 1001;
    const grace = Number(this.env.PEER_LEFT_GRACE_MS ?? 15000);
    // Grace only for SDK 0.2.4+: older SDKs show 'reconnecting' forever if
    // the other side never hears they left (media keeps flowing, the UI lies).
    if (deliberate || !(grace > 0) || !(m.v >= 2)) return this.#peerLeft(m, Date.now(), deliberate ? 'leave' : 'lost');

    const prev = this.#pendingLeft.get(m.peerId);
    if (prev) clearTimeout(prev.timer);
    else if (this.#pendingLeft.size >= 8) {
      // Bound memory if a client cycles peerIds: settle the oldest now.
      const [oldId, old] = this.#pendingLeft.entries().next().value;
      clearTimeout(old.timer);
      this.#pendingLeft.delete(oldId);
      await this.#peerLeft(old.m, old.at, 'lost');
    }
    const at = prev ? prev.at : Date.now();
    const timer = setTimeout(() => {
      const p = this.#pendingLeft.get(m.peerId);
      if (p?.timer !== timer) return;
      this.#pendingLeft.delete(m.peerId);
      this.#peerLeft(p.m, p.at, 'lost').catch(() => {});
    }, grace);
    this.#pendingLeft.set(m.peerId, { timer, m, at });
  }

  // `at` is when the person's signaling actually dropped, so call_ended
  // durations don't include the grace window.
  async #peerLeft(m, at, reason) {
    const remaining = this.ctx.getWebSockets().filter((o) => meta(o) && meta(o).peerId !== m.peerId);
    // `reason` is an extra field older SDKs ignore: 'leave' = on purpose,
    // 'lost' = signaling dropped (the SDK may keep a still-connected call).
    for (const other of remaining) send(other, { type: 'peer-left', peerId: m.peerId, reason });
    if (remaining.length < 2 && m.callStart) {
      // Call over: clear the start time from whoever is left (including
      // peers still inside their own grace window), record duration once.
      for (const o of remaining) {
        const om = meta(o);
        if (om?.callStart) o.serializeAttachment({ ...om, callStart: undefined });
      }
      for (const p of this.#pendingLeft.values()) if (p.m.callStart === m.callStart) p.m = { ...p.m, callStart: undefined };
      await track(this.env, null, { event: 'call_ended', origin: m.origin, country: m.country, value: (at - m.callStart) / 1000 });
    }
    if (remaining.length === 0) this.#turn = null;
  }
}

function ipLimited() {
  return {
    servers: stunOnly(), turn: false, reason: 'ip_limit',
    notice: { code: 'relay_ip_limit', message: 'Too many relay (TURN) requests from this network right now. Peer-to-peer calls still work.', signupUrl: SIGNUP_URL },
  };
}

function tokenMode(env) {
  const v = String(env.RECONNECT_TOKEN || 'enforce').toLowerCase();
  return v === 'off' || v === 'log' ? v : 'enforce';
}


function meta(ws) {
  try {
    return ws.deserializeAttachment();
  } catch {
    return null;
  }
}

// Kill switches for SDK call-recovery behaviour (0.2.4+), sent in the welcome
// only when turned off so the default wire format is unchanged.
function sdkFeatures(env) {
  const f = {};
  if (env.SDK_PC_GENERATION === 'off') f.pcGeneration = false;
  if (env.SDK_MEDIA_WATCHDOG === 'off') f.mediaWatchdog = false;
  return Object.keys(f).length ? { features: f } : {};
}

function rate(env) {
  return Number(env.MAX_MESSAGES_PER_SECOND || 50);
}

function send(ws, msg) {
  try {
    ws.send(JSON.stringify(msg));
  } catch {}
}
