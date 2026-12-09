# JusTalk V5 Phase 3 — Independent QA Report

**QA agent:** independent (did not build any Phase 3 work; all numbers below are from my own runs and reads)
**Branch:** `justalk-v5` — verified: `git branch --show-current` → `justalk-v5`
**HEAD verified:** `b08dae9` (Worker A engine build) on `5ea85c2` (Worker B LID + bench) on `3cb1cbd` (Worker C live-proof runbook) on `8435034` (V4 QA SHIP WITH NOTES)
**Date:** Dec 8–9, 2026 (QA runs Dec 8 ~9:34 p.m. EST – Dec 9 ~12:31 a.m. EST)
**Scope:** CODE-level exit only. Stubbed-leg gates are gates, not live proof.

## Verdict

**CONDITIONAL PASS — Phase 3 code-level exit.**

Every Phase 3 mechanism is verified in code and every Playwright gate passes in my own runs. The one blemish is procedural, not product code: the full local suite as a single run exited 1 because **V5-D1 failed twice in the full run** — and I isolated the cause to a **test-harness race** (the earphone-nudge modal intercepts the mode-button click for the full 180 s timeout; the D1 applicator is never reached in those attempts). D1 passes in isolation in this session twice (30.2 s on retry in the standalone run; 1.1 m in a dedicated isolation re-run after the full-run failure).

**What this verdict does and does not cover:**

- COVERED: D1/D2/D3 + S1/S2/S3 mechanisms in code; all 8 stubbed-leg gates; V4 regression (7/7); translation-local 1d/1f/1j/1k/1aa/1ae (6/6); unit suite; LID + scorer; F-1–F-7 disposition; rescore baseline recomputation; tier counts; $0 spent.
- NOT COVERED (still owed, NOT part of this verdict): the live-token browser proof, the phone test, the bench rerun (live, 159-call T3 tier), the OpenRouter balance read, `translation.spec.ts` vs production (not attempted), and the live phone versions of D1-T/D2-T/D3-T (Phase 8 gates). The Phase 3 exit criterion "real token opens a real Live session" is **NOT TESTED**, so Phase 3 as a whole is **not** closed by this report — only its code-level exit is approved.
- REQUIRED BEFORE CALLING THE SUITE GREEN: fix the D1 test ordering (BUG-QA-2, test-only) and re-run the full local suite to a clean exit 0. Do not re-run the whole suite to chase the other flakes — they all passed on retry and are load flakes (see §Flakes).

## 1. What I actually ran (commands + exit codes + counts)

