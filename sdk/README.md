# hipaartc

Peer-to-peer, encrypted video visits for telehealth apps. **No signup, no API key.** The backend (signaling + TURN) is hosted at [hipaartc.com](https://hipaartc.com); audio, video and chat flow directly between the two browsers.

```bash
npm install hipaartc
```

```js
import { joinRoom, createRoomId } from 'hipaartc';

const roomId = location.hash.slice(1) || createRoomId(); // share this in the visit link
location.hash = roomId;

const call = await joinRoom(roomId, {
  localVideo: document.querySelector('#me'),    // <video autoplay playsinline muted>
  remoteVideo: document.querySelector('#them'), // <video autoplay playsinline>
});
call.on('state', (s) => console.log(s)); // waiting | connecting | connected | reconnecting | ended
```

## React / Next.js

```jsx
'use client';
import { useEffect, useRef, useState } from 'react';
import { joinRoom } from 'hipaartc';

export function VideoVisit({ roomId }) {
  const me = useRef(null), them = useRef(null);
  const [state, setState] = useState('joining');
  useEffect(() => {
    let call, cancelled = false;
    joinRoom(roomId, { localVideo: me.current, remoteVideo: them.current }).then((c) => {
      if (cancelled) return c.leave();
      call = c;
      c.on('state', setState);
    });
    return () => { cancelled = true; call?.leave(); };
  }, [roomId]);
  return (
    <>
      <video ref={them} autoPlay playsInline />
      <video ref={me} autoPlay playsInline muted />
      <p>{state}</p>
    </>
  );
}
```

## API

- `createRoomId()`: random 128-bit room ID. Never build room IDs from patient names or other patient info.
- `joinRoom(roomId, { localVideo, remoteVideo, media, localStream, server })` → `Promise<Call>`
- `call.on('state' | 'remote-stream' | 'peer-joined' | 'peer-left' | 'message' | 'data' | 'screen-share' | 'error', fn)`
- `call.setMicEnabled(bool)`, `call.setCameraEnabled(bool)`, `call.shareScreen()`, `call.stopScreenShare()`
- `call.sendMessage(text)`, `call.sendData(obj)`: peer-to-peer, never through the server
- `call.leave()`

Rooms hold 2 people. Full docs: https://hipaartc.com/llms-full.txt · Live demo: https://hipaartc.com/demo
