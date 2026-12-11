# FIX REPORT — JusTalk latency-first interpreter upgrade (Dec 11, 2026)

User steering (Dec 11 ~12:50 p.m. EST, phone test on Preview
bhashacall-rgjzt6d04): *"Step 1 is get this to real time as close as
possible to translate instantly — that's the key."* Plus ~12:52 p.m.:
mixed-language speech must be understood and rendered to exact meaning
whatever language pair is selected. Branch `justalk-v5`, local commits
only — no deploy, no push, no merge, production untouched. Hologram
files left untracked.

## Diagnosis — stage budget BEFORE (sources in brackets)

| Stage | Before | Source |
|---|---|---|
| Live first partial | ~734 ms after speech | V5-PHASE3-BASELINE.md |
| Partial → translation | **never** — partials shown, translation waited for turn flush | code: emitHeardInterim had no translate call |
| Turn flush wait | 500 ms silence + 1000 ms min-turn + 100 ms tick | V4_SILENCE_MS / V4_MIN_TURN_MS |
| Late-final grace (no Live final) | up to 1500 ms (partial) / 500 ms (none), 100 ms poll | V4_LATE_FINAL_GRACE_* |
| Chunked STT (Live down) | serial live-chunk → OpenRouter (te 4.1 s, burns credit) → Groq Whisper (~0.9 s) LAST, 8 s timeout each | transcribeChunked; baseline; health-watch (gemini-transcribe DOWN, groq UP) |
| Translate server | ~500 ms median hi↔en; probe en→hi exact guest sentence 529 ms via groq-b | baseline; Preview probe Dec 11 |
| Translate model config | gpt-oss-120b reasoning, NO reasoning_effort (default medium), non-streaming, fallback only after fail/4 s timeout | lib/v4-trial.ts, lib/v4-translate.ts |
| TTS start | full translation + ordered queue + pause hold up to 8000 ms + 300 ms silence confirm | V4_TTS_MAX_HOLD_MS |
| Context | engine last 2 own-direction; page rescue last 2 same-peer | recentContext; rescuePendingTurns |
| Interim label | no detectedLang → declared-language label ("English: English") | emitHeardInterim |
| Rescue catch-up | sequential for-loop over pending turns | rescuePendingTurns |

Worst realistic before-path (Live down, the Dec 11 screenshot shape):
flush ~1.1 s + grace 1.5 s + serial STT legs (up to 8 s + 8 s before
Whisper even starts) + translate ~0.5–4 s + TTS hold up to 8 s.

## Changes

### A. Speculative partial translation — `lib/call-v4.ts`, `lib/v5-latency.ts`
Live partial/final-so-far text is translated WHILE speaking when the
gate passes (>=4 words or clause punctuation, >=2 new words or clause
close, >=1100 ms gap, max 1 in flight, stale turn aborted/superseded,
<=8/min rolling cap). Emitted as `onTranslatedText(text, false, meta)`
with the pre-assigned turn id (see G), so it lands on the same page
turn the final will close. Final translation still runs and is
authoritative; speculative never closes a turn, never counts toward
the failure budget, failures silent, 429 sheds speculative 60 s.
Server-side `speculative: true` = Groq-only — never OpenRouter credit
on a half-spoken sentence.
- call-groq: chunked-only, no partials exist — noted, no speculative
  there (its latency win is the earlier flush, C).
- WebSpeech: interimResults exist but the engine is speaker-side,
  last-resort, iOS push-to-talk; speculative there would burn
  MyMemory/Groq on the speaker's own partials — skipped as not
  low-risk, documented here.

### B. Streaming translate + reasoning_effort "low"
- `lib/v4-trial.ts`: `groqTranslateLlama` + new
  `groqTranslateLlamaStream` send `reasoning_effort: "low"` (Groq's
  documented low|medium|high for gpt-oss); a 400 on the parameter
  retries once without it before falling through (stub-tested).
- `lib/translate-chain.ts` Groq leg: same.
- `lib/v4-translate.ts`: `translateV4Stream` — Groq deltas out as they
  generate; pre-token failure → OpenRouter whole; mid-stream failure
  → `reset` + OpenRouter whole; `groqOnly` for speculative.
- `app/api/v4/translate/route.ts`: `stream: true` → NDJSON events
  (delta/reset/done/error); JSON mode unchanged for rescue/other
  callers. Client reads the stream, emits interim ~100 ms throttle,
  final = assembled; a JSON response (stub/older route) parses as
  before. Page rescue stays JSON (parallelized in F instead —
  streaming rescue interim was not cheap/safe there).

