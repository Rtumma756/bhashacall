# FIX REPORT — JusTalk hold round (Dec 11, 2026 phone test 5:32–5:36 p.m. EST)

User findings on Preview `bhashacall-g1ipi29ft-rtumma756` (Host Hindi /
Guest English): *"Translation is picking realtime but it doesn't hold on
the screen. It still shows old translations and misses some."* +
*"voice in translation mode is very low"* (both sides) + *"Host side
the voice exchange stopped after few mins."* Screenshot: stuck old
Guest turn, `English:` prefix inside the bubble, contradictory banners
("translation is quiet right now" AND "reading the translation in real
time"), huge empty gap, hologram cards truncated. Branch `justalk-v5`
only — no deploy, no merge, production untouched, no provider spend
(all tests stubbed/pure).

## Root causes (evidence in code)

1. **Translations don't hold.** `applyTranscriptTurnPatch`
   (lib/transcript-turns.ts) overwrote `target.translated` /
   `target.heard` unconditionally: a stream-reset blank (`""`), a
   shorter replacement, or a stale speculative result landing after
   fresher streaming text blanked/shrank the bubble the user was
   reading. Reproduced in tests/unit/v5-hold.test.mjs check 1
   (failed before fix: shown Hindi replaced by `""`). Worse, the
   Dec 11 D3 fix made the page **delete** the interim row on any
   `dropped-*` outcome (dedup/quiet/shed/stale/STT-fail) — a
   speculative translation the user had already read vanished.
2. **Old translations / missed turns.** (a) `turnFeedState` returned
   `"hidden"` for a final turn with heard text but no translation —
   real spoken turns silently never rendered. (b) Registry dedup
   (lib/v5-outcome-ledger.ts) had **no time expiry**: the same
   sentence again minutes later, with no other committed speech on
   that direction, was dropped as duplicate forever. (c) New turns
   appended in arrival order, so a late-arriving earlier turn
   (sync throttle/rescue/late final) rendered after later turns —
   "latest" card wasn't latest. (d) Auto-scroll respected
   `transcriptBehind` even for new finals, leaving the newest turn
   below the fold. Rate budget itself was already guarded
   (speculative 4/min/dir; 23/min total vs Groq 30/min) — the losses
   were the deletion/hiding/dedup paths above, plus rescue only
   covering heard-final turns (interim-only rows were deleted
   before rescue could take them).
3. **Contradictory banners.** Quiet detection was "no translation
   **audio** for 10 s" — in Read-translation (text) mode translation
   never speaks, so the quiet note fired permanently ~10 s into
   every text call, stacked over the always-on real-time banner.
4. **Empty gap + hologram truncation.** `.transcript-panel` fixed
   `height: clamp(320px,52vh,640px)` while `.ref-feed-list` capped
   at 46vh — reserved empty space under a short feed. Holo stage
   fixed 120px, canvas flex-cropped, heard line `nowrap` ellipsis,
   translation clamp-1.
5. **`English:` prefix.** `twoLineFeedLines` formatted line 1 as
   `{LangName}: {heard}` inside the bubble (chip already shows EN).
6. **TTS very low, both sides.** No utterance anywhere set
   `volume` (relied on default); ducking correctly touched only raw
   audio (0.2 bed) but nothing pinned TTS at max. speechSynthesis
   volume caps at 1 — there is no software gain above it; remaining
   loudness is iOS routing (play-and-record session can sit on
   earpiece gain), which no web API overrides — see Residual.
7. **Host voice stops after a few minutes.** No voice-queue
   watchdog: an utterance whose `onend` never fires (iOS cancel /
   interruption leaves `speechSynthesis` **paused**), or a gate
   waiting on a sequence that never enqueues, queued all later
   speech silently while text kept landing. The speak safety
   timeout resolved the promise but never cancelled/resumed the
   wedged synth. Stall watchdog also early-returned while Live was
   up, and nothing resumed a suspended AudioContext.

## Fixes

- **Store hold semantics** (lib/transcript-turns.ts): interim
  patches never blank/shrink shown heard/translated text; final is
  authoritative (even if shorter) and immutable; empty final never
  erases a shown speculative; plain `remove` promotes shown
  translation to final / heard-only to failed+retry — only
  `removeForce` (true no-speech/bleed) deletes. Final heard-only
  renders **failed + Try again**, never hidden. Turns insert in
  engine-sequence order (v4-N/groq-N/sync-v4-N). No `Lang:` prefix
  in bubble text; leaked label prefixes stripped.
  `holdActionForDroppedTurn` + `shouldAutoScrollFeed` pure helpers.
- **Page** (app/page.tsx): dropped outcomes hold — promote-final /
  heard-finalise + bounded rescue / force-remove only no-speech &
  bleed — synced to the speaker's phone (`removeForce` through
  TurnSyncMessage, lib/peer.ts). New final/turn always pins feed
  to live; interim growth respects scroll-up. Quiet = remote
  speech arriving but no translation **final** for 12 s
  (`isTranslationQuiet`), clears on final; **one** derived banner
  (`deriveStatusBanner`) — quiet/failure override the real-time
  claim in the same box, separate note deleted.
