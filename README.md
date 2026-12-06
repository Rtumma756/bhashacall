# JusTalk — free live translated voice calls

> **V3 variant (Dec 6, 2026 — this checkout only, `justalk-v3-openrouter`):**
> transcribe + translate run on ONE paid leg — OpenRouter
> `google/gemini-3.5-flash-lite` (~$0.30/M tokens, his credit).
> Live calling is unchanged (direct Gemini Live). No Groq, no
> ERNIE, no direct-Gemini REST, no MyMemory, no server TTS.
> Deployed as `bhashacall-openrouter` (separate Vercel project);
> the main app is untouched.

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

## Translation quality guardrails (Dec 2, 2026 — user quality bar)

Every caller — host and guests alike — must get: (1) clear, non-choppy
translation, (2) the meaning and essence preserved, not word-for-word,
(3) flow as close to real-time as possible. Pinned settings (do not
change without re-measuring turn latency — see below):

- **Response modality is ALWAYS AUDIO** (`RESPONSE_MODALITY` in
  `lib/call-live.ts`): gemini-3.8-live refuses TEXT setups (code 1007).
  Text only runs the AUDIO session and suppresses the voice-over.
- **Turn silence `TURN_SILENCE_MS = 500`** (`lib/call-live.ts`): the
  server-VAD trailing silence before a turn is committed. Was 800 ms
  (Dec 1 missed-speech fix); 500 ms still waits out a mid-sentence
  breather while cutting 300 ms off every turn's finalisation.
  `END_SENSITIVITY_LOW` is the real breather protection.
- **System instruction** (`buildInstruction` in `app/page.tsx`):
  "Translate the meaning, not just the words" — natural target-language
  phrasing, sense/intent/tone preserved; never invent, never drop.

How to know quality is degrading (all from the silent diagnostics,
`lib/call-diag.ts` → `POST /api/diag` → Vercel runtime log `[diag]`,
plus on-device localStorage `bhashacall-diag-logs`, last 50 calls):

- **`translationLatenciesMs`** (heard-final → translated-final per
  turn): healthy p50 < 3 s, p95 < 6 s in a clean call. A climbing p50
  is the earliest regression signal — it catches a slow pipeline
  before users report "translation is slow".
- **`translationLags`** (a heard turn arriving while an earlier one
  is still untranslated): 0 in a clean call; > 0 means the model is
  falling behind the conversation.
- **`stall-detected` / `live-close` / `live-retry` events**: any in a
  call means a session died or half-hung and reconnected — check the
  close code (1011 server internal vs 1006 network vs 1000 clean).
- **`turnsMissed`** (heard but never translated by call end): 0 in a
  clean call.
- **`speakingLatenciesMs`** (sender `at` → arrival): if this is high
  for one caller's leg while translation latencies are normal, the
  slowness is the media path (TURN relay / network), not translation.

Regression rule: any change to the Live setup config, the system
instruction, or turn handling must re-run the Playwright suite AND a
real two-phone call, and the call's `translationLatenciesMs` p50 must
stay under 3 s on every caller's side.

## Known v1 limits (honest)

- No TURN server: some strict networks cannot connect peer-to-peer.
- Consecutive, not simultaneous, interpretation: while the translation is
  playing, incoming speech is dropped (echo guard). Speak in short
  sentences and pause.
- Earphones recommended: speakerphone can echo the translation back into
  the mic and get translated back.
- Gemini Live free-tier sessions cap at ~15 minutes of audio; the engine
  resumes seamlessly at ~9 minutes.
