# JusTalk — Gemini 4 Live Translate primary (Dec 12, 2026)

Builder round on `justalk-v5` (HEAD before: `02a5bf6`). Production
`https://bhashacall-one.vercel.app` UNTOUCHED (latest production
deployment still `main` `c43e0b7`, `dpl_93KDgmVGwgvUEWo46REGBXvvjchU`;
verified GET 200 with no new copy). No merge to production/mainline.
Always-free: existing `GEMINI_API_KEY` free tier only, no paid
enablement, no spend.

## Preview

- **https://bhashacall-qko44wdms-rtumma756.vercel.app**
  (deployment `dpl_B2PdUCPQZzzvxeNbkFJ1yCtthum5`, READY, target null
  = Preview, branch `justalk-v5`, commit `08d3442`).
- Verified: Preview GET 200 with the free-tier disclosure copy;
  `GET /api/gemini4-live-token` → `{"configured":true,"model":"gemini-4-live-translate"}`
  (env attached, no key material). Production GET 200, disclosure
  absent (0 matches).

## What was built

`gemini-4-live-translate` via the Gemini Live API WebSocket is now
the PRIMARY speech-to-speech engine in every translation mode
(Read / Hear / Take turns), 1:1 and conference. The previous
speculative pipeline (V4: Transcribe Live + translate chain + TTS,
then Groq, then Web Speech) is the seamless fallback.

- **`lib/gemini4-live-translate.ts`** (new, pure): model/config
  builder (`translationConfig {targetLanguageCode, echoTargetLanguage:false}`,
  AUDIO, input/output transcriptions = subtitles both sides,
  session resumption, VAD 350 ms), engine selection, fallback
  decision, error classification, server-message parser,
  latency/quota instrumentation, disclosure + labels.
- **`app/api/gemini4-live-token/route.ts`** (new): server-side
  ephemeral-token minting, same discipline as live-token /
  v4-live-token — key only in server env, never returned/logged;
  single-use, 30 min expiry / 1 min to start; `fieldMask` locks
  model + modality (proven `bidiGenerateContentSetup` wire shape);
  origin check + 60 mints/IP/hour (conference resumptions);
  429 → `rate_limited`, other upstream → 502 + `upstreamStatus`
  only. GET = configured check.