- **Dedup expiry** (lib/v5-outcome-ledger.ts): registry duplicate
  only within 10 s (same window as V4 path); later repeat is
  genuine.
- **TTS loudness** (lib/v5-latency.ts constants, lib/call-webspeech.ts,
  app/page.tsx): `TRANSLATION_TTS_VOLUME = 1` pinned on every
  utterance (voice-over, Repeat, tap-to-hear hello), rate/pitch 1;
  raw duck bed `RAW_DUCKED_VOLUME = 0.2` single-sourced and tested
  ≤0.2 so translation always sits on top.
- **Voice watchdog** (lib/call-v4.ts, lib/call-webspeech.ts):
  stall tick (now independent of Live up/down) recovers a voice
  queue with no progress >15 s — cancel+resume synth, gate jumps
  to oldest pending, re-drain, diag event; suspended AudioContext
  resumed on tick. Speak path resumes a paused synth before and
  during each utterance; safety timeout cancels+resumes instead of
  leaving a wedged queue. Call never drops; engine switching
  unchanged (seamless rule).
- **Layout** (app/globals.css): `.ref-feed` height auto (feed caps
  46vh + scrolls) — no reserved gap; holo stage content-sized
  (min 148px), canvas fixed 72px slot (figure not cropped), heard
  + translated wrap to 2 lines at 390px.
- Latency gains untouched: speculative gate/cap, streaming,
  clause TTS, STT race, context, code-mix all as before.

## Tests

- NEW `tests/unit/v5-hold.test.mjs` (12 checks, in `test:unit`):
  hold/blank/shrink, remove promote/fail/force, final-visible,
  prefix strip, ordering/late-final, dedup expiry, banner truth +
  quiet signal, auto-scroll, TTS volume (source + constants),
  voice watchdog decision + wiring, layout CSS, and a **simulated
  10-minute soak** (150 turns both sides, speculative partials,
  rate-limit rescues, guard drops, stale blanks — every turn lands
  once, ordered, final, held). Failed before fix at check 1.
- Updated stale expectations: transcript-turns (prefix, final
  failed-visible, force-remove), v5-guest-stall (prefix),
  v5-latency D3 source assertion (hold semantics).
- `npm run test:unit`: **exit 0, all 16 suites green** (incl.
  v5-latency 33, NEW v5-hold 12 with 10-min soak).
- `npx tsc --noEmit`: **exit 0**. `npm run build`: **exit 0**.
- Playwright PT3 (translation-local 35 + v5-phase3 8 + session 15
  + v4 7 = 65, --project=local): **NOT completed** — stopped after
  ~21 min under VM load 16–23 (other agents); the only failures
  recorded were test **timeouts** (1b known flake, 1i, 1j, 1o),
  no assertion failures. Independent QA must re-run the 65 on a
  quieter VM before Preview — PT3 65/65 is NOT re-claimed here.

## Retest checklist (two phones, Preview after coordinator deploy)

1. Guest speaks English → Hindi appears while speaking, **holds**,
   refines in place, never vanishes; next turns append below,
   latest always visible without scrolling.
2. Repeat the same sentence after >10 s → it lands again.
3. Fast exchange 2 min → no missing turns; any failure shows
   "Translation unavailable — Try again", never silent loss.
4. Only ONE status banner; quiet text only if translation truly
   stalls while they speak; no `English:` inside bubbles.
5. No empty gap under feed; hologram figure + 2 lines readable
   at 390px.
6. **Both sides** hear translation clearly at normal volume
   (speaker on); raw voice dips under it, never over it.
7. **10+ minute continuous exchange both sides** — voice keeps
   flowing host + guest; if it ever stalls it recovers within
   ~15 s without dropping the call (diag: "voice queue stalled").

## Residual risks

- iOS earpiece routing under play-and-record can still cap
  loudness below speaker gain; web has no speaker-override API.
  Volume is pinned at max (1) everywhere — if still low on the
  phone test, next lever is audio-session type switching during
  TTS (mic is muted then), which needs on-device proof before
  shipping blind.
- Voice watchdog recovery cancels the wedged utterance; that one
  turn's audio may be lost (text holds, Repeat replays it).
- Promoted speculative finals (guard-dropped turns) carry
  partial-translation wording; final-quality re-translate is
  available via the held heard text only on retry paths.
- Phone test is the only proof for hold/loudness/long-call.

---

## Addendum — hold fix round 2 (QA conditions D1–D8, D10)

Independent QA (`QA-REPORT-2026-12-11-HOLD.md`, CONDITIONAL SHIP)
found three HIGH conditions plus mediums. This round fixes
D1–D8 + D10 on `justalk-v5`. No deploy, no merge, production
untouched, no provider spend. Latency paths (speculative
gate/cap, streaming, clause TTS, STT race, context, code-mix)
untouched.

