# QA RE-REPORT — JusTalk latency fix round (Dec 11, 2026)

Independent RE-QA (did not build the fix round). Branch
`justalk-v5`, HEAD `b0616d3` (fix round) on `aea74e4` (QA NO SHIP)
on `e92e5db` (latency build). Production untouched; nothing
deployed/pushed/merged; no product code edited. Hologram files
left untracked. Builder claims in the fix-round section of
`FIX-REPORT-2026-12-11-LATENCY.md` were re-verified by execution:
the QA harness re-run plus own probes
(`v5-live-proof/qa-latency-reqa-2026-12-11.mjs`, new this round).

## Verdict: CONDITIONAL SHIP

All seven QA defects D1–D7 and D8's stale 1c assertion are fixed
and verified by execution below — the two HIGH contracts (voice
never orphaned; every heard-final reaches translation / failed UI
/ retry in bounded time) hold in every probed path. Conditions:
(1) the two-phone test (latency is still NOT phone-proven; see
latency table), and (2) translation-local 1b still fails under VM
load (timeout shape, same as the QA round — unresolved, needs a
quiet-VM re-run; it is NOT passing and is not claimed passing).
Two LOW residuals found by own probes (D5 lexicon tail; "The"
false code-switch) are documented, neither blocks Preview.

## Test execution (verbatim)

- QA harness `node v5-live-proof/qa-latency-2026-12-11.mjs` —
  exit 0, **19 PASS, 0 defect probes**. Code-mix case 8 now
  dominant=en codeSwitch=true. Race stub winner 51 ms;
  context+LID micro 0.038 ms/turn; normal pace 23/min vs Groq
  30/min.
- Own RE-QA probes `node v5-live-proof/qa-latency-reqa-2026-12-11.mjs`
  — exit 0, **14 PASS, 0 FAIL** (details per defect below;
  includes stubbed Groq legs, limiter execution, remove-patch
  execution, drain simulation).
- `npm run test:unit` — exit 0 (~90 s). All 15 suites green:
  voice-warmup PASS; translate-chain 26; gemini-client 10;
  transcript-turns 19 scenarios; diag-pairing; no-speech pass;
  v4-engine 30; V5 LID 16 (manifest 8/8 dominant, 7/7 switches,
  75/75 words, 0 false switches; LID P95 1.226 ms this run under
  load vs 0.164 ms QA round — still ≪ 60 ms budget); v5-scorer 8;
  V5 Phase 3 47; v5-seamless 10; holo-lane 8; v5-phonetest3 4;
  v5-guest-stall green (burst 60/min, hourly 2400); v5-latency
  33 checks.
- `npx tsc --noEmit` — exit 0, no output.
- `npm run build` — exit 0, compiled 17.9 s, TypeScript 4.6 s,
  20 routes incl. `/api/v4/translate`.
- Playwright `tests/v4.spec.ts --project=local` — exit 0,
  **5 passed, 2 flaky, 0 failed, 0 skipped (13.0 m)**, VM load
  9–11 during the run. Flaky, both retry-pass: V4-5 first attempt
  `hook condition not met in 15000ms` with `screen:"ended"`
  before any assertion (setup/load shape; retry 36.1 s pass —
  the rescue assertion itself passed on retry); V4-7 first
  attempt rescuedMs 21001 vs <20000 assert (timing under load;
  retry 54.9 s pass). NOT a clean 7/7 single run — stated plainly.
- Playwright `tests/v5-phase3.spec.ts --project=local` — exit 0,
  **4 passed, 4 flaky, 0 failed, 0 skipped (20.0 m)**, load up to
  ~17 mid-run. Flaky (all retry-pass, timeout/timing shapes):
  V5-D2 hook 60 s, V5-D3-nonprimary, V5-S1 22371 vs <15000,
  V5-S3 hook 30 s. Same 4-clean/4-flaky shape as the QA round.
- Playwright `tests/translation-local.spec.ts` targeted subset
  (1a/1b/1c/1e/1j/1ag) — exit 1, **4 passed (1a 18.9 s,
  1c 118 ms, 1e 14.8 s, 1ag 47.6 s), 1 flaky (1j, retry-pass
  52.7 s), 1 failed (1b, both attempts 1.0 m timeout,
  `locator.click: Test ended`)**. Isolation re-run of 1b once:
  **1 failed again** (both attempts; `dismissEarphone` timeout
  in helpers.ts). 1b has now failed in the QA round (4 attempts),
  this targeted run (2), and isolation (2) — always timeout/
  actionability shape under load 4–13, never a fast assertion,
  and the fix-round diff does not touch mode-switch code. Still
  unresolved: it must pass on a quiet VM before any ship claim
  that rests on it. The full 35-test translation-local suite was
  NOT re-run this round (load/time; QA round counts stand:
  25 clean + 8 flaky + 1b + 1c, with 1c now fixed — see D8).

## Per-defect status (executed, not builder claims)

