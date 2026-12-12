# QA REPORT — JusTalk hold fix round (independent, adversarial)

Commit under test: `d9f53a6` on `justalk-v5`. Builder report:
`FIX-REPORT-2026-12-11-HOLD.md` — read, then verified against code,
tests, the Dec 11 phone screenshot, and my own probes. I did not
build this round. No deploy, no merge, production untouched, no
provider spend (all tests stubbed/local).

## Verdict: CONDITIONAL SHIP for Preview + phone retest

The core hold semantics are real and the phone-visible symptoms in
the screenshot (vanishing/shrinking bubbles, `English:` prefix,
contradictory banners, reserved empty gap, holo truncation) are
genuinely addressed in code. **Conditions before the Preview goes
to the user's phones** (fix round, then re-QA of those items only):

1. **D1 (HIGH)** — engine-restart turn-id collision silently drops
   new turns. The banner itself tells the user to tap Retry; after
   a retry (or failover + V4 restart) the feed freezes on old
   translations — the exact complaint being fixed.
2. **D2 (HIGH)** — voice watchdog can be masked indefinitely by
   normal turn flow, and can cancel legitimate long speech and
   double-drain. "Host voice stops after a few minutes" is not
   proven fixed; the masking path is the normal fast-exchange path.
3. **D3 (HIGH)** — rescue success never syncs to the speaker's
   phone; the speaker-side copy can be wrong-direction rescued or
   failed. One of the two phones still shows a stuck/wrong turn.

If the coordinator wants the phone retest *before* those fixes to
validate hold/loudness/layout in isolation, that is defensible —
but the retest must then not be read as proof on voice longevity,
and a Retry tap during it invalidates the feed evidence (D1).

## What was verified good

- **Hold (store):** interim blank/shorter patches never blank or
  shrink shown heard/translated; empty final holds a shown
  speculative; final replaces even when shorter and is immutable
  to late interim/remove (builder check 1 + my P12/P13 probes).
  Plain `remove` promotes shown speculative to final, heard-only
  to failed+retry; only `removeForce` deletes.
- **Final heard-only** renders failed + Try again, never hidden.
  Same-language empty final stays heard-only (P14).
- **Ordering:** new turns insert by engine sequence per peer;
  late finals land on their own turn, no duplicates (builder
  check 5). Cross-peer interleave is arrival-based (acceptable).
- **Dedup expiry:** registry repeat is duplicate at +10.0 s,
  genuine at +10.001 s (P9); prod call site passes epoch ms for
  both `audioEndMs` and `committedAt`, so the clocks match.
- **Auto-scroll:** new final/turn pins to live even when behind;
  interim growth respects scroll-up (pure helper + page wiring
  read; prev-count tracking survives rAF cancellation).
- **Banner:** quiet signal is now translation-final-based, so
  text mode no longer false-alarms permanently; quiet/failure
  override the real-time claim in the one status box. The old
  separate quiet note is deleted.
- **Prefix:** no `{Lang}:` in feed or holo lines (both render via
  `twoLineFeedLines`); leaked label prefixes stripped.
- **Layout CSS:** `.ref-feed` (same element as `.transcript-panel`,
  later in cascade) now `height:auto; min-height:0` — the reserved
  clamp gap is gone; feed list caps 46vh and scrolls. Holo stage
  content-sized (min 148px), canvas fixed 72px slot, heard +
  translated wrap to 2 lines. Not re-measured in a live 390px
  render by QA — phone retest item.
- **TTS volume:** all three `SpeechSynthesisUtterance` sites in
  the repo (voice-over via `speakWithSpeechSynthesis`, Repeat,
  tap-to-hear hello) pin `volume = TRANSLATION_TTS_VOLUME = 1`,
  rate/pitch 1. Orpheus/Live audio buffers connect direct to
  destination (gain 1). Raw voice is muted (0) in
  translated/moderated, duck bed 0.2 otherwise. No software gain
  above 1 exists — builder's iOS-routing residual stands.
- **Paused synth / AudioContext:** speak path resumes before and
  during each utterance; safety timeout cancels+resumes; V4 stall
  tick resumes a suspended AudioContext (the shared ctx) every 1s,
  independent of Live up/down.
- **Latency gains intact:** diff touches no speculative
  gate/cap, streaming, clause-TTS, STT race, context or code-mix
  constants/logic (diff inspected). One added cost: guard-dropped
  heard-only turns now fire a bounded rescue POST (see D5).

## Defects

