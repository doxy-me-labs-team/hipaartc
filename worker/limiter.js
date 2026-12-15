import { DurableObject } from 'cloudflare:workers';

// Backstop rate limiter: one Durable Object per hashed client IP, counting in
// memory only (nothing is written to storage, and the IP itself never reaches
// it, only a salted hash). It exists because the Workers rate-limit binding
// is per-colo and eventually consistent: in the chaos tests it let one IP
// take 45 relay credentials in 12s against a 20/min limit.
//
// LIMITER_BACKSTOP=on (default) | log | off
export class Limiter extends DurableObject {
  #hits = new Map(); // bucket -> sorted timestamps
  #sets = new Map(); // bucket -> Map(value -> timestamp)

  /** Sliding window: allow and count one hit if under `limit` per `windowMs`. */
  hit(bucket, limit, windowMs) {
    const now = Date.now();
    const arr = (this.#hits.get(bucket) || []).filter((t) => now - t < windowMs);
    const ok = arr.length < limit;
    if (ok) arr.push(now);
    this.#hits.set(bucket, arr);
    return { ok, count: arr.length };
  }

  /** Allow at most `limit` distinct values per `windowMs` (e.g. site origins per IP per day). */
  distinct(bucket, value, limit, windowMs) {
    const now = Date.now();
    const m = this.#sets.get(bucket) || new Map();
    for (const [v, t] of m) if (now - t >= windowMs) m.delete(v);
    this.#sets.set(bucket, m);
    if (m.has(value)) return { ok: true, count: m.size };
    if (m.size >= limit) return { ok: false, count: m.size };
    m.set(value, now);
    return { ok: true, count: m.size };
  }
}

export function backstopMode(env) {
  const v = String(env.LIMITER_BACKSTOP || 'on').toLowerCase();
  return v === 'off' || v === 'log' ? v : 'on';
}

/** Salted hash of the client IP, so neither the Limiter nor the Room ever holds the raw address. */
export async function ipHash(env, ip) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode((env.IP_HASH_SALT || 'hipaartc-v1') + '|' + ip));
  return btoa(String.fromCharCode(...new Uint8Array(d).slice(0, 18))).replace(/\+/g, '-').replace(/\//g, '_');
}

/**
 * Check both the Cloudflare binding (if any) and the backstop.
 * Returns { ok, by } where `by` says which limiter said no (for stats).
 * In 'log' mode the backstop never blocks; the caller can record `wouldBlock`.
 */
export async function limitCheck(env, ih, { binding, bucket, limit, windowMs = 60000 }) {
  if (binding) {
    try {
      if (!(await binding.limit({ key: ih })).success) return { ok: false, by: 'binding' };
    } catch {}
  }
  const mode = backstopMode(env);
  if (mode === 'off' || !env.LIMITER || !ih) return { ok: true };
  try {
    const r = await env.LIMITER.get(env.LIMITER.idFromName(ih)).hit(bucket, limit, windowMs);
    if (!r.ok) return mode === 'on' ? { ok: false, by: 'backstop' } : { ok: true, wouldBlock: true };
  } catch {}
  return { ok: true };
}

export async function distinctCheck(env, ih, { bucket, value, limit, windowMs }) {
  const mode = backstopMode(env);
  if (mode === 'off' || !env.LIMITER || !ih) return { ok: true };
  try {
    const r = await env.LIMITER.get(env.LIMITER.idFromName(ih)).distinct(bucket, value, limit, windowMs);
    if (!r.ok) return mode === 'on' ? { ok: false, by: 'backstop' } : { ok: true, wouldBlock: true };
  } catch {}
  return { ok: true };
}
