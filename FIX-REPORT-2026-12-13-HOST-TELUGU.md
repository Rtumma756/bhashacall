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