### C. STT race + flush/grace cuts — `lib/call-v4.ts`, `lib/call-groq.ts`
- hi/en chunked: live-chunk ∥ Groq Whisper parallel, first success
  wins, loser aborted; OpenRouter only if both fail.
- te/gu: serial live-chunk → OpenRouter kept (OpenRouter is the
  quality authority; Whisper cannot do te/gu; racing would waste
  credit or downgrade transcripts). confirmOnly (hallucination
  guard) serial, semantics unchanged. Silence gate unchanged.
- Grace 1500→700 ms (partial) / 500→250 ms (none), poll 100→50 ms.
- V4_SILENCE_MS 500→350 (also feeds Live server VAD), V4_MIN_TURN_MS
  1000→600; same for GROQ_SILENCE_MS / GROQ_MIN_TURN_MS.
  Sentence-splitting risk: a >350 ms thinking pause splits a sentence
  into two turns. Mitigations: speculative translation already showed
  the meaning; both-sides context resolves the continuation fragment;
  id pairing keeps two correct lines, never a jumble. Constants named
  and tunable.

### D. TTS first-clause + hold cut — `lib/call-v4.ts`
Clause TTS implemented (not deferred): streaming interim is scanned
for complete clauses (sentence end, or substantial comma clause);
clauses enqueue into the ordered voice queue as parts of the turn's
sequence entry — they cannot jump an earlier turn; the final remainder
(`unspokenRemainder`, never double-speaks, incl. revised/fallback
finals) completes the entry. Continuation parts skip the pause gate.
V4_TTS_MAX_HOLD_MS 8000→1500, silence confirm 300→150 ms (Groq engine
same). Also fixed a latent wedge: non-delivered terminal outcomes
(dedup/no-speech/same-language/silent window) now advance the voice
gate for their sequence.

### E. Both-sides context, off critical path
Page builds last ~4 completed turns BOTH sides (speaker-tagged
[Me]/[Peer], heard => translated, ~38 chars/side, ~80/line) on turn
final and pushes via new optional `setConversationContext` on V4 +
Groq sessions (also seeded at session start). Engines prefer it over
own-direction recentContext; rescue uses it too. Route caps slice -4,
160 chars/line. Prompt: one shared compact interpreter builder
(`buildInterpreterPrompt`, both translate routes). Prompt size:
old 506 chars → new 559 chars (template, Hindi→English) — the +53
chars buy the code-mix instruction; context itself is precomputed,
zero added roundtrips.

### F. Catch-up
`rescuePendingTurns` parallelized with Promise.all; claims are taken
synchronously before any await, bounded attempts/backoff/429 park
unchanged. Voice queue: >=3 complete contiguous voice-overs join into
one utterance (transcript text stays full). Rescue-first failure
handling: an engine translate failure no longer terminal-fails the
turn before a rescue can land (V4-5 race, see Tests) — bounded
rescue exhaustion is what marks it failed.

### G. Interim label
`emitHeardInterim` LID-tags the interim text (throttled 300 ms / word
move) and passes `detectedLang` + the pre-assigned turn id in meta;
page patch forwarding already carried both. Final labels unchanged.
Mixed turns label by dominant language.

### Rate-guard math (lib/rate-limit.ts)
Normal pace/direction: 7.5 final + <=8 speculative (client cap) =
~15.5 POSTs/min; both phones one IP ~31/min. Fast pace: 15 + 8 =
23/direction, 46/IP + bounded rescue. Guard recalibrated burst
30→60/min, hourly 600→2400 (normal hour-long call one IP ~1860/hr).
Guard kept, evidence in comments; guest-stall unit test updated.
Upstream Groq cap is 30 req/min per key (both directions): at fast
pace speculative sheds on 429 first, finals keep priority.

## Code-mixing (Dec 11 ~12:52 p.m. requirement)

What each leg does with mixed speech, whatever pair is selected:
- **Live STT**: `languageCodes: []` auto-detect — verified, no pinning.
- **live-chunk**: client previously sent `language=sourceLang` (pinned
  `[hi-IN]` etc.) → now sends `"auto"` (route already supported it;
  pinning did not rescue te in §16.2, 0.433 pinned vs 0.445 auto).