### D1 HIGH voice-gate orphan — FIXED, PASS
Own drain simulation: gate init seq 1; silent seq2 terminates
while seq1 translates → gate stays 1, nothing spoken; seq3
completes first → still waits; seq1 clause+remainder land →
spoken order [seq1 clause, seq1 rest, seq3], delivered [1,3],
gate ends 4. Skip of already-passed seq is a no-op; silent
first turn skip(1) advances and seq2 speaks. Harness D1 PASS;
unit D1 check PASS. Below-gate safety net present in drain.

### D2 HIGH rescue terminal holes — FIXED, PASS
(a) Declared from===to: `isRescuableHeardFinal` takes no
declared-language input; stale boundary exact (5999 ms no,
6000 ms yes); final/empty/not-heard-final/wrong-peer all false.
Rescue body has no `if (!from || from === to) return`; POST
runs `from:"auto"` — declared-English Hinglish rescue runs.
(b) Park + fail-over: sweep calls `rescuePendingTurns` for
every peer with no `rec.live || rec.v4` gate, plus a peer-gone
sweep; runs on the 1 s call timer (`[elapsed]`), parked turns
skipped until `nextAt` then re-fire. Bounded: attempts 3,
backoff 5 s×2^n, 429 park 60 s; exhaustion marks failed +
syncs failed on both the safety-net and recordFailure paths.
V4-5/V4-7 rescue passed on retry; 1e lag-rescue exactly-once
passed clean; 1j dead-chain failed UI + Retry passed on retry.
Deferred builder note stands: a turn parked when the call ENDS
is not swept after hang-up (pre-existing shape).

### D3 MEDIUM speculative guards + stale row — FIXED, PASS
Guard order executed by source position: `speculativeBlockedReason`
(filler via `isFillerOnly`, same-language, code-mix + Roman
te/gu exempt) and bleed/dedup checks all precede
`recordSpeculativeCall` and the fetch — filler partial = 0 POSTs.
Remove patch executed: interim row removed by id; final row and
unknown id dropped, never removed. Page removes only
non-final, not-heard-final rows and syncs the removal;
guard-dropped finals never emitted heard-final (guards precede
`onHeardText(displayText, true)` in deliverHeardTurn), so no
stale open row and heard-finals stay rescue's. 1ag no-speech
0-translate passed clean.

### D4 MEDIUM reset opening clause — FIXED, PASS
Reset simulation: spokenPrefix/clauseScanFrom cleared, scan
from 0 voices replacement opening "Tomorrow I will come.",
remainder "Then we talk." — opening voiced once, whole.
Revised final without reset voices whole final; same-prefix
final voices suffix only (no double-speak). Wiring:
`onStreamReset` callback + `clearQueuedVoiceClauses(seq)` on
both reset and revised-final paths, so queued abandoned parts
cannot speak ahead of the replacement. Only a clause already
audibly playing can repeat meaning — disclosed tradeoff stands.

### D5 MEDIUM Roman Telugu/Gujarati — FIXED for named cases, PASS with residual
QA case 8 and builder Gujarati case now codeSwitch=true.
Own probes: 6/6 Roman te/gu mixes exempt (codeSwitch or
markers), incl. "Nenu repu office ki vastanu…", "Konchem wait
cheyyi…", "Hu kaale office aavis…", "Mane khabar nathi…";
extra spot set 9/10 exempt. Pure English controls clean.
Both engines exempt markers from same-language + bleed guards.
RESIDUAL (LOW-MEDIUM, lexicon tail): "Thodu raah jovo, I am
coming now." → dominant=en codeSwitch=false markers=false —
into an English target this shape still passes through
untranslated. Lexicon coverage is inherently a tail; widen in
the open with forcing cases as they appear on phone tests.
RESIDUAL (LOW, pre-existing since Phase 3, consequence widened
by the code-mix exemption): hi lexicon contains "the" (Hindi
verb), so English starting "The meeting is at ten." tags
codeSwitch=true — pure English into an English target now
translates instead of passing through (waste/reword risk, not
meaning loss). Not introduced by the fix round.

### D6 LOW-MEDIUM rate math — FIXED, PASS
Cap executed: 4 speculative calls admitted, 5th blocked inside
the minute, admitted after window slides; cap+gap survive turn
reset. Normal pace both directions 23/min vs Groq 30/min
(7/min headroom; was 31/min, over). Rescue limiter executed:
10 tasks, max active exactly 3, FIFO order, all complete.
Fast-pace finals alone are 30/min — speculative sheds on 429,
finals keep priority; real-conversation 429 behaviour remains
a phone-test item. Rate guard burst 60/min, hourly 2400 stands.