### D1 HIGH — Engine restart reuses turn ids; new turns silently dropped, feed shows old translations
`CallV4Session.turnSeq` starts at 0 per session (`lib/call-v4.ts:818`),
ids are bare `v4-N` (Groq: `groq-N`), transcript persists across
sessions. Retry translation (`app/page.tsx:6866`, the button the
failure banner directs the user to), failover→V4 restart, and
retarget-failure restart all mint a fresh session whose `v4-1…v4-N`
collide with existing final turns. The store drops patches for a
final turn by id. Probe P4: old finals v4-1..3 + new-session v4-1
heard-final and translated-final both `dropped:true`, rows
unchanged. Every new turn is lost until the new sequence exceeds
the old turn count — after a long call, dozens of turns. Voice
still speaks (engine-internal), text frozen on old turns: exactly
"shows old translations and misses some." Pre-existing, but this
round's ordering/hold claims assume monotonic ids, and the new
failure banner actively routes users into Retry. Fix direction:
namespace ids per session instance (or seed seq from existing
turns) on both engines + sync ids.

### D2 HIGH — Voice watchdog: masked by enqueues; cancels legit long speech; concurrent drain
- `enqueueVoiceOver` resets `lastVoiceProgressAt`
  (`lib/call-v4.ts:2074`). A wedged drain with finals arriving
  every <15 s — a normal fast exchange — never triggers recovery.
  Probe P11b: wedged queue + enqueue/10 s for 10 min → watchdog
  never fires. Progress must mean drain progress (part spoken /
  entry closed), not arrivals. (`enqueueVoiceClause` does not
  reset it — inconsistent.)
- No in-flight utterance exemption: a part (or condensed ≥3-turn
  joined utterance, which also gets no progress update after) 
  speaking >15 s with anything pending triggers recovery:
  `speechSynthesis.cancel()` cuts legitimate speech mid-sentence,
  and `voiceOverDraining=false` while the old drain is still
  awaited lets a second drain run concurrently (double-speak /
  gate races). Probe P11: recovery decision true for a healthy
  long utterance.
- Gate jump to oldest pending can speak later turns ahead of a
  merely-slow earlier turn (order inversion), and recovery
  against an incomplete clause entry re-cancels the synth every
  15 s, which can kill a user-triggered Repeat/hello.

### D3 HIGH — Rescue outcome not synced; speaker phone stuck or wrong-direction rescued
Hold-failed path: heard-finalise syncs to the speaker, then
`catchUpPendingTurns` rescues on the listener. Rescue **success**
(`app/page.tsx` rescuePendingTurns) updates the local turn but
never `sendTurnSync`s the final (failure does sync — lines
4641/4666; success has no sync call). The speaker's copy stays
"Translating…" — and the lag-watchdog gone-peer sweep treats the
speaker's own synced turn (own peerId not in `peersRef`) as
rescuable after 6 s, translating it into the speaker's **own**
language and closing it, or marking it failed and syncing that
back. Builder claim "synced so the speaker's phone holds the
same turn" holds for promote/remove/heard-finalise only.

### D4 MEDIUM — Terminal failure hides a shown speculative translation
`failed:true` wins in `turnFeedState` and `twoLineFeedLines`
returns heard only. Probe P2: shown Hindi speculative → failed
patch → bubble replaced by "Translation unavailable", text still
stored but invisible. Reachable via rescue exhaustion and via
`dropped-translate-failed` with heard-not-final (immediate fail).
A read translation vanishing is the original complaint; failed
state should keep showing the speculative under the retry block,
or promote it.

### D5 MEDIUM — Guard-dropped turns resurrect via rescue/promote
`holdActionForDroppedTurn` removes only no-speech/bleed. A
`dropped-duplicate` or `dropped-quiet-speech` (hallucination
guard) turn with heard-only row is heard-finalised and
rescue-translated into the feed — resurrecting exactly what dedup
and the quiet guard suppressed; with speculative shown it
promotes to a duplicate final card. Also adds rescue POSTs
against the free-tier budget the latency round guarded. Outcomes
need per-class policy (duplicate/quiet/stale ≠ queue-shed/STT-fail).

### D6 MEDIUM — Hold guard is length-only; longer/equal stale text replaces fresher
Interim patches replace shown text whenever not shorter. Probe
P1: fresh "हम कल शाम पाँच बजे मिलेंगे" replaced by longer stale
"…मिलेंगे नहीं". "Shows old translations" is only fixed for
blank/shorter stale results; there is no sequence/freshness
ordering on interim patches for the same turn.

### D7 MEDIUM — Quiet banner latches; failure banner can lie; alerts still stack
- `rawFallback` (quiet) clears only on a translation final /
  speaking / retry / mode-to-call. If the peer simply stops
  speaking, isTranslationQuiet goes false but nothing clears the
  latch — "translation is quiet right now" stays indefinitely.
  Also false-positives mid-long-sentence (13 s since last final
  while still speaking, P10b).
- `deriveStatusBanner` failure text says "you're hearing them
  directly" in translated/moderated too; with liveFailed but no
  chainDead the raw voice is still muted — a lie in exactly the
  mode the builder fixed for quiet.