| # | Command (my own run) | Result |
|---|---|---|
| 1 | `npx tsc --noEmit` | exit **0** |
| 2 | `npm run build` | exit **0** |
| 3 | `npm run test:unit` | exit **0** — 68 `ok` lines, 0 `not ok`. V5 Phase 3: **44 checks passed**; V5 LID: **16 checks passed** (8/8 manifest rows, 7/7 switches ±1 word, 75/75 words, 0 false switches; LID P50 0.048 ms / P95 3.896 ms this run, budget 30/60 ms); V5 scorer: **8 checks passed**. Confirms Worker A's "44 + 16 + 8" claim exactly. |
| 4 | `npx playwright test --project=local tests/v5-phase3.spec.ts` (standalone) | exit **0** — **8/8 pass** (D1, D2, D2-control, D3-primary, D3-nonprimary, S1, S2, S3) in 17.3 m. 2 first-attempt flakes (D1 3.0 m timeout; D3-nonprimary 1.4 m `joiner-question` waitFor timeout), both passed on retry #1 (30.2 s / 1.4 m). Both are setup/load timeouts, not assertion failures. |
| 5 | `npx playwright test --project=local tests/v4.spec.ts` (standalone) | exit **0** — **7/7 pass** in 11.1 m. 1 flake (V4-5, 180 s test timeout first attempt; passed on retry in 28.8 s). Worker A's reported V4-4 setup-timeout flake did **not** reproduce standalone (V4-4 passed first try in 1.9 m) — it did reproduce in the full run, see §Flakes. |
| 6 | `npx playwright test --project=local tests/translation-local.spec.ts -g "1d.\|1f.\|1j.\|1k.\|1aa.\|1ae."` | exit **0** — **6/6 pass** in 2.6 m, 0 flakes. |
| 7 | Full local suite, attempt 1: `npx playwright test --project=local` | **INTERRUPTED — no confirmed result.** A runtime restart killed the run at ~59 min, ~70/75 attempts, with **0 hard failures** to that point (7 first-attempt flakes, all passed on retry; 1 skipped). The log (`/tmp/qa-full.log`) was lost with `/tmp`; the exec-log file is 0 bytes. I do **not** claim this attempt as evidence beyond the partial counts above. |
| 8 | Full local suite, attempt 2 (re-run, log in repo): `npx playwright test --project=local` → `qa-full-rerun.log` | exit **1** — **65 clean passes + 8 flaky (passed on retry) + 1 failed (V5-D1) + 1 skipped = 75 tests**, 1.4 h. The single failure is BUG-QA-2 (test-harness race, see §Bugs). All other 73 distinct tests pass. Full detail in `qa-full-rerun.log`. |
| 9 | D1 isolation re-run after the full-run failure: `npx playwright test --project=local tests/v5-phase3.spec.ts -g "V5-D1"` | exit **0** — **1/1 pass in 1.1 m** (`qa-v5d1-isolation.log`). |
| 10 | T3 bench dry-run re-run (stubbed, $0): `node v4-trials/bench-dryrun.mjs "arms=B,D&skipMp4=1&skipPinned=1&skipArmDHi=1" 8138` | exit **0** — **DRY-RUN PASSED**, 26/26 checks. **159 provider calls / 163 recorded rows** (matches the runbook T3 tier exactly, counted live from `buildPlan()`). LID parity 7/7 on reference-text rows. Evidence: `v4-trials/bench-dryrun-T3.json` (untracked, created by this run) + `qa-dryrun-T3.log`. |
| 11 | `translation.spec.ts` vs production | **NOT RUN** (per task; live, unverified — recorded as not tested). |

## 2. Code verification (read the code, not the reports)

All items below were verified by reading the cited files at HEAD `b08dae9`.

### D1 — single policy applicator (PASS)
- `lib/v5-mode-policy.ts`: single `applyModePolicy(recipient, mode)`; policy lives on the recipient (`V5RecipientState`); read-back from recipient state into `modeApplied` (`readBackOk`). Moderated gates are recipient state (`remoteInputAllowed`, `uninterruptiblePlayback`, `micHeld`).
- `app/page.tsx` `setVoiceMode` (~:10052–10085): one applicator loop over `peersRef.current`; effect hook calls `rec.live?.setSpeakTranslation(...)` **and** `rec.v4?.setSpeakTranslation(...)` plus `setRemoteInputAllowed` / `setUninterruptiblePlayback`. **F-1 verified** — the V4 patch path exists. The remaining `rec.live?.setSpeakTranslation` call site is inside the single applicator, not a second per-engine site; consistent with D1-M as written in the module header.
- No other `setSpeakTranslation` call sites on the V5 path (only the applicator loop + the retained old-Live primary mirror `liveRef.current?.setSpeakTranslation(mode !== "text")`).

### D2 — outcome ledger + weighted budget (PASS, with observation OBS-QA-5)
- `lib/v5-outcome-ledger.ts`: `V5OutcomeLedger` with `delivered | delivered-original-only | dropped-<reason>`; weights full 1, `dropped-no-speech-detected` 1/3, `dropped-duplicate` 0; budget 3.0; `classifyNoHeard` is energy-based (RMS + Live partial), never blob-presence-based — the RMS-0 silence-flush trap A found is handled. Turns created at segmentation (`createV5TurnRecord`).
- `lib/call-v4.ts`: `terminateTurn` is idempotent, ledgers first, then `maybeFailOnBudget`/`countTurnFailure` fail the session only when the weighted budget is exhausted; every silent-drop site maps to a named `dropped-<reason>` (no-speech, quiet-speech, all-legs-failed, empty-translation, decode-timeout, queue-shed, duplicate, no-audio-blobs). Empty translation is a full-weight failure (`dropped-empty-translation`).
- **OBS-QA-5 (Low):** the weighted budget latches on silence weight — 9 consecutive true-silence turns accrue 3.0 and trip `budgetExhausted`. The session stays live (no `maybeFailOnBudget` call on the silence path — verified), but the *next* single engine-side failure then fails the session immediately via `countTurnFailure`/`maybeFailOnBudget`. The ledger comment's "session correctly stays live" holds only until the next engine failure. Matches the weighted-budget design as written; flag for Phase 8 tuning awareness, not a defect.

