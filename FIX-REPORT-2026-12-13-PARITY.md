# Just Talk host-parity + leg-drop fix — Dec 13, 2026

Phone-test log 16:53–16:56 EST, Preview
https://bhashacall-k6njh2gfc-rtumma756.vercel.app (53a4afb).
Production untouched throughout.

## Log evidence (exact)

- Delivered host 12 / guest 8; speculative host 9 median 514 ms /
  guest 17 median 373 ms; turnsPlayed 0 both.
- dropped-no-speech host 131 / guest 83; dropped-quiet host 14 /
  guest 55; all-legs-failed host 21 / guest 18.
- Chunked fallback completely dead both sides: OpenRouter STT
  400 ×5/device (cooled), Groq Whisper 400 ×5 guest, Gemini
  transcribe 400 ×4/device (8 server upstream-400), Groq rescue
  502, Gemini rescue 502 then 429 cooldown, WebSpeech
  not-allowed ×4 guest.
- Chain: Live no final on quiet speech → fallback dead →
  all-legs-failed → budget exhausted killed the session
  4×/device; 7 Live opens/device; per-instance cooldown reset
  on restart and re-probed the 400s.
- Live 8 s stall, close 1000, 2×/device.
- Host asymmetry: te/gu silence gate blocked OpenRouter confirm
  13× host / 0× guest; host RMS 0.000–0.002 vs gate 0.004;
  host had no Whisper leg. Hallucination guard 5/device, bleed
  2 host, queue-shed 2 host. 214 no-speech segments / 3 min.

## Root cause per leg

1. **Deterministic 400, every chunked leg.** Turn blobs were
   slices of one continuous MediaRecorder (250 ms timeslice)
   concatenated since the last flush. Only the first turn blob
   carries the container header (WebM EBML / MP4 ftyp+moov);
   every later turn was headerless mid-stream bytes named
   turn.webm / turn.m4a. Whisper, OpenRouter input_audio and
   Gemini inlineData all 400 that shape; decodeAudioData also
   fails on it, so the Gemini WAV conversion fell back to raw
   MP4. The holding round fixed the filename; the bytes were
   still not a self-contained file. Fix: every chunked leg
   (OpenRouter, Groq Whisper, Gemini transcribe, Live-chunk,
   confirm legs, both engines) now sends a self-contained,
   gain-normalised 16 kHz WAV sliced from captured PCM
   (`TurnPcmBuffer.wavFrom`, pinned `buildSttFormData`:
   turn.wav / audio/wav / language=auto). Recorder bytes are
   only a capture-dead fallback and must decode to WAV before
   any leg; decode failure = leg unavailable, raw container
   never sent. Routes refuse MP4/M4A with 415 and log
   sanitised `upstreamStatus` + detail (stt-openrouter,
   groq-transcribe, gemini-transcribe, v4-translate).
   Rescue is a text-JSON leg (`/api/v4/translate`); its
   502/429 was upstream quota, not shape — leg status/detail
   now rides the response and server log.
2. **Cooldown** was per engine instance; restart re-probed.
   Now module + localStorage (`lib/leg-cooldown.ts`), 10 min
   deterministic, 60 s 429/all-502, survives restart + reload.
3. **Budget:** dead-fallback failures are a new outcome
   `dropped-fallback-dead` with zero engine weight; chunked
   failures while Live is healthy never fail the session.
   Translate-chain exhaustion still can.
4. **RMS gate** adaptive per device:
   threshold = clamp(max(0.0012, 3 × noiseFloor), 0.0012,
   0.004). Host speech 0.0015–0.002 passes; exact digital
   silence never does; Live-heard text overrides the analyser
   scale for the te/gu confirm (nonzero energy required).
   Silent windows roll without minting a turn/record/sequence
   (both engines) — no more ~1 no-speech turn/sec.
5. **Parity:** speculative first-of-turn at 2 words, gap
   700→450 ms, re-arm at 1 new word; source-script partials
   exempt from the same-language block; te/gu confirm budget
   2000→600 ms (host-only tax removed); bleed guard exempts
   speech at/above the device gate. D1 fixed: a same-language
   final with a shown translation is `complete`, both lines
   stay (`turnFeedState`).
