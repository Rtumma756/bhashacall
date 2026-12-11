# QA REPORT — JusTalk latency-first build (Dec 11, 2026)

Independent QA (did not build it). Branch `justalk-v5`, builder HEAD
`e92e5db`, parent `e08e6c2` (guest-stall fix). Production untouched;
nothing deployed/pushed/merged; no product code edited. Hologram files
left untracked. Builder claims in `FIX-REPORT-2026-12-11-LATENCY.md`
were re-verified by execution, not taken at face value.

## Verdict: NO SHIP

The latency mechanisms mostly work as wired (speculative gate,
streaming/reset, STT race, context, clause splitter — all executed
below), and unit/tsc/build are green. But two HIGH defects break
standing contracts the user explicitly set — a turn's voice can be
silently orphaned by the new voice-gate skip, and the rescue-first
change re-opens indefinite "Translating…" in two reachable paths
(the exact guest-stall screenshot shape). Fix D1+D2, re-QA those
paths, then this is a conditional ship pending the phone test.
Latency itself is NOT phone-proven and the <600 ms partial target
still fails on every measured free leg (see latency table).

## Test execution (verbatim)

- `npm run test:unit` — exit 0 (130 s). All 15 suites green:
  voice-warmup PASS; translate-chain 26; gemini-client 10;
  transcript-turns 18 scenarios; diag-pairing 3 lines; no-speech
  pass; v4-engine 30; V5 LID 16 (manifest 8/8 dominant, 7/7
  switches, 75/75 words, LID P95 0.164 ms); v5-scorer 8;
  V5 Phase 3 47; v5-seamless 10 scenarios; holo-lane 8;
  v5-phonetest3 4 scenarios; v5-guest-stall green (guard burst
  60/min, hourly 2400); v5-latency 24 checks.
- `npx tsc --noEmit` — exit 0, no output.
- `npm run build` — exit 0, Next 16.4.6, compiled 19.7 s,
  TypeScript 7.8 s, 20 routes incl. `/api/v4/translate`.