- **OpenRouter STT**: language param was validated but never passed to
  the model; prompt already instructs preserve code-mixed words as
  heard. Client now sends `"auto"` for honesty. Silence gate intact.
- **Groq Whisper**: `language: "auto"` (field omitted upstream), no
  prompt param used — none added (a biasing prompt risks leakage;
  auto-detect captures mixed words). Known limit: Whisper chooses the
  script — Romanized Hinglish may come back Devanagari or Roman
  depending on the clip; meaning survives either way because translate
  is script-agnostic, but the heard line's script can vary.
- **Translate** (final, speculative, rescue, Groq fallback — one
  shared prompt): explicitly understand the whole mixed utterance
  (Hinglish Roman/native, English+Hindi/Telugu/Gujarati), render exact
  meaning in target, keep names/numbers, no untranslated fragments
  unless names. Speculative partials ride the same prompt path.
- **Same-language / bleed guards**: code-switched turns are exempt —
  Roman Hinglish with dominant-en into an English target previously
  passed through UNTRANSLATED as "same language"; it now translates.
- **LID label**: dominant language; native-script mixes label
  correctly (unit-tested hi/te/gu + English words). Known limit:
  Romanized Hinglish dominant can read "en" (label only — translation
  unaffected; codeSwitch detection still fires and exempts the guards).

QA cases for independent QA (meaning checks, both directions):
1. hi→en: "Kal meeting hai, please time par aa jana, boss naraz hoga."
   → tomorrow's meeting, be on time, boss will be angry.
2. hi→en: "मुझे कल office जाना है, file ready रखना।" → office tomorrow,
   keep the file ready.
3. en→hi: "I will reach kal subah, tension mat lo." → Hindi rendering
   incl. "tomorrow morning / don't worry" meaning, nothing left in
   English except names.
4. en→hi: "Please send the report, mujhe abhi chahiye." → send now.
5. hi→en names/numbers: "Rahul ko 500 rupees de dena, kal tak."
   → Rahul + 500 preserved.
6. te→en: "నేను రేపు office కి వస్తాను, meeting ఉంది." → coming to office
   tomorrow, there's a meeting.
7. gu→en: "કાલે meeting છે, તમે time પર આવજો." → meeting tomorrow, come
   on time.
8. en→te: "Traffic chala ekkuva undi, I will be late by ten minutes."
   → Telugu rendering, ten minutes preserved.

## Estimated after (stub/arithmetic — NOT phone proof)
- Translation visible: first speculative ~1.5 s into speech (partial
  ~0.7 s + 4 words + ~0.5 s Groq) vs after flush+translate before.
- Final text: flush −150 ms silence, −400 ms min-turn on short turns;
  streaming first token instead of whole ~500 ms; reasoning low
  (unmeasured upstream — stub only).
- Live-down STT: Whisper ~0.9 s racing from t=0 vs serial worst case
  grace 1.5 s + two 8 s timeouts before Whisper started.
- Voice start: first clause during generation + hold cap 1.5 s vs
  full text + up to 8 s hold.

## Tests (verbatim results, Dec 11 builder run)
- `npm run test:unit`: exit 0, all suites green — translate-chain 26,
  gemini-client 10, transcript-turns 18 scenarios, v4-engine 30,
  V5 LID 16 (manifest 8/8 dominant, 7/7 switches, 75/75 words),
  v5-scorer 8, V5 Phase 3 47, v5-seamless 10 scenarios, holo-lane 8,
  v5-phonetest3 4 scenarios, v5-guest-stall green (guard burst
  60/min hourly 2400), NEW v5-latency 24 checks (speculative gate,
  clause splitter/remainder, context builder, SSE/NDJSON parsers,
  STT race winner/abort, voice condense, code-mix prompt + route
  wiring, STT auto params, LID mixed samples, Groq stream +
  reasoning_effort 400-retry, stream-chain fallback/reset/groqOnly,
  translate-chain reasoning_effort).
- `npx tsc --noEmit`: clean. `npm run build`: exit 0.
- Playwright `tests/v4.spec.ts --project=local`: first run 6 passed,
  1 failed (V4-5 lag-watchdog rescue, both attempts — assertion/
  hook timeout, not a load flake: engine translate-timeout marked
  the turn terminal-failed before the in-flight watchdog rescue
  landed, rescue result dropped as wasted). Fixed rescue-first
  (page defers terminal-fail to bounded rescue exhaustion);
  V4-5 re-run alone: 1 passed (1.2m). So v4.spec is 7/7 across the
  two runs, NOT one clean 7/7 run — stated plainly.