6. **Gemini hold:** V4 Live now captures the session-resumption
   handle and presents it on reconnect; fresh reconnects get
   context priming (last 4 lines, setup instruction); a refused
   handle/priming retries once plain. Input/output transcription
   deltas accumulate into the held turn immediately.
   What Gemini can hold: server-side model/session context via
   the resumption handle for a limited session lifetime, plus
   setup context priming. What it cannot hold: transcript rows
   (client store + turn-sync remain the source of truth),
   anything across page/engine death, audio/text never
   delivered to the client; handles expire and can be refused;
   priming is a context hint, not transcript storage.
7. **WebSpeech** disabled where unsupported (iOS in-call,
   no ctor, persisted refusal): page goes straight to honest
   failed-open, no not-allowed churn. Desktop continuous +
   auto-restart unchanged.

No mic hold, overlap preserves both, echo suppression intact,
always-free, no live provider burn in verification (mocks).

## Latency per direction

- Log medians (speculative): host TE→EN 514 ms, guest EN→TE
  373 ms — host 141 ms behind, coverage host 9 vs guest 17.
- Mock parity test (fixed phrases both directions, partials
  every 250 ms, 373 ms mock translate): equal speculative
  coverage TE→EN = EN→TE, first caption 623 ms both —
  inside the 400–700 ms target. Mock timing only; live
  provider latency is phone-test proof, not claimed here.
- Confirm-leg host tax cut 2000→600 ms budget.

## Verification

- `npm run test:unit` exit 0 (233 ok lines incl. new
  `tests/unit/parity.test.mjs`, 10 checks: per-leg payload
  pins, cooldown persistence across simulated reload, adaptive
  gate, budget, speculative parity both directions, D1, delta
  accumulation, sanitised detail, upstream body shapes,
  wiring). Intentional-change pins updated with reasons
  (gemini-client, v4-engine, v5-seamless, v5-latency,
  stt-latency, host-telugu-overlap, holding).
- `npx tsc --noEmit` clean; `npm run build` exit 0.
- Independent QA: this builder is depth 2/2 and cannot spawn
  a QA child — parent to arrange independent QA (both
  directions separately, quiet/code-mix, overlap/echo,
  fallback forced down, sustained holding, caption vs audio
  latency). Not self-certified.
- Preview: https://bhashacall-7v8lverqm-rtumma756.vercel.app
  (dpl_GSE4g7No554Uy7i32JKFPyu6LoL8, target null = Preview,
  commit ffa3741). Fingerprint + production-untouched check
  in the builder report to parent. Production untouched.

## Phone test (final proof)

Open https://bhashacall-7v8lverqm-rtumma756.vercel.app in **real Safari on both phones**
(long-press → Open in Safari; never the in-app webview).
Host Telugu, guest English, Hear translation. No login.

1. Host: 3 full Telugu sentences, normal then quiet.
   Pass: Telugu original + English translation on both phones,
   rows hold and never vanish, host delay comparable to guest.
2. Guest: 3 English sentences, normal then quiet.
   Pass: English original + Telugu translation both phones,
   rows hold, comparable delay.
3. Quiet Telugu, quiet English, one Telugu+English code-mix
   each way. Pass: all complete and hold.
4. Overlap: talk over the translation voice-over with a new
   full sentence; then both speak at once mid-sentence.
   Pass: both complete, correct attribution, both phones.
5. Echo: same-room speakerphone, nobody speaking while the
   voice-over plays, 2 turns each way. Pass: no echo row/loop.
6. Sustained: keep alternating several minutes. Pass: late
   turns still hold, no session death/reopen churn; if a
   fallback engages it is named plainly and the call continues.
7. Report back: any vanished row, cut sentence, host-vs-guest
   delay, quiet-speech misses, echo rows, session drops.

Not fixed until the phone verdict passes.

## QA fix round (NO-SHIP D1-D6) — Dec 13, 2026 evening

Independent QA (`QA-REPORT-2026-12-13-PARITY.md`) returned
NO-SHIP. Fixes in commit bd6d808, Preview
https://bhashacall-2hqoseebm-rtumma756.vercel.app
(dpl_7zE1QeoKCiDZETZLXNhJepf4naw8, target null = Preview,
READY, page loads; production still c43e0b7, untouched).
Mocks only, no provider burn. Independent re-QA follows
separately; phone test after re-QA passes.

