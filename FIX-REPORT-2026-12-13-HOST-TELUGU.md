# Just Talk host-Telugu + overlap fix — Dec 13, 2026 (phone test ~14:40 EST)

Report (verbatim): "It's not picking host talking in Telugu and
translating - guest English to Telugu is ok but just Telugu to
English is not picking - and the words are also it properly SST
is happening - meaning and realtime instant and holding the
message has to happen". Added 14:42: "Even if other person is
speaking over - it should complete my SST and pick up theirs as
well both should be retained in transcription even they talk over".

Screenshot evidence (`phone-test-host-telugu-fail-2026-12-13.jpg`):
host card Telugu·Host, guest English; guest EN→TE rows show and
hold; host row "You (Host) · EN · Speaking" is an EMPTY card;
host's Telugu ("నీ విషయం అనువదించటం లేదు. నా విషయం
అనువదిస్తోంది." — yours isn't translating, mine is) appears only
as a Telugu translation bubble under a Guest 1 EN row with no
original line. Production untouched, no deploy this round,
branch `justalk-hero-deploy`, no UI redesign.

## Root causes (traced, with evidence)

Architecture: receiver-side translation. Host Telugu is
transcribed by the GUEST phone's engine (target en, source te)
and turn-synced back to the host; the host row renders from that
sync. Guest EN→TE working proves the host phone's engine, the
data channel and the feed; the break is in (a) host audio
leaving the host phone, (b) the guest-side te→en legs/guards,
and (c) sync/store/render of the host turn.

1. **Voice-over mic hold deleted host speech (primary).**
   `syncModeratedGates` disabled the local mic track while ANY
   voice-over source was active (Dec 4 feedback-loop mute). The
   "live" source is active for the whole generation + pause
   queue + drain (`liveState === "speaking"`), not just audible
   playback — so after every guest turn, the host mic was held
   for seconds. Host Telugu spoken during/overlapping the
   Telugu voice-over never left the phone; the guest phone
   received silence. The only copy that reached an engine was
   same-room acoustic bleed into the guest mic, which the HOST
   phone's en→te session then "translated" into Telugu — the
   Telugu bubble under the Guest row. This is also exactly the
   overlap killer: talking over the other person cut my STT.
2. **Whisper auto-detect on Telugu returns Tamil garbage, then
   the page guard deletes the turn.** Measured Dec 13 on the
   Preview with FLEURS `fleurs-te-01-16k.wav` (8.3 s):
   `/api/groq-transcribe` language=auto → Tamil-script text,
   `detectedLanguage:"Tamil"`, 3.0 s. On the Groq fallback leg
   that heard text hit the page script guard
   (`textMatchesSupportedScripts`) which returns BEFORE
   `sendTurnSync` — heard text and its sync both vanish, the
   translate leg runs on garbage or empties. Routing already
   knew "Whisper cannot do te/gu" (lib/v4-routing.ts) but the
   generic Groq session accepted its result for any source.
   Same fixture: `/api/v4/stt-openrouter` auto → correct
   Telugu, 3.5 s; `/api/gemini-transcribe` auto → correct
   Telugu bar one word ("China" for చిన్న), 4.3 s;
   `/api/v4/translate` te→en of the OpenRouter text → correct
   English, 1.3 s. So te→en legs are healthy when the right
   leg serves; Whisper must not be accepted for it.
