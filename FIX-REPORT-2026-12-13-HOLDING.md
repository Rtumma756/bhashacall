# Just Talk holding fix — Dec 13, 2026 (phone test ~16:10–16:16 EST)

Preview: https://bhashacall-k6njh2gfc-rtumma756.vercel.app
(deployment dpl_DWoAFmEawWYWGiZqSd8CFdiugnF3, READY,
target null = Preview, githubCommitSha 53a4afb)
Commit: 53a4afb (branch `justalk-hero-deploy`)
Production https://bhashacall-one.vercel.app UNTOUCHED — not promoted.
No live Groq/Gemini calls this round (unit/mocks only; Groq quota
preserved for the phone retest, Gemini stays primary).

User report: host slow, overlap cuts the sentence, preserve both,
translation both sides, host translates + is seen then doesn't
hold, guest holding.

## Root mechanisms (log + code evidence)

1. **Shown speculative row force-removed by the guard-drop policy.**
   Speculative translations rendered in 281–524 ms, then the host
   final died in the hallucination guard
   (`lib/call-v4.ts` deliverHeardTurn: quiet single-leg final,
   rms 0.002/0.006 < 0.02, unconfirmed → `dropped-quiet-speech`).
   `holdActionForDroppedTurn` (lib/transcript-turns.ts, Dec 11 D5)
   classified quiet/duplicate as terminal `guard-drop` BEFORE
   checking for a shown translation, and the page outcome handler
   then `removeForce`d the row + tombstoned the turn id on both
   phones. The user read the translation, then it vanished —
   exactly "translates and seen then doesn't hold". Guest finals
   (louder, rms over the gate) delivered and held.
2. **Every RMS gate sat 3–10× above the iOS capture scale.**
   Host turn RMS measured 0.002–0.006 vs the 0.02 silence gate
   (~90 dropped-quiet-speech in 50 s). Four compounding causes:
   (a) mic ladder rung 2 dropped AGC (`autoGainControl:false`),
   so phones landing there captured quiet; (b) turn RMS was the
   plain mean of 100 ms samples, diluting speech with window
   silence; (c) byte time-domain analyser data quantises at
   1/128 = 0.0078/step, so quiet speech read as sub-LSB noise;
   (d) quiet speech never reset the 350 ms silence timer, so
   turns sliced every ~600 ms min-turn — the overlap sentence
   cut. The bleed band (0.001–0.019, other-language) also
   classified genuine quiet overlapping speech as bleed.
   Echo suppression was NOT the cutter (per log + code path).
3. **Deterministic upstream 400: iOS mp4 bytes named `turn.webm`.**
   Every chunked form appended the recorder blob as "turn.webm"
   regardless of container; Gemini inlineData rejects the mp4
   container (upstream 400 ×10) and Whisper keys format off the
   filename. The 400 was re-asked every turn, burning the retry
   budget. Groq 502 then serial-chained (5 s leg + backoff +
   5 s leg, serial processChain; V4 serial 6 s legs; te/gu
   confirm fetch not aborted on budget expiry; groq-transcribe
   route had no upstream timeout) — the 20 s no-final stall.

## Fixes

1. **Shown text holds, always** (`lib/transcript-turns.ts`):
   `holdActionForDroppedTurn` promotes ANY row with a shown
   translation to a held final (both sides final, synced to the
   peer via the existing promote branch + `enrichSyncPatch`),
   whatever the guard outcome; heard-only quiet/duplicate holds
   for rescue-translate; only text-less rows guard-drop. Store
   net: a `guardDropped` mark cannot hide a shown translation.
   Echo force-remove is a separate path and still deletes echo
   rows. Engine side (`lib/call-v4.ts`): turns whose speculative
   translation was emitted (`speculativeShownIds`) are exempt
   from the bleed + hallucination guards — the final completes
   instead of dying. Supersedes Dec 11 D5 for shown rows.
2. **Capture recalibrated to the measured scale:**
   - Silence/speech gates 0.02 → 0.004 (V4/Groq) / 0.006
     (Live pause gate, local-speech bar; playback bar 0.02);
     held-input flush floor 0.008 → 0.003; page speaking
     thresholds 0.02/0.03 → 0.006.
   - `turnSpeechRms` (lib/v4-routing.ts): RMS of the loudest
     30% of 100 ms samples — speech energy undiluted by window
     silence; a single click still reads low.
   - Bleed band narrowed to 0.0005–0.0035 (below measured quiet
     speech 0.005); played-translation echo stays text-matched
     at any level (echo guard unchanged).
   - AGC on every EC ladder rung + post-grant enforcement now
     covers AGC as well as AEC; diag `micSettings` +
     `constraintRung` already prove the landing per phone.
   - Float time-domain analyser in V4 + Groq engines.
   - Chunked-leg audio gain-normalised (peak → 0.7, 16× cap,
     near-silence untouched) in the shared WAV conversion.
   - Mic never held by voice-over (re-pinned); overlap both
     sides complete with correct attribution.