### D3 — per-peer flags + §7.5 table (PASS, with bug BUG-QA-1)
- `app/page.tsx:2024`: single setter `setPeerTranslationState` used by **every** engine `onFailure` (V4 `:5131`, Groq `:4991`, Web Speech `:4868`, Live `:5568`); the `isPrimary` gate on setting the failure flag is deleted — verified at `:5125–5131` (V4 death sets `failed-over` unconditionally; `isPrimary` now gates only the retry-count UI display). `chainDead` is written **only** inside the setter (`:2045`, `:2054`) as a derived mirror for the fail-open banner; `liveFailed` likewise derived (`:2056–2060`).
- `lib/v5-outcome-ledger.ts` `deriveTranslationDisplay`: all 13 §7.5 rows in priority order, exact strings, no `else` — row 13 renders the mode name + bug line. Rows 10/11 are gated on `sessionStarting` (verified in `app/page.tsx:10585`: `liveState === "connecting"` AND a session object or remote stream exists). `"Translation off"` as a bare string appears nowhere except row 1's by-mode wording (`Translation off by mode — Original voice selected`) plus code comments — verified by grep across `app/ lib/ public/`.
- **BUG-QA-1 (Low, diagnostics wording):** §7.5 row 5's diagnostics names the *serving* leg as the *dead* leg. `app/page.tsx:10606` passes `deadLeg: st.state === "degraded" ? servingLeg : null` — but no dead leg is ever recorded (the only `degraded` setter, `:4253`, passes cause `"session-lost"` only). Row 5 will read e.g. `Translation degraded — Transcribe Live (chunked) dead (session-lost) • serving: Transcribe Live (chunked)`. The pill for row 5 is correct; only the diagnostics string is wrong. The unit test passes `deadLeg` explicitly, so it does not catch the page wiring. Fix: track the dead leg at the `degraded` setter (or render the cause only).

### S1 — bounded decode, 5 s (PASS)
- `lib/v5-outcome-ledger.ts`: `V5_DECODE_TIMEOUT_MS = 5000`, `withTimeout` with generation-guard contract. `lib/call-v4.ts:497`: `blobToWav16kBounded` wraps the decode in `withTimeout(..., timeoutMs, "decodeAudioData")`; test override `v4DecodeTimeoutMs` exists. S1 gate passes (51.5 s on retry in the full run; see OBS-QA-3 on the timing bound).

### S2 — finals snapshot on every flush (PASS, with observation OBS-QA-4)
- `lib/call-v4.ts:1460` `flushTurn()`: snapshots `liveFinals` on **every** flush, blobs or not; zero blobs + zero finals terminates as `dropped-no-speech-detected` (1/3) or `dropped-no-audio-blobs` (full, + `captureDegradedCount`); zero blobs + finals processes the finals as a turn. Recorder errors are a counted `capture-degraded` signal (`:1310`, `:1660`).
- **OBS-QA-4 (Low, spec-fidelity):** the S2 comment (`:1475`) claims "finals carry the turn's sequence number at capture; a final whose sequence does not match the turn being processed is discarded" — but `LiveFinalEntry` is `{text, at}` only (no sequence field), and no sequence-mismatch discard exists in the flush path. The no-orphan behaviour is achieved by the per-flush snapshot (finals are cleared on every flush), which the S2 gate proves — but the stated sequence-number mechanism does not exist in code. Comment/plan overclaim, not a behavioural defect.

