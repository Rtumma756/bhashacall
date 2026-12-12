# Just Talk STT fix — Dec 12, 2026 (phone test ~18:27 EST)

Report: "transcribing is slow and not picking the voice to text clearly STT"
on Preview https://bhashacall-aejt91tok-rtumma756.vercel.app.
Production untouched. No deploy in this round — coordinator QAs, then
deploys Preview once. Branch `justalk-hero-deploy`.

## Root causes (evidence)

Which engine the user likely hit: core pair + Hear/Take-turns =
Gemini 4 Live Translate primary (`app/page.tsx` startPrimaryFor →
startLiveFor "gemini4", session mechanics in `lib/call-live.ts`);
Read/text or Gemini-4 failure = speculative V4 pipeline
(`lib/call-v4.ts`), then Groq session (`lib/call-groq.ts`).

1. **No rolling partials on the primary engine (the "slow").**
   `lib/call-live.ts` handleMessage read only
   `inputTranscription`/`outputTranscription` (final segments).
   The server streams `interimInputTranscription` ("low latency
   transcription updated while the user is speaking" — SDK type)
   the whole time; V4 and the chunk route already read it, the
   Gemini 4 session never did. Text appeared only when the
   server VAD committed a segment (350 ms silence +
   END_SENSITIVITY_LOW + model), so a long sentence showed
   nothing until it ended.
2. **Core-script guard dropped non-core heard captions inside
   the engine.** call-live applied `textMatchesSupportedScripts`
   (hi/te/gu/en scripts only) before the page's non-core bypass
   could run — Arabic/Cyrillic/CJK/etc. heard text was silently
   discarded on Gemini 4.
3. **Capture DSP (the "not clear").** Both worklets
   (call-live, call-v4) downsampled 48/44.1 kHz → 16 kHz by
   point-sampled linear interpolation with **no anti-alias
   filter** — everything above 8 kHz (fricatives/sibilance)
   folded into the speech band. They also posted one PCM chunk
   per render quantum: ~2.7 ms slivers, ~375 base64 WebSocket
   messages/sec/session. ScriptProcessor fallbacks and
   `blobToWav16k` had the same naive resampling.
4. **Mic over-suppression.** getUserMedia asked
   `echoCancellation:true, noiseSuppression:true` (AGC
   unspecified) — browser NS eats quiet speech and onsets.
5. **Capture dropped while connecting.** Worklet/ScriptProcessor
   handlers returned early when `!this.session`, silently
   eating the first words of every (re)connect instead of using
   the existing input buffer.
6. **Backup serial waits.**
   - te/gu: EVERY turn's final waited for the OpenRouter
     confirmatory roundtrip (median 4.2 s te Dec 8 bench;
     3.6–3.8 s measured Dec 12; up to the 8 s leg timeout)
     before delivering heard-final/translation.
   - te/gu chunked fallback ran live-chunk FIRST; that leg
     replays the turn at **real-time pace** into a fresh Live
     session (`lib/v4-live-chunk.ts` sleep 100 ms/frame) —
     measured 15.4 s end-to-end for an 8.3 s te turn vs 3.8 s
     OpenRouter on the same audio; turns near the leg timeout
     could never land. Its post-audio wait also compared
     `Date.now()` (epoch) to an elapsed-ms stamp (always true).
   - Late-final grace 700/250 ms; leg timeouts 8 s; Groq
     serial backoff 750 ms; speculative gate 1100 ms gap /
     4 words / 4-per-min; speaker-phone interim sync throttled
     500 ms with drops (the screen the speaker watches lagged).
   - Groq flush-time `turnRms` read the trailing silence, so
     the bleed guard judged every turn near-silent.
7. **Mime fragility:** gemini-transcribe passed `file.type`
   verbatim; unknown/octet-stream types 400 upstream (measured:
   502/upstream-400), clean `audio/webm` 200.

## Measured on the existing Preview (Dec 12 evening, few calls)

Known-text fixtures from `v4-trials/audio` (Kokoro TTS en/hi,
FLEURS te/gu). VM→Preview network included; config GETs ~1 s.

| Leg | Input | Result | Time |
|---|---|---|---|
| Groq Whisper | en greeting 1.8 s | exact | 11.6 s cold, **1.28 s warm** |
| Groq Whisper | hi greeting 1.7 s | exact | **1.03 s** |
| Gemini transcribe | en webm | exact | 1.20–2.21 s (502 only on octet-stream mime) |
| Gemini transcribe | hi mp4 | romanised, correct | 1.41 s |
| V4 live-chunk | te 8.3 s wav | correct, first partial 1.48 s into replay | **15.44 s total** (realtime replay) |
| V4 live-chunk | gu 11.2 s wav | correct, first partial 1.62 s, final +71 ms after audio end | 12.75 s total |
| OpenRouter STT | te 8.3 s | correct | **3.84 s** |
| OpenRouter STT | gu 11.2 s | correct | **3.63 s** |
| Translate hi→en | 2 clauses | correct | 1.19 s |
| Gemini 4 token mint | — | token issued | 0.92 s |

Gemini 4 Live session itself not driven headless (needs a real
call + mic); its partial cadence is evidenced by the live-chunk
leg on the same Live API shape (partials every ~450 ms, first
partial ~1.5 s into speech incl. setup). Limits: synthetic/
FLEURS audio, single samples, VM network — phone proof owed.

## Fixes

- **Rolling partials everywhere on the primary path:**
  interim heard (+ defensive interim translated) displayed
  merged after finals (`lib/stt-capture.ts`
  mergeInterimTranscript), cleared on segment final,
  interim-only turns close on their interim text at
  turnComplete, interim displayed text counts for the
  display-first voice gate. Parser
  (`parseGemini4Message`) surfaces interims too.
- **Script guard lifted for Gemini 4** (73 languages); legacy
  dialogue session keeps it.
- **Shared capture DSP** (`lib/stt-capture.ts`): Hann-windowed
  sinc decimation (7.6 kHz cutoff; ~100x alias attenuation at
  12 kHz vs ~3x for a box average, unit-tested; speech band
  flat), coalesced **20 ms frames** (50 msg/s), used by both
  worklets, both ScriptProcessor fallbacks, and
  `blobToWav16k`. 0.5 ms kernel lookahead.
- **Mic:** `echoCancellation:true, noiseSuppression:false,
  autoGainControl:true, channelCount:1` at both grant sites;
  relaxed all-off fallback unchanged.
- **Capture buffers while connecting** (existing input buffer).
- **VAD:** legacy TURN_SILENCE_MS 500→350 (Gemini4/V4/Groq
  already 350; END_SENSITIVITY_LOW kept — partials remove the
  perceived wait, final commit stays breather-safe).
- **te/gu confirm budget 2000 ms:** correction inside budget
  still wins; past it the Live final delivers now.
- **te/gu chunked order:** OpenRouter first, live-chunk
  fallback (confirmOnly probe unchanged). Live-chunk pacing
  4x real time (25 ms/100 ms frame) + same-clock wait fix.
- **Timeouts/grace:** V4 leg 8→6 s, late-final grace
  700/250→400/150 ms, Groq leg 8→5 s, Gemini backoff
  750→250 ms, head-turn rescue threshold 6→3.5 s (must fire
  before the 6 s leg timeout — v5-phonetest3 caught the
  collision), speculative gate 1100→700 ms / 4→3 words /
  4→6 per min (27/min normal pace < 30/min Groq cap),
  interim sync throttle 500→150 ms all topologies.
- **Groq turn RMS** = peak in window. **Mime normalisation**
  in gemini-transcribe + stt-openrouter routes.

## Tests

- New `tests/unit/stt-latency.test.mjs` (12 checks, wired into
  `test:unit`): frames, alias attenuation, resampler state,
  mic constraints, interim merge, parser interims, wiring,
  constants, pacing, mime.
- Pins updated where behaviour intentionally changed:
  v5-latency (spec gate), v5-conference (throttle),
  v5-phase3 (rescue threshold), v5-phonetest3 (timings).
- Baseline before changes: `test:unit` exit 0 (168 ok lines).
- After: `test:unit` exit 0 (180 ok lines = baseline 168 + 12
  new), `tsc --noEmit` clean, `npm run build` exit 0,
  Playwright local gemini4+justtalk-hero: 8 passed, 1 flaky
  (G4-3 hook-read timing, passed on retry).

## Residual phone-only risks

- Real iOS Safari: worklet frame cadence, NS-off/AGC-on mic
  behaviour (echo on speakerphone), interim cadence from the
  real Gemini 4 session, 4x chunk pacing acceptance upstream.
- Confirm-budget trade: te/gu corrections landing after 2 s
  are discarded — Live text (weaker te WER) stands on slow
  turns in exchange for bounded latency. Partials +
  speculative translation were already on screen either way.
- Phone test must be real Safari, two phones, EN/TE/HI/GU +
  one non-core pair, Read + Hear modes.