- Playwright `tests/v4.spec.ts --project=local` — exit 0,
  **5 passed, 2 flaky, 0 failed, 0 skipped (10.0 m)**. Flaky:
  V4-4 and V4-6, both first-attempt `hook condition not met in
  15000ms` in `startV4TextMode` with `screen:"ended"` before any
  assertion ran (setup/load shape, same as known VM history);
  both passed on retry #1 (32.4 s / 32.3 s). NOT a clean 7/7
  single run — stated plainly. V4-5 (lag-watchdog rescue, the
  builder's earlier failure) passed first attempt (1.1 m).
- Playwright `tests/translation-local.spec.ts` + `tests/v5-phase3.spec.ts`
  `--project=local` (one invocation, 43 tests): the VM service
  restarted ~52 m in (SIGTERM) during V5-D3-nonprimary's retry;
  the 6 unfinished/failed tests were re-run in isolation
  (13.8 m, exit 1). Combined honest counts:
  - translation-local (35): **25 passed clean, 8 flaky
    (1j/1o/1q/1t/1v/1y/1ac/1ag, all retry-pass, timeout shapes),
    2 failed, 0 skipped.** Failures: 1c fast assertion (32–59 ms,
    deterministic — D8) and 1b timeout (1.0 m × 4 attempts across
    suite + isolation, `locator.click: Test ended` at the second
    Text-only switch — actionability/timeout shape under extreme
    VM load, not a fast assertion; unresolved, needs a quiet-VM
    re-run, cannot be claimed passing).
  - v5-phase3 (8): **4 passed clean (D2, D2-control, D3-primary,
    S2), 4 flaky (D1, D3-nonprimary, S1, S3 — all eventually
    passed on retry/isolation), 0 failed, 0 skipped.**
  No clean single-run green for either spec — stated plainly.
- QA harness `v5-live-proof/qa-latency-2026-12-11.mjs` — exit 0,
  **12 PASS, 6 defect probes** (stubbed legs only, no provider
  calls). Two harness bugs were found and fixed during QA
  (epoch-0 sentinel times; stream pull enqueue+error in one pull)
  — test-only, documented in the harness run log.
- PT3 baseline: the 65/65 was the phone-test-3 repro script
  (`v5-live-proof/repro-phonetest3.mjs`, mode-switch checks), not
  a Playwright count. It was not re-run this round (it targets a
  prod build; this round is local-only). Regression verdict vs
  PT3 therefore rests on the Playwright local suite + unit suite
  above: no PT3-covered behaviour (4 modes, pairing, watchdog
  rescue, dedup, silence gate) regressed in what was executed,
  except the new defects D1–D4 below, which PT3 did not cover.

## Targeted execution results

- **Speculative partial:** gate executed — ≥4 words or clause
  punctuation, ≥2 new words, 1100 ms gap, 8/min cap, 429 shed,
  turn reset keeps cap (unit + harness). Server `speculative:true`
  → `groqOnly` executed: OpenRouter never called on speculative
  failure (harness + unit). Speculative failure is silent in
  `maybeSpeculate` (catch-all, no budget call — source + unit).
  Final replaces interim via `translatedFinalIds` guard (source).
  Gaps: D3, D7.
- **Streaming:** NDJSON delta/reset/done/error assembly executed;
  mid-stream Groq death → reset + OpenRouter whole delta executed
  (harness); pre-token failure → fallback whole (unit); JSON mode
  still returns assembled text (harness); `reasoning_effort:"low"`
  + `stream:true` captured in stubbed request body (harness);
  400-retry-without-param executed for stream, non-stream, and
  translate-chain legs (unit). Client keeps partial on screen on
  reset (source: no empty interim emit). Gap: D4, D7.
- **STT race hi/en:** first-success-wins + loser abort executed
  with timing (stub winner 51 ms vs 600 ms loser); all-fail →
  null, caller then runs OpenRouter (source); te/gu and
  `confirmOnly` stay serial, silence gate `shouldSendToOpenRouter`
  intact, every chunked leg sends `language:"auto"` (≥4 sites,
  source-asserted in harness). Live session `languageCodes: []`
  unchanged.
- **Overlap:** translate tail is detached from the serial STT pump
  (`void this.translateAndDeliver(...)`), page writes by turn id;
  translation-local 1a (lagged pairing) passed in 11.0 s. Turn 2's
  heard-final is not blocked by turn 1's translation; voice order
  is sequence-gated — except D1.
- **Catch-up:** `rescuePendingTurns` parallelised with
  `Promise.all`, claims taken synchronously in the map callbacks
  (source-verified); bounded attempts (3), backoff 5 s×2^n, 429
  park 60 s unchanged. Terminal-fail on exhaustion exists — but
  two paths never reach it: D2. Filler 0-POST contract: final
  filler still terminates pre-translate, but speculative partials
  bypass it: D3.
- **Context:** both-sides last-4, speaker-tagged, ≤90 chars/line
  executed; pronoun case prompt capture executed — stubbed model
  request carried `[Peer] Rahul ko file bhejni hai …` + `[Me] …`
  lines, code-mix instruction, `reasoning_effort:"low"`,
  prompt 801 chars total with 4 context lines (208 chars).
  Context+LID micro-cost 0.046 ms/turn (1000 iters) — off the
  critical path as claimed. Route caps slice(-4)/160 chars both
  routes; shared `buildInterpreterPrompt` in both routes
  (unit source-assert).
- **Interim label:** native-script Hindi/Telugu/Gujarati mixes
  label dominant hi/te/gu (executed); interim carries
  `detectedLang` + pre-assigned turn id, so the Hindi-under-English
  / "English: English" shape is fixed for native script. Roman
  Hinglish still labels dominant `en` (case 1, 5 below) — label
  only, translation unaffected, builder disclosed this.
- **Clause TTS + hold cut:** clause scan order + remainder suffix
  executed; constants 8000→1500 ms hold, 300→150 ms confirm in
  both engines (source). Gate-advance on dropped seq: D1.
  No double-speak for same-prefix finals; revised finals: D4.

## Code-mix 8 cases — meaning NOT live-tested (no keys)

No provider keys exist in the VM env (checked names only:
GROQ/OPENROUTER/GEMINI keys absent; no `.env`). Per instructions,
no OpenRouter credit was spent and no live Groq calls were made.
Meaning verification is therefore prompt/stub-level only: the
shared interpreter prompt (code-mix instruction, exact meaning,
keep names/numbers, no untranslated fragments) is captured in
stubbed requests, and LID labelling was executed per case:

| # | Case | LID dominant | codeSwitch |
|---|---|---|---|
| 1 | hi→en "Kal meeting hai, please time par aa jana, boss naraz hoga." | en | true |
| 2 | hi→en "मुझे कल office जाना है, file ready रखना।" | hi | true |
| 3 | en→hi "I will reach kal subah, tension mat lo." | hi | true |
| 4 | en→hi "Please send the report, mujhe abhi chahiye." | en | true |
| 5 | hi→en "Rahul ko 500 rupees de dena, kal tak." | en | true |
| 6 | te→en "నేను రేపు office కి వస్తాను, meeting ఉంది." | te | false (borrowings absorbed) |
| 7 | gu→en "કાલે meeting છે, તમે time પર આવજો." | gu | false (borrowings absorbed) |
| 8 | en→te "Traffic chala ekkuva undi, I will be late by ten minutes." | en | **false** |

Expected meanings for phone/live verification are exactly as in
the fix report (tomorrow's meeting/be on time/boss angry; office
tomorrow/file ready; tomorrow morning/don't worry in Hindi;
send now; Rahul + 500 preserved; office tomorrow/meeting;
meeting tomorrow/come on time; Telugu rendering, ten minutes
preserved). Case 8 is D5: Roman Telugu is not detected as a code
switch, so into an English target the same-language guard would
pass it through untranslated.

## Defects

### D1 HIGH — voice-gate skip poisons an uninitialised gate; slow/first turn's voice orphaned
`terminateTurn` now calls `skipVoiceOverSeq(seq)` for every
non-delivered outcome (lib/call-v4.ts). `skipVoiceOverSeq` lazily
sets `voiceOverNextSeq = seq` when null — even if an earlier
sequence is still translating. Repro: spoken mode, turn seq1
flushes, translate takes >~1 s (normal: median ~500 ms server +
network; short turns have no early clause); the next silent
window flushes seq2 (~600–950 ms later, recorder slices silence),
terminates `dropped-no-speech-detected`, skip(2) sets gate=2,
drain advances to 3. Seq1's clause/final then enqueues into
`voiceOverPending[1]`, which the drain (waiting on 3) never
reaches: **the translation is shown but never spoken,
`onPlayed` never fires, the turn record never reaches
`delivered`.** Executed as a state-transition simulation in the
QA harness (probe: `nextSeq=3, seq1 pending=true`). The builder's
"fixed latent wedge" claim is inverted for the first/slow turn.
Fix direction: initialise the gate at session start / first
record creation, or only skip sequences the gate is actually
waiting on (`seq === voiceOverNextSeq` chain), never jump it
forward past outstanding earlier sequences.

### D2 HIGH — rescue-first re-opens indefinite "Translating…" (guest-stall contract)
Engine translate failure no longer terminal-fails a heard-final
turn; it defers to bounded rescue (app/page.tsx onTurnOutcome).
Two reachable paths never reach rescue exhaustion:
(a) **Declared languages match** (`from === to`, e.g. both sides
declared English, peer speaks Hinglish — the code-mix case):
`rescuePendingTurns` early-returns `if (!from || from === to)`,
so no rescue attempt, no failed UI, no retry button — the turn
sits in "Translating…" indefinitely. Source-asserted in harness.
(b) **Backoff/park + fail-over:** rescue attempt 1 fails (429 →
60 s park, or backoff), the V4 session then fails over to Groq
(`rec.v4 = null`); the lag watchdog only rescues peers with
`rec.live || rec.v4`, so nothing re-fires rescue after the park
expires. Same indefinite spinner, no retry affordance.
Fix direction: rescue must run (from:"auto") even when declared
languages match if the turn was being translated; and a parked/
backed-off rescue needs a timer or watchdog coverage independent
of which engine is currently up — or terminal-fail at defer time
when rescue cannot be guaranteed to re-fire.

### D3 MEDIUM — speculative partials bypass filler/same-language/bleed/dedup guards
`maybeSpeculate` checks neither `isFillerOnly` nor
`detectedLang === targetLang` (harness probe:
`shouldSpeculate("um um um um") === true`). Consequences:
filler partials now cost translate POSTs (guest-stall contract
was filler = 0 POSTs); pure target-language partials burn Groq
budget translating English→English; and a turn whose final is
dropped (filler/dedup/bleed/quiet) leaves its interim heard +
speculative translated row open in the feed forever (page outcome
handler only terminal-marks translate failures; open turns are
never filtered out) — a stale LIVE row that never closes.

### D4 MEDIUM — reset/revised final: opening clause never voiced
Clause state (`clauseScanFrom`, `spokenPrefix`) is not reset when
the stream resets: the client `translate()` keeps the partial on
screen and the replacement delta re-enters `onInterim` with the
old scan offset, so a tail clause can enqueue while the
replacement's opening is skipped; `unspokenRemainder` then
returns only post-first-clause text (harness probe:
`unspokenRemainder("Tomorrow I will come. Then we talk.", …) ===
"Then we talk."`). No double-speak, but the opening meaning is
spoken only in the abandoned wording — or not at all if the
clause hadn't actually played yet. Text transcript is correct;
voice loses the opening.

### D5 MEDIUM — Roman Telugu/Gujarati code-mix not detected as code switch
Case 8 executed: dominant `en`, `codeSwitch=false`. Into an
English target, the same-language exemption does not fire and the
mixed turn passes through untranslated — against the Dec 11
requirement (mixed speech understood whatever pair is selected).
Roman Hinglish is detected (cases 1/3/4/5); Roman te/gu lexicon
coverage is the gap. Native-script mixes are fine.

### D6 LOW-MEDIUM — rate math sits over the Groq cap at normal pace
Normal pace both directions = 31 translate POSTs/min vs Groq
30 req/min per key (harness arithmetic), before rescue and other
routes sharing the key; fast pace 46/min. Speculative sheds only
after a speculative call itself 429s — a final can be the call
that 429s first. Guard recalibration (burst 60/min, hourly 2400,
per route key) is arithmetically consistent with the new traffic
but loosens the abuse bound 2–4× on every expensive route
(stt-live/stt-openrouter included), and parallel rescue has no
concurrency cap (N pending turns = N simultaneous POSTs).

### D7 LOW — speculative/streaming edge cases
1100 ms speculative gap resets at turn flush (harness probe:
next-turn partial 200 ms later speculates; 8/min cap still
binds). A stale speculative result can overwrite a streaming
final's interim (guard is only `translatedFinalIds`). NDJSON/SSE
parsers drop a final line without trailing newline (harness
probe; route/Groq normally newline-terminate). Any Groq 400
(not just the parameter) retries once, doubling that leg's cost.

### D8 MEDIUM — regression suite red: stale source assertion (1c) + unresolved 1b timeout
`tests/translation-local.spec.ts` 1c asserts the old prompt phrase
"use the conversation context to resolve what it refers to" in
`app/api/groq-translate/route.ts`; the builder replaced it with
the shared `buildInterpreterPrompt` and did not update the test
(builder disclosed translation-local was not run). Fast,
deterministic failure (32–59 ms, both attempts, suite +
isolation) — a test bug, fix is to assert the shared builder /
new phrase. 1b (V4 first in every mode) timed out on the second
mode-switch click in all 4 attempts; shape is load/actionability,
other mode tests passed, but it is NOT passing and must be
re-run on a quieter VM before any ship claim.

## Latency — stage budget before/after vs targets

Targets (V5-PHASE3-BASELINE.md): interim hi/en first translated
audio <1.5 s, lag <2 s; te/gu first audio <5 s, lag <2 s; end
set partial <600 ms, first audio <1.5 s, lag <2 s all languages.
Measured legs are baseline/probe figures; "after" is arithmetic
on constants + stub timings — **no end-to-end clock was measured
this round; phone/live proof still owed.**

| Stage | Before | After (this build) | Evidence |
|---|---|---|---|
| Live first partial hi/en | 734 ms median | unchanged 734 ms | baseline bench n=9/10 — **fails <600 ms** |
| Live first partial te/gu | 1517 / 1581 ms | unchanged | baseline — fails <600 ms |
| Partial → translation visible | never (waited for flush) | speculative at ≥4 words + Groq JSON ~500 ms server median | gate executed; server median baseline/probe; time-to-4-words NOT MEASURED |
| Turn flush | 500 ms silence + 1000 ms min | 350 + 600 | constants, both engines |
| Late-final grace | 1500 / 500 ms, 100 ms poll | 700 / 250 ms, 50 ms poll | constants |
| Chunked STT hi/en (Live down) | serial live-chunk → OpenRouter → Whisper last, 8 s timeouts | live-chunk ∥ Whisper (~0.9 s) race, OpenRouter only if both fail | race executed (stub 51 ms); Whisper 0.9 s baseline |
| Chunked STT te/gu | serial, OpenRouter authority | unchanged (deliberate) | source; OpenRouter te 4124 ms / gu 3046 ms median whole-file |
| Translate server hi↔en | ~500 ms median, reasoning default, non-streaming | streaming first token + reasoning_effort low | wiring executed; **first-token and reasoning-low gains NOT MEASURED** (no keys) |
| TTS start | full text + hold ≤8000 + 300 confirm | first clause during stream + hold ≤1500 + 150 confirm | clause logic executed; iOS speechSynthesis onset NOT MEASURED |
| Context | last 2 own-direction | last 4 both sides, precomputed | executed; 0.046 ms/turn micro |
| Rescue catch-up | sequential | parallel, bounded 3 attempts | source; D2 holes |

Verdict vs targets: partial <600 ms **FAIL** everywhere measured
(unchanged by this build — it is a free-engine floor: Live
partials 734–1581 ms, OpenRouter batch-only). First translated
audio and conversational lag **NOT MEASURED** end-to-end in any
direction. Indicative hi/en sum (Live final ~305 ms + translate
~500 ms ≈ 805 ms before TTS onset) remains plausibly inside
1.5 s *if* TTS onset is small; speculative text should now be
visible during speech, which is the real user-visible win.
te/gu interim <5 s: OpenRouter STT alone is 4.1 s (te) of the
budget before translate+TTS — borderline at best; end-set
<1.5 s is unreachable on that leg. Floor statement: on free
engines, partial <600 ms and te/gu first-audio <1.5 s cannot be
met with any measured leg; hi/en first-audio <1.5 s is plausible
but unproven until a two-phone test clocks it.

## Code review pass (diff e08e6c2..e92e5db)

14 files. Pairing/dedup: turn-id pairing preserved, speculative
and interim share the pre-assigned id, final authoritative;
dedup unchanged except D3's open interim row. Budget: speculative
never counts toward failure budget and never reaches OpenRouter
(`groqOnly` both stream and JSON paths — executed); final
failure counting unchanged. Rate guard: D6. iOS voice pattern:
untouched (no webspeech/recorder files in diff). Hologram,
4-mode, layout: no holo/layout/mode files in diff; page.tsx
changes are context push, parallel rescue, rescue-first, session
context seeding only. `package.json` adds the latency unit suite
(and holo-lane, pre-existing untracked file — note: unit suite
depends on an untracked test file). Prompt compaction claim
checked: shared builder, context capped both routes.

## Passed / failed / blocked / not tested

- Passed: unit 15 suites exit 0; tsc exit 0; build exit 0;
  v4.spec 5 passed + 2 flaky; translation-local 25 clean + 8
  flaky; v5-phase3 4 clean + 4 flaky; harness 12 PASS.
- Failed: translation-local 1b (timeout, 4 attempts) + 1c
  (deterministic stale source assertion, D8); defects D1–D8
  above (D1/D2 HIGH).
- Blocked: live code-mix meaning + reasoning_effort quality +
  streaming first-token latency — no provider keys in VM, no
  credit spend authorised.
- Not tested: two-phone end-to-end latency, iOS clause-TTS
  prosody/onset, 350 ms silence splitting real speech,
  speculative flicker on revised partials, Groq 30/min behaviour
  in a real fast conversation, PT3 repro re-run.

## Remaining phone-test items

1. Two-phone hi↔en: speculative text appears mid-sentence;
   final replaces cleanly; first translated audio + lag feel.
2. Spoken mode first turn + a slow/short turn after silence —
   voice actually plays (D1 repro on device).
3. Both phones declared English, speak Hinglish; kill/429 the
   translate leg — turn must terminal-fail with retry, not spin
   (D2 repro).
4. The 8 code-mix sentences both directions, exact meaning,
   names/numbers (Rahul, 500, ten minutes) preserved.
5. Fast back-and-forth 2 min: no 429 stall of finals.
6. te/gu turn: total lag vs the 5 s interim bar.
7. Clause TTS on iOS Safari: gaps/prosody, no double-speak,
   Original-voice switch-back still enables audio.

## Recommendation

Fix D1 + D2 (both small, localised), add regression tests for
voice-gate ordering and rescue terminal paths, re-run v4.spec +
targeted harness, then Preview + phone test. D3–D5 should ride
the same fix round if cheap; D6/D7 can be tracked.
