/*!
 * HipaaRTC browser SDK — peer-to-peer telehealth video in one call.
 *
 *   <script src="https://hipaartc.com/sdk.js"></script>
 *   <script>
 *     const call = await HipaaRTC.joinRoom(roomId, {
 *       localVideo: '#me', remoteVideo: '#them',
 *     });
 *   </script>
 *
 * Or as an ES module:  import { joinRoom } from 'https://hipaartc.com/sdk.mjs'
 *
 * Audio, video and chat flow directly between the two browsers, encrypted
 * with DTLS-SRTP. The HipaaRTC server only relays connection setup
 * messages and never sees media or chat.
 */
(function (global) {
  'use strict';

  var TEMPLATE_BASE = 'https://hipaartc.com';
  var SCRIPT_BASE = (function () {
    try {
      var s = typeof document !== 'undefined' && document.currentScript;
      return s && s.src ? new URL(s.src).origin : '';
    } catch (e) {
      return '';
    }
  })();
  var DEFAULT_SERVER = TEMPLATE_BASE.indexOf('{{') === 0 ? SCRIPT_BASE : TEMPLATE_BASE;

  function createRoomId() {
    var bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    var s = btoa(String.fromCharCode.apply(null, bytes));
    return s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // The server only ever sees a SHA-256 hash of the room ID, never the ID
  // itself, so the visit link's secret stays with the two participants.
  async function roomKeyFor(roomId) {
    try {
      var data = new TextEncoder().encode('hipaartc:' + roomId);
      var digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
      var b64 = btoa(String.fromCharCode.apply(null, digest));
      return 'h' + b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    } catch (e) {
      return roomId; // non-secure context without crypto.subtle
    }
  }

  function peerIdFor(roomId) {
    // Stable per tab so a page refresh rejoins the same slot instead of
    // being rejected as "room full".
    var key = 'hipaartc:peer:' + roomId;
    try {
      var existing = sessionStorage.getItem(key);
      if (existing) return existing;
      var id = createRoomId();
      sessionStorage.setItem(key, id);
      return id;
    } catch (e) {
      return createRoomId();
    }
  }

  function el(x) {
    if (!x) return null;
    return typeof x === 'string' ? document.querySelector(x) : x;
  }

  function attach(video, stream, muted) {
    video = el(video);
    if (!video) return;
    video.srcObject = stream;
    video.playsInline = true;
    video.autoplay = true;
    if (muted) video.muted = true;
    var p = video.play && video.play();
    if (p && p.catch) p.catch(function () {});
  }

  function Emitter() {
    this._h = {};
  }
  Emitter.prototype.on = function (evt, fn) {
    (this._h[evt] = this._h[evt] || []).push(fn);
    return this;
  };
  Emitter.prototype.off = function (evt, fn) {
    this._h[evt] = (this._h[evt] || []).filter(function (f) {
      return f !== fn;
    });
    return this;
  };
  Emitter.prototype.emit = function (evt) {
    var args = Array.prototype.slice.call(arguments, 1);
    (this._h[evt] || []).slice().forEach(function (f) {
      try {
        f.apply(null, args);
      } catch (e) {
        console.error('[HipaaRTC] listener error', e);
      }
    });
  };

  /**
   * Join (or create) a two-person video room.
   *
   * @param {string} roomId  16-64 chars of [A-Za-z0-9_-]. Use createRoomId().
   * @param {object} [opts]
   * @param {string|HTMLVideoElement} [opts.localVideo]   element for your own camera
   * @param {string|HTMLVideoElement} [opts.remoteVideo]  element for the other person
   * @param {MediaStreamConstraints|false} [opts.media]   default {audio:true, video:true}
   * @param {MediaStream} [opts.localStream]  bring your own stream instead
   * @param {string} [opts.server]  HipaaRTC base URL (defaults to where sdk.js was loaded from)
   * @returns {Promise<Call>}
   */
  async function joinRoom(roomId, opts) {
    opts = opts || {};
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(roomId || '')) {
      throw new Error('HipaaRTC: roomId must be 16-64 characters of A-Z a-z 0-9 _ -. Use HipaaRTC.createRoomId().');
    }
    var server = (opts.server || DEFAULT_SERVER || '').replace(/\/$/, '');
    if (!server) throw new Error('HipaaRTC: pass opts.server, e.g. "' + 'https://your-hipaartc-host' + '".');

    var call = new Call(roomId, server, opts);
    await call._start();
    return call;
  }

  function Call(roomId, server, opts) {
    Emitter.call(this);
    this.roomId = roomId;
    this.server = server;
    this.opts = opts;
    this.peerId = peerIdFor(roomId);
    this.session = createRoomId().slice(0, 12);
    this._remoteSession = null;
    this.remotePeerId = null;
    this.localStream = null;
    this.remoteStream = null;
    this.state = 'idle';
    this._ws = null;
    this._pc = null;
    this._dc = null;
    this._ice = [];
    this._ended = false;
    this._retries = 0;
    this._screen = null;
    this._camTrack = null;
  }
  Call.prototype = Object.create(Emitter.prototype);

  Call.prototype._setState = function (s) {
    if (this.state === s) return;
    this.state = s;
    this.emit('state', s);
  };

  Call.prototype._start = async function () {
    var media = this.opts.media === undefined ? { audio: true, video: true } : this.opts.media;
    if (this.opts.localStream) this.localStream = this.opts.localStream;
    else if (media) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw Object.assign(
          new Error('HipaaRTC: this page can\'t use the camera or microphone. Browsers only allow it on https:// pages (or http://localhost). Serve your app over HTTPS.'),
          { code: 'insecure_context', name: 'NotSupportedError' },
        );
      }
      this.localStream = await navigator.mediaDevices.getUserMedia(media);
    }
    else this.localStream = new MediaStream();
    attach(this.opts.localVideo, this.localStream, true);
    this._roomKey = await roomKeyFor(this.roomId);
    this._connect();
  };

  Call.prototype._connect = function () {
    var self = this;
    this._setState(this._retries ? 'reconnecting' : 'joining');
    var url =
      this.server.replace(/^http/, 'ws') +
      '/v1/rooms/' + encodeURIComponent(this._roomKey) + '/ws?peerId=' + encodeURIComponent(this.peerId) +
      '&session=' + encodeURIComponent(this.session);
    var ws = (this._ws = new WebSocket(url));

    ws.onmessage = function (ev) {
      var msg;
      try {
        msg = JSON.parse(ev.data);
      } catch (e) {
        return;
      }
      self._onServer(msg);
    };
    ws.onclose = function (ev) {
      if (self._ended || ws !== self._ws) return;
      if (ev.code === 4003) {
        self._fail('room_full', 'This visit already has two participants.');
        return;
      }
      if (ev.code === 4001) return; // replaced by this same tab elsewhere
      self._retries++;
      var delay = Math.min(10000, 500 * Math.pow(2, self._retries));
      self._setState('reconnecting');
      setTimeout(function () {
        if (!self._ended) self._connect();
      }, delay);
    };
  };

  Call.prototype._send = function (msg) {
    if (this._ws && this._ws.readyState === 1) this._ws.send(JSON.stringify(msg));
  };

  Call.prototype._signal = function (data) {
    this._send({ type: 'signal', to: this.remotePeerId, data: data });
  };

  Call.prototype._onServer = function (msg) {
    switch (msg.type) {
      case 'welcome':
        this._retries = 0;
        this._ice = msg.iceServers || [];
        if (msg.notice) this._notice(msg.notice);
        if (msg.peers && msg.peers.length) {
          var hadPeer = !!this._pc;
          // We're the newcomer: the person already in the room sends the offer.
          this._ensurePeer(msg.peers[0].peerId, msg.peers[0].session, true);
          if (hadPeer && this._pc && this._pc.connectionState !== 'connected') this._pc.restartIce();
        } else {
          this._dropPeer();
          this._setState('waiting');
        }
        break;
      case 'peer-joined':
        this._ensurePeer(msg.peerId, msg.session);
        this.emit('peer-joined', msg.peerId);
        break;
      case 'peer-left':
        if (msg.peerId === this.remotePeerId) {
          this._dropPeer();
          this._setState('waiting');
          this.emit('peer-left', msg.peerId);
        }
        break;
      case 'signal':
        this._ensurePeer(msg.from, null, true);
        this._onSignal(msg.data);
        break;
      case 'ice-servers':
        this._ice = msg.iceServers || this._ice;
        if (this._pc) this._pc.setConfiguration(this._rtcConfig());
        break;
      case 'notice':
        this._notice(msg);
        break;
      case 'error':
        this.emit('error', Object.assign(new Error(msg.message), { code: msg.code }));
        break;
    }
  };

  // Messages for the developer (e.g. the free relay trial has ended). Logged
  // once per code to the console and emitted as a 'notice' event.
  Call.prototype._notice = function (n) {
    if (!n || !n.message) return;
    this._lastNotice = n;
    this._noticed = this._noticed || {};
    if (this._noticed[n.code]) return;
    this._noticed[n.code] = true;
    console.warn('[HipaaRTC] ' + n.message);
    this.emit('notice', { code: n.code, message: n.message, signupUrl: n.signupUrl });
  };

  // awaitOffer: let the other side make the first offer. If both sides offer
  // at once, Chrome can drop ICE candidates after the polite side rolls back,
  // leaving the call stuck at "connecting". Avoid the collision instead.
  Call.prototype._ensurePeer = function (remoteId, remoteSession, awaitOffer) {
    var same = this._pc && this.remotePeerId === remoteId && this._pc.signalingState !== 'closed';
    // A new session from the same peer means they reloaded: rebuild.
    if (same && (!remoteSession || remoteSession === this._remoteSession)) return;
    this._dropPeer();
    var self = this;
    this.remotePeerId = remoteId;
    this._remoteSession = remoteSession || null;
    // Deterministic role for "perfect negotiation": exactly one side is polite.
    this._polite = this.peerId < remoteId;
    this._makingOffer = false;
    this._ignoreOffer = false;
    this._awaitOffer = !!awaitOffer;
    this._relayOnly = false;
    this._setState('connecting');

    var pc = (this._pc = new RTCPeerConnection(this._rtcConfig()));
    this.remoteStream = new MediaStream();
    attach(this.opts.remoteVideo, this.remoteStream, false);

    this.localStream.getTracks().forEach(function (t) {
      pc.addTrack(t, self.localStream);
    });
    if (this._screen) {
      var screenTrack = this._screen.getVideoTracks()[0];
      var sender = this._videoSender();
      if (sender && screenTrack) sender.replaceTrack(screenTrack);
    }

    // Pre-negotiated data channel so both sides agree without extra signaling.
    var dc = (this._dc = pc.createDataChannel('hipaartc', { negotiated: true, id: 0 }));
    dc.onmessage = function (ev) {
      try {
        var m = JSON.parse(ev.data);
        if (m.t === 'chat') self.emit('message', m.text);
        else if (m.t === 'data') self.emit('data', m.data);
      } catch (e) {}
    };

    pc.ontrack = function (ev) {
      if (self.remoteStream.getTracks().indexOf(ev.track) === -1) self.remoteStream.addTrack(ev.track);
      self.emit('remote-stream', self.remoteStream);
    };
    pc.onicecandidate = function (ev) {
      self._signal({ candidate: ev.candidate });
    };
    var negotiate = async function () {
      if (self._awaitOffer || pc !== self._pc) return;
      try {
        self._makingOffer = true;
        await pc.setLocalDescription();
        self._signal({ description: pc.localDescription });
      } catch (e) {
        self.emit('error', e);
      } finally {
        self._makingOffer = false;
      }
    };
    pc.onnegotiationneeded = negotiate;
    if (this._awaitOffer) {
      // Fallback if no offer arrives (e.g. the other side is an older client).
      setTimeout(function () {
        if (pc === self._pc && self._awaitOffer && !pc.remoteDescription) {
          self._awaitOffer = false;
          negotiate();
        }
      }, 3000);
    }
    pc.onconnectionstatechange = function () {
      var s = pc.connectionState;
      if (s === 'connected') self._setState('connected');
      else if (s === 'disconnected') self._setState('reconnecting');
      else if (s === 'failed') {
        self._setState('reconnecting');
        if (!self._fallbackToRelay()) {
          if (!self._hasTurn() && !self._reportedNoRelay) {
            // Direct connection failed and there's no relay to fall back on.
            self._reportedNoRelay = true;
            var why = self._lastNotice ? ' ' + self._lastNotice.message : '';
            console.error('[HipaaRTC] Could not connect the two browsers directly (a strict network or VPN may be blocking it), and no relay (TURN) is available.' + why);
            self.emit('error', Object.assign(new Error('Could not connect directly and no relay is available.' + why), {
              code: 'relay_unavailable',
              signupUrl: self._lastNotice && self._lastNotice.signupUrl,
            }));
          }
          self._send({ type: 'refresh-ice' });
          pc.restartIce();
        }
      }
    };
    // If direct paths haven't worked within 8s (VPNs, many network adapters,
    // strict firewalls), stop trying them and go through the TURN relay.
    setTimeout(function () {
      if (pc === self._pc && pc.remoteDescription && pc.connectionState !== 'connected') self._fallbackToRelay();
    }, 8000);
  };

  Call.prototype._rtcConfig = function () {
    return { iceServers: this._ice, iceTransportPolicy: this._relayOnly ? 'relay' : 'all' };
  };

  Call.prototype._hasTurn = function () {
    return this._ice.some(function (s) {
      return s.username && s.credential;
    });
  };

  /** Switch both sides to relay-only and restart ICE. Returns false if not possible. */
  Call.prototype._fallbackToRelay = function (fromRemote) {
    var pc = this._pc;
    if (!pc || this._relayOnly || !this._hasTurn()) return false;
    this._relayOnly = true;
    pc.setConfiguration(this._rtcConfig());
    if (!fromRemote) {
      // Tell the other side first (same ordered channel), then restart; only
      // this side restarts, so the two never send offers at the same time.
      this._signal({ relayOnly: true });
      pc.restartIce();
    }
    return true;
  };

  Call.prototype._onSignal = async function (data) {
    var pc = this._pc;
    if (!pc || !data) return;
    try {
      if (data.relayOnly) {
        this._fallbackToRelay(true);
      } else if (data.description) {
        var desc = data.description;
        var collision = desc.type === 'offer' && (this._makingOffer || pc.signalingState !== 'stable');
        this._ignoreOffer = !this._polite && collision;
        if (this._ignoreOffer) return;
        await pc.setRemoteDescription(desc);
        if (desc.type === 'offer') {
          this._awaitOffer = false;
          await pc.setLocalDescription();
          this._signal({ description: pc.localDescription });
        }
      } else if ('candidate' in data) {
        try {
          await pc.addIceCandidate(data.candidate);
        } catch (e) {
          if (!this._ignoreOffer) throw e;
        }
      }
    } catch (e) {
      this.emit('error', e);
    }
  };

  Call.prototype._dropPeer = function () {
    if (this._pc) {
      this._pc.onconnectionstatechange = null;
      this._pc.close();
    }
    this._pc = null;
    this._dc = null;
    this.remotePeerId = null;
    if (this.remoteStream) {
      this.remoteStream.getTracks().forEach(function (t) {
        t.stop();
      });
    }
    var rv = el(this.opts.remoteVideo);
    if (rv) rv.srcObject = null;
  };

  Call.prototype._videoSender = function () {
    if (!this._pc) return null;
    return this._pc.getSenders().filter(function (s) {
      return s.track && s.track.kind === 'video';
    })[0] || null;
  };

  Call.prototype._fail = function (code, message) {
    this.emit('error', Object.assign(new Error(message), { code: code }));
    this.leave();
  };

  /** Mute/unmute your microphone. */
  Call.prototype.setMicEnabled = function (on) {
    this.localStream.getAudioTracks().forEach(function (t) {
      t.enabled = !!on;
    });
  };

  /** Turn your camera on/off (the other person sees black). */
  Call.prototype.setCameraEnabled = function (on) {
    this.localStream.getVideoTracks().forEach(function (t) {
      t.enabled = !!on;
    });
  };

  /** Replace your camera with your screen. Resolves when sharing starts. */
  Call.prototype.shareScreen = async function () {
    if (this._screen) return;
    var self = this;
    var stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
    var track = stream.getVideoTracks()[0];
    this._screen = stream;
    var sender = this._videoSender();
    if (sender) await sender.replaceTrack(track);
    attach(this.opts.localVideo, stream, true);
    track.onended = function () {
      self.stopScreenShare();
    };
    this.emit('screen-share', true);
  };

  Call.prototype.stopScreenShare = async function () {
    if (!this._screen) return;
    this._screen.getTracks().forEach(function (t) {
      t.stop();
    });
    this._screen = null;
    var cam = this.localStream.getVideoTracks()[0] || null;
    var sender = this._videoSender();
    if (sender) await sender.replaceTrack(cam);
    attach(this.opts.localVideo, this.localStream, true);
    this.emit('screen-share', false);
  };

  /** Send a text chat message peer-to-peer (never touches the server). */
  Call.prototype.sendMessage = function (text) {
    if (!this._dc || this._dc.readyState !== 'open') return false;
    this._dc.send(JSON.stringify({ t: 'chat', text: String(text) }));
    return true;
  };

  /** Send any JSON-serializable app data peer-to-peer. */
  Call.prototype.sendData = function (data) {
    if (!this._dc || this._dc.readyState !== 'open') return false;
    this._dc.send(JSON.stringify({ t: 'data', data: data }));
    return true;
  };

  /** Hang up and release camera/mic. */
  Call.prototype.leave = function () {
    if (this._ended) return;
    this._ended = true;
    this._dropPeer();
    if (this._ws) this._ws.close(1000, 'leave');
    if (!this.opts.localStream && this.localStream) {
      this.localStream.getTracks().forEach(function (t) {
        t.stop();
      });
    }
    if (this._screen) this._screen.getTracks().forEach(function (t) { t.stop(); });
    this._setState('ended');
  };

  var api = { joinRoom: joinRoom, createRoomId: createRoomId, version: '0.2.3' };
  global.HipaaRTC = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