- **`lib/call-live.ts`** (extended, not forked): the proven
  session mechanics are reused — 16 kHz capture, playback
  scheduling at volume 1 (loudness-matched), input gate with held
  (never dropped) frames during playback, voice queue caps +
  pause/absolute waits, barge-in (`interrupted` + loud-speech
  interrupt, uninterruptible in Hear/Take-turns), GoAway +
  resumption handle + proactive ~9 min reconnect, stall watchdog.
  New: translate-model config, **streaming playback** (each audio
  chunk plays as it arrives instead of waiting for turnComplete —
  first-audio latency is the model's), `g4-epoch-seq` turn ids
  (by-id pairing + fan-out dedup), usage/GoAway/first-audio hooks,
  `model-unavailable` failure kind (tier refusal fails fast, no
  retry burn).
- **`app/page.tsx`**: primary dispatch (`startPrimaryFor`) —
  Gemini 4 first; same-language 1:1 keeps the speculative
  heard-only path; `?engine=v4|v5|speculative` pins the old
  pipeline (A/B + V5 spec). Conference: existing designated-
  translator election = **one Live Translate session per
  (speaker, target language)**, same-language listeners hear the
  original (ducked under any TTS), fan-out turn-sync from the
  Gemini 4 callbacks exactly like V4. Failure (quota/429/session/
  tier) → open heard turns rescued, speculative fallback starts
  immediately, label switches to "Backup engine … — Gemini 4
  unavailable", bounded Gemini 4 retry (15/30/60 s, max 3;
  never for no-key/model-unavailable) pre-empts the fallback.
  Engine label visible in-call; **disclosure visible on home
  (always), invite, step 3, and call info**: beta + free-tier
  content may be used by Google to improve its products.
  Diagnostics strip: sessions started/failed, rate-limited,
  GoAway/resumed counts, server-reported tokens + observed
  tokens/min (only when reported — never estimated), per-pair
  stage p50/p95 with honest labels ("speech→first translated
  audio (this phone)" etc.). No <600 ms / under-2 s claim anywhere.
- Transcript semantics unchanged: rolling bubbles per speaker,
  finals immutable, delivered-finals dedup, hold/rescue watchdog
  still rescues stalled heard-finals through the translate chain.
- Language change / mode switch / join-leave-rejoin / mute / host
  controls ride the existing restart + routing machinery (a mode
  switch restarts the Live session, as the legacy Live engine did;
  a language change rebuilds with the new target).

## Tests (fresh runs, this round)

- `npm run test:unit` full chain: **PASS** (incl. new
  `gemini4-live-translate` 13 checks: selection, same-language
  gate, config, fallback decisions, error classification,
  mocked-transport message parsing, conference dedup counts,
  turn-id ordering, latency/quota math, disclosure/labels,
  token-route + wiring assertions; conference suite 19 checks).
- `npx tsc --noEmit`: clean. `npm run build`: PASS
  (`/api/gemini4-live-token` in route table).
- Playwright local (390 px where relevant):
  - `tests/gemini4.spec.ts` **3/3 PASS** — G4-1 mocked-WS primary
    (model + translationConfig asserted, label, full turn,
    fan-out sync turn id, usage + GoAway counters), G4-2 quota
    429 injection → V4 fallback + honest backup label, G4-3 home
    disclosure.
  - `tests/conference.spec.ts` **2/2 PASS** (4-person routing,
    fan-out, mute, language change, host mute, leave/rejoin).
  - `tests/v4.spec.ts` V4-1 PASS (Gemini 4 attempted first, V4
    fallback serves — spec updated to the new primary).
  - `tests/translation-local.spec.ts` 1b PASS (engine routing).

## Quota observed (minimal probe, no burn)

One live probe against the Preview: **1 token mint → HTTP 200**
for `gemini-4-live-translate` on the existing free-tier key (so
the model is mintable on this key/tier; no model-unavailable
error). The WebSocket itself could not be opened from this VM —
egress-proxy TLS failure (`write EPROTO … wrong version number`),
the known VM limitation, not a Google refusal. Sessions
established from VM: 0; tokens reported: none. Real session /
latency / tokens-per-minute proof is the phone test + live-browser
UAT (diag strip + hook `gemini4` snapshot). Free-tier planning
figure ~20k tokens/min; conference dedup bounds sessions to
distinct (speaker, target) pairs (≤8 in a 4-person room, ≤3 on
one phone).

## Limits / residuals (honest)

- **Not yet proven with real speech.** Mocked transport + mint
  only. If the real setup is refused (tier/config), the fallback
  engages and the label says so — but that outcome is unproven
  until UAT/phone.
- SDK warns ephemeral tokens are "v1alpha only" in Node; the app
  uses `v1beta` exactly as the proven Live/V4 sessions do. If
  setup fails on device, diag will show `model-unavailable` /
  close code — first thing to check in UAT.
- Streaming playback bypasses the pause gate for the designated
  listener (interpreter-style, by design); in conference a
  streamed turn can overlap another speaker's fan-out TTS on the
  same phone (ducking still applies to originals). Input frames
  are held during playback (echo guard) and flushed after — in
  continuous speech this serialises turns and latency can grow;
  measured p50/p95 in diag will show it.
- Text-only mode now also runs Gemini 4 first (streaming
  subtitles) instead of the Dec 3 Groq-first rule, which was
  based on the old dialogue model's 13 s text finalisation.
  If subtitle finals lag on device, pin `?engine=speculative`
  and revisit.
- Mode switches restart the session (new mint each switch).
- Fan-out listeners still voice via device TTS (only the
  designated listener hears model audio) — parity of text, not
  of voice.
- Retry pre-emption can rarely duplicate a transition turn if
  the fallback and a recovering Gemini 4 both deliver (delivered-
  finals dedup + by-id pairing bound this; same class as the
  conference takeover residual).

## Phone checklist (Preview above, real Safari)

1. Home: disclosure visible. Two phones, Hindi↔English, Hear
   translation: label reads "Gemini 4 Live Translate (beta)";
   speak short sentences both ways — translated voice starts
   while/just after speaking, bubbles both sides, original ducked.
2. Read translation + Take turns modes; mute; language change
   mid-call (incl. same language both sides → original/heard-only).
3. Conference 3–4 (mixed hi/en/te): same-language listener hears
   original; two same-target listeners — one engine, both get
   text+voice; host mute; leave/rejoin.
4. Long call 10+ min: GoAway/resumption invisible, no dropped
   turns; read diag strip (sessions, GoAway/resumed, tokens,
   per-pair p50/p95) and report numbers.
5. Airplane-mode blip / Wi-Fi↔data switch mid-call: recovery or
   honest backup-engine label, no stuck "Translating…".
6. Compare `?engine=speculative` same conversation for latency/
   quality A/B.

Gate unchanged: independent QA + live-browser UAT + phone test
before any production merge, with explicit approval.

## QA CONDITIONAL fix round (Dec 12, later)

Independent QA (`QA-REPORT-2026-12-12-GEMINI4-LIVE-TRANSLATE.md`,
CONDITIONAL) conditions H1/H2/H3 + M1/M2/M5/M7 are fixed; full
detail in `FIX-ROUND-2026-12-12-GEMINI4-QA-CONDITIONAL.md`.
Headlines: pill/diagnostics name the serving engine; streamed
voice waits for displayed translated text + the pause gate;
Read mode is speculative-first again (no Gemini 4 session/token
burn, Gemini 4 voice modes only); GoAway processes co-bundled
content before resumption; retry rechecks routing/same-language/
peer + catch-up and redispatches (no duplicate session);
latency from speech onset incl. playback lead, cumulative
per-session tokens, sane tokens/min; held input rescued into
the fallback / surfaced, never silent. Fresh Preview supersedes
the one above for the phone test (see fix-round note).
