import { DurableObject } from 'cloudflare:workers';
import { guardedIce, stunOnly } from './ice.js';
import { track } from './stats.js';

// One Durable Object per room. Uses the WebSocket Hibernation API so idle
// rooms cost nothing. Same wire protocol as server/index.js (Node).
//
// Privacy rule: never console.log room IDs, peer IDs, IPs, or message data.
export class Room extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    const peerId = url.searchParams.get('peerId');
    const session = url.searchParams.get('session');
    const origin = url.searchParams.get('o') || '(none)';
    const country = url.searchParams.get('c') || '';
    const maxPeers = Number(this.env.MAX_PEERS_PER_ROOM || 2);
    const turnOkForIp = url.searchParams.get('t') === '1';

    // Relay (TURN) credentials cost money per GB, so they're only issued once
    // a room actually has two people, to callers under the per-IP limit, and
    // within the daily budget. A lone joiner gets STUN; when the second person
    // arrives, both receive the same TURN credentials.
    // Decide before touching room state: awaiting a network call between
    // accept and welcome would let other events interleave.
    const before = this.ctx.getWebSockets().filter((ws) => meta(ws) && meta(ws).peerId !== peerId);
    let ice = { servers: stunOnly(), turn: false, reason: 'alone' };
    if (before.length >= 1 && before.length < maxPeers) {
      ice = turnOkForIp ? await guardedIce(this.env, origin) : { servers: stunOnly(), turn: false, reason: 'ip_limit' };
      track(this.env, this.ctx, { event: ice.turn ? 'turn_issued' : 'turn_denied', origin, country, agent: ice.reason });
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

    server.serializeAttachment({ peerId, session, origin, country, joinedAt: Date.now(), tokens: rate(this.env), last: Date.now() });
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
    });
    for (const ws of others) {
      // Relay credentials first, so the existing peer builds its connection with them.
      if (ice.turn) send(ws, { type: 'ice-servers', iceServers: ice.servers });
      if (ice.notice) send(ws, { type: 'notice', ...ice.notice });
      send(ws, { type: 'peer-joined', peerId, session });
    }

    // Usage: a "call" starts when the room first has two people.
    // Stats are fire-and-forget so they never delay a join.
    track(this.env, this.ctx, { event: 'room_join', origin, country });
    if (others.length >= 1 && !(await this.ctx.storage.get('callStart'))) {
      await this.ctx.storage.put('callStart', Date.now());
      track(this.env, this.ctx, { event: 'call_started', origin, country });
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
      // Only a room with two people can get (budgeted) relay credentials.
      const paired = this.ctx.getWebSockets().filter((o) => meta(o)).length >= 2;
      const ice = paired ? await guardedIce(this.env, m.origin) : { servers: stunOnly(), turn: false };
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
    await this.#left(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
    } catch {}
  }

  async webSocketError(ws) {
    await this.#left(ws);
  }

  async #left(ws) {
    const m = meta(ws);
    if (!m) return; // evicted by a same-peerId reconnect, or never admitted
    ws.serializeAttachment(null);
    const stillHere = this.ctx.getWebSockets().some((o) => o !== ws && meta(o)?.peerId === m.peerId);
    if (stillHere) return;
    const remaining = this.ctx.getWebSockets().filter((o) => o !== ws && meta(o));
    for (const other of remaining) send(other, { type: 'peer-left', peerId: m.peerId });
    if (remaining.length < 2) await this.#endCall(m);
  }

  async #endCall(m) {
    const start = await this.ctx.storage.get('callStart');
    if (!start) return;
    await this.ctx.storage.delete('callStart');
    await track(this.env, null, { event: 'call_ended', origin: m.origin, country: m.country, value: (Date.now() - start) / 1000 });
  }
}

function meta(ws) {
  try {
    return ws.deserializeAttachment();
  } catch {
    return null;
  }
}

function rate(env) {
  return Number(env.MAX_MESSAGES_PER_SECOND || 50);
}

function send(ws, msg) {
  try {
    ws.send(JSON.stringify(msg));
  } catch {}
}
