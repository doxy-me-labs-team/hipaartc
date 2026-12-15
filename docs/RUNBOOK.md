# Runbook: abuse and cost incidents

Where to look: `https://hipaartc.com/stats?key=…` → **Safeguards** panel, plus Cloudflare → Realtime → TURN analytics and Billing.

## Emergency switches

Set these in **Cloudflare → Workers & Pages → hipaartc → Settings → Variables and Secrets → Add** (type **Text**). They take effect within seconds, no deploy needed, and deploys won't reset them (`keep_vars`). Delete the variable to go back to normal.

| Variable | Effect | Use when |
|---|---|---|
| `TURN_ENABLED` = `off` | Stops issuing relay credentials. New calls still connect directly; calls on strict networks (some hospitals, VPNs) fail. | Relay bill is spiking and you need it stopped now |
| `TURN_DAILY_CAP` = number | Relay credentials per day (UTC) before new calls fall back to direct-only. Default 2000. | Tighten during an incident, or raise as real usage grows |
| `TURN_TRIAL_CALLS` = number | Free relayed calls per website before it must sign up. Default 25. | Adjust the free trial |
| `TURN_UNLIMITED_ORIGINS` = `https://a.com,https://b.com` | Sites with unlimited relay (customers, partners). hipaartc.com itself is always unlimited. | Someone signs up |
| `BLOCKED_ORIGINS` = `https://a.com,https://b.com` | Refuses SDK loads and API use from those websites. | One site is abusing the service |
| `PEER_LEFT_GRACE_MS` = number | When an SDK 0.2.4+ participant's signaling socket drops without a deliberate leave (network blip, proxy reset), wait this many ms for them to reconnect before telling the other side they left. Older SDKs never get a grace period. Default 15000; `0` = tell them at once. A real crash or killed app is reported up to this late. | Hang-ups are reported too slowly |
| `LIMITER_BACKSTOP` = `log` / `off` | Our own per-IP limiter (in memory, hashed IPs) on WebSocket connects and relay minting, on top of Cloudflare's rate-limit binding, which didn't hold in testing. `log` counts would-be blocks (`rate_limit_would_block` in /stats) without blocking. Default `on`. | Legitimate clinics are being rate limited |
| `CONNECTS_PER_MINUTE`, `TURN_PER_MINUTE`, `TURN_SITES_PER_IP_PER_DAY` = number | Backstop limits per IP: WebSocket connects/min (100), new relay credentials/min (20, only counted when credentials are actually minted), distinct site origins drawing relay trials per day (5). | Tune limits without a deploy |
| `RECONNECT_TOKEN` = `log` / `off` | SDK 0.2.4+ must show its reconnect token to take over its own slot; anyone else using its peerId gets close 4009. `log` only counts `takeover_blocked`. Default `enforce`. | Legitimate reconnects are being refused |
| `STATS_ENABLED` = `off` | Stops writing usage counts. | Stats writes are part of the load |
| `SDK_PC_GENERATION` = `off` | SDK 0.2.4+ stops rebuilding its connection when the other side's connection was rebuilt (after a signaling outage). | That recovery misbehaves in the field |
| `SDK_MEDIA_WATCHDOG` = `off` | SDK 0.2.4+ stops restarting/rebuilding calls that show "connected" but receive no audio/video for ~5s. | The watchdog causes needless reconnects |

**Hardest stop for relay costs:** Cloudflare → Realtime → TURN → **revoke the TURN key**. That invalidates every credential already issued, including ones mid-call. Then create a new key, update the `TURN_KEY_ID` / `TURN_KEY_API_TOKEN` secrets, and deploy.

## Built-in safeguards (always on)

**Relay (TURN) abuse**
- Peer-to-peer (signaling + STUN) is free and unlimited. The relay is a **free trial per website** (`TURN_TRIAL_CALLS`), then the SDK logs a sign-up message. It's never offered to localhost or clients without a web Origin. The trial is keyed by Origin header, which non-browser clients can forge, so it's best-effort: the per-IP limit and daily cap are the real bounds.
- Relay credentials are only issued inside a room that has two people. `/v1/ice` returns STUN only, so there's nothing to harvest from a public endpoint.
- Each IP address gets at most 20 relay credentials per minute.
- There's a daily credential budget (`TURN_DAILY_CAP`). Past it, calls fall back to direct connections instead of failing outright.
- Every issued and denied credential is counted on `/stats`.
- **Limit:** one credential lasts up to 4 hours (the maximum call length), and we can't cap the bytes sent through it. Cloudflare applies its own per-allocation rate limits. Revoking the key is the backstop.

**Request floods / quota exhaustion**
- 300 HTTP requests per IP per minute on every endpoint, and 100 new WebSocket connections per IP per minute.
- Usage counts from page and SDK loads are batched in memory (one write per 15s per server), so a flood can't turn into a flood of database writes.
- **Strongly recommended: Workers Paid ($5/month).** On the free plan, hitting the daily request limit stops *every* call until midnight UTC. On Paid, limits are billed instead of enforced, and rate limiting plus Cloudflare's DDoS protection keep the bill bounded.

## Playbooks

**Relay bill spiking**
1. `/stats` → Safeguards: is "Relay credentials today" near the cap, and which sites appear in "Sites using HipaaRTC"?
2. Cloudflare → Realtime → TURN analytics: bytes and allocations over time.
3. Lower `TURN_DAILY_CAP`, or set `TURN_ENABLED=off`.
4. If credentials were already harvested, **revoke the TURN key** and rotate it.
5. Block the abusing site with `BLOCKED_ORIGINS`, and add a Cloudflare WAF rule for its IPs or ASN.

**Site slow or failing under a request flood**
1. Cloudflare → Security → Events, and Workers → hipaartc → Metrics: which paths and IPs?
2. Add a WAF custom rule blocking the IPs, ASN or user-agent. Avoid "Under Attack Mode": its browser challenge breaks SDK loads and WebSockets from other sites.
3. If on the free plan and the quota is gone, upgrade to Workers Paid. Limits lift immediately.
4. `STATS_ENABLED=off` if stats writes are part of the load.

**After any incident**
Note what happened, when, the impact (which calls failed, the cost), and what changed, in `docs/incidents/YYYY-MM-DD.md`. If patient data could have been exposed, follow your breach-notification procedure and notify affected customers promptly.

## Alerts to set up (one-time)
- Cloudflare → Notifications → **Usage-based billing**: alert at a spend you're comfortable with.
- Cloudflare → Notifications → **HTTP DDoS attack** alerts.
- Check `/stats` daily during launch week.
