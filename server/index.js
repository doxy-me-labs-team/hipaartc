import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { config as defaultConfig } from './config.js';
import { iceServers } from './ice.js';
import { Rooms, ROOM_ID_RE, PEER_ID_RE } from './rooms.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC = {
  '/sdk.js': ['sdk.js', 'text/javascript; charset=utf-8'],
  '/sdk.mjs': ['sdk.mjs', 'text/javascript; charset=utf-8'],
  '/demo': ['demo.html', 'text/html; charset=utf-8'],
  '/llms.txt': ['llms.txt', 'text/plain; charset=utf-8'],
  '/llms-full.txt': ['llms-full.txt', 'text/plain; charset=utf-8'],
  '/': ['index.html', 'text/html; charset=utf-8'],
};

// Privacy rule for this file: never log room IDs, peer IDs, IPs, or message
// contents. Only aggregate counters.
export function createServer(config = defaultConfig) {
  const rooms = new Rooms();
  const connectionsPerIp = new Map();
  const stats = { connections: 0, signalsRelayed: 0 };
  // Held peer-left notices (see peerLeftGraceMs in config.js), in memory only.
  // `${sha256(roomId)} ${peerId}` -> timer
  const pendingLeft = new Map();

  const baseUrl = (req) => {
    if (config.publicUrl) return config.publicUrl.replace(/\/$/, '');
    const proto = req.headers['x-forwarded-proto'] || 'http';
    return `${proto}://${req.headers.host}`;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'content-type');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();

    const json = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === '/healthz') {
      return json(200, { ok: true, rooms: rooms.size, connections: stats.connections });
    }

    // Convenience for integrators who'd rather not generate IDs client-side.
    if (url.pathname === '/v1/rooms' && req.method === 'POST') {
      const roomId = crypto.randomBytes(16).toString('base64url');
      const base = baseUrl(req);
      return json(201, {
        roomId,
        websocketUrl: `${base.replace(/^http/, 'ws')}/v1/rooms/${roomId}/ws`,
        demoUrl: `${base}/demo#${roomId}`,
      });
    }

    // ICE config on its own, for apps that bring their own signaling.
    if (url.pathname === '/v1/ice' && req.method === 'GET') {
      return json(200, { iceServers: iceServers(config), ttlSeconds: config.turnTtlSeconds });
    }

    const file = STATIC[url.pathname];
    if (file && req.method === 'GET') {
      let body = fs.readFileSync(path.join(PUBLIC_DIR, file[0]), 'utf8');
      body = body.replaceAll('{{BASE_URL}}', baseUrl(req));
      res.writeHead(200, { 'content-type': file[1], 'cache-control': 'public, max-age=300' });
      return res.end(body);
    }

    json(404, { error: 'not_found', docs: `${baseUrl(req)}/llms.txt` });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: config.maxMessageBytes });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/v1\/rooms\/([^/]+)\/ws$/);
    const reject = (code, msg) => {
      socket.end(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
    };
    if (!m) return reject(404, 'Not Found');
    const roomId = decodeURIComponent(m[1]);
    if (!ROOM_ID_RE.test(roomId)) return reject(400, 'Bad Room Id');
    const peerId = url.searchParams.get('peerId') || crypto.randomBytes(9).toString('base64url');
    if (!PEER_ID_RE.test(peerId)) return reject(400, 'Bad Peer Id');
    // `session` changes on every page load; lets the other side tell a quick
    // network blip (keep the RTCPeerConnection) from a refresh (rebuild it).
    const session = url.searchParams.get('session') || crypto.randomBytes(9).toString('base64url');
    if (!PEER_ID_RE.test(session)) return reject(400, 'Bad Session');
    const v = Number(url.searchParams.get('v') || 0);
    const rt = url.searchParams.get('rt') || '';
    if (rt && !PEER_ID_RE.test(rt)) return reject(400, 'Bad Token');

    const ip = clientIp(req, config.trustProxy);
    const count = connectionsPerIp.get(ip) ?? 0;
    if (count >= config.maxConnectionsPerIp) return reject(429, 'Too Many Connections');

    wss.handleUpgrade(req, socket, head, (ws) => {
      connectionsPerIp.set(ip, count + 1);
      ws.session = session;
      ws.v = v;
      onConnection(ws, { roomId, peerId, ip, rtIn: rt });
    });
  });

  function send(ws, msg) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  function onConnection(ws, { roomId, peerId, ip, rtIn }) {
    // Hashed like rooms.js, so the raw room ID never sits in memory.
    const pendingKey = crypto.createHash('sha256').update(roomId).digest('base64url') + ' ' + peerId;
    // Reconnect token (SDK 0.2.4+): taking over a slot whose owner has a
    // token requires that token, so a leaked peerId can't evict anyone.
    const current = rooms.peers(roomId).get(peerId);
    const ownerRt = current?.rt || pendingLeft.get(pendingKey)?.rt;
    if (ownerRt && config.reconnectToken !== 'off' && rtIn !== ownerRt && config.reconnectToken !== 'log') {
      send(ws, { type: 'error', code: 'peer_in_use', message: 'This participant is already connected.' });
      ws.close(4009, 'peer_in_use');
      release(ip);
      return;
    }
    ws.rt = ws.v >= 2 && rtIn ? rtIn : undefined;
    // Same peer back within the grace window: the other side never hears
    // that it left, so both keep their live connection.
    clearTimeout(pendingLeft.get(pendingKey)?.timer);
    pendingLeft.delete(pendingKey);
    const joined = rooms.join(roomId, peerId, ws, config.maxPeersPerRoom);
    if (!joined.ok) {
      send(ws, { type: 'error', code: 'room_full', message: `This room already has ${config.maxPeersPerRoom} participants.` });
      ws.close(4003, 'room_full');
      release(ip);
      return;
    }
    stats.connections++;
    if (joined.replaced) joined.replaced.close(4001, 'replaced');

    const others = () => [...rooms.peers(roomId)].filter(([id]) => id !== peerId);
    send(ws, {
      type: 'welcome',
      peerId,
      peers: others().map(([id, other]) => ({ peerId: id, session: other.session })),
      iceServers: iceServers(config),
      maxPeers: config.maxPeersPerRoom,
    });
    for (const [, other] of others()) send(other, { type: 'peer-joined', peerId, session: ws.session });

    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));

    // Token bucket for message rate.
    let tokens = config.maxMessagesPerSecond;
    let last = Date.now();
    const maxAge = setTimeout(() => ws.close(4008, 'max_session_length'), config.maxSessionSeconds * 1000);

    ws.on('message', (raw, isBinary) => {
      const now = Date.now();
      tokens = Math.min(config.maxMessagesPerSecond, tokens + ((now - last) / 1000) * config.maxMessagesPerSecond);
      last = now;
      if (tokens < 1) return send(ws, { type: 'error', code: 'rate_limited', message: 'Slow down.' });
      tokens -= 1;

      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return send(ws, { type: 'error', code: 'bad_json', message: 'Messages must be JSON.' });
      }
      if (msg?.type === 'ping') return send(ws, { type: 'pong' });
      if (msg?.type === 'refresh-ice') return send(ws, { type: 'ice-servers', iceServers: iceServers(config) });
      if (msg?.type !== 'signal') {
        return send(ws, { type: 'error', code: 'unknown_type', message: 'Expected type "signal".' });
      }
      // Opaque relay: we never inspect or persist `data`.
      const targets = msg.to ? others().filter(([id]) => id === msg.to) : others();
      for (const [, other] of targets) send(other, { type: 'signal', from: peerId, data: msg.data });
      stats.signalsRelayed += targets.length;
    });

    ws.on('close', (code) => {
      clearTimeout(maxAge);
      release(ip);
      stats.connections--;
      // If leave() returns false this socket was evicted by a reconnect with
      // the same peerId; the new socket owns the slot, so stay quiet.
      if (!rooms.leave(roomId, peerId, ws)) return;
      // 1000 = SDK leave(), 1001 = tab closed: tell the other side now.
      // Anything else may be a network blip: hold peer-left so a quick
      // reconnect keeps the call. `reason` is ignored by older SDKs.
      const deliberate = code === 1000 || code === 1001;
      const notify = () => {
        for (const [, other] of others()) send(other, { type: 'peer-left', peerId, reason: deliberate ? 'leave' : 'lost' });
      };
      // Grace only for SDK 0.2.4+ (older SDKs would show 'reconnecting' forever).
      if (deliberate || !(config.peerLeftGraceMs > 0) || !(ws.v >= 2)) return notify();
      clearTimeout(pendingLeft.get(pendingKey)?.timer);
      const timer = setTimeout(() => {
        if (pendingLeft.get(pendingKey)?.timer !== timer) return;
        pendingLeft.delete(pendingKey);
        notify();
      }, config.peerLeftGraceMs);
      timer.unref?.();
      pendingLeft.set(pendingKey, { timer, rt: ws.rt });
    });
  }

  function release(ip) {
    const n = (connectionsPerIp.get(ip) ?? 1) - 1;
    if (n <= 0) connectionsPerIp.delete(ip);
    else connectionsPerIp.set(ip, n);
  }

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, config.heartbeatSeconds * 1000);
  server.on('close', () => {
    clearInterval(heartbeat);
    for (const p of pendingLeft.values()) clearTimeout(p.timer);
    pendingLeft.clear();
  });

  return { server, wss, rooms, stats };
}

function clientIp(req, trustProxy) {
  if (trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) return String(fwd).split(',')[0].trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server } = createServer();
  server.listen(defaultConfig.port, () => {
    console.log(`HipaaRTC signaling listening on :${defaultConfig.port}`);
    if (!defaultConfig.turnSecret) console.warn('TURN_SECRET not set: only STUN will be offered (some networks will fail to connect).');
  });
}