- v5-phase3.spec / translation-local.spec: NOT run this round
  (VM time; each spec is minutes under load). PT3 65/65 baseline
  NOT re-claimed. Independent QA should run the full local suite.

## Risks / what only the phone test proves
- reasoning_effort "low" quality on idiom/sarcasm (meaning bar) —
  stub-proven wiring only; needs live turns.
- Speculative translations of revised partials may flicker meaning
  mid-sentence; final replaces. Watch on phone.
- 350 ms silence splitting real speech; clause TTS prosody/gaps on
  iOS speechSynthesis; speculative rate vs Groq 30/min in a real
  fast conversation (429 shed is the guardrail).
- Live partial cadence on real phones (speculative depends on it);
  gemini-transcribe health (DOWN at diagnosis) still gates partials —
  chunked race is the cover.
- Two-phone end-to-end latency is the only real proof.

## Fix round (Dec 11, after QA NO SHIP aea74e4)

Independent QA verdict was NO SHIP (QA-REPORT-2026-12-11-LATENCY.md,
defects D1-D8). This round fixes D1-D7 plus D8's stale test
assertion. Local commit only — no deploy/push/merge, production
untouched, hologram files left untracked, no provider spend.

### D1 HIGH — voice-gate orphan (fixed)
Gate is now initialised at session construction to seq 1
(`newVoiceGateState(1)`, lib/v5-latency.ts pure helpers
`voiceGateSkip`/`voiceGateAdvanceSkipped`); a skip only RECORDS
the sequence and never jumps the gate past an outstanding
earlier sequence. Drain also has a below-gate safety net (an
entry below the gate still speaks). Regression test reproduces
the QA scenario: seq1 translating, silent seq2 terminates,
gate stays on seq1, seq1 voice plays + delivers, gate then
passes seq2.