### S3 — live-exhausted + 60 s re-probe + watchdog stays on (PASS)
- `lib/v5-outcome-ledger.ts`: `recordLiveFailure` → `exhausted` on 3rd failure, `V5_LIVE_REPROBE_INTERVAL_MS = 60_000`; re-probe failure does not reset the budget; success clears exhaustion. `lib/call-v4.ts:1080`: `scheduleLiveReprobe()` is called on exhaustion (v5Mode only; V4 mode keeps the old no-retry behaviour — stated and correct per the plan). `startStallWatchdog` (`:1212`) has no `liveDegraded` gate — the watchdog watches serving legs via turn records when Live is down.
- **Engine bug (a) — `onopen` flap-reset — VERIFIED FIXED:** `connectLive` `onopen` (`:957–985`) no longer clears exhaustion on open; exhaustion clears only after a ≥10 s stable run (`V4_LIVE_STABLE_MS = 10_000`, stability timer) or when `handleLiveDrop` observes a stable run (`:1062–1068`: stable run resets flap history via `newLiveExhaustion()` / `recordLiveReprobeSuccess`, then the drop counts as failure 1). The comment at `:1121` ("connectLive's onopen clears the exhaustion") is loose — it clears only via the 10 s timer — but the mechanism is as designed.
- **Engine bug (b) — watchdog `openTurnSince` scalar — VERIFIED FIXED:** `oldestOpenTurnRecord()` (`:1198`) scans turn records for the oldest with `outcome === null`; the Live-down watchdog branch fires on it (once per turn via `lastStallNotedTurnId`). No `openTurnSince` scalar remains (grep: 0 hits).
- `liveDegraded` survives as a field but is **not** a watchdog-off switch: its remaining uses are the STT-leg label (`:1050`) and the late-final grace guard (`:1702`, only waits for a late final when Live is up and not degraded — correct, since a degraded Live cannot deliver a late final).

### Watchdog §7.7 / queue §7.8 (PASS)
- Thresholds in `V5_WATCHDOG`: turn no-terminal 6 s, Live stall 8 s, leg 4 s, engine 10 s, decode 5 s; queue caps 3 (1:1) / 5 (group) in `V5TurnQueue`, shed-oldest as `dropped-queue-shed`, dequeued head never shed. Queue cap is applied **only in v5Mode** (`call-v4.ts:663`: V4 mode keeps the unbounded queue) — correct shared-route discipline.

### F-1–F-7 disposition
| # | Disposition | Verified |
|---|---|---|
| F-1 | Done (V4 patch in D1) | `setVoiceMode` calls `rec.v4.setSpeakTranslation(...)`; D1 gate passes |
| F-2 | Done (inside D2) | Ledger + weighted budget + named drops; D2 gate + silent-room control pass |
| F-3 | Done (inside S1) | 5 s bound via `withTimeout`; S1 gate passes |
| F-4 | Done (inside D3) | Per-peer flags, `isPrimary` gate deleted; D3-primary + D3-nonprimary gates pass |
| F-5 | Done | Legacy prefetch deleted: `prefetchLiveToken` + `liveTokenCacheRef` + 2 call sites removed (diff of `b08dae9`); `fetchLiveToken` retained and still used at session start (`page.tsx:5346`) for the retained old-Live engine; `/api/live-token` route still exists for that use — removal of the *prefetch*, not the route, is what F-5 required |
| F-6 | Done | `guardExpensiveRoute` (origin check → 403, 60/hr, burst 10/min → 429) applied to POST handlers in `/api/v4/translate`, `/api/v4/stt-live`, `/api/v4/stt-openrouter` and 4 trial routes (`stt-openrouter`, `stt-gemini-live`, `stt-deepgram`, `translate-arm`, 30/hr). Per-instance in-memory buckets, best-effort — stated in code. `/api/live-token` and `/api/turn` keep their pre-existing guards (not in F-6 scope). Not runtime-proven (no live POST attempted — code-verified only, as A stated) |
| F-7 | Done (Worker B) | Re-fetch evidence verified: `fleurs-refetch-samplediff.json` verdict KEEP all 10, 0 files replaced (see OBS-QA-6 on the max-diff wording); scorer de-join + raw WER + nearest-rank P95 + standard median verified in `score.mjs` and by unit tests; audio verification 132/136 PASS, 2 REJECT (`fleurs-te-03` + `-16k` variant), 2 expected-silence |

