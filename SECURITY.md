# Security policy

HipaaRTC carries video visits between clinicians and patients, so we take reports seriously and respond quickly.

## Reporting a vulnerability

Report privately through **[GitHub security advisories](https://github.com/doxy-me-labs-team/hipaartc/security/advisories/new)**. Please don't open a public issue for security problems.

Include what you found, how to reproduce it, and what an attacker could do with it. We'll acknowledge within 2 business days, keep you updated, and credit you in the fix unless you'd rather we didn't.

## Scope

In scope: the hosted service at `hipaartc.com` (signaling, TURN credential issuance, pages), the browser SDK (`public/sdk.js`, the `hipaartc` npm package), and the self-hostable server in this repo.

Please don't run denial-of-service tests, spam rooms you don't own, or attempt to access other people's calls. Testing against rooms you create yourself is fine.

## How calls are protected

- Audio, video and chat go directly between the two browsers over WebRTC, encrypted with DTLS-SRTP. When a direct path isn't possible, Cloudflare's TURN relay forwards the encrypted packets without the keys to decrypt them.
- The signaling server relays connection-setup messages in memory and doesn't store them. It keeps only anonymous daily usage counts (see `worker/stats.js`).
- The SDK sends the server only a SHA-256 hash of the room ID, never the ID in the visit link.
- Known limitation: the browsers currently trust the encryption fingerprints relayed by the signaling server, so a compromised signaling server could attempt to intercept a call. Fingerprint verification using a secret that never leaves the visit link is on the roadmap.

## Integrity of the SDK

Pin a version and use Subresource Integrity, so the browser refuses any file that doesn't match:

```html
<script src="https://hipaartc.com/v/<version>/sdk.js"
        integrity="sha384-…" crossorigin="anonymous"></script>
```

Current URL and hash: https://hipaartc.com/llms.txt. Or install from npm: `npm install hipaartc`.
