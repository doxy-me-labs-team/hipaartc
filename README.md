# HipaaRTC

WebRTC backend for telehealth apps. Clinicians (or their AI coding tools) write the frontend; HipaaRTC handles signaling, STUN and TURN. Two-person video visits are peer-to-peer and encrypted (DTLS-SRTP). No signup, no API key, no call content stored. See [Security & HIPAA](https://hipaartc.com/security).

## Use it (frontend)

```html
<video id="me" autoplay playsinline muted></video>
<video id="them" autoplay playsinline></video>
<script src="https://hipaartc.com/v/<version>/sdk.js"
        integrity="sha384-…" crossorigin="anonymous"></script>
<!-- current version + hash: https://hipaartc.com/llms.txt, or npm install hipaartc -->
<script>
  const roomId = location.hash.slice(1) || HipaaRTC.createRoomId();
  location.hash = roomId;
  HipaaRTC.joinRoom(roomId, { localVideo: '#me', remoteVideo: '#them' });
</script>
```

The full API is in [`public/llms-full.txt`](public/llms-full.txt), which is also served at `/llms-full.txt`.

## Run it (backend)

```bash
npm install
npm start                 # http://localhost:8080  (/demo, /llms.txt, /sdk.js)
npm test                  # signaling tests
npm run test:e2e          # two headless Chrome tabs doing a real call (needs playwright)
```

### Production: Cloudflare (recommended)

Everything runs on Cloudflare, so there are no servers to manage:

- **Worker** serves the API, `sdk.js`, `llms.txt` and the demo at `https://hipaartc.com` (`worker/index.js`).
- **Durable Objects** hold one object per room for WebSocket signaling, using the Hibernation API so idle rooms are free (`worker/room.js`).
- **Cloudflare Realtime TURN** relays calls that can't connect directly, including over TLS on port 443 for strict hospital firewalls (`worker/ice.js`).

Pushing to `main` runs the tests and deploys (`.github/workflows/deploy.yml`). One-time setup:

1. **GitHub → repo Settings → Secrets → Actions**: add `CLOUDFLARE_API_TOKEN`, created at dash.cloudflare.com → My Profile → API Tokens → "Edit Cloudflare Workers" template, scoped to the account and the hipaartc.com zone.
2. **Cloudflare → Realtime → TURN Server**: create a TURN key. Then, under Workers → hipaartc → Settings → Variables and Secrets, add secrets `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` (after the first deploy). Without them the Worker offers STUN only.

3. **Usage dashboard**: add a secret `STATS_KEY` (any long random string) the same way, then open `https://hipaartc.com/stats?key=<STATS_KEY>`. It shows anonymous daily counts: which sites load the SDK, calls and call minutes, country, and which AI tools read llms.txt. It never records IPs, room IDs, URL paths or call content (`worker/stats.js`).

Local dev with the Cloudflare runtime: `npm run cf:dev` (http://localhost:8787).

### SDK versions and integrity

`public/sdk.js` is the working copy, served unversioned at `/sdk.js` (always latest). Releases are frozen with an SRI hash:

```bash
# bump "version" in sdk/package.json, then:
node scripts/release-sdk.mjs     # writes public/v/<version>/sdk.js + worker/sdk-release.json
```

The docs (`llms.txt`, the home page) fill in `{{SDK_URL}}` and `{{SDK_SRI}}` from `worker/sdk-release.json`, so after a release every snippet points at the new pinned version. Released files are never changed; the script refuses to overwrite a version with different contents.

### npm package

`sdk/` builds the `hipaartc` npm package from `public/sdk.js`, with `https://hipaartc.com` as the default server, ESM and CJS builds, and TypeScript types. To publish: bump `sdk/package.json` version, add an `NPM_TOKEN` repo secret, then run the "Publish SDK to npm" workflow by hand.

### Alternative: self-hosted Node + coturn on one VM

The Node server (`server/`) speaks the same protocol. TURN needs a real public IP and a UDP port range, so use a plain Linux VM (Hetzner, DigitalOcean, Lightsail, EC2), not a serverless platform.

1. Create an Ubuntu VM and point a DNS A record (e.g. `api.yourdomain.com`) at its IP.
2. `git clone <this repo> && cd <repo> && sudo ./deploy/setup.sh`

The script installs Docker, opens the firewall ports (80, 443, 3478 tcp/udp, 49152-65535/udp), generates the TURN secret, and starts Caddy (automatic HTTPS), signaling and coturn.

Node server env vars:

| Env var | Default | |
|---|---|---|
| `PORT` | 8080 | |
| `PUBLIC_URL` | from Host header | Base URL written into llms.txt and sdk.js |
| `TURN_SECRET` | none | Shared with coturn `static-auth-secret`. If unset, only STUN is offered |
| `TURN_URLS` | none | e.g. `turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp` |
| `STUN_URLS` | Google STUN | |
| `TURN_TTL_SECONDS` | 3600 | Credential lifetime |
| `MAX_PEERS_PER_ROOM` | 2 | |
| `MAX_CONNECTIONS_PER_IP` | 20 | |
| `TRUST_PROXY` | off | Set `1` behind a load balancer so per-IP limits see the real client IP |

## Layout

```
worker/           Cloudflare Worker + Durable Objects: rooms, usage stats (production)
sdk/              npm package build
server/index.js   Node HTTP + WebSocket signaling (self-host / tests)
server/rooms.js   in-memory rooms (keyed by hash of room ID)
server/ice.js     STUN + short-lived HMAC TURN credentials (coturn REST scheme)
public/sdk.js     browser SDK (script tag / CommonJS); sdk.mjs = ES module wrapper
public/llms.txt   what AI coding tools read; llms-full.txt = full reference
public/demo.html  reference frontend
public/v/         frozen, versioned SDK releases (immutable, SRI)
scripts/          release-sdk.mjs
deploy/           VM alternative: docker-compose, Caddy, coturn, setup.sh
wrangler.toml     Cloudflare config
docs/RUNBOOK.md   abuse/cost safeguards and emergency switches
SECURITY.md       vulnerability reporting and how calls are protected
```

## Signaling protocol

`wss://host/v1/rooms/{roomId}/ws?peerId=…&session=…` sends a `welcome` with the peers already in the room and ICE servers, then relays `{type:"signal", data}` messages between peers without reading them. Details are in `llms-full.txt` §4.