### D7 LOW stream/speculative edges — FIXED, PASS
Trailing-line parse executed for NDJSON (done event without
newline) and SSE (split-chunk delta, flush delivers "hello");
double-flush is empty. 400-retry scope executed on stubbed
Groq legs, stream + non-stream: generic 400 = exactly 1 POST;
400 naming reasoning_effort = 2 POSTs, second without the
param, success. Discrimination: empty body / 429 never retry.
Stale speculative: final-start marks turn + aborts in-flight;
guard checked at both start and land. Speculative gap enforced
across turns (200 ms blocked, 1200 ms admitted).

### D8 MEDIUM regression suite — 1c FIXED PASS; 1b STILL FAILING (load shape)
1c now asserts shared `buildInterpreterPrompt` wiring + prompt
wording; targeted run passed in 118 ms. 1b failed both attempts
in the targeted run and both in isolation (timeout shapes
above). Full translation-local (35) not re-run this round —
load/time, stated plainly; QA counts stand with 1c fixed.

## Regression spot-checks
- Guest-stall contract: filler final terminates pre-translate
  (source order executed); failed UI + Retry (1j retry-pass);
  terminal failed state unit green; rescue bounded (D2).
- Pairing/overlap: 1a lagged pairing passed clean (18.9 s);
  translate detached from pump, page writes by turn id;
  voice order sequence-gated (D1 simulation).
- Speculative never OpenRouter: route `speculative`→`groqOnly`
  wiring + harness/unit groqOnly execution.
- Context both-sides: [Peer]/[Me] last-4 executed; shared
  `buildInterpreterPrompt` in both translate routes (code-mix
  prompt both routes); prompt capture 801 chars, 4 context lines.
- Hologram/4-mode/layout: fix-round diff (14 files) and
  latency+fix diff contain NO holo/layout/mode files; hologram
  files remain untracked, untouched.

## Latency — unchanged numbers, honest NOT MEASURED
No new latency measurement was possible this round (no provider
keys in VM; stubbed legs only) and the fix round changed no
latency constants except the speculative cap (8→4/min, D6 —
slightly fewer speculative refreshes, finals unaffected).
The QA-round table stands verbatim in substance:
- Live first partial hi/en 734 ms median, te/gu 1517/1581 ms —
  **fails <600 ms partial target everywhere** (free-engine
  floor, unchanged by this build).
- Partial→translation visible: speculative at ≥4 words + Groq
  ~500 ms server median (gate executed; time-to-4-words
  NOT MEASURED).
- Flush 350+600 ms, grace 700/250 ms, STT race hi/en, clause
  TTS + hold ≤1500 ms — constants/wiring executed.
- **NOT MEASURED: streaming first-token, reasoning_effort-low
  gain, iOS speechSynthesis clause onset, end-to-end first
  translated audio, conversational lag** — in any direction.
- Vs targets: interim hi/en first audio <1.5 s plausible
  (Live final ~305 ms + translate ~500 ms before TTS onset)
  but unproven; te/gu interim <5 s borderline (OpenRouter STT
  alone 4.1 s te); end-set partial <600 ms and te/gu first
  audio <1.5 s unreachable on measured free legs.

## Passed / failed / blocked / not tested
- Passed: harness 19/19; own probes 14/14; unit 15 suites
  exit 0; tsc exit 0; build exit 0; v4.spec 5 + 2 flaky;
  v5-phase3 4 + 4 flaky; translation-local targeted 4 + 1 flaky.
- Failed: translation-local 1b (targeted + isolation, timeout
  shape under load — unresolved, not claimed passing).
- Blocked: live code-mix meaning, reasoning-low quality,
  streaming first-token — no provider keys, no credit spend.
- Not tested: full translation-local 35 this round; two-phone
  end-to-end latency; iOS clause-TTS prosody/onset; 350 ms
  silence splitting real speech; speculative flicker; Groq
  30/min in a real fast conversation; PT3 repro re-run.

## Remaining phone-test items
1. Two-phone hi↔en: speculative text mid-sentence, final
   replaces cleanly, first translated audio + lag feel.
2. Spoken mode first turn + slow/short turn after silence —
   voice actually plays (D1 repro on device).
3. Both phones declared English, speak Hinglish; kill/429 the
   translate leg — terminal failed + retry, never spin (D2).
4. The 8 code-mix sentences both directions, exact meaning,
   names/numbers (Rahul, 500, ten minutes) preserved; add
   Roman te/gu variants incl. the "Thodu raah jovo" tail shape.
5. Fast back-and-forth 2 min: no 429 stall of finals (D6).
6. te/gu turn: total lag vs the 5 s interim bar.
7. Clause TTS on iOS Safari: gaps/prosody, no double-speak,
   Original-voice switch-back still enables audio; reset path
   opening clause heard whole.
8. Quiet-VM re-run of translation-local 1b (and full 35)
   before any ship claim resting on the suite.

## Recommendation
Preview + two-phone test. D1–D7/D8-1c need no further fix
round; track the D5 lexicon tail, the "the" false code-switch,
and 1b's quiet-VM re-run. Do not claim <600 ms partial or
end-to-end latency targets met — phone clock decides.
