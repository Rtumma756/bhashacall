# Independent QA — JusTalk Astra Preview (Dec 20, 2026)

Preview: https://bhashacall-5t6pg42ih-rtumma756.vercel.app (loads, crawled 03:28 UTC)
Commit: 3ac89b8 · Workspace: ~/workspace/bhashacall-hardening-20261220

## Verdict: NO SHIP (Preview) — 1 blocking defect

NOT fixed. No live call was run (no live-browser in this QA seat);
Rakesh realtime phone verdict remains final proof. No promotion.

## Blocking defect

**D1 (HIGH) Validation gateway does not gate the Groq fallback engine's TTS.**
`lib/call-groq.ts` has no `validateHeardText`/`validateTranslatedText` call.
In `deliverTurn` (~line 686-695) the engine emits heard-final, translates,
emits translated-final, then `voiceOver(translated)` unconditionally.
The page callback gateway (`app/page.tsx` Groq `onTranslatedText`) can only
withhold display/sync and mark Delayed — it cannot stop the engine voicing
the rejected text. Same on the heard side: page retracts an exact-x2/loop/
credit heard final, but the engine still translates and voices it.
Result on the fallback engine: a loop/x2/script-leaking final is **spoken**
while the feed shows Delayed and rescue re-translates — exactly the
hallucination-voiced failure the gateway exists to prevent, and a possible
double-voice against the rescue result. QUALITY-BAR #70(4) claims gateway
"interim+final both sides at store + engine + Live callbacks" — Groq engine
is not wired. Fix: gateway in `call-groq.ts` before heard-final emit /
translate / voiceOver (heard x2 default reject, no confirm leg there),
mirroring `call-v4.ts`; add a unit check asserting the wiring + no voiceOver
on reject.

## Minor / residual (non-blocking alone)

- **D2 (MED)** V4 final gateway-reject (`call-v4.ts` translateAndDeliver)
  calls `skipVoiceOverSeq`, which *completes* the entry — queued streamed
  clauses still speak (`clearQueuedVoiceClauses` not called, unlike the
  429-reset path). Interim gateway limits the damage (loop/credit withheld,
  x2 deduped, script stripped), and rescue is text-only, so no duplicate
  TTS was proven; but a rejected final's queued clause should be cleared.
- **D3 (LOW)** Scheduler priority inversion: a final sleeping out its
  over-budget window is not in the queue, so a later retry fast-paths ahead
  of it (separate budgets; final still waits its window — delay, not drop).
  Pump wake timer is single: a budget-blocked final can delay a retry whose
  budget frees sooner. Neither drops a job.
- **D4 (residual, acknowledged)** Scheduler is per-device: two phones can
  each spend 8 finals/min against the shared 10 RPM key; alternate-leg +
  retry-after is the net. Peer-translated fingerprint suppresses a verbatim
  repeat during estimated playback + 2.5 s tail (probe: 15-word text
  suppressed at +6 s, free at +9 s) — concurrent-repeat trade-off, quotes pass.
- Translated exact-x2 final always rejects, incl. a genuinely repeated
  sentence (rescue re-translation will reject again → terminal failed).
  This is the documented #69/#70 trade-off, not counted as a defect.

## Verified pass

- **Mic open / overlap:** `micTrackEnabled` ignores voiceOverPlaying;
  probe: translated+voice-over = true, moderated/floor-theirs = false
  (only user mute + moderated floor hold). No micHeldForAudibleTts in page.
- **Speculative 0:** SPEC_MAX_PER_MIN=0, speculativeMaxPerMin=0 at 1/2/3/6
  participants, client gate returns early, route refuses speculative with
  429 speculative_disabled + Retry-After 60 (stale client cannot burn budget).
- **Scheduler 8/2:** FINAL 8 + RETRY 2 = 10, ≤2 in flight, finals before
  queued retries (suite 1b order final-1, final-2, retry-1), over-budget
  waits out rolling window, never drops. Wired in call-v4, call-groq, page rescue.
- **429:** V4 alternate-leg from first retry (skipGroq), retry-after from
  header/body/stream event, floor backoff capped 30 s, Delayed emitted +
  synced, retry even after streamed interim (clause state reset first),
  bounded attempts → terminal failed; rescue parks on retry-after (≤30 s),
  alternateLeg on attempt >1. Groq engine retries bounded with Delayed
  (same route; chain legs internal; route sends no retry-after — backoff floor applies).
- **Late reconcile / no dup:** store probe — failed row + late translated-final
  reconciles to complete; exact re-delivery dropped; second different final
  after reconcile dropped; one row throughout.
- **Watchdog:** Delayed at 4 s (heard-final + interim), interim promote+rescue
  8 s, heard-final fail 45 s, own-copy fail 30 s, shown-translation close 15 s;
  feed renders "Delayed — retrying…" (feed-turn-delayed), delayed syncs to speaker.
- **Gateway interim/final (V4 + page + Live callbacks + store + rescue):**
  script interim stripped/all-foreign withheld, all-foreign final rejects,
  quoted foreign word in target final passes, x2 interim dedupes / final
  rejects (V4 heard confirm-pass exempt), loop/credit withhold→reject,
  stock heard interim withheld / final to evidence guard, code-mix passes.
  (Groq engine exception = D1.)
- **Bounded closure:** 6 s checkpoint / 2.5 s no-progress (interim-text only)
  wired in V4 tick + Groq tick (checkpoint); silence/max-age/roll-silent kept.
  Gemini4/Live closure relies on page watchdog promote (residual).
- **Genuine repeat/quote (echo fingerprint probes):** verbatim concurrent
  suppresses; verbatim at +4 s/+8 s after peer-source anchor passes;
  "yes + verbatim", "verbatim + yes", 2-new-word quote, code-mix quote,
  short repeat all pass (containment < 0.90 / matched < 4).
- **Regression:** `npm run test:unit` exit 0 (161 s, full suite incl.
  astra-dec20 7/7, dec20-evening 7/7, dec20-hardening 11/11);
  `npx tsc --noEmit` clean; tree clean at 3ac89b8 before this report.

## Required before SHIP PREVIEW

Fix D1 (+ D2 clause clear while there), rerun full unit suite + tsc,
new Preview, independent re-QA. Then Rakesh realtime verdict — not fixed
until it passes; no promotion on QA evidence alone.