- **D1 (HIGH) restart id collision.** Engine turn ids are now
  epoch-namespaced per session instance: `v4-<epoch>-N` /
  `groq-<epoch>-N` (`newEngineSessionEpoch` / `engineTurnId` in
  lib/transcript-turns.ts; epoch = fixed-width base36 ms +
  counter, so ordering across restarts stays chronological).
  Store ordering keys on (epoch, seq) incl. `sync-` ids and
  legacy bare ids; a restarted session's seq-1 turn appends
  after the old finals instead of colliding with the closed
  seq-1 turn and vanishing. Adoption of an id-less row
  repositions it by engine order (QA D9 item).
- **D2 (HIGH) voice watchdog.** Progress = utterance completion
  only; `enqueueVoiceOver` no longer resets the clock, so a
  wedged queue in a fast exchange can no longer mask recovery.
  The in-flight utterance and its expected duration
  (`estimateUtteranceMs`, chars-based, scales for condensed
  joined utterances) are tracked; recovery fires only past
  expected + 15 s stall, so legitimate long speech is never
  cancelled. Recovery keeps the single drain (never
  force-unlocks `voiceOverDraining`): wedged utterance →
  cancel+resume + release its await; incomplete clause entry →
  closed so the gate advances (no synth cancel, Repeat/hello
  safe); missing gate seq → jump only if that turn is terminal
  (a merely-slow earlier turn is never overtaken). One recovery
  action per stall window (cooldown, no repeated cancels).
- **D3 (HIGH) rescue sync + direction.** Rescue success now
  `sendTurnSync`s the final (heard + translated) to the
  speaker's phone, like failure always did; the wasted-POST
  path re-syncs terminal state. Own synced turns are never
  rescued: `rescuePendingTurns` returns for my own peer id, the
  gone-peer sweep skips it, `isRescuableHeardFinal` excludes
  `sync-` ids and guard-dropped turns, per-turn retry is
  hidden/guarded on own turns — no wrong-direction rescue.
- **D4 failed hides speculative.** `twoLineFeedLines` keeps a
  shown speculative on a failed turn; the feed renders it with
  "Translation may be incomplete — tap to retry" under it.
- **D5 guard-drop resurrection.** Duplicate/quiet-speech are
  terminal `guard-drop`: row removed + tombstoned (page set,
  synced removal tombstones the receiver's sync id), never
  promoted, never rescue-POSTed. Queue-shed/STT-fail/stale keep
  hold/promote/rescue (real speech, seamless rule).
- **D6 length-only hold.** Interim patches carry a monotonic
  `patchSeq` (speculative captured at request start, streaming/
  heard at emission, synced to the speaker phone). A stale
  interim (seq not newer than shown) never replaces fresher
  text, however long; finals remain authoritative.
- **D7 banner.** Quiet recomputed every tick in both
  directions (clears when the peer stops speaking / a final
  lands / failure takes over — no latch); interim heard growth
  suppresses quiet mid-long-sentence. Failure text is
  mode-truthful: "hearing them directly" only when true
  (chainDead fail-open or text mode), muted wording in
  translated/moderated liveFailed. Exactly one failure
  message: chain-dead OR live-error (retry count folded in),
  status banner hidden in failure state, remote-quiet never
  stacks over quiet/failure.
- **D8 bleed/no-speech.** Shown translation holds
  (promote-final) instead of force-delete; no shown
  translation removes cleanly heard-final or not (no stuck
  "Translating…"), tombstoned against late resurrection.
- **D10 branch builds standalone.** `components/holo/*`,
  `lib/holo-lane.ts`, `tests/unit/holo-lane.test.mjs` tracked
  (checked: no secrets). Clean checkout now builds + unit-runs.

### Tests (round 2)

- NEW `tests/unit/v5-hold2.test.mjs` (10 checks, in
  `test:unit`): D1 restart simulation + ordering + adoption,
  D2 masking/long-utterance/wedge + wiring, D3 sync/direction,
  D4, D5, D6 stale-longer, D7 latch/truth/stacking, D8, D10.
  Updated stale expectations: v5-hold holdAction policy,
  v5-seamless + v5-phonetest3 epoch turn ids.
- `npm run test:unit`: **exit 0, all 17 suites green** (incl.
  v5-hold 12, NEW v5-hold2 10).
- `npx tsc --noEmit`: **exit 0**. `npm run build`: **exit 0**.
- Playwright PT3 targeted rerun (session 3, session 4,
  translation-local 1b; load ~1.3–4.4): **session 3 passed,
  1b flaky-passed on retry (60 s timeout first attempt),
  session 4 failed both attempts** — same signature as QA
  (`peer-speaking-dot` not visible in 5 s at 390 px), a path
  this round does not touch. Full PT3 65 NOT re-run; 65/65 is
  NOT claimed. Session 4 still needs a quiet-VM rerun.

### Residual / re-QA focus

- Phone retest items 8–11 from the QA report (Retry mid-call,
  10-min fast exchange + long utterance, forced dropped turn
  both phones, quiet banner clearing) remain the proof for
  D1/D2/D3/D7 on real devices.
- Duplicate/quiet guard-drop now removes a shown speculative
  row by design (QA D5 policy) — a misclassified genuine repeat
  loses its row; diag outcome records it.
- Speaker-phone per-turn retry is intentionally absent (the
  listener owns rescue direction); the failed state + held
  speculative still show there.