- **D1 HIGH budget:** chunked legs attempted-and-failed while
  Live healthy now terminate as zero-weight
  `dropped-fallback-dead` (engine AND diagnostic weight 0) in
  both `processTurn` and `countTurnFailure`;
  `maybeFailOnBudget("transcribe")` returns early while
  `liveHealthy()`. A later translate failure starts clean —
  no inherited kill, diag never reads 3.00/3 on healthy Live.
- **D2 HIGH gate:** sub-gate samples can raise the floor only
  to 0.0004 (threshold stays 0.0012) — sustained quiet speech
  at rms 0.0011 for 10 s no longer poisons the threshold to
  0.0033; host 0.0015 stays speech. Steady room noise
  (perfectly steady >=5 s at/above gate, e.g. 0.0013) adapts
  the floor up and stops reading as speech, then decays back
  when the room quiets. Varying speech never adapts; samples
  while Live produces text are marked speechLikely and never
  feed steady adaptation. Honest limit: a perfectly constant
  >=gate level with no Live text for >5 s is classified as
  steady noise — indistinguishable from a fan without text.
- **D3 MEDIUM deltas:** new `appendTranscriptionDelta` —
  cumulative restatements replace (TE/EN probe, no interim
  needed), stale prefixes stand, fragments append, >=2-word
  overlaps merge, 1-word repeats preserved, modelTurn tokens
  concat raw. V4 config now sets `outputAudioTranscription`;
  output/model accumulators are separate (output preferred),
  emitted as the held partial immediately when input is
  empty, promoted at turnComplete, and snapshotted at flush
  instead of cleared.
- **D4 MEDIUM resumption:** socket error/close before
  setupComplete (or <5 s with no content) on an attempt with
  extras (handle/priming/output-transcription) retries ONCE
  plain with the handle cleared, no exhaustion burn; a
  no-handle refusal disables outputAudioTranscription for
  the session. `goAway` reconnects proactively presenting
  the handle, content processed first, old socket's close
  ignored via attempt sequence. Error+close / stall+close
  double-drop guarded.
- **D5 MEDIUM cooldown:** persist is read-modify-write merge
  (cross-tab erase fixed), storage re-read on every check,
  leg identity canonicalised device+leg (`v4:groq-whisper`
  == `groq:whisper`), old stored keys canonicalise on load.
- **D6 LOW:** gain cliff replaced with a ramp (rms 0.0006 ->
  0.0015; host 0.0014 now gains >10x, 0.0014 vs 0.0016
  differ <30%) over speech-window RMS; `sttLegPayload`
  enforces WAV (throws on webm/mp4, legs fail fast, no
  upstream burn); groq/openrouter/gemini routes 415 webm as
  well as mp4/m4a.
- D7/D8 not changed (evidence-shape / bounded edges, as QA
  ranked them low).

Verification: `npm run test:unit` exit 0, 239 ok lines
(parity 16/16 incl. new sustained-quiet + cumulative-delta
probes and D1/D4/D5/D6 checks; one intentional pin updated:
sessionResumption presented via presentedHandle so a plain
retry can withhold it). `npx tsc --noEmit` clean;
`npm run build` exit 0.

## Phone test (after re-QA, final proof)

Open https://bhashacall-2hqoseebm-rtumma756.vercel.app in
**real Safari on both phones** (long-press -> Open in
Safari; never the in-app webview). Host Telugu, guest
English, Hear translation. No login.

1. Host 3 Telugu sentences normal, then 3 quiet; guest 3
   English normal, then 3 quiet. Pass: original +
   translation on both phones, rows hold, comparable delay.
2. Keep alternating quietly for several minutes (D2 shape:
   quiet host late in the call). Pass: quiet turns still
   complete late; no session death/reopen churn (D1 shape).
3. Code-mix each way; overlap over the voice-over; both
   speak at once. Pass: both complete, correct attribution,
   no doubled opening words in any row (D3 shape).
4. Same-room speakerphone echo, 2 turns each way. Pass: no
   echo row/loop.
5. Report back: any vanished/doubled row, quiet misses,
   host-vs-guest delay, echo rows, session drops.

Not fixed until re-QA and the phone verdict pass.
