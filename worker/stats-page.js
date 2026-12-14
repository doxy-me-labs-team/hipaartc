// Server-rendered private usage dashboard for /stats?key=…
const LABELS = {
  call_started: 'Calls started',
  call_ended: 'Calls ended',
  room_join: 'Room joins',
  sdk_load: 'SDK loads',
  docs_read: 'llms.txt reads',
  docs_full_read: 'llms-full.txt reads',
  demo_view: 'Demo page views',
  home_view: 'Home page views',
  api_room_create: 'POST /v1/rooms',
  api_ice: 'GET /v1/ice',
};
const label = (e) => LABELS[e] || e;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const n = (x) => Number(x || 0).toLocaleString('en-US');
const mins = (sec) => n(Math.round(Number(sec || 0) / 60));

function table(head, rows) {
  if (!rows.length) return '<p class="empty">Nothing yet.</p>';
  return `<div class="scroll"><table><thead><tr>${head.map((h, i) => `<th class="${i ? 'num' : ''}">${h}</th>`).join('')}</tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td class="${i ? 'num' : ''}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

export function renderStats(d, days, guard = {}) {
  const total = (e) => d.totals.find((t) => t.event === e) || {};
  const tiles = [
    ['Calls started', n(total('call_started').count)],
    ['Call minutes', mins(total('call_ended').total)],
    ['Sites using the SDK', n(new Set(d.origins.filter((o) => o.event === 'sdk_load' || o.event === 'room_join').map((o) => o.origin)).size)],
    ['llms.txt reads', n((total('docs_read').count || 0) + (total('docs_full_read').count || 0))],
  ];

  // Sites: one row per origin with sdk loads, joins, calls, minutes.
  const sites = new Map();
  for (const o of d.origins) {
    const s = sites.get(o.origin) || { origin: o.origin, sdk_load: 0, room_join: 0, call_started: 0, turn_issued: 0, turn_denied: 0, seconds: 0, first: o.first_seen, last: o.last_seen };
    if (o.event === 'call_ended') s.seconds += o.total;
    else s[o.event] = o.count;
    s.first = s.first < o.first_seen ? s.first : o.first_seen;
    s.last = s.last > o.last_seen ? s.last : o.last_seen;
    sites.set(o.origin, s);
  }
  const siteRows = [...sites.values()]
    .sort((a, b) => b.call_started - a.call_started || b.room_join - a.room_join || b.sdk_load - a.sdk_load)
    .map((s) => [
      s.origin.startsWith('http') ? `<a href="${esc(s.origin)}" rel="noreferrer noopener" target="_blank">${esc(s.origin)}</a>` : esc(s.origin),
      n(s.sdk_load), n(s.room_join), n(s.call_started), mins(s.seconds), n(s.turn_issued), s.turn_denied ? `<b>${n(s.turn_denied)}</b>` : '0', esc(s.first), esc(s.last),
    ]);

  // Who reads the docs.
  const agents = new Map();
  for (const a of d.agents) {
    const r = agents.get(a.agent) || { agent: a.agent, docs: 0, sdk: 0, pages: 0, last: a.last_seen };
    if (a.event.startsWith('docs')) r.docs += a.count;
    else if (a.event === 'sdk_load') r.sdk += a.count;
    else r.pages += a.count;
    r.last = r.last > a.last_seen ? r.last : a.last_seen;
    agents.set(a.agent, r);
  }
  const agentRows = [...agents.values()].sort((a, b) => b.docs - a.docs).map((a) => [esc(a.agent), n(a.docs), n(a.sdk), n(a.pages), esc(a.last)]);

  // Daily: one row per day, columns for the main events.
  const cols = ['call_started', 'room_join', 'sdk_load', 'docs_read', 'demo_view'];
  const byDay = new Map();
  for (const r of d.byDay) {
    const row = byDay.get(r.day) || { day: r.day };
    row[r.event] = r.count;
    if (r.event === 'call_ended') row.seconds = r.total;
    byDay.set(r.day, row);
  }
  const dayRows = [...byDay.values()].map((r) => [esc(r.day), ...cols.map((c) => n(r[c])), mins(r.seconds)]);

  const today = new Date().toISOString().slice(0, 10);
  const todayCount = (e) => d.byDay.filter((r) => r.day === today && r.event === e).reduce((a, r) => a + r.count, 0);
  const cap = guard.cap || 2000;
  const pct = Math.round((100 * (d.turnToday || 0)) / cap);
  const guardRows = [
    ['Relay (TURN)', guard.turnEnabled ? 'On' : '<b>OFF</b> (kill switch)'],
    ['Relay credentials today', `${n(d.turnToday)} of ${n(cap)} daily cap (${pct}%)${pct >= 80 ? ' <b>⚠ near cap</b>' : ''}`],
    ['Relay requests denied today', n(todayCount('turn_denied'))],
    ['Rate-limited requests today', n(todayCount('rate_limited'))],
    ['Blocked-site requests today', n(todayCount('blocked_origin'))],
    ['Blocked sites', guard.blocked?.length ? guard.blocked.map(esc).join(', ') : 'none'],
  ];
  const allRows = d.totals.map((t) => [esc(label(t.event)), n(t.count), t.event === 'call_ended' ? mins(t.total) + ' min' : '']);

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>HipaaRTC usage</title>
<style>
  :root { --bg:#f6f8fa; --card:#fff; --fg:#0f1720; --muted:#5b6b7b; --line:#e3e8ee; --accent:#0b7a5a; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0b0f14; --card:#131a22; --fg:#e8eef4; --muted:#93a1b0; --line:#223040; --accent:#2fb38a; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; }
  main { max-width: 1040px; margin: 0 auto; padding: 24px 16px 48px; }
  h1 { font-size: 22px; margin: 0 0 4px; } h2 { font-size: 16px; margin: 0 0 4px; }
  .sub { color: var(--muted); margin: 0 0 20px; font-size: 14px; }
  .tiles { display:grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 16px; }
  .tile, section { background: var(--card); border:1px solid var(--line); border-radius: 14px; padding: 16px; }
  .tile .v { font-size: 28px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .tile .k { color: var(--muted); font-size: 13px; }
  section { margin-bottom: 16px; } section p.note { color: var(--muted); font-size: 13px; margin: 0 0 10px; }
  .scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  th { color: var(--muted); font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: .03em; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  a { color: var(--accent); } .empty { color: var(--muted); }
  nav a { margin-right: 12px; font-size: 14px; }
</style></head><body><main>
<h1>HipaaRTC usage</h1>
<p class="sub">Last ${days} days (since ${esc(d.since)}, UTC). Anonymous aggregate counts: no IPs, room IDs or call content are recorded.
<nav>${[7, 30, 90].map((x) => `<a href="?key=__KEY__&days=${x}">${x} days</a>`).join('')}</nav></p>
<section><h2>Safeguards</h2>
<p class="note">Emergency switches and what they do: docs/RUNBOOK.md in the repo.</p>
${table(['', 'Status'], guardRows)}</section>
<div class="tiles">${tiles.map(([k, v]) => `<div class="tile"><div class="v">${v}</div><div class="k">${k}</div></div>`).join('')}</div>

<section><h2>Sites using HipaaRTC</h2>
<p class="note">Where the SDK is loaded and calls happen, by the website's address. "Relay denied" means the site has used up its free relay trial: these are sign-up leads. hipaartc.com is the demo page; "localhost" is people building locally; "(none)" is server-side or non-browser use.</p>
${table(['Site', 'SDK loads', 'Room joins', 'Calls', 'Call min', 'Relay calls', 'Relay denied', 'First seen', 'Last seen'], siteRows)}</section>

<section><h2>Who reads the docs</h2>
<p class="note">By client type. OpenAI, Anthropic, Perplexity, etc. are AI tools fetching llms.txt, which is the signal that LLMs are finding HipaaRTC. "script" includes our own deploy checks.</p>
${table(['Client', 'Docs reads', 'SDK loads', 'Page views', 'Last seen'], agentRows)}</section>

<section><h2>By day</h2>
${table(['Day', 'Calls', 'Joins', 'SDK loads', 'llms.txt', 'Demo views', 'Call min'], dayRows)}</section>

<section><h2>Calls by country</h2>
${table(['Country', 'Calls'], d.countries.map((c) => [esc(c.country || '?'), n(c.count)]))}</section>

<section><h2>All events</h2>
${table(['Event', 'Count', 'Total'], allRows)}</section>
</main>
<script>document.querySelectorAll('nav a').forEach(a => a.href = a.href.replace('__KEY__', encodeURIComponent(new URLSearchParams(location.search).get('key') || '')));</script>
</body></html>`;
}