- "Exactly one message" is not true in failure state:
  chain-dead/live-error alerts render above the status banner
  saying the same thing; remote-quiet note can stack with quiet
  in text mode.

### D8 MEDIUM — Bleed/no-speech force-remove deletes shown rows; heard-final no-speech row sticks open
Probe P3: bleed outcome with a shown translation → remove →
force-delete. If the bleed/no-speech classification is a false
positive on real speech, a read turn vanishes (the store-level
hold net is bypassed by `removeForce`). Conversely page skips
removal when `turn.heardFinal`, so a heard-final no-speech/bleed
row is left open "Translating…" forever (P16) — rescue sweep may
eventually translate it, contradicting the guard.

### D9 LOW — Adoption ordering, prefix false-positive, blank line, dedup edge
- Id-less open turn adopted as v4-1 stays after existing v4-2
  (P5: order [v4-2, v4-1]) — insertion ordering bypassed.
- Prefix strip eats genuine content ("English: my favourite
  subject…" → loses "English:", P8) and only strips one label
  (P8b). Acceptable trade-off, note it.
- Final with translated but empty heard renders a blank first
  line (P7: ["", "नमस्ते"]).
- Dedup expiry uses latest prior incl. failed entries: old commit
  + recent failed entry makes a genuine repeat at +54 s a
  "duplicate" (P9).
- Promoted speculative locks partial wording: late real final is
  dropped (P12), and the unspoken remainder is never voiced
  (skipVoiceOverSeq completes clause parts only) — text holds,
  voice incomplete. Builder residual covers wording, not voice.
- Repeat TTS in text mode is not ducked (raw at full under it).

### D10 MEDIUM (process) — Branch alone does not build; soak overclaimed
`components/holo/*`, `lib/holo-lane.ts`, `tests/unit/holo-lane.test.mjs`
are untracked yet imported by `app/page.tsx` and required by
`test:unit` (pre-existing since the holo round). A clean checkout
of `justalk-v5` fails build and unit; only this working tree
builds. Commit them or the Preview deploy source is not the
branch. Builder's "simulated 10-minute soak" is store-only:
alternating peers, finals always land, no page outcome handler,
no voice queue, no sync, no dedup registry — it does not evidence
voice longevity or cross-phone hold (D2/D3 live exactly there).
PT3 specs contain zero coverage of hold/banner/TTS/watchdog.

## Test evidence (QA run)

- `npm run test:unit`: **exit 0, all 16 suites green** incl.
  v5-latency 33, v5-hold 12. (Under VM load; ~2.8 min.)
- `npx tsc --noEmit`: **exit 0**. `npm run build`: **exit 0**
  (working tree, incl. untracked holo files — see D10).
- Adversarial probes P1–P16 (own script against the compiled
  store/helpers): results cited per defect above.
- Playwright PT3 65 (`--project=local` translation-local 35 +
  v5-phase3 8 + session 15 + v4 7; session 2 skipped by design),
  VM load 9–19 throughout: first run completed 63/64 runnable
  (service restart killed it during the last test, V5-S3) —
  44 passed, 13 flaky (1j, 1q, 1s, 1t, 1y, 1ac, 1ag, 1ah, V4-1,
  V4-3, V4-4, V4-5, V5-D3-primary), 6 failed both attempts
  (session 3, session 4, 1b known flake, 1v, V5-D1, V5-S1).
  Targeted rerun of those 6 + V5-S3: 1v and V5-S3 passed,
  V5-D1/V5-S1 flaky-passed, session 3 / session 4 / 1b failed
  again. **Combined: 46 passed, 15 flaky, 3 failed, 1 skipped
  of 65.** Failures are timeouts / visibility waits under load
  (session 3: 60 s test timeout with call established; session 4:
  `peer-speaking-dot` not visible in 5 s; 1b: known load flake,
  both attempts 1.0 m timeout) — none asserts hold/banner/TTS
  behaviour, and the hold diff touches none of those paths, but
  PT3 65/65 is **not** claimed and session 3/4 should be re-run
  on a quiet VM before Preview to close them out.

## Phone retest (after D1–D3 fix + Preview deploy)

Builder's 7-item checklist stands, plus:
8. Tap **Retry translation** mid-call, keep talking 2 min — new
   turns must keep landing on both phones (D1).
9. Fast exchange, turns every ~5–10 s for 10+ min — voice must
   keep flowing both sides without a >15 s silence gap needing
   recovery; one long 20 s+ spoken translation must not be cut
   mid-sentence by the watchdog (D2).
10. Force a dropped/failed turn (e.g. brief network loss) —
    speaker's phone must show the same final/failed state as the
    listener's, never stuck "Translating…" or own-language text
    (D3).
11. Stop speaking for 1 min after a quiet banner — banner must
    clear, not latch (D7).

Production untouched. No deploy made by QA.