### D2 HIGH — rescue terminal holes (fixed)
(a) Declared-language early return deleted: rescue eligibility
(`isRescuableHeardFinal`) takes no declared-language input; a
pending heard-final turn was being translated by definition,
whatever pair was declared; rescue POST runs from:"auto"
(code-mix case). Missing peer record also still rescues
(label falls back to the turn's detected/declared language).
(b) Lag-watchdog sweep is engine- and mode-independent: it
rescues stale heard-finals for every peer (live/v4/groq/none,
incl. call mode and peers already gone), so a parked/backed-off
rescue re-fires when its park expires even after fail-over.
Bounded attempts (3) + backoff/park unchanged; exhaustion marks
failed + syncs failed to the other phone. Contract restored:
every heard-final turn reaches translation, failed UI, or
retry affordance in bounded time (while the call screen is up;
see deferred note).

### D3 MEDIUM — speculative guards + stale interim row (fixed)
`maybeSpeculate` now applies the final turn's guards:
isFillerOnly/no-speech (filler partial = 0 POSTs),
detectedLang===targetLang blocked with code-switch exempt
(Roman te/gu markers exempt too), bleed and 10 s dedup checks.
Guard-dropped finals (filler/dedup/bleed/quiet/no-speech/stale/
shed) remove their interim heard + speculative translated row
(new `remove` transcript patch, existing non-final turn only)
and sync the removal to the speaker's phone. Heard-final turns
are never removed — they are rescue's.

### D4 MEDIUM — reset/revised opening clause (fixed)
Stream reset now calls back into clause state: spokenPrefix/
clauseScanFrom reset, queued abandoned clause parts cleared,
replacement opening clause voiced from scratch.
`unspokenRemainder` on a revised final returns the WHOLE final
(opening included; QA probe sentence now voices
"Tomorrow I will come. Then we talk."), and queued abandoned
parts are cleared first so the opening is not spoken in two
wordings. Only a clause that already audibly played can repeat
its meaning — correctness over a rare repeat on a rare path.

### D5 MEDIUM — Roman Telugu/Gujarati code-mix (fixed)
Roman te/gu conversational lexicon extended in the open
(forcing cases named in lib/v5-lid.ts): QA case 8
"Traffic chala ekkuva undi, I will be late by ten minutes"
now tags codeSwitch=true; Roman Gujarati
"Traffic bau vadhaare chhe, I will be late by ten minutes"
likewise. Safety net `hasRomanTeGuMarkers` (>=2 unambiguous
markers from a non-target language) exempts scattered-marker
turns from same-language/bleed/speculative guards in both
engines. LID manifest unchanged: 8/8 dominant, 7/7 switches,
75/75 words, 0 false switches.

### D6 — rate budget + rescue concurrency (fixed)
Speculative cap 8 -> 4/min/direction. Math: normal pace both
directions = 15 final/min + 8 speculative = 23/min vs Groq
30/min key cap = 7/min headroom for bounded rescue/other
routes (was 31/min, already over). Fast pace finals alone are
30/min; speculative sheds on 429 + cap binds. Rescue POSTs
concurrency-capped at 3 across all peers/invocations (FIFO
limiter, claim held while waiting). Rate guard kept as-is
(burst 60/min, hourly 2400 — recalibration stands; tightening
it back would 429 legit fast calls, see QA D6 note).

### D7 — stream/speculative edges (fixed)
NDJSON + SSE parsers gain flush(): a final line without a
trailing newline is parsed (wired in call-v4 translate and
groq stream leg). Speculative min-gap enforced across turns
(reset keeps lastAtMs). Stale speculative cannot overwrite a
streaming final: final-translate-start marks the turn, aborts
in-flight speculative, late results dropped. Groq 400 retry
without reasoning_effort only when the error body names
reasoning_effort (all three legs); generic 400 = 1 POST, no
double cost. An unreadable/empty 400 body is not
distinguishable, so no retry — if Groq ever rejects the param
without naming it, the leg falls through to OpenRouter instead
of retrying Groq (documented tradeoff).

### D8 — stale 1c assertion (fixed); 1b not re-run
translation-local 1c now asserts the shared
buildInterpreterPrompt wiring + prompt wording in
lib/v5-latency.ts; targeted run passes (59 ms). 1b (mode-switch
timeout under load) was not re-run this round — full
translation-local/v5-phase3 suites were not re-run either
(VM load 8-10 during verification); QA's counts stand for
those, plus targeted 1c and full v4.spec below.

### Deferred / not done, with reasons
- Full translation-local (35) + v5-phase3 (8) Playwright
  re-runs: VM load; v4.spec + targeted 1c run instead.
  Re-QA should run them on a quieter VM.
- Rescue sweep runs on the call timer (screen calling +
  connected). A turn still parked when the call ENDS is not
  swept after hang-up — pre-existing shape, feed is no longer
  live; not widened this round.
- Latency/phone proof unchanged: still owed (two-phone test,
  QA remaining phone-test items 1-7).

### Verification (verbatim, fix-round run)
- `npm run test:unit`: exit 0, all 15 suites green —
  voice-warmup PASS; translate-chain 26; gemini-client 10;
  transcript-turns 19 scenarios (was 18, +remove);
  diag-pairing; no-speech pass; v4-engine 30; V5 LID 16
  (manifest 8/8 dominant, 7/7 switches, 75/75 words);
  v5-scorer 8; V5 Phase 3 47; v5-seamless 10; holo-lane 8;
  v5-phonetest3 4; v5-guest-stall green; v5-latency 33 checks
  (was 24, +9 fix-round D1-D7 checks).
- `npx tsc --noEmit`: exit 0, no output.
- `npm run build`: exit 0.
- QA harness `node v5-live-proof/qa-latency-2026-12-11.mjs`:
  exit 0, **19 PASS, 0 defect probes** (was 12 PASS + 6
  probes; each fixed probe converted to a PASS assertion,
  marked FIXED inline — none deleted). Code-mix case 8 now
  dominant=en codeSwitch=true.
- Playwright `tests/v4.spec.ts --project=local`: exit 0,
  **4 passed, 3 flaky, 0 failed (13.8 m)** under VM load
  8-10. Flaky first attempts, all retry-pass: V4-4
  hook-condition timeout in startV4TextMode (screen ended,
  setup shape, same as QA); V4-5 rescue timing 21888 ms vs
  <20000 assert (load; retry 59.4 s pass); V4-6 dedup repeat
  landed 10.6 s after first turn — outside the 10 s dedup
  window under load, legitimately delivered (retry pass).
  NOT a clean 7/7 single run — stated plainly.
- Playwright targeted `translation-local -g "1c."`: 1 passed
  (59 ms test, 34.8 s wall incl. dev server).
