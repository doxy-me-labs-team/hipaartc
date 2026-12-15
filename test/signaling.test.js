import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { createServer } from '../server/index.js';

const cfg = {
  port: 0, publicUrl: '', maxPeersPerRoom: 2, maxMessageBytes: 65536,
  maxConnectionsPerIp: 50, maxMessagesPerSecond: 50, maxSessionSeconds: 3600, heartbeatSeconds: 30,
  stunUrls: ['stun:stun.example.org:3478'], turnUrls: ['turn:turn.example.org:3478'],
  turnSecret: 's3cret', turnTtlSeconds: 600, trustProxy: false,
};

let srv, base;
before(async () => {
  srv = createServer(cfg);
  await new Promise((r) => srv.server.listen(0, r));
  base = `127.0.0.1:${srv.server.address().port}`;
});
after(() => {
  for (const c of srv.wss.clients) c.terminate();
  srv.server.close();
});

const room = () => crypto.randomBytes(16).toString('base64url');

function connect(roomId, peerId, session = 'sess' + Math.random().toString(36).slice(2, 10), extra = '') {
  const ws = new WebSocket(`ws://${base}/v1/rooms/${roomId}/ws?peerId=${peerId}&session=${session}${extra}`);
  const queue = [];
  const waiters = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    const w = waiters.findIndex((x) => x.pred(m));
    if (w >= 0) waiters.splice(w, 1)[0].resolve(m);
    else queue.push(m);
  });
  ws.next = (type) =>
    new Promise((resolve, reject) => {
      const i = queue.findIndex((m) => m.type === type);
      if (i >= 0) return resolve(queue.splice(i, 1)[0]);
      waiters.push({ pred: (m) => m.type === type, resolve });
      setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), 2000);
    });
  ws.closed = new Promise((r) => ws.on('close', (code) => r(code)));
  return ws;
}

test('two peers meet and relay signals', async () => {
  const r = room();
  const a = connect(r, 'peer-aaaa');
  const wa = await a.next('welcome');
  assert.deepEqual(wa.peers, []);
  const b = connect(r, 'peer-bbbb', 'sessbbbb');
  const wb = await b.next('welcome');
  assert.equal(wb.peers[0].peerId, 'peer-aaaa');
  const joined = await a.next('peer-joined');
  assert.equal(joined.peerId, 'peer-bbbb');
  assert.equal(joined.session, 'sessbbbb');

  b.send(JSON.stringify({ type: 'signal', data: { description: { type: 'offer', sdp: 'x' } } }));
  const sig = await a.next('signal');
  assert.equal(sig.from, 'peer-bbbb');
  assert.equal(sig.data.description.sdp, 'x');

  b.close();
  const left = await a.next('peer-left');
  assert.equal(left.peerId, 'peer-bbbb');
  a.close();
});

test('third peer is rejected with room_full', async () => {
  const r = room();
  const a = connect(r, 'peer-aaaa');
  await a.next('welcome');
  const b = connect(r, 'peer-bbbb');
  await b.next('welcome');
  const c = connect(r, 'peer-cccc');
  const err = await c.next('error');
  assert.equal(err.code, 'room_full');
  assert.equal(await c.closed, 4003);
  a.close();
  b.close();
});

test('rejoining with the same peerId replaces the old socket silently', async () => {
  const r = room();
  const a = connect(r, 'peer-aaaa');
  await a.next('welcome');
  const b1 = connect(r, 'peer-bbbb', 'session1');
  await b1.next('welcome');
  await a.next('peer-joined');
  const b2 = connect(r, 'peer-bbbb', 'session2');
  await b2.next('welcome');
  assert.equal(await b1.closed, 4001);
  const rejoined = await a.next('peer-joined');
  assert.equal(rejoined.session, 'session2');
  await assert.rejects(a.next('peer-left'), /timeout/);
  a.close();
  b2.close();
});

test('welcome carries STUN + HMAC TURN credentials', async () => {
  const a = connect(room(), 'peer-aaaa');
  const w = await a.next('welcome');
  const turn = w.iceServers.find((s) => s.username);
  const expected = crypto.createHmac('sha1', 's3cret').update(turn.username).digest('base64');
  assert.equal(turn.credential, expected);
  const expiry = Number(turn.username.split(':')[0]);
  assert.ok(expiry > Date.now() / 1000 && expiry <= Date.now() / 1000 + 601);
  a.close();
});

test('guessable room ids are refused', async () => {
  const ws = new WebSocket(`ws://${base}/v1/rooms/short/ws`);
  const err = await new Promise((r) => ws.on('error', r));
  assert.match(err.message, /400/);
});

