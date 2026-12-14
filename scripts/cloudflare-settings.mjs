// Applies HipaaRTC's Cloudflare zone hardening. Idempotent: safe to rerun.
// Needs CLOUDFLARE_API_TOKEN with Zone:Read, Zone Settings:Edit, DNS:Edit
// (and Bot Management:Edit for the AI-crawler check). Prints no secrets.
const ZONE = process.env.ZONE_NAME || 'hipaartc.com';
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) throw new Error('CLOUDFLARE_API_TOKEN missing');

async function cf(method, path, body) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!json.success) {
    const msg = (json.errors || []).map((e) => `${e.code} ${e.message}`).join('; ') || res.status;
    throw new Error(msg);
  }
  return json.result;
}

const results = [];
async function step(name, fn) {
  try {
    results.push([name, 'ok', await fn()]);
  } catch (e) {
    results.push([name, 'FAILED', e.message]);
  }
}

const [zone] = await cf('GET', `/zones?name=${ZONE}`);
if (!zone) throw new Error(`zone ${ZONE} not found (token needs Zone:Read)`);
const Z = `/zones/${zone.id}`;

const setting = (id, value) => async () => {
  const cur = await cf('GET', `${Z}/settings/${id}`);
  if (cur.value === value) return `already ${value}`;
  await cf('PATCH', `${Z}/settings/${id}`, { value });
  return `${cur.value} -> ${value}`;
};
await step('Minimum TLS version 1.2', setting('min_tls_version', '1.2'));
await step('TLS 1.3', setting('tls_1_3', 'on'));
await step('Always Use HTTPS', setting('always_use_https', 'on'));
await step('Automatic HTTPS rewrites', setting('automatic_https_rewrites', 'on'));

await step('DNSSEC', async () => {
  const cur = await cf('GET', `${Z}/dnssec`);
  if (cur.status === 'active' || cur.status === 'pending') return `already ${cur.status}`;
  const r = await cf('PATCH', `${Z}/dnssec`, { status: 'active' });
  return `${cur.status} -> ${r.status}`;
});

const record = (type, name, content, extra = {}, matches = (r) => r.content === content) => async () => {
  const fqdn = name === '@' ? ZONE : `${name}.${ZONE}`;
  const existing = await cf('GET', `${Z}/dns_records?type=${type}&name=${fqdn}`);
  const same = existing.find(matches);
  if (same) return 'already present';
  await cf('POST', `${Z}/dns_records`, { type, name: fqdn, content, ttl: 3600, ...extra });
  return 'created';
};
const unquote = (s) => String(s).replace(/^"|"$/g, '');
await step('SPF: no mail sent from this domain', record('TXT', '@', 'v=spf1 -all', {}, (r) => unquote(r.content).startsWith('v=spf1')));
await step('DMARC: reject spoofed mail', record('TXT', '_dmarc', 'v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s', {}, (r) => unquote(r.content).startsWith('v=DMARC1')));
await step('Null MX: domain receives no mail', record('MX', '@', '.', { priority: 0 }, () => true));

await step('AI crawlers allowed (llms.txt readable)', async () => {
  const bm = await cf('GET', `${Z}/bot_management`);
  const cur = bm.ai_bots_protection ?? '(not reported)';
  if (cur === 'block' || cur === 'only_on_ad_pages') {
    await cf('PUT', `${Z}/bot_management`, { ai_bots_protection: 'disabled' });
    return `${cur} -> disabled`;
  }
  return `ai_bots_protection=${cur}`;
});

await step('Report: plan', async () => zone.plan?.name || 'unknown');

for (const [name, status, detail] of results) console.log(`${status === 'ok' ? '✓' : '✗'} ${name}: ${detail}`);
if (results.some(([, s]) => s !== 'ok')) process.exitCode = 1;