3. **Backup legs fail fast:**
   - Filename matches container everywhere (`audioFilenameForMime`:
     mp4 → turn.m4a, wav → turn.wav); Groq route upstream form
     likewise + 4 s upstream timeout.
   - Gemini transcribe leg sends gain-normalised 16 kHz WAV
     (shared `blobToWav16kBounded` in lib/stt-capture.ts);
     route refuses the mp4 shape deterministically with 415
     `unsupported_audio_format` instead of burning an upstream
     call.
   - Deterministic 400/415 (incl. route 502 carrying
     `upstreamStatus:400`) cools THAT leg 10 min in both engines
     and fails fast to the next leg — no budget burn re-asking
     an identical shape.
   - Groq 502 → Gemini leg immediately (no backoff sleep);
     leg timeouts 5 s → 4 s (Groq engine), 6 s → 4.5 s (V4);
     te/gu confirm fetch aborted when its 2 s budget expires.
   - Caption-first unchanged: speculative/interim text renders
     while legs run; a shown caption now also holds (fix 1).

QUALITY-BAR #60 added.

## Tests

- New `tests/unit/holding.test.mjs` (4 checks, wired into
  `test:unit`): exact log sequence (speculative shown → quiet
  guard-drop → held final + both-sides sync; store net;
  heard-only rescue); rms 0.005 accepted / silence gated /
  undiluted speech energy / bleed below quiet speech / AGC
  rung / float analyser / gain; overlap both retained +
  attribution + order + mic-never-held; deterministic-400
  shape + leg cooldown + fail-fast wiring.
- Updated pins where behaviour intentionally changed:
  v4-engine (gate/bleed), v5-hold/v5-hold2 (D5 superseded),
  v5-seamless (quiet amplitude under new gate), echo-guard
  (local bar), host-telugu-overlap (VAD threshold),
  stt-latency (leg timeouts, moved WAV helpers).
- Full `test:unit` exit 0, 223 ok lines (219 baseline + 4 new);
  host-Telugu 13 + echo 25 checks green inside it.
- `tsc --noEmit` clean; `npm run build` exit 0.
- Playwright local gemini4 + justtalk-hero: exit 0, 9 passed (7.7m).

## Phone test (final proof — real Safari, two phones)

Open https://bhashacall-k6njh2gfc-rtumma756.vercel.app in real Safari on both phones
(long-press → Open in Safari; never the in-app webview).
Host Telugu, guest English, Hear translation.

1. **Host holds.** Host says 3 full Telugu sentences, normal
   then quiet voice. PASS: each shows Telugu original +
   English translation on BOTH phones within ~2 s and HOLDS
   (never appears then vanishes); TE badge on host rows.
2. **Guest holds.** Guest 3 English sentences. PASS: EN
   original + Telugu translation both phones, rows hold.
3. **Overlap preserve both.** While a translation voice-over
   plays, the other side talks over it with a NEW full
   sentence; then both speak at once mid-sentence. PASS:
   BOTH sentences appear complete (not cut), correct
   attribution, both phones, both hold.
4. **Quiet + code-mix.** Quiet Telugu, quiet English, one
   te+en code-mix sentence each way. PASS: all complete and
   hold.
5. **Echo check.** Same-room speakerphone, nobody speaking
   while voice-over plays, 2 turns each way. PASS: no echo
   row, no loop.
6. Report: any row that appeared then vanished, any cut
   sentence, rough delay host vs guest. Diag carries
   `micSettings`/`constraintRung` + echo counts per phone.

## Residual phone-only risks

- Real iOS AGC/AEC landing per phone (diag proves rung +
  applied settings); if a phone still lands processing-off,
  gates now tolerate the quiet scale but STT quality on
  near-silence is the model's call.
- Bleed band narrowed: faint raw-original bleed above 0.0035
  in the target language may surface as a row; played-
  translation echo remains text-suppressed. Watch step 5.
- Gemini 4 live session still not driven headless; if it
  fails over, the speculative backup now holds shown rows —
  phone test is the proof either way.
- No live-browser UAT this round (HTTP checks only — stated
  limit).

## Live checks

HTTP checks only (no live browser available to this builder —
stated limit; phone test above is the real UAT): Preview
GET / 200 (20,143 B, "Just Talk"); served chunk
`0-w6-vcsd2u7u.js` contains the "leg cooled 10 min" holding
marker (+ echo marker) — the new code is what the Preview
serves. Production GET / 200 (14,543 B) with NO holding/echo
marker in its chunks — production untouched, not promoted.
Deployment metadata verified via Vercel: READY, target null
(Preview), commit 53a4afb on justalk-hero-deploy.
