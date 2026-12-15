import { DurableObject } from 'cloudflare:workers';

// Anonymous, aggregate usage counters. One global Durable Object with a
// SQLite table of daily counts. What we record, per day:
//   event   e.g. sdk_load, docs_read, room_join, call_started, call_ended
//   origin  scheme+host of the integrating site (from Origin/Referer), e.g.
//           https://my-clinic.replit.app. Never a path, query or room ID.
//   agent   coarse client class: browser, OpenAI, Anthropic, script…
//   country two-letter country code from Cloudflare
// plus a running sum (e.g. call seconds). No IPs, no room IDs, no content.
export class Stats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS daily (
      day TEXT NOT NULL, event TEXT NOT NULL, origin TEXT NOT NULL,
      agent TEXT NOT NULL, country TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0, total REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (day, event, origin, agent, country))`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS budget (day TEXT NOT NULL, key TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, key))`);
  }

  /**
   * Relay (TURN) budget check. Counts and allows one credential if:
   *  - the global daily cap isn't reached, and
   *  - the site is unlimited, or hasn't used up its free trial (lifetime).
   * Returns { ok, reason, used, limit }.
   */
  turnAllow({ dailyCap, origin, trialLimit, unlimited }) {
    const day = new Date().toISOString().slice(0, 10);
    const get = (d, k) => this.ctx.storage.sql.exec(`SELECT used FROM budget WHERE day = ? AND key = ?`, d, k).toArray()[0]?.used || 0;
    const bump = (d, k) =>
      this.ctx.storage.sql.exec(`INSERT INTO budget (day, key, used) VALUES (?, ?, 1) ON CONFLICT (day, key) DO UPDATE SET used = used + 1`, d, k);
    if (get(day, 'turn') >= dailyCap) return { ok: false, reason: 'daily_cap' };
    const siteKey = 'trial:' + String(origin).slice(0, 120);
    const used = get('lifetime', siteKey);
    if (!unlimited && used >= trialLimit) return { ok: false, reason: 'trial_ended', used, limit: trialLimit };
    bump(day, 'turn');
    if (!unlimited) bump('lifetime', siteKey);
    return { ok: true, reason: 'ok', used: used + 1, limit: unlimited ? null : trialLimit };
  }

  turnUsedToday() {
    const day = new Date().toISOString().slice(0, 10);
    return this.ctx.storage.sql.exec(`SELECT used FROM budget WHERE day = ? AND key = 'turn'`, day).toArray()[0]?.used || 0;
  }

  /** Many aggregated rows in one call (the Worker batches events in memory). */
  recordBatch(rows) {
    for (const r of rows.slice(0, 500)) this.#add(r, r.count || 1);
  }

  record(data) {
    this.#add(data, 1);
  }

  #add({ event, origin = '', agent = '', country = '', value = 0 }, count) {
    const day = new Date().toISOString().slice(0, 10);
    this.ctx.storage.sql.exec(
      `INSERT INTO daily (day, event, origin, agent, country, count, total) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (day, event, origin, agent, country) DO UPDATE SET count = count + excluded.count, total = total + excluded.total`,
      day, String(event).slice(0, 40), String(origin).slice(0, 120), String(agent).slice(0, 40), String(country).slice(0, 4),
      Math.max(1, Math.min(1e6, Number(count) || 1)), Number(value) || 0,
    );
    // Retention: keep 13 months of counts.
    if (Math.random() < 0.01) {
      const cutoff = new Date(Date.now() - 400 * 86400000).toISOString().slice(0, 10);
      this.ctx.storage.sql.exec(`DELETE FROM daily WHERE day < ?`, cutoff);
      this.ctx.storage.sql.exec(`DELETE FROM budget WHERE day < ? AND day != 'lifetime'`, cutoff);
    }
  }

  summary(days = 30) {
    const turnToday = this.turnUsedToday();
    const since = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
    const q = (sql) => this.ctx.storage.sql.exec(sql, since).toArray();
    return {
      turnToday,
      since,
      totals: q(`SELECT event, SUM(count) AS count, SUM(total) AS total FROM daily WHERE day >= ? GROUP BY event ORDER BY count DESC`),
      byDay: q(`SELECT day, event, SUM(count) AS count, SUM(total) AS total FROM daily WHERE day >= ? GROUP BY day, event ORDER BY day DESC`),
      // Top 150 sites, ranked so real integrations win over junk: sites that
      // load the SDK first, then by call minutes. Raw event counts are cheap
      // to forge (a script can join rooms with any Origin header), so they
      // can't push real sites off the list. originsTotal counts the rest.
      origins: this.ctx.storage.sql.exec(`WITH top AS (
                  SELECT origin,
                         SUM(CASE WHEN event = 'sdk_load' THEN count ELSE 0 END) AS loads,
                         SUM(CASE WHEN event = 'call_ended' THEN total ELSE 0 END) AS secs
                  FROM daily WHERE day >= ?1 AND event IN ('sdk_load', 'room_join', 'call_started', 'call_ended', 'turn_issued', 'turn_denied')
                  GROUP BY origin ORDER BY (loads > 0) DESC, secs DESC, loads DESC LIMIT 150)
                SELECT d.origin, d.event, SUM(d.count) AS count, SUM(d.total) AS total, MIN(d.day) AS first_seen, MAX(d.day) AS last_seen
                FROM daily d JOIN top t ON t.origin = d.origin
                WHERE d.day >= ?1 AND d.event IN ('sdk_load', 'room_join', 'call_started', 'call_ended', 'turn_issued', 'turn_denied')
                GROUP BY d.origin, d.event`, since).toArray(),
      originsTotal: this.ctx.storage.sql.exec(`SELECT COUNT(DISTINCT origin) AS n FROM daily WHERE day >= ? AND event IN ('sdk_load', 'room_join')`, since).toArray()[0]?.n || 0,
      agents: q(`SELECT agent, event, SUM(count) AS count, MAX(day) AS last_seen FROM daily
                 WHERE day >= ? AND event IN ('docs_read', 'docs_full_read', 'sdk_load', 'demo_view', 'home_view')
                 GROUP BY agent, event ORDER BY count DESC LIMIT 100`),
      countries: q(`SELECT country, SUM(count) AS count FROM daily WHERE day >= ? AND event = 'call_started' GROUP BY country ORDER BY count DESC LIMIT 50`),
    };
  }
}