### Flag + shared-route discipline §1.3 (PASS)
- `lib/v5-feature-flag.ts`: default `v4` (`V5_ENGINE_FLAG_DEFAULT`); `?engine=` wins, then stored `justalk-engine`, then default. V5-only behaviours gated on `v5Mode` (queue cap, registry dedup, re-probe scheduling, `engine` param on translate: `call-v4.ts:2082` sends `engine: "v5"|"v4"`).
- Routes accept and ignore `engine`: `/api/v4/translate` parses only `text/from/to` (the `engine` field is never read — ignored by not being read); `/api/v4/stt-live` and `/api/v4/stt-openrouter` document the optional form field as accepted-and-ignored. **Code-verified only** — a runtime POST returned 503 `not_configured` before body parsing in A's check, and I did not re-attempt a live POST. No V4 behaviour change is visible in the route code paths.

## 3. Worker B spot-checks (my own recomputation)

- **Rescore means — CONFIRMED EXACTLY.** Recomputed from `v4-trials/bench-results-2026-12-08-tetegu-retest.json` via the per-row values in `retest-rescored-phase3.json`: Live te **0.373** ex-artefacts / **0.500** raw (ex-te-02 0.366); OpenRouter te **0.172** / **0.297** (ex-te-02 0.148); Live gu 0.141 / 0.257; OpenRouter gu 0.082 / 0.191; Live hi 0.081 / 0.349; OpenRouter hi 0.193 / 0.480. All match B's table. **Routing consequence: none — Live te (0.373, 0.366 ex-te-02) is still above the <35% bar; OpenRouter stays the Telugu primary.**
- **De-join — mechanism verified, rows eyeballed.** `score.mjs:131` `dejoin` merges only on **exact string concatenation** (`ref[i] === hyp[j]+hyp[j+1]` or the reverse); sound-change sandhi is not handled, as B stated. Per-row joins in the rescore JSON are all the same shape (reference splits tokens the recogniser joins, e.g. te-01, te-02, gu-02/03/04) and are consistent across both variants of the same item. Effect is large (OpenRouter te 0.245 → 0.172; Live te 0.418 → 0.373). **Limitation:** the rescore JSON stores reference text only, not hypothesis text, so I could verify the mechanism and the row-level pattern but not each individual join against the actual hypothesis tokens.
- **Tier counts — CONFIRMED by my own dry-run.** T3 = **159 provider calls / 163 recorded rows** from a live `buildPlan()` count in my re-run (see §1 #10). Static arithmetic also checks: FULL per-leg breakdown 76 + 40 + 4 + 52 + 52 = **224**; cuts C1 −35 → 189, C2 −4 → 185, C3 −26 → **159**, C4 −4 → 155, C5 −26 → 129. T3 at ~$0.40 fits the approved ≈$0.40 envelope. Manifest counts verified: translation **52** rows (26 te↔en), STT **41** rows (3 audio-pending), LID **8** rows; `public/v4-audio/manifest.json` is byte-identical to `v4-trials/audio/manifest.json`. `public/v5-lid.js` regenerates byte-identical from `lib/v5-lid.ts` (verified by re-running the documented tsc command and diffing).
- **LID margin semantics — CONFIRMED in code.** `lib/v5-lid.ts:366` `runMarginGap` averages, per word of the run, `score[newLang] − score[currentLang]` — genuinely a within-word discrimination test, as B claims (a run-mean comparison would absorb the spec's own worked example). Margin 0.15 (0.10 known code-switcher), min span 2 words, recogniser override ≥0.8, rolling context N=10. Unit: 16/16 green.
- **te-03 caveat — CONFIRMED numerically.** Live te-03 WER 0.750 (OpenRouter 0.333/0.5); Live te mean ex-te-03 is **0.278** (vs 0.373 with it) — one clip swings the leg mean by ~0.09, as B stated. Re-fetch stats for te-03 are identical fresh vs existing (peak 0.0793, RMS 0.0069, active_frac 0.128) — the low activity is inherent to FLEURS row 120, not corruption.
- **OBS-QA-6 (Low, report accuracy):** B's report says re-fetch samples are "identical within 1 LSB (max |diff| 0.000031)". The sample-diff JSON shows te-04 at max_abs_diff **0.000061 (2 LSB)**; all other rows are 0.000031. The conclusion (KEEP all 10, 0 files replaced, corr ≥0.999996) still stands. Separately, `fleurs-refetch-comparison.json` flags every row `REVIEW — fresh fetch differs` on byte inequality (WAV header bytes differ) even though decoded samples match within 2 LSB — the per-row recommendation is misleading; the sample-diff verdict is the authoritative one.

## 4. Bugs found

| # | Severity | Bug | Evidence |
|---|---|---|---|
| BUG-QA-1 | Low | §7.5 row 5 diagnostics names the **serving** leg as the **dead** leg (`app/page.tsx:10606` passes `servingLeg` as `deadLeg`; no dead leg is ever recorded) | Code read; unit test passes `deadLeg` explicitly so it cannot catch the wiring. Pill is correct; diagnostics only. Fix: track the dead leg at the `degraded` setter or render the cause only. |
| BUG-QA-2 | Low (test-only) | V5-D1 test clicks `voice-mode-translated` **before** dismissing the earphone-nudge modal (`tests/v5-phase3.spec.ts:394–395`); under load the modal intercepts pointer events for the full 180 s timeout and the test fails | Full re-run: D1 failed **twice** (3.0 m + 3.0 m), error `locator.click: Test ended … earphone-nudge-modal intercepts pointer events`, at line 394 — before any D1 assertion runs. Passes in isolation (1.1 m, and 30.2 s on retry standalone). Not a product defect. Fix: `dismissEarphone` before the click (or wait for the modal to clear). |
| OBS-QA-3 | Observation | S1 timing bound is load-sensitive: first attempt in the full run measured `firstMs` **17900 ms** vs the 15000 ms assertion bound (`v5-phase3.spec.ts:671`); passed on retry (51.5 s test time) | Full re-run failure detail #9. The 5 s design bound held (the turn completed via the next leg); the 15 s *test* assertion has little headroom on a loaded 1.5-CPU VM. |
| OBS-QA-4 | Low (spec-fidelity) | S2 comment claims finals carry a sequence number and mismatched finals are discarded; `LiveFinalEntry` is `{text, at}` only and no such discard exists | `lib/call-v4.ts:505`, `:1475`. Behaviour (no orphaning) is achieved by the per-flush snapshot and proven by the S2 gate. |
| OBS-QA-5 | Low | Weighted-budget latch: 9 silent turns trip `budgetExhausted`; the next single engine failure then fails the session immediately | `lib/v5-outcome-ledger.ts` + `call-v4.ts:2133–2160`. Matches the design as written; Phase 8 tuning note. |
| OBS-QA-6 | Low (report accuracy) | B's "max |diff| 0.000031" is wrong for te-04 (0.000061 = 2 LSB); comparison JSON flags all rows REVIEW on byte inequality despite matching samples | `v4-trials/fleurs-refetch-samplediff.json`, `fleurs-refetch-comparison.json`. Conclusion (KEEP, 0 replaced) stands. |

No High or Medium bugs found. No product-code defect blocks the code-level exit.

## 5. Flakes (load, not product)

All flakes below are first-attempt timeouts under VM load (1.5 CPUs, dev server + 2–3 Chromium pages), each passing on the config's single retry. None is an assertion failure on product behaviour, except where noted.

- Standalone v5 run: V5-D1 (3.0 m), V5-D3-nonprimary (1.4 m, `joiner-question` waitFor).
- Standalone v4 run: V4-5 (180 s test timeout).
- Full re-run (8 flakes): 1b, 1i, 1r (3.0 m), 1u, 1ac, 1ag, V4-4 (3.0 m — the setup-timeout shape A reported; it did **not** reproduce standalone), V5-S1 (timing assertion 17900 > 15000 ms, OBS-QA-3). Plus V5-D1 failing **twice** (BUG-QA-2, not a flake — a deterministic test-ordering race that only bites under load).
- First full attempt (destroyed by runtime restart): 7 flakes, all passed on retry, 0 hard failures at ~70/75 attempts — partial evidence only, log lost.
- Pattern: the flakes cluster on room-join/setup waits and 180 s test timeouts, i.e. page-load slowness under load, not on turn/translation assertions. The suite's `retries: 1` + serial workers mask this, but a 1.4 h full run with ~9 first-attempt timeouts is a standing reliability cost, not a Phase 3 defect.

## 6. No-spend verification

- **$0 spent, 0 provider calls from Phase 3 work in this QA session** (all my runs used stubbed legs / local dev server; the bench dry-run stubs every provider route).
- No new bench result JSONs beyond the stubbed dry-runs: `v4-trials/bench-results-2026-12-08-v5phase3.json` does **not** exist; newest bench JSONs are B's stubbed dry-runs (T5/FULL, Dec 8 22:18/22:23). My T3 dry-run wrote `v4-trials/bench-dryrun-T3.json` (stubbed, $0).
- No token mints (no POST to any token route from my runs), no commits after `b08dae9`, no pushes (none made by me), no deployments made by me. I did **not** verify the Vercel dashboard — no new deployment is evidenced in repo state, but a dashboard check is a stated limitation, not a claim.
- The bench rerun and live-token proof are parent-arranged browser tasks and have **NOT** run — recorded as **not tested**, not as failures.

## 7. Worker tool-history anomalies (item 8)

- Worker A recorded several failed execs (exit 1, SIGTERM kills); Worker B recorded three nonzero exec exits. I verified the final state myself rather than taking either at face value: `tsc`/`build`/`test:unit` all exit 0 from my runs; all 8 v5 gates, 7 v4 tests, and 6 translation-local tests pass in my runs; the rescore numbers, tier counts, manifest counts, and F-7 evidence all recompute to the reported values (except OBS-QA-6's 1-LSB wording). **Nothing in the tool histories contradicts the final green states**, and the load flakes I observed independently (including V4-4's setup timeout in the full run) are consistent with A's account of load flakes and a runtime restart killing a re-run. One mapping I could **not** verify: which 6 tests failed in A's earlier full run is not named in the plan, so I cannot confirm those exact 6 are the ones fixed — my full re-run has exactly 1 failure (D1, test race) and no other failures. No anomaly remains unexplained.

## 8. Phase 3 exit criteria (§9) — status

| Exit criterion | Status |
|---|---|
| Real token via POST `/api/v4-live-token` opens a real Live session in a browser (pill stays `live`, partials/finals arrive) | **NOT TESTED** — parent-arranged browser task + phone test still owed. Note runbook P6: Workers A/B changed tracked code (`lib/call-v4.ts`, `app/page.tsx`, routes) after the runbook was written, so the existing Preview (`dpl_DYoHGP9naEoNEYC7DyRiz75exFRG` @ `8435034`) no longer represents `justalk-v5` — a fresh Preview deploy from `justalk-v5` is required before the live proof. |
| Playwright gates D1-T, D2-T, D3-T, S1, S2, S3 | **PASS** — 8/8 in my standalone run; 7/8 in the full re-run with D1's failure isolated to BUG-QA-2 (test race) and passing in isolation. |
| No regression vs RETEST baseline (Live hi/en, OpenRouter te/gu within pass bars) | **NOT TESTED live** — bench rerun (approved T3 tier, 159 calls, ~$0.40) still owed; requires a fresh balance read first. Rescore baseline recomputed and confirmed (§3); routing unchanged. |
| Phrase-level LID demonstrated on mixed-language input (≥1 hi+en and ≥1 te+en codeswitch turn correctly routed — bench rows) | **PASS as bench rows** — 8 labelled LID rows, unit 16/16, dry-run LID parity 7/7, LID block n=8 in my T3 dry-run re-run. Live-speech demonstration is not part of this (bench rows, not a demo, per the criterion). |
| Results reported against interim bars for te/gu; <600 ms partial reported honestly per language | **PASS (honest)** — architecture §2.4: <600 ms partial is NOT MET for any language with any measured leg; te/gu interim <5 s bar is the reporting bar. No new partial measurement was claimed in Phase 3. |

## 9. Known limitations

1. **Stubbed-leg gates are gates, not live proof.** Every Playwright gate here runs against stubbed legs / synthetic audio. The client Live session, the real token path, and all D1/D2/D3 phone versions remain unproven until the browser + phone proof.
2. **Full-suite green not yet achieved in a single run.** The completed full re-run exits 1 on BUG-QA-2 alone; a clean re-run after the test fix is required before the suite can be called green.
3. **First full-suite attempt has no confirmed result** (runtime restart destroyed the run and its log at ~70/75 attempts). Only the second, completed re-run counts as the full-suite evidence.
4. **De-join per-row verification is mechanism-level, not token-level** (§3) — hypothesis text is not in the rescore JSON.
5. **Rate-limiting (F-6) and the `engine` field are code-verified only** — no live POST was attempted (no keys in dev; 503 `not_configured` precedes body parsing).
6. **Vercel deployment state not checked** (§6).
7. **S3 gate ran with flushes suppressed** (A's stated limitation, not re-verified by me): a 24 s all-legs stall with flushes live can exhaust the budget and fail the session; page-level V4 retry is then the recovery path.
8. **n is small where it matters** (B's limitation, confirmed): Live te/gu n=5 per leg; one clip (te-03) swings the Live-te mean by ~0.09. The rerun does not cure this — it adds conversational rows but te/gu STT stays small-n.
9. **LID is tagging, not re-recognition** (B's limitation, confirmed in code): a garbled span cannot be re-recognised per span; the bench measures tagging on transcripts/reference text.

## 10. Release recommendation

**APPROVE the Phase 3 CODE-level exit** (D1/D2/D3 + S1/S2/S3 + LID + bench + F-1–F-7) on the evidence above, with these conditions:

1. Fix BUG-QA-2 (test-only, one-line ordering: dismiss the earphone-nudge modal before the D1 mode-button click) and re-run the full local suite to a clean exit 0 before the suite is called green. Do not ship a "green suite" claim on the current re-run log.
2. BUG-QA-1 (row-5 diagnostics dead-leg wording) is Low and diagnostics-only; fix it in the next touch of the derivation wiring, not as a Phase 3 gate.
3. Phase 3 as a whole stays **open** until the parent-arranged items land: fresh Preview deploy from `justalk-v5` → OpenRouter balance read → live bench rerun (T3 tier per the runbook) → live-token browser proof → phone test. None of those is part of this verdict, and none should be read as passed because the code exit passed.

## Evidence files

- This report: `QA-REPORT-V5-PHASE3.md` (committed on `justalk-v5`, not pushed)
- Full-suite re-run log: `qa-full-rerun.log` (untracked, in repo root — 1.4 h run, exit 1, D1 failure detail §1)
- D1 isolation log: `qa-v5d1-isolation.log` (untracked — exit 0, 1/1 in 1.1 m)
- T3 dry-run re-run log: `qa-dryrun-T3.log` + `v4-trials/bench-dryrun-T3.json` (untracked — stubbed, $0, 159 calls / 163 rows)
- Note: my earlier `/tmp/qa-*.log` files (tsc/build/unit/v5/v4/translocal runs) were lost in a runtime restart that also killed the first full-suite attempt; their results are recorded in §1 from the delivered outputs, not from surviving files.