3. **Heard-final after translated-final was dropped.**
   Output transcription can finish before input transcription;
   translated-final closes the turn, then the heard patch hit
   `target.final → dropped` in `applyTranscriptTurnPatch`.
   Result: translation-only rows with no original (the
   screenshot's bottom guest row).
4. **Empty orphan sync rendered as an empty EN card; badge
   trusted a wrong LID stamp.** A same-language sync whose
   heard side never arrived (guard drop / lost sync) created a
   turn with no text on either side; `turnFeedState` called it
   "heard-only" and the card rendered empty, badged from
   `detectedLang ?? fromLang` = EN. Badge must follow the heard
   script (Telugu text → TE) and empty turns must not render.
5. **Turn-sync was lossy.** Interim syncs inside the 150 ms
   throttle were dropped with no trailing send (speaker screen
   never catches up if speech pauses there); final syncs sent
   while the data channel was down were lost forever (no queue
   / replay); a final sync carried only its own side, so a lost
   heard sync orphaned the translation on the speaker's phone.
6. **Held-input flush deleted quiet overlapping speech.**
   Remote frames buffered while the receiver's voice-over
   plays flushed through an RMS floor of 0.02 per 100 ms piece;
   quiet speech pieces read 0.008–0.02 (the FLEURS Telugu
   fixture's whole-file RMS is 0.0157) and were dropped as
   "echo", losing words from overlapping turns.

Verified NOT broken: Gemini te→en session config —
`asrLanguageCodes("te")` leads with `te-IN` (candidate list,
quality-bar #8 auto-detect spirit: hint, never a pin; backup
Whisper stays `language=auto` everywhere), target `en`;
anti-aliased capture (`captureWorkletSource`/`Pcm16kResampler`
from lib/stt-capture.ts) is in both call-live and call-v4
capture paths (Dec 12); rolling interim partials both
directions (Dec 12) with parse+store-apply p50 0.018 ms
measured locally — client handling is not the latency;
server partial cadence ~450 ms was measured Dec 12.

## Fixes

- **Mic never held by voice-over** (`micTrackEnabled` in
  lib/v5-mode-policy.ts, used by `syncModeratedGates`): only
  user mute + Moderated floor (explicit take-turns) hold the
  track. Voice-over sources now drive ducking only. Echo
  defence stays where it belongs: mic echoCancellation,
  receiver input gate during its own playback, bleed/dedup
  guards, `echoTargetLanguage:false`. This is the overlap fix:
  both sides' speech completes and is retained.
- **STT leg script acceptance** (`sttResultUsable` in
  lib/peer.ts, wired in lib/call-groq.ts): a Whisper/Gemini
  result with letters but no supported script is a failed leg
  and falls through to the next transcriber (Gemini leg
  transcribes Telugu correctly) instead of vanishing at the
  page guard. Empty/no-speech stays an honest result.
- **Store** (lib/transcript-turns.ts): heard-final landing on a
  closed turn fills/replaces the original line (translation
  untouched); empty turns are hidden, never empty cards;
  `turnBadgeLang` badges by heard script (TE for Telugu text),
  declared language when no heard text; `enrichSyncPatch`
  makes every final sync carry both sides from the store.
- **Turn-sync reliability** (app/page.tsx): trailing-edge
  interim throttle (latest partial re-sent when the window
  passes, speaker-scoped key); final syncs queue when the data
  channel is down and replay on channel open
  (`pendingFinalSyncs` / `replayPendingFinalSyncs`, cap 50,
  latest per turn wins); finals enriched both-sides.
- **Quiet-speech flush floor** `INPUT_BUFFER_FLUSH_RMS`
  0.02 → 0.008 (lib/call-live.ts): held overlapping speech
  completes; true silence still dropped.
- Spec pin updated (tests/translation-local.spec.ts 1f): the
  Dec 4 mic-mute assertion now pins the Dec 13 rule.

## Tests

New `tests/unit/host-telugu-overlap.test.mjs` (8 checks, wired
into `test:unit`; failed before the fix at the first pin):
mic gate (voice-over never holds; mute/moderated still do);
simultaneous host+guest speech — interleaved interims, guest
finalises while host still speaking, both finals persist with
attribution across later turns and turn-sync replay
(idempotent); heard-final after translated-final retained;
empty card hidden + TE badge; final sync both-sides;
Tamil-garbage STT result unusable / Telugu usable; Gemini
te-IN hint + en target; wiring pins (mic gate, sync replay,
badge, Groq leg, flush floor).

- Baseline before: `test:unit` exit 0, 181 ok lines.
- After: `test:unit` exit 0, 189 ok lines (181 + 8 new),
  `tsc --noEmit` clean, `npm run build` exit 0.
- Playwright local gemini4 + justtalk-hero: 9 passed (7.5m).

## Residual phone-only risks

- Real iOS Safari, two phones, real Safari (not in-app
  webview): host Telugu→English original+translation live on
  BOTH phones with TE badge; guest EN→TE unchanged; talk over
  each other mid-sentence both ways — both transcripts
  complete and hold; quiet voice; speakerphone echo now that
  the mic stays open during voice-over (AEC + guards carry it;
  if echo turns appear, that is the trade to report, not a
  reason to re-hold the mic).
- Which engine the guest phone actually ran in the failed test
  (Gemini 4 vs backup) is not in evidence; fixes cover both
  paths (mic hold was engine-independent; Whisper leg is
  backup-only). Gemini 4 live session itself still not driven
  headless — phone test is the proof.
- Moderated (Take turns) still holds the waiting side's mic by
  design; overlap rule applies to Hear/Read modes.

---

## Addendum — QA fix round 2 + architecture assessment (Dec 13, ~15:06–15:20 EST)

Independent QA verdict on 12785d2 was SHIP WITH NOTES. This round
fixes QA defects D1/D3/D2/D5 only (no UI redesign, production
untouched, no deploy — coordinator deploys Preview), and
incorporates the user-shared architecture write-ups (approved
Dec 13 15:07 EST "Go with your recommendations"; 15:13 EST
"Preset voice is ok") within the always-free rule.

### QA defects fixed

- **D1 (Medium) — pending-final leak + group delivery.**
  `pendingFinalSyncsRef`, the trailing-interim timers and the
  throttle map were never cleared on teardown, so a queued
  final could replay into the NEXT call/room to a new peer.
  Teardown now clears all three (plus the Gemini 4 latency
  maps, same leak shape). Group delivery is per-peer now
  (`lib/turn-sync-queue.ts`): a final reaching 1 of 3 peers
  queues for the other two; replay sends only to peers still
  owed, on channel open AND on hello (the earlier report
  claimed hello replay — the code only replayed on open; now
  both, scoped to that peer). A peer rejoining under a new id
  retargets what it was owed. Latest final per turn wins,
  cap 50.
- **D3 (Medium-low) — Gemini 4 heard path.** The engine accepted
  heard text in any script but the page re-imposed the
  core-four script guard before store + `sendTurnSync`, so a
  wrong-script Gemini 4 heard final vanished, leaving a
  translation-only row enrichment could not repair. One shared
  rule now (`heardTextDroppedByScriptGuard`, lib/peer.ts):
  Gemini 4 heard text is never script-dropped (73 languages,
  translation is audio-derived, original must show + sync);
  legacy Live/Groq/V4 keep the guard. The V4 chunked legs —
  live-chunk, OpenRouter, the Whisper hi/en race, and the
  te/gu OpenRouter confirmation — now check
  `sttResultUsable` before winning, so wrong-script garbage
  falls through to the next leg (named in diag) instead of
  winning the race and vanishing at the page.
- **D2 (Medium-low) — proportion rule.** `sttResultUsable`
  accepted Tamil garbage carrying one Latin letter. Now
  unsupported-script letters must not dominate: usable only
  when supported letters exist and unsupported are not the
  majority. te+en / hi+en code-mix stays usable; a minority
  borrowed word stays usable.
- **D5 (Low, docs).** QUALITY-BAR #15 annotated SUPERSEDED by
  #58 (where they conflict, #58 governs); header date updated
  to Dec 13, 2026.

### Architecture assessment — adopt / park (all three write-ups)

| Item | Verdict | Reason / evidence in code |
|---|---|---|
| Streaming speech-to-speech (gemini-4-live-translate) | **Adopt — already ours, primary** | Gemini 4 first, speculative V4→Groq→WebSpeech seamless fallback, free tier only. |
| gpt-realtime-translate | **Park** | Paid — violates always-free. Not adopted. |
| WebRTC/SFU LiveKit | **Park** | Self-hosting an SFU needs an always-on server with UDP; current hosting is Vercel serverless, which cannot host it. LiveKit Cloud free tier is capped minutes — violates always-free/no-capped-minutes. Current mesh (max 4) already gives per-speaker tracks; no paid dependency added. |
| Per-speaker separate tracks/sessions, fanned per target language | **Adopt — verified + gap fixed** | Mesh: one media+data conn per peer; one engine session per remote speaker on the designated listener per (speaker → target language) (`myRoutingAction`/`conferenceEnginePlan`, lib/conference.ts); same-target listeners receive fan-out, same-language hear original. Gap was D1 group final delivery — fixed per-peer. |
| One streaming session per speaker AND target language, own routing layer | **Adopt — verified** | 1:1: each phone runs one session per direction (speaker → my language). Group: designated translator per (speaker, target); total engines = ordered language pairs present, never per listener. Routing layer is lib/conference.ts + `maybeStartTranslatorFor` gate. |
| Continuous audio incl. silence, not turn-gated | **Adopt — fixed for Gemini 4** | Was: frames buffered while voice-over played + 250 ms echo tail, burst-flushed through a 0.008 RMS floor — overlapping host Telugu captions waited out the whole voice-over. Now `liveInputSendDecision`: Gemini 4 sends continuously (silence included, playback included; echo defence = AEC + `echoTargetLanguage:false` + bleed/dedup). Legacy Live keeps the playback buffer gate (dialogue model reads echo as interruption). Moderated floor still drops the waiting side by design; reconnect gaps buffer, never drop. |
| Small buffers | **Adopt — verified** | 20 ms capture frames (320 samples @16 kHz), 200 ms playback lead, 150 ms trailing interim-sync throttle, 100 ms held-flush pieces. |
| Captions fast-path first; build order captions then voice | **Adopt — verified + instrumented** | Rolling heard/translated interims render + sync while speaking; voice is display-first gated (`streamVoiceGateOpen`: never voiced blind) + pause gate. First-caption latency now measured separately (below). |
| 16 kHz / 20 ms chunks | **Adopt — already** | Anti-aliased capture worklet, `STT_CAPTURE_FRAME_SAMPLES = 320`. |
| Measure first-translated-audio + caption latency separately | **Adopt — added** | New `first-caption` stage (speech onset → first heard interim on screen) beside `first-audio`, `heard-final` (end-of-utterance commit) and `translated-final`, in the existing diag snapshot/strip — no UI change. Targets recorded in code. Numbers below. |
| VAD threshold tuning vs quiet Telugu | **Adopt — tuned** | Server VAD: START_HIGH / END_LOW / 100 ms prefix / 350 ms silence (already). Client speech threshold 0.03 → **0.02**: it was the outlier above page/Groq/V4 (all 0.02, bleed band tops at 0.019) and quiet Telugu (fixture RMS 0.0157, pieces 0.008–0.02) could speak without registering — pause gate thought the peer paused, onset clock never started. Groq/V4 silence 0.02 kept (bleed-band design; V4 quiet-speech rescue at 0.001). |
| Region pinning | **Park** | The model path is browser → Gemini Live WebSocket direct; there is no region knob for it. Vercel only mints tokens + serves fallback POSTs (once per session / per fallback turn, not per frame); pinning function region without measured user geography risks worsening it. Revisit with phone-test latency samples by region. |
| Diarization (DiariST/SepFormer) | **Park** | Only needed for a shared mic. Each participant has their own phone/mic/track, so speaker identity is known by construction. Heavy research models, not free-tier browser. |
| Label by speaker + original beside translation | **Adopt — verified** | Feed card: speaker name/role + time + language badge (script-aware, TE for Telugu), original bubble above translation bubble (`twoLineFeedLines`), LIVE badge on interims. |
| Echo cancellation actually applied, host + guest, incl. relaxed iOS paths | **Adopt — improved** | Host and guest share `getMic`: EC-on/NS-off/AGC-on first. The grant fallback jumped straight to `echoCancellation:false`; now a ladder keeps an EC-ON rung (AGC dropped) before explicit-off (`MIC_CONSTRAINT_LADDER`). Silent-mic reacquire still escapes straight to explicit-off (AEC over-suppression is the suspected fault there). Applied settings exposed as `micSettings` in the diag snapshot so a phone test proves which rung landed. |
| Barge-in gated on real ASR words, not raw VAD | **Adopt — fixed** | Loud RMS alone used to cut playback. Now `bargeInShouldCut`: interruptible + playing + loud sustained ≥150 ms + heard ASR words arrived after playback started (≤2.5 s old). Cough/echo/door no longer cuts. Hear/Take-turns turns still complete (overlap rule; bursts fix). |
| Cancel stale TTS playback on cut-in | **Adopt — verified** | The cut is `stopPlayback("interrupt")`: playing + buffered + queued audio dropped at once, nothing stale plays later out of order. Server `interrupted` takes the same path (interruptible modes). |
| Separate sessions per direction / dual-session echo gating | **Adopt — verified** | Receiver-side: my session only ever hears the REMOTE peer's stream; my own mic is never sent to my translation session, so my output cannot be re-translated by my own session. `echoTargetLanguage:false` covers target-language echo arriving via the peer's mic. |
| Rolling conversation context + compact glossary | **Adopt — verified + glossary added** | Speculative pipeline: both-sides last-4-turn context into V4/Groq translate (`buildConversationContext`, seeded on restart/fallback). Gemini 4 carries session context; participant names now ride the setup instruction as a sanitised, capped glossary (`buildGemini4SystemInstruction`) so names stay exact across scripts. |
| Store source + translation + timestamps | **Adopt — verified** | Transcript turn: heard, translated, `at`, `heardFinalAt`, speaker peerId, detectedLang, turnRms. Session-only by privacy rule (dies with the call). |
| Revise captions as partials settle; audio final | **Adopt — verified** | Interim merge (cumulative/segment-append, no doubling), heard-final after translated-final fills the original, turnComplete closes both sides, voice follows displayed text. Captions fast, voice settled. |
| Translated voices queue/duck when speakers overlap | **Adopt — verified** | Conference voice queue drains serially (active speaker barges ahead, nothing drops, waits out an engine voice-over); raw audio ducks under voice-over; streamed voice waits for pause/local-quiet/other-voice with max-wait escapes; FIFO queue caps drop oldest past cap with diag. |
| Listener language change = change subscription, not speaker stream | **Adopt — verified, no fix needed** | `changeMyLang` announces the new language (profile/hello/roster) and rebuilds only MY sessions with the new target; the speaker's stream/mic is untouched, held state + open-turn rescue carry over. In group, if another listener is already designated for the new target language, the routing gate makes me a fan-out receiver — no new session. 1:1 a new session is unavoidable (target language is setup-time in translationConfig) and is the subscription change. |
| Mid-sentence language switch / code-mixing, no fixed input language | **Adopt — verified + pinned** | Source is a hint LIST (`asrLanguageCodes("te")` = te-IN first, then hi-IN/gu-IN/en-IN), never a pin; only the TARGET is fixed in translationConfig, source auto-detects. Whisper/V4 legs send `language:"auto"` everywhere. te+en code-mix passes leg acceptance (D2 test). This was checked specifically as a host-dropout suspect: the session is not locked to Telugu. |
| Voice identity / cloning consent | **Park cloning; adopt preset** | User Dec 13: "Preset voice is ok." No cloning. Preset voice per speaker: deterministic from speaker peer id over 8 prebuilt Gemini voices (`presetVoiceForSpeaker`), same speaker = same voice all call, different speakers/directions differ; invalid names omitted from setup. Conference fan-out device TTS gets a deterministic per-speaker pitch variant (0.9/1.0/1.1). |
| Telephone 8 kHz | **Park** | No telephony in the product; capture is 16 kHz end to end (8 kHz HFP mics upsample in the resampler). |

### Latency numbers vs targets (honest)

Targets (user-approved): captions 400–700 ms, voice
800 ms–1.5 s, from speech onset on the receiving phone.
**No live provider numbers were measured this round** (no
deploy, no phone) — the instrumentation now records
`first-caption`, `first-audio`, `heard-final`
(end-of-utterance commit) and `translated-final` separately
per language pair in the diag snapshot, and the phone test is
where the numbers come from. Component budget from code +
Dec 12 measurements:

- Capture frame: 20 ms. Interim sync to speaker phone:
  immediate first, then ≤150 ms trailing throttle.
- Server interim cadence measured Dec 12: ~450 ms partials.
  Caption target therefore needs model interim ≲500 ms after
  onset — plausible, unproven on the phone; first-caption
  samples will say.
- Voice: display-first gate + pause gate (900 ms remote-quiet
  for the polite path; max-wait escapes 5 s/10 s in group,
  absolute ceiling in 1:1) + 200 ms playback lead. Voice
  target 800 ms–1.5 s is reachable only on the streamed path
  when the pause gate is already open; a turn voiced after a
  pause wait will exceed it by design (never talk over the
  speaker). First-audio samples include the gate wait, so
  they will show this honestly rather than hide it.
- End-of-utterance: 350 ms server-VAD silence before final
  commit (heard-final stage), by design.

### Tests

- `tests/unit/host-telugu-overlap.test.mjs`: 8 → 13 checks
  (D1 per-peer queue, D3 heard acceptance + store/sync, D2
  proportion, architecture decisions, round-2 wiring pins).
- `tests/unit/stt-latency.test.mjs`: mic-ladder + shared
  heard-guard pins updated.
- Full `test:unit` exit 0, 194 ok lines (189 before this
  round, +5 new checks); `tsc --noEmit` clean;
  `npm run build` exit 0.

### Residual phone-only risks

- Continuous Gemini 4 send during voice-over: echo turns in a
  two-phones-one-room / speakerphone test are the trade to
  watch (AEC + echoTargetLanguage:false + bleed/dedup carry
  it). If echo rows appear, that is evidence against the
  continuous path, not a reason to re-hold the mic.
- Preset voice in speechConfig: if the translate model
  rejects a preset name at setup, the session fails over to
  the backup engine (label switches honestly) — phone test
  must confirm Gemini 4 still establishes.
- First-caption / first-audio p50/p95 vs targets: only the
  phone test produces these numbers.
