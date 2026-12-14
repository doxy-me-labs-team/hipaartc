// Real two-browser call over the SDK.
// Setup: npm i -D playwright && npx playwright install chromium
// Run:   npm start  (in another terminal), then npm run test:e2e
import { chromium } from 'playwright';
const base = process.argv[2];
const room = 'e2eRoom_' + Math.random().toString(36).slice(2, 14);
const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
const ctxA = await browser.newContext({ permissions: ['camera', 'microphone'], bypassCSP: true });
const ctxB = await browser.newContext({ permissions: ['camera', 'microphone'], bypassCSP: true });
const [a, b] = [await ctxA.newPage(), await ctxB.newPage()];
for (const p of [a, b]) p.on('pageerror', e => console.log('pageerror', e.message));

const join = (p) => p.evaluate(async (room) => {
  window.states = [];
  window.msgs = [];
  window.tc = await HipaaRTC.joinRoom(room, { localVideo: '#me', remoteVideo: '#them' });
  tc.on('state', s => states.push(s));
  tc.on('message', m => msgs.push(m));
}, room);

await a.goto(`${base}/demo#${room}`); await b.goto(`${base}/demo#${room}`);
await join(a);
await a.waitForFunction(() => tc.state === 'waiting');
await join(b);
for (const p of [a, b]) await p.waitForFunction(() => tc.state === 'connected', null, { timeout: 15000 });
console.log('connected both sides');

// Remote video actually renders frames
for (const p of [a, b]) await p.waitForFunction(() => { const v = document.querySelector('#them'); return v.videoWidth > 0 && v.currentTime > 0.3; }, null, { timeout: 10000 });
console.log('remote video playing both sides');

await a.waitForFunction(() => tc.sendMessage('hello from clinician'));
await b.waitForFunction(() => msgs.includes('hello from clinician'));
console.log('p2p chat works');

// Patient refreshes the page -> both reconnect
await b.reload();
await join(b);
for (const p of [a, b]) await p.waitForFunction(() => tc.state === 'connected', null, { timeout: 15000 });
console.log('reconnected after refresh');

// Third person is rejected
const c = await (await browser.newContext({ permissions: ['camera', 'microphone'], bypassCSP: true })).newPage();
await c.goto(`${base}/demo#${room}`);
const err = await c.evaluate(async (room) => {
  const c2 = await HipaaRTC.joinRoom(room, {});
  return await new Promise(r => c2.on('error', e => r(e.code)));
}, room);
console.log('third joiner:', err);

await b.evaluate(() => tc.leave());
await a.waitForFunction(() => tc.state === 'waiting');
console.log('peer-left -> waiting');
await browser.close();
console.log('E2E OK');