// --- helpers used by the Worker and Room ------------------------------------

export function originOf(request) {
  const raw = request.headers.get('origin') || request.headers.get('referer') || '';
  if (!raw || raw === 'null') {
    // Our own pages send no referrer; the browser still says it's same-origin.
    if (request.headers.get('sec-fetch-site') === 'same-origin') return new URL(request.url).origin;
    return '(none)';
  }
  try {
    const u = new URL(raw);
    if (/^(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.)/.test(u.hostname)) return 'localhost';
    return `${u.protocol}//${u.host}`;
  } catch {
    return '(invalid)';
  }
}

export function agentOf(request) {
  const ua = request.headers.get('user-agent') || '';
  const rules = [
    [/ChatGPT|OAI-SearchBot|GPTBot|OpenAI/i, 'OpenAI'],
    [/Claude|Anthropic/i, 'Anthropic'],
    [/Perplexity/i, 'Perplexity'],
    [/Google-Extended|Googlebot|Google-CloudVertexBot|GoogleOther/i, 'Google'],
    [/Gemini/i, 'Google'],
    [/bingbot|BingPreview|copilot/i, 'Microsoft'],
    [/meta-externalagent|FacebookBot/i, 'Meta'],
    [/Applebot/i, 'Apple'],
    [/Bytespider/i, 'ByteDance'],
    [/Amazonbot/i, 'Amazon'],
    [/cohere/i, 'Cohere'],
    [/MistralAI/i, 'Mistral'],
    [/Replit/i, 'Replit'],
    [/Cursor/i, 'Cursor'],
    [/curl|wget|python|node|undici|axios|Go-http|okhttp|libwww|httpx|deno|bun/i, 'script'],
    [/bot|crawler|spider|crawl/i, 'other-bot'],
    [/Mozilla/i, 'browser'],
  ];
  for (const [re, name] of rules) if (re.test(ua)) return name;
  return ua ? 'other' : '(none)';
}

export const statsEnabled = (env) => String(env.STATS_ENABLED || 'on').toLowerCase() !== 'off';

/** Record one event immediately (low-volume events: joins, calls). */
export function track(env, ctx, data) {
  if (!env.STATS || !statsEnabled(env)) return;
  const p = env.STATS.get(env.STATS.idFromName('global')).record(data).catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(p);
  return p;
}

// High-volume events (page and SDK loads) are aggregated in this isolate's
// memory and written in one batch at most every 15s, so a request flood can't
// turn into a flood of Durable Object writes that burns the daily quota.
// Tradeoff: counts held in memory are lost if the isolate is evicted.
const buffer = new Map();
let lastFlush = Date.now();

export function trackBuffered(env, ctx, data) {
  if (!env.STATS || !statsEnabled(env)) return;
  const key = [data.event, data.origin || '', data.agent || '', data.country || ''].join('|');
  const row = buffer.get(key) || { event: data.event, origin: data.origin, agent: data.agent, country: data.country, count: 0, value: 0 };
  row.count++;
  row.value += Number(data.value) || 0;
  if (buffer.size < 1000 || buffer.has(key)) buffer.set(key, row);
  if (Date.now() - lastFlush > 15000 || buffer.size >= 200) {
    const rows = [...buffer.values()];
    buffer.clear();
    lastFlush = Date.now();
    const p = env.STATS.get(env.STATS.idFromName('global')).recordBatch(rows).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(p);
  }
}
