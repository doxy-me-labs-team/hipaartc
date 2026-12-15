// All configuration comes from environment variables so the same build runs
// locally, in Docker, and behind a load balancer.
const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));

export const config = {
  port: int(process.env.PORT, 8080),
  // Public base URL used in docs/llms.txt (e.g. https://api.hipaartc.dev).
  publicUrl: process.env.PUBLIC_URL || '',

  // P2P rooms hold two people: clinician + patient. Raise for small mesh calls.
  maxPeersPerRoom: int(process.env.MAX_PEERS_PER_ROOM, 2),
  // Hard cap on one signaling message (SDP offers are ~2-10 KB).
  maxMessageBytes: int(process.env.MAX_MESSAGE_BYTES, 64 * 1024),
  // Per-IP limits for the no-signup tier.
  maxConnectionsPerIp: int(process.env.MAX_CONNECTIONS_PER_IP, 20),
  maxMessagesPerSecond: int(process.env.MAX_MESSAGES_PER_SECOND, 50),
  // A call can't run longer than this without reconnecting.
  maxSessionSeconds: int(process.env.MAX_SESSION_SECONDS, 4 * 60 * 60),
  heartbeatSeconds: int(process.env.HEARTBEAT_SECONDS, 20),
  // When a socket drops without a deliberate leave, wait this long for the
  // same peer to reconnect before telling the other side it left, so a brief
  // signaling blip doesn't tear down a call whose media is still flowing.
  // 0 = tell them at once (old behaviour). Try 15000.
  // Only applies to SDK 0.2.4+ clients.
  peerLeftGraceMs: int(process.env.PEER_LEFT_GRACE_MS, 15000),
  // enforce | log | off: SDK 0.2.4+ must show its reconnect token to take
  // over its own slot (stops eviction by anyone who learns a peerId).
  reconnectToken: (process.env.RECONNECT_TOKEN || 'enforce').toLowerCase(),

  // ICE. STUN is always offered. TURN is offered when TURN_SECRET is set
  // (coturn `use-auth-secret` / `static-auth-secret`).
  stunUrls: (process.env.STUN_URLS || 'stun:stun.l.google.com:19302').split(',').filter(Boolean),
  turnUrls: (process.env.TURN_URLS || '').split(',').filter(Boolean),
  turnSecret: process.env.TURN_SECRET || '',
  turnTtlSeconds: int(process.env.TURN_TTL_SECONDS, 60 * 60),

  // Trust X-Forwarded-For only when running behind a proxy you control.
  trustProxy: process.env.TRUST_PROXY === '1',
};
