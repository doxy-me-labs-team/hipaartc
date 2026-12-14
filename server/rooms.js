import crypto from 'node:crypto';

// Room IDs are the only secret in the no-signup tier, so they must be
// unguessable. 16+ chars of base64url = 96+ bits when generated randomly.
export const ROOM_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const PEER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// Rooms are keyed by a hash of the room ID so the raw ID (which a careless
// integrator might build from a patient name) never sits in memory or logs.
const roomKey = (roomId) => crypto.createHash('sha256').update(roomId).digest('base64url');

export class Rooms {
  constructor() {
    /** @type {Map<string, Map<string, import('ws').WebSocket>>} */
    this.rooms = new Map();
  }

  get size() {
    return this.rooms.size;
  }

  peers(roomId) {
    return this.rooms.get(roomKey(roomId)) ?? new Map();
  }

  /**
   * Adds a socket. If the same peerId is already present (page refresh,
   * network switch) the old socket is evicted and returned so the caller can
   * close it. Returns { ok: false } when the room is full.
   */
  join(roomId, peerId, ws, maxPeers) {
    const key = roomKey(roomId);
    let room = this.rooms.get(key);
    if (!room) {
      room = new Map();
      this.rooms.set(key, room);
    }
    const replaced = room.get(peerId);
    if (!replaced && room.size >= maxPeers) return { ok: false };
    room.set(peerId, ws);
    return { ok: true, replaced };
  }

  leave(roomId, peerId, ws) {
    const key = roomKey(roomId);
    const room = this.rooms.get(key);
    if (!room || room.get(peerId) !== ws) return false;
    room.delete(peerId);
    if (room.size === 0) this.rooms.delete(key);
    return true;
  }
}
