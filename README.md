# JusTalk — free live translated voice calls

Two people, two languages, one call. One person creates a call and shares
the link; the other opens it, picks their language, and joins. Each of you
hears the other in your own language — Hindi, Telugu, Gujarati, or English — translated
live, both ways. Free. No account, no recording, no stored calls.

## How it works

- **Landing in 3 simple steps:** the home screen is three big tappable
  cards, each with its own photo (tap to expand, gentle fade-slide on
  entry): 1. Pick your language & create the call · 2. Share the link /
  code · 3. Talk — each hears the other in their own language. Above
  them, a looping silent demo animates a Hindi ↔ Telugu exchange with
  translated speech bubbles (pure CSS, no video). Photos are local,
  mobile-sized JPEGs in `public/steps/` (Unsplash, free license).
- **Calling:** WebRTC peer-to-peer audio via PeerJS signaling
  (free public cloud 0.peerjs.com by default, no keys) + Google public
  STUN. No TURN in v1 — a small share of strict corporate networks may
  fail to connect; the app says so honestly. Signaling is overridable
  at runtime (`PEER_HOST` / `PEER_PORT` / `PEER_PATH` / `PEER_SECURE`
  server env vars, read by `GET /api/peer-config`) — point it at a
  self-hosted PeerServer (`npx peer --port 9000`) to run it yourself.
- **Translation, both ends, receiver-side:** each client feeds the incoming
  remote audio into a Gemini Live session (`gemini-3.8-live`) that translates
  it into the listener's own language and plays it locally. Your own mic is
  never sent to the translation session. Engine: `lib/call-live.ts` — a
  focused fork of the proven IndiaInvest Genie Live engine, including the
  mic-gate/echo fix (input frames are dropped while the translation is
  speaking) and the ~9-minute proactive resumption (server session cap).
- **Rooms:** a 6-character code; the host's PeerJS id is derived from it
  (`bc-<code>`). The language pair is exchanged over the MEDIA path,
  not the data channel: the joiner's language rides in the main call's
  metadata, and the host places a short return call whose metadata
  carries its own language (the joiner reads it and closes that call
  at once — no audio flows on it).
- **Hangup propagation:** `MediaConnection.close()` is local-only and the
  PeerServer does not broadcast LEAVE, so a hangup reaches the far side
  two ways: the inbound media track ending (`track.onended`), and an
  ICE-disconnected grace timer (5 s after the media ICE state goes
  `disconnected` / `failed` / `closed` on an established call — consent
  expiry takes ~15 s to surface). The PeerJS data channel also runs
  alongside (hello + hangup signal) but nothing depends on it — data
  channels are the flakiest part of WebRTC.
- **Keys:** the browser never sees `GEMINI_API_KEY`. The server mints a
  short-lived ephemeral token at `POST /api/live-token`
  (`bidiGenerateContentSetup` + fieldMask — never `liveConnectConstraints`).
- **Installable:** PWA manifest + service worker + icons. iPhone: Share →
  Add to Home Screen. Android: browser menu → Install app.

## Free tier

Calls run on Gemini's free tier. Fair use applies; if the free tier is busy,
translation pauses with a retry button and the call continues. No pricing,
no paywall, no billing anywhere.

## Run it

```bash
npm install
npm run dev        # http://localhost:3000
npm run build && npm start
```

Set `GEMINI_API_KEY` in the environment (Vercel: Production + Preview +
Development, Secret) for translation. Without it the app still loads and
calls still connect, but translation shows "not set up".

## Test

Playwright suite (plain node, house pattern): `node ~/workspace/.pwtest/bc-verify.js`
against a local production build. Uses the fake media device, a local
PeerServer (this VM's proxy blocks wss://0.peerjs.com), and a stubbed
Live transport; the token route is pointed at a local stub via
`GEMINI_AUTH_TOKENS_URL` with a dummy key. The suite asserts the real
signaling frames (OFFER/ANSWER on the wire), the two-way language
handshake over media metadata, translation sessions + captions on both
sides, mute, timer, and hangup propagation. Real two-phone audio
translation can only be confirmed on real phones. Note: raw
RTCPeerConnection data channels do not open in this VM (media flows,
SCTP never associates) — the app no longer depends on the data channel
for anything, by design.

## Known v1 limits (honest)

- No TURN server: some strict networks cannot connect peer-to-peer.
- Consecutive, not simultaneous, interpretation: while the translation is
  playing, incoming speech is dropped (echo guard). Speak in short
  sentences and pause.
- Earphones recommended: speakerphone can echo the translation back into
  the mic and get translated back.
- Gemini Live free-tier sessions cap at ~15 minutes of audio; the engine
  resumes seamlessly at ~9 minutes.