test('HTTP endpoints', async () => {
  const created = await (await fetch(`http://${base}/v1/rooms`, { method: 'POST' })).json();
  assert.match(created.roomId, /^[A-Za-z0-9_-]{22}$/);
  const ice = await (await fetch(`http://${base}/v1/ice`)).json();
  assert.ok(ice.iceServers.length >= 2);
  const llms = await (await fetch(`http://${base}/llms.txt`)).text();
  assert.ok(llms.includes(`http://${base}/sdk.js`), 'llms.txt should have base URL substituted');
  const sdk = await fetch(`http://${base}/sdk.js`);
  assert.equal(sdk.status, 200);
  assert.ok((await sdk.text()).includes(`'http://${base}'`));
});

test('peer-left says whether the leave was deliberate', async () => {
  const r = room();
  const a = connect(r, 'peer-aaaa');
  await a.next('welcome');
  const b = connect(r, 'peer-bbbb');
  await b.next('welcome');
  await a.next('peer-joined');
  b.close(1000, 'leave');
  const left = await a.next('peer-left');
  assert.equal(left.reason, 'leave');
  a.close();
});

test('with a grace period, a quick reconnect hides the drop; a real drop is reported later', async () => {
  const g = createServer({ ...cfg, peerLeftGraceMs: 400 });
  await new Promise((res) => g.server.listen(0, res));
  const saved = base;
  base = `127.0.0.1:${g.server.address().port}`;
  try {
    const r = room();
    const a = connect(r, 'peer-aaaa');
    let leftSeen = 0;
    a.on('message', (d) => (leftSeen += JSON.parse(d.toString()).type === 'peer-left' ? 1 : 0));
    await a.next('welcome');
    const b = connect(r, 'peer-bbbb', 'sessbbbb', '&v=2&rt=tokenbbbbbbbbbbbbbbbb');
    await b.next('welcome');
    await a.next('peer-joined');

    // Blip: socket dies without a close frame, same peer+session comes back.
    b.terminate();
    await new Promise((res) => setTimeout(res, 100));
    const b2 = connect(r, 'peer-bbbb', 'sessbbbb', '&v=2&rt=tokenbbbbbbbbbbbbbbbb');
    const wb = await b2.next('welcome');
    assert.equal(wb.peers[0].peerId, 'peer-aaaa');
    const rejoined = await a.next('peer-joined');
    assert.equal(rejoined.session, 'sessbbbb');
    await new Promise((res) => setTimeout(res, 600));
    assert.equal(leftSeen, 0, 'no peer-left for a blip inside the grace period');

    // Real loss: no reconnect, so peer-left arrives after the grace period.
    const t0 = Date.now();
    b2.terminate();
    const left = await a.next('peer-left');
    assert.equal(left.reason, 'lost');
    assert.ok(Date.now() - t0 >= 350, 'peer-left was held for the grace period');
    a.close();
  } finally {
    base = saved;
    for (const c of g.wss.clients) c.terminate();
    g.server.close();
  }
});

test('old SDKs (no v=2) get no grace period, so their UI never lies', async () => {
  const g = createServer({ ...cfg, peerLeftGraceMs: 5000 });
  await new Promise((res) => g.server.listen(0, res));
  const saved = base;
  base = `127.0.0.1:${g.server.address().port}`;
  try {
    const r = room();
    const a = connect(r, 'peer-aaaa');
    await a.next('welcome');
    const b = connect(r, 'peer-bbbb');
    await b.next('welcome');
    await a.next('peer-joined');
    b.terminate();
    const left = await a.next('peer-left');
    assert.equal(left.reason, 'lost');
    a.close();
  } finally {
    base = saved;
    for (const c of g.wss.clients) c.terminate();
    g.server.close();
  }
});

test('reconnect token: a stolen peerId cannot take over a 0.2.4+ participant', async () => {
  const r = room();
  const a = connect(r, 'peer-aaaa', undefined, '&v=2&rt=tokenaaaaaaaaaaaaaaaa');
  await a.next('welcome');
  const b = connect(r, 'peer-bbbb', undefined, '&v=2&rt=tokenbbbbbbbbbbbbbbbb');
  await b.next('welcome');
  await a.next('peer-joined');

  // Attacker reuses B's peerId without the token: refused, B untouched.
  const evil = connect(r, 'peer-bbbb', undefined, '&v=2&rt=wrongtokenwrongtoken');
  assert.equal((await evil.next('error')).code, 'peer_in_use');
  assert.equal(await evil.closed, 4009);
  const noTok = connect(r, 'peer-bbbb');
  assert.equal(await noTok.closed, 4009);
  assert.equal(b.readyState, WebSocket.OPEN);

  // B itself (with its token) can still replace its own socket.
  const b2 = connect(r, 'peer-bbbb', undefined, '&v=2&rt=tokenbbbbbbbbbbbbbbbb');
  await b2.next('welcome');
  assert.equal(await b.closed, 4001);
  a.close();
  b2.close();
});
