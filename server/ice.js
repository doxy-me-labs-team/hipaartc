import crypto from 'node:crypto';
import { config as defaultConfig } from './config.js';

// Short-lived TURN credentials using the coturn REST API scheme
// (draft-uberti-behave-turn-rest): username = "<expiry>:<random>",
// credential = base64(HMAC-SHA1(secret, username)). Nothing is stored.
export function iceServers(config = defaultConfig) {
  const servers = [];
  if (config.stunUrls.length) servers.push({ urls: config.stunUrls });
  if (config.turnSecret && config.turnUrls.length) {
    const expiry = Math.floor(Date.now() / 1000) + config.turnTtlSeconds;
    const username = `${expiry}:${crypto.randomBytes(8).toString('hex')}`;
    const credential = crypto.createHmac('sha1', config.turnSecret).update(username).digest('base64');
    servers.push({ urls: config.turnUrls, username, credential });
  }
  return servers;
}
