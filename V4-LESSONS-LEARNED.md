# JusTalk V4 — Lessons learned from V1 / V2 / V3

Written Dec 7–8, 2026, from workspace evidence only (QUALITY-BAR.md,
README.md, lib/*.ts, git history, health-watch state, and the Dec 7
memory record of the V1/V2/V3 side analysis and uptime investigation).
Nothing here is asserted from memory of a conversation — every claim
names its source. Where the evidence stops, it says so.

## 0. The bar

Samsung Live Translate / iPhone Live Translation level means, in
operational terms the earlier variants were measured against:

- The call holds. No drops, no silent hangs, no parking on a dead leg.
- Transcription is near real-time, keeps conversational context, keeps
  the sense/meaning of what was said, and keeps the natural accent of
  the language (Hindi, Telugu, Gujarati, English, including code-mixed
  speech and fragments).
- Translation is clear, meaning-based (never word-for-word), at the best
  rate — and the other side is told to WAIT until the translation is
  complete (the app already has this: "Translating — please wait…"
  outranks engine state, QUALITY-BAR item 16).
- Measured, not claimed: the standing regression bar is translation
  latency p50 < 3 s, p95 < 6 s per turn (README), 0 missed turns in a
  clean call, 0 translation lags.

## 1. The three architectures (what each variant actually is)

### V1 — Gemini-only direct (`justalk-v1-gemini-only`, deploy `ca5244b`)

- Transport: PeerJS public cloud (0.peerjs.com) signalling + Google
  public STUN + OpenRelay no-signup TURN + Cloudflare TURN when
  configured. No TURN in the original v1; TURN was added later.
- Engine: one Gemini Live session (`gemini-3.8-live`, native audio
  in/out) per listener, receiver-side. No fallback of any kind.
  `lib/call-live.ts`: proactive resumption reconnect at ~9 min (the
  server caps audio sessions at ~15 min), one automatic reconnect on
  an unexpected drop, stall watchdog, 1008 "already connected" resume
  handling (retry the handle, don't drop it).
- Text only runs the AUDIO session and suppresses the voice-over
  (Live refuses TEXT setups, code 1007).

### V2 — multi-model chain (`justalk-v2-multimodel`, build `14d1e28`)

- Same transport as V1.
- Spoken modes: Live owns voice, Groq owns text (both run alongside;
  handover if either fails). Text only: Groq TEXT pipeline first
  (Whisper-large-v3-turbo chunked transcribe → gpt-oss-120b translate),
  never Live-as-text (Live text finalises at p50 13 s, p95 32 s —
  QUALITY-BAR item 11).
- Chain (`lib/translate-chain.ts`): Groq gpt-oss-120b → OpenRouter
  ERNIE 5.5 Flash (free, 1,000/day, max_tokens 1000) → Gemini
  3.5 Flash-Lite (free tier, ~5 RPM / 20 RPD — sits LAST, fires only
  when both earlier legs fail). 4 s per-leg timeout; a leg that
  hasn't answered is abandoned, never stalls the turn.
- Transcribe (`lib/call-groq.ts`): MediaRecorder chunks, 500 ms
  silence, 1 s min / 15 s max turn; Groq Whisper fails → same audio
  via Gemini 3.5 Flash-Lite; both failing counts as ONE consecutive
  failure. 3 consecutive failures = dead chain. 8 s transcribe
  timeout; 750 ms backoff to Gemini; 60 s cooldown after a Gemini 429.
- Lag watchdog: a heard-final turn with no translation after 6 s is
  rescued through Groq while Live is still up (first-wins claim, so
  no double translation).
- Safety nets proven in the bar: lagged turns pair with their own
  original (FIFO, item 10); no repeats (item 13); raw audio fails
  open when translation dies (item 45); a dead chain says so in plain
  words with a Retry (item 22); the pill names the live engine
  (item 28); the "please wait" pill (item 16).

### V3 — paid OpenRouter (`justalk-v3-openrouter`, commit `f796e23`)

- Same transport as V1/V2.
- Transcribe/translate via OpenRouter (`google/gemini-3.5-flash`
  through OpenRouter) on the $10 credit (balance $9.80 Dec 6, $0.203
  spent). Gemini Live is NOT available through OpenRouter, so the
  voice/call engine is still direct free Gemini Live — V3's "paid"
  leg covers only the text pipeline.
- Stall + misalignment fix (Dec 6, `f796e23`): translate 10 s timeout
  with retry inside the 3-failure budget; translations pair to their
  own heard line; failed turns can't steal the next translation or
  hold the "please wait" pill.
- Known open nits: home/join copy still references Gemini 3.5 Flash
  Lite / free-tier wording; browser title still "JusTalk — Free
  translated calls"; "Move call to Safari" shows on non-iOS desktop
  Chrome.

## 2. What worked (proven — keep these)

| # | Proven good | Evidence |
|---|-------------|----------|
| 1 | V1 Live holds a long call | Only 30+ min hold on record (user's Dec 6 observation); clean A/B phone test Dec 6, Text-only te→gu, 1:57, 10 turns, 0 missed |
| 2 | The fallback chain actually rescues turns | Dec 6 evening V2 test: both transcribe legs 502'd at 6:38 p.m., chain died, recovered: 23 translated / 17 heard / 0 missed, session held 3:38 with no reconnects |
| 3 | Groq text leg is fast when up | ~0.5–1 s/turn proven bar; near-real-time build `14d1e28` translate-leg median ~1.3 s (was ~7 s); 12/12 live probes translated whole mixed Telugu+English sentences |
| 4 | ERNIE (OpenRouter free) is a real second leg | Phase-2 verified 6/6 clean meaning-based turns live, 1.2–3.3 s/turn, max_tokens 1000 |
| 5 | Gemini Flash-Lite rescues transcribe | Built Dec 6 after Groq 502s; ~1 s answers on free tier (vs 3.8 Flash: 50.7 s / 55.0 s for a 1 s tone — a known free-tier property of the Flash series, which reasons before answering and queues behind paid traffic) |
| 6 | The safety-net pattern | Lag watchdog (6 s rescue), first-wins dedupe, FIFO turn pairing, fail-open raw audio, plain-words dead-chain card, "please wait" pill — each proven by a named Dec 3–6 incident in QUALITY-BAR |
| 7 | Dedup fix (Dec 6, all three variants) | Same text from same person within 10 s dropped (line + voice); real repeats after the window still come through |
| 8 | Session survival | Reload restore, minimise/WhatsApp round-trip hold-the-seat + auto-rejoin, host-drop resilience, "Move call to Safari" path — all pinned by the suite (QUALITY-BAR session items 1–2) |
| 9 | OpenRouter leg has the cleanest outage record | Zero proven outages Dec 5–7; up Dec 6 ~2:05 p.m. while Gemini REST returned 502s |
| 10 | Per-leg timeouts bound the worst case | 4 s translate / 8 s transcribe; a slow leg can never stall a turn past its timeout |

## 3. What didn't work (failure modes, with evidence)

| # | Failure | Evidence | Root cause (known / unknown) |
|---|---------|----------|------------------------------|
| F1 | Gemini REST transcribe: recurring 502 `upstream_error`s, hours-long outages | Dec 6: 3 clusters of Whisper 502s? No — Gemini: down 00:15, 06:15, 12:00–~16:00 (~4 h), 18:15 Dec 7; recovered 19:30 (config check only). Worst observed leg. | KNOWN pattern, UNKNOWN cause: Google-side upstream errors on the free tier. Not code: the route 502s before/without invoking the function (Vercel logs show no invocations in outage windows) |
| F2 | Groq flaps | Dec 6 ~00:23: Whisper HTTP 502 x9 in three clusters; Dec 6 evening: both transcribe legs 502'd 6:38 p.m. | Minutes-scale upstream flaps; recovered by chain (see §2.2) |
| F3 | V1 Talk-only dropping (Dec 7) | User report Dec 7 ~5:15 p.m.: "Gemini Live dropping off in V1 Talk-only". Code identical to the Dec 2 working version apart from the badge. | UNKNOWN: not established as a code regression; could be Live / network / iOS Safari. V1 has no fallback, so any Live drop is a dead call |
| F4 | V2 "engine not picking up" (Dec 7) | User verdict: "V2 is bad because the multi-model engine is not picking up / not working". Near-real-time build `14d1e28` never phone-proven. | UNKNOWN, but DISTINCT from the mid-call chain death the retry fixes: looks like a start-up/engagement failure, not a mid-call death |
| F5 | V3 "not transcribing at all" (Dec 7) | User report Dec 7; undiagnosed. Dec 6 evening V3 test ran stale build `4345a03` (pre-fix); Dec 6 A/B predated the stall/misalignment fix. No fair current-build phone test exists. | STRONG HYPOTHESIS (code evidence, Dec 8): V3's transcribe path (`lib/openrouter-client.ts` on branch `justalk-v3-openrouter`) sends turn audio to `google/gemini-3.5-flash` via OpenRouter chat-completions `input_audio` — and its own header says "Live verification of the audio path with real turn audio is still owed: the key lives only in Vercel env (write-only), so no live OpenRouter call could be made from this VM." The path was proven only by stubbed-fetch unit tests, never with real recorded audio. A 400/empty on real iOS mp4 or Chrome webm/opus audio would present exactly as "not transcribing at all". V4 trial rule: every audio leg must be proven with REAL recorded audio (both webm/opus and iOS mp4), never stubs alone |
| F5b | V3 has no server TTS | `lib/call-openrouter.ts` header: V3 voice-over is the phone's own speechSynthesis in every language; Groq Orpheus is gone | By design in V3; V4 must decide TTS deliberately (server TTS vs device voices) and measure it, not inherit it silently |
| F6 | V3 join failure | Dec 7 ~3:55 p.m.: both sides unable to join, waiting-room state, dropping; both phones confirmed on V3. Join code identical across V1/V2/V3; deployment healthy. | MOST LIKELY the shared free PeerJS cloud (transient registration failure / stale registration). NOT proven — one incident, no PeerJS-side evidence |
| F7 | V3 latency | A/B Dec 6: p50 ~7.6–7.8 s, last turn 24.3 s; flapping; one ~93 s silent hang | Chain + Live both slow/flaky under the same call; paid leg did not fix the voice path (Live still direct) |
| F8 | V2 latency spikes | Near-real-time build: median 1.3 s but 3/12 probes spiked 7–15 s; Dec 6 evening p50 6.8 s, last turn 7.8 s | Transient upstream variance (same-input re-probe 01:10 a.m.: 0.74–0.96 s) — the timeout bounds it, doesn't cure it |
| F9 | Mis-pairing (V3, Dec 6) | Same Telugu sentence twice with two different Hindi translations; one Hindi line belonging to the next Telugu sentence; latest turn untranslated | Pairing defect; fixed in `f796e23` (pair to own heard line) but the fix itself never had a fair phone test |
| F10 | Health watch is blind where it matters | Probes the main app only; never the variants, PeerJS, or OpenRouter. Gemini "recoveries" at 01:45, 03:59, 08:00, 15:59, 19:30 were all config-endpoint checks, NOT upstream probes — two were later formally withdrawn as wrong | Coverage gap: leg state was overstated; V3 uptime is the least measured of all |
| F11 | Session cap forces a reconnect mid-call | Live sessions cap at ~15 min audio; proactive resumption at ~9 min | Managed by design (resumption + 1008 handling), but it is a second failure surface: a 1008 "already connected" collision once dropped the handle (fixed Dec 5: retry the handle) |
| F12 | On-device translation is dead in this form factor | NLLB-200-distilled-600M uint8 (~895 MB) cannot load in any iOS browser tab — Safari kills the page; in-app webview reverts mid-download (Dec 4). Smaller Helsinki OPUS-MT (~300 MB) would fail the quality gate by construction | Platform limit, not a code bug. Any on-device V4 path needs a native app, not a web tab |

## 4. Uptime record (health watch + incident log, Dec 6–7)

| Leg | Downtime observed | Character |
|-----|-------------------|-----------|
| Gemini REST transcribe | Dec 6 (3 clusters), Dec 7 00:15, 06:15, 12:00–~16:00 (~4 h), 18:15 | Hours-long, recurring 502 `upstream_error` — worst leg |
| Groq transcribe | Dec 6 ~00:23 (9x 502 in 3 clusters), Dec 6 18:38 (with Gemini) | Minutes-scale flaps |
| Groq translate | No downtime observed Dec 6–7 | Clean in the observed window |
| OpenRouter (ERNIE / gemini-3.5-flash) | Zero proven outages; one ~93 s silent hang | Cleanest record, least measured |
| Gemini Live | Dec 7 Talk-only dropping (user report, undiagnosed) | Unknown |
| PeerJS cloud | Dec 7 ~15:55 join failure (most likely) | Single-point-of-failure for all three variants |
| Homepage (main app) | Up throughout | — |

Caveat: the health watch probes the main app only, at 15-min cadence
with upstream probes 6-hourly for Gemini. "Recovered" lines based on
the config endpoint (`{"configured":true}`) do NOT prove the upstream
is back. Any V4 uptime claim needs per-leg upstream probes at
comparable cadence, plus variant and PeerJS coverage.

## 5. What V4 must do differently (derived, not assumed)

1. **No single provider on the critical path.** Every leg that can
   die has died: Gemini REST (hours), Groq (minutes), Live
   (undiagnosed drops), PeerJS (join). V4 needs at least two
   genuinely independent providers for BOTH transcribe and translate,
   with the switch driven by measured failure — and the switch must
   be proven by force-failing each leg, not by code review.
2. **The transport is a single point of failure for all three
   variants.** The PeerJS public cloud underlies every join. V4 must
   either self-host signalling on a host that does not sleep, or move
   to a managed free tier with a real uptime record — and must prove
   join success rate and hold time, not just "it connected once".
3. **TURN is not optional.** PeerJS's own TURN is dead; OpenRelay
   no-signup is the current relay; Cloudflare TURN needs keys the
   project may not have configured. Strict networks fail without a
   relay. V4 must measure ICE failure rate and relay rate, and keep
   a working TURN.
4. **Latency is a distribution, not a number.** Medians of 1.3 s
   coexist with 7–15 s spikes on the same leg, same day. V4 must
   report p50/p95 per leg and per turn, and the "please wait" state
   must cover the spikes honestly.
5. **A dead leg must say so, and the call must survive it.**
   The Dec 3–6 safety nets (watchdog rescue, fail-open raw audio,
   plain-words dead-chain card, first-wins dedupe, FIFO pairing)
   are the durable pattern — V4 keeps them, and adds the retry-on-
   pause behaviour the user approved Dec 6 (honest "retrying"
   state instead of parking on mic-only). The V2 retry-on-pause
   fix itself is still unbuilt (blocked by a security flag on git
   checkout — nothing changed or deployed).
6. **Don't trust a green deployment or a config check.**
   READY ≠ phone proof; `{"configured":true}` ≠ upstream up.
   V4's proof battery is: long hold, real two-phone exchange,
   every leg force-failed, fragments, mixed language, latency per
   turn — plus an uptime watch that probes V4's actual legs
   upstream, at the same cadence as the old watch.
7. **Keep what earned its place, drop what didn't.**
   Keep: 3-step UI, "You pick yours, link asks them" language
   picker, pause-gated/ducked translation voice, dedup (10 s),
   turn store + FIFO pairing, the translate chain's per-leg
   timeouts and rate-limit handling. Re-examine: Live-as-primary
   (its drops are unexplained and unrecoverable in V1), the
   chunked-Whisper turn model (15 s cap, few-seconds cost per
   turn), and any leg whose free tier is 20 requests/day
   (Gemini Flash-Lite as a LAST leg only, never as a primary).
8. **Free means free, with one bounded exception.**
   The $10 OpenRouter credit (~$9.80 left) is authorised for V4
   trials and use within that credit — no new purchases. If the
   strongest engine genuinely needs paid spend, that is a
   decision point for the user with exact costs, not a purchase.
