export type CallState = 'idle' | 'joining' | 'waiting' | 'connecting' | 'connected' | 'reconnecting' | 'ended';

export interface JoinOptions {
  /** Element (or CSS selector) for your own camera preview. */
  localVideo?: HTMLVideoElement | string | null;
  /** Element (or CSS selector) for the other participant. */
  remoteVideo?: HTMLVideoElement | string | null;
  /** getUserMedia constraints. Default { audio: true, video: true }. Use false for no media. */
  media?: MediaStreamConstraints | false;
  /** Bring your own stream (e.g. with background blur) instead of getUserMedia. */
  localStream?: MediaStream;
  /** HipaaRTC server base URL. Default https://hipaartc.com */
  server?: string;
  /** Restart ICE (then rebuild once) on a 'connected' call that receives no media. Default true. */
  mediaWatchdog?: boolean;
}

export interface HipaaRTCError extends Error {
  code?: 'room_full' | 'rate_limited' | 'too_large' | 'relay_unavailable' | 'relay_failed' | 'connect_timeout' | 'insecure_context' | string;
  signupUrl?: string;
}

export interface HipaaRTCNotice {
  /** e.g. 'relay_trial_ended', 'relay_no_origin', 'relay_daily_cap' */
  code: string;
  message: string;
  signupUrl?: string;
}

export interface CallEvents {
  /** Messages for the developer, also logged to the console (e.g. free relay trial ended). */
  notice: (notice: HipaaRTCNotice) => void;
  state: (state: CallState) => void;
  'remote-stream': (stream: MediaStream) => void;
  'peer-joined': (peerId: string) => void;
  'peer-left': (peerId: string) => void;
  message: (text: string) => void;
  data: (data: unknown) => void;
  'screen-share': (sharing: boolean) => void;
  error: (error: HipaaRTCError) => void;
  /** 'connected' but no audio/video arrived for ~5s; the SDK is restarting ICE or rebuilding the connection. */
  media_stalled: (info: { action: 'restart_ice' | 'rebuild' }) => void;
}

export interface Call {
  readonly roomId: string;
  readonly peerId: string;
  readonly state: CallState;
  readonly localStream: MediaStream | null;
  readonly remoteStream: MediaStream | null;
  on<E extends keyof CallEvents>(event: E, listener: CallEvents[E]): this;
  off<E extends keyof CallEvents>(event: E, listener: CallEvents[E]): this;
  setMicEnabled(on: boolean): void;
  setCameraEnabled(on: boolean): void;
  shareScreen(): Promise<void>;
  stopScreenShare(): Promise<void>;
  /** Peer-to-peer text chat. Returns false if the other person isn't connected yet. */
  sendMessage(text: string): boolean;
  /** Peer-to-peer JSON data. Returns false if the other person isn't connected yet. */
  sendData(data: unknown): boolean;
  /** Hang up and release camera/mic. */
  leave(): void;
}

/** 128-bit random room ID. Never derive room IDs from patient information. */
export function createRoomId(): string;
/** Join (or create) a two-person video room. Browser only. */
export function joinRoom(roomId: string, options?: JoinOptions): Promise<Call>;
export const version: string;

declare const HipaaRTC: { joinRoom: typeof joinRoom; createRoomId: typeof createRoomId; version: string };
export default HipaaRTC;
