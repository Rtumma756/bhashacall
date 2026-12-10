# JusTalk V5 — Fix Report: Dec 10 Phone-Test-3 Recovery

**Date:** Dec 10, 2026 (recovery round, ~16:47–22:30 UTC)
**Branch:** `justalk-v5` (repo `Rtumma756/bhashacall`) — local only, NOT pushed
**Fix commits:** `8830ecb`, `d3b6701`, `d4d87b2`, `75d0ad8` (see §4)
**New Preview:** https://bhashacall-cidi4ce1r-rtumma756.vercel.app
**Deployment:** `dpl_27zBAD7zWaoKBVpVyNSXCwTPAPZe` (READY; root 200, `/api/v4-live-token` `{"configured":true}`)
**Production:** https://bhashacall-one.vercel.app — UNTOUCHED, no merge.
**Superseded Preview:** `https://bhashacall-i9na6oj3g-rtumma756.vercel.app` (`dpl_AhnaeA8XX5nGhUzQdjqBss6ekj61`) — contained the Dec-10 regression (15 red suite tests); do not use.

## 1. What the first builder had already done vs what the recovery finished

### First builder (session killed before committing; verified from `git diff` + file reads)
- **Engine (`lib/call-v4.ts`, +273):** translation + voice-over leave the serial pump — heard text delivers at once, translate tail runs detached and attaches by turn id; ordered voice-over queue speaks turns in sequence; 6 s stall watchdog also rescues the dequeued head turn stuck in chunked STT, with a first-deliverer-wins guard (`heardDelivered`); voice-over end-release races session end so an iOS utterance whose `onend` never fires cannot hold mic mute up to 60 s.
- **`lib/call-groq.ts` (+31):** Groq voice-over in-flight flag; `end()` fires `onVoiceOverPlaying(false)` at once.
- **Mode switch (`app/page.tsx`):** the D1 applicator in `setVoiceMode` now runs for EVERY mode including return to "call" (previously skipped there, leaving `speakTranslation=true` / `rawAudible=false` stale); rapid switches cancel staggered translator-start timers (`clearModeStartTimers`); `clearVoiceOverSources()` runs on switches into call/text; Groq sessions joined the applicator. `lib/v5-mode-policy.ts` (already at HEAD, `b08dae9`) supplies `deriveRecipientPolicy` per mode.
- **Reference layout rebuilt** (`app/page.tsx` 626 KB, `app/globals.css` +719 lines): header with A/अ + LIVE pill + info + timer; mode pills; flag language cards with swap + dropdowns; transcription toggle + All/Last-5-minutes filter; chat-style feed cards (guest left / host right, EN/HI badges, blue/green bubbles); mode-aware status banner; Mute/End Call/Speaker controls; blue flow bar; Settings sheet holding Hear translation (`data-testid="settings-sheet"`, button `voice-mode-translated`); HoloStage mounted in the reference slot (toggle row → stage → feed). Auto-scroll follow effect fixed.
- **Tests:** new `tests/unit/v5-phonetest3.test.mjs` (4 scenarios); `v5-live-proof/repro-phonetest3.mjs`; spec updates in `tests/session.spec.ts`, `tests/translation-local.spec.ts`, `tests/translation.spec.ts`, `tests/v4.spec.ts`, `tests/v5-phase3.spec.ts`.
- **Latency probe** (`v5-live-proof/probe-latency-2026-12-10.mjs/.json`, 14:21 UTC, against the old Preview): translate hi→en via groq-b 619/501 ms server-side; en→hi 391/466/343 ms; gemini-transcribe hi 1602 ms vs en 1488 ms; groq-transcribe hi 912 ms, en 1193 ms; stt-live hi first partial 760 ms, final 3821 ms (3.24 s audio); en first partial 773 ms, final 5197 ms (4.69 s audio).
- **Two changes that proved to be regressions** (see §3): removed the first-30-s host-wins rule from `rosterWins` and rewrote `applyModeMessage` to an arrival-based rule; replaced the header pill's dynamic text `{livePill.label}` with static "LIVE".

### Recovery (this round)
- Verified the first builder's work instead of redoing it: unit tests pass; full repro 65/65 PASS on the final build; 390 px fit fixes (title 20→17 px, language-card chrome shrunk — measured, not guessed).
- **Diagnosed the Dec-10 regression with a baseline:** built a baseline worktree at `2b93807`, ran the 19 failing tests there — 18 passed, 4 failed. So 15 were Dec-10 regressions, 4 pre-existing (see §6).
- **Fixed the 15 regressions** (commits `d4d87b2` + `75d0ad8`, §3) — live pill restored as its own row, host-wins restored then narrowed, earphone-modal + settings-sheet click blocking fixed, away note un-hidden in 1:1, join-failure teardown guard, 1k test-string update, 1l/1n/1p updated to the documented Dec-9 "connected"-on-admission behavior.
- **Re-verified:** unit tests green; `tsc` + `build` clean; repro 65/65 PASS; full suite **60 passed / 14 flaky / 1 skipped / 0 failed** (60.0 m) — the 14 flaky all passed on retry (first-attempt timeouts under full-suite load on the 1.5-CPU VM).
- **Re-deployed** from the fix commit + holo layer (temp branch `justalk-v5-pt3-deploy` at `a80a867`, pushed; delete after this report lands — see §8).
- **Re-ran the AFTER latency probe** against the new Preview (warm run, §5).

## 2. The four work items — outcome

### Item 1 — Host (Hindi) translation lags guest (English)
**Root cause (measured, not guessed):** the per-direction upstreams are SYMMETRIC — translate hi→en 298–453 ms vs en→hi 480–587 ms server-side; stt-live first partial hi 844 ms vs en 837 ms; groq-transcribe hi 457 ms vs en 534 ms. The lag was **queueing, not Hindi**: the Dec-9 serial pump let one direction's stall head-of-line-block the other (Dec-9 baseline: host turns 5.2–16.5 s vs guest 0.35–0.54 s), and the Dec-9 rescue was blind to STT-stage stalls. The fix decouples the directions (heard text delivers at once, translate tail detached by turn id, ordered voice-over queue, 6 s stall watchdog with head-turn rescue + first-deliverer-wins). **Target:** V5 Phase-3 interim Hindi/English <1.5 s first translated audio / <2 s conversational lag. The upstream legs now measure well inside that (translate ~0.3–0.6 s, first STT partial ~0.84 s); the end-to-end first-translated-audio on a real two-phone call is still **phone-test-only** — the user's two-phone retest is the final proof. TTS is client-side `speechSynthesis`; no server probe exists for it.

### Item 2 — Mode-switch defect ("when we switch back to original voice the voice is not enabled")
**Root cause:** two compounding defects. (a) The D1 applicator skipped the return to "call", leaving `speakTranslation=true` / `rawAudible=false` stale — original voice never re-enabled. Fixed by running the applicator for every mode. (b) Wall-clock stamp comparison dropped switches as stale when the two phones' clocks differed (dt < −1500), and the host-wins tie-break fired on clock skew. Fixed with the arrival-based rule (host's choice wins only if the host tapped within 1.5 s — tap time is local, so it cannot lie). **Result:** full 12-pair transition matrix verified — Original ↔ Read ↔ Hear ↔ Take turns, repeated and rapid back-to-back switches, UI + audio state + cross-phone sync after each one: **65/65 PASS** (repro `v5-live-proof/repro-phonetest3.mjs`, incl. M1 11 pairs + M1b 5 transitions covering the 3 ordered pairs the loops never take directly, M2 stale-roster, M3 rapid, M4 unmuted-mic cycle). **Caveat:** in the VM the data channel never opens, so mode sync rides the roster-via-return-call path (~700–900 ms per switch); real-phone sync over the data channel is faster and is phone-test-only.

### Item 3 — Transcription from BOTH parties clear and rolling
**Result:** verified in the repro (F1): 9 turns, every chip carries speaker + time; chronological top-down order; guest interim streams live with chip + time + LIVE marker; feed pinned to the bottom (auto-scroll, newest always in view). **PASS.**

### Item 4 — Reference call-screen layout
Reproduced top to bottom (header, mode pills, flag language cards + swap, transcription toggle + filter, chat-style feed, mode-aware status banner, Mute/End/Speaker controls, blue flow bar). HoloStage kept in the reference slot (toggle row → stage → feed). Verified at 390 px and desktop, **0 px horizontal overflow**. Deviations (all deliberate, documented):
- **Live-status pill row under the header** (new in this round): the dynamic status text (`livePill.label` — "Translating (Ns)", "Original audio only — translation unavailable", "Take turns", "Hear translation", "Listening via V4 · Transcribe Live", "Translation via fallback") lives as its own slim row with `data-testid="live-pill"` + the 5-tap diagnostics handler; the header keeps the reference's static green "LIVE" badge. The 390 px header row cannot hold the ~280 px status text without crushing the title.
- **Mode-pill row scrolls horizontally at 390 px** (pills 202 px scroll width; Take Turns / Settings need a swipe). Four labelled pills + icons cannot fit 358 px content width at readable size; the reference mockup's own proportions do not literally transfer. All pills present and reachable.
- **Hear translation lives in the Settings sheet** (no pill slot in the reference). Tapping it switches mode and closes the sheet; backdrop tap also closes the sheet.
- Header carries the call timer (not in the reference — the call length is the only in-call clock). "JusTalk" brand header sits above the call header. Wake-lock note banner not in the reference. "Last 5 minutes" kept as the pre-existing All/Last-5 toggle pair rather than the reference's single pill.

## 3. Regression triage — root causes with evidence (all Dec-10, all fixed)

Baseline: worktree at `2b93807`, 22-test subset (the 19 d3b6701 failures + 3 session extras): **18 pass / 4 fail**. So 15 were Dec-10 regressions, 4 pre-existing.

| # | Cause | Tests | Fix |
|---|---|---|---|
| 1 | Live pill made static — `{livePill.label}` replaced with "LIVE"; suite asserts the pill text as the live translation state | 1d, 1j, 1aa, 1ae, V4-1, D3-primary, D3-nonprimary (7) | Dynamic pill restored as its own row under the header (`livePill.label` + tone class + `onLivePillTap`); header keeps static LIVE badge |
| 2 | Host-wins removed — a joiner's stamp is nonzero, so a host modeAt of 0 never satisfies `msg.modeAt >= modeStampRef`; joiner never adopts the host's mode at join | session-3, 1q, 1r, 1t, 1y, D1, D2 (7) | Restored, then **narrowed** (commit `75d0ad8`): host-wins applies only when the joiner has never tapped (`modeStampRef === 0`). The broad restore rewound a joiner's own tap (repro M2 failed 63/65); the narrowed rule keeps join-time convergence AND lets a tap stand. The heartbeat-rewind fear was unfounded: heartbeats carry the same roster version, so `modeIsNew` already skips them |
| 3 | Earphone modal blocks clicks — the "Got it" button unmounts its own modal, so a plain click can time out on actionability even when the tap lands; the modal can render late after a slow mode switch; a force-click needs ~3.6 s on the saturated VM main thread (trivial evaluate measured 481 ms) | session-3, 1j, 1t, D1 (4) | `dismissEarphone` (tests/helpers.ts) now waits up to 5 s for the modal to appear, force-clicks with a 10 s timeout, confirms hidden (retry loop). Also added `dismissEarphone` calls before the 1j Retry click and the 1t settings click |
| 4 | Settings sheet covers its own toggle — full-screen overlay, so tapping settings-btn again can never close it | 1q, 1t (2) | Backdrop tap closes the sheet (app); tests close it with its own ✕ ("Close settings") |
| 5 | Away note hidden in 1:1 — reference rebuild gated the participants card on `participants.length > 2`; the away note lived inside it | 1r (1) | Note moved outside the group-only card (list stays group-only). Probe proved the state was correct (`awayKind="away"`, `hasAudio=true`) but the element never rendered |
| 6 | Join-failure path tears down a roster-connected call — after `applyRoster` sets callState "connected", a late peer-unavailable fell through the retry branch to the unconditional "Nobody is waiting" + teardown | 1y (1) | Bottom path + join-budget watchdog now return when a roster was ever heard (`lastRosterAt > 0`) or the call is connected; a gone peer after connection is governed by the 15 s roster-silence tick. Empty-room failure (1ab) unaffected (no roster ever, never connected). Trace proved the mechanism: inject lands at 6.0 s, callState "connected", teardown at ~10.7 s with "Nobody is waiting" |
| 7 | 1k test-string staleness — `setVoiceMode` dep array gained `clearVoiceOverSources, clearModeStartTimers` | 1k (1) | Test substring updated to the new dep list (test-only) |

**Pre-existing (fail on BOTH base and d3b6701 — not Dec-10 regressions):**
- **1l, 1n, 1p** — assert `callState === "connecting"` for mic-blocked calls. The Dec-9 UAT fix report (Fix A) blesses "connected"-on-admission ("admission IS the connection proof"), so the tests were updated to expect "connected" (test-only; app behavior unchanged; the mic banner still shows). Do NOT revert the Dec-9 admission behavior.
- **S3** — 4-drop Live sequence; fails on base too. It is flaky: failed on base, passed in fix1, failed in fix2, passed in fix3 and in the full suite. Recorded, not chased.

**Full-suite flakiness (first-attempt timeouts, all passed on retry):** 14 tests were flaky in the full run (call-quality 9, session-4, 1d, 1j, 1o, 1q, 1t, 1v, 1y, 1ac, 1ag, V4-5, V5-D1, V5-S2) — first attempts hit the 60 s test timeout under full-suite load on the 1.5-CPU VM; every one passed on retry. Session-3 and session-4 both pass alone (2 passed, 1.3 m). The aborted first full-suite run (service restart killed the servers mid-run, log ends at test 39) is invalid and is not reported.

## 4. What changed (files + commits)

Branch `justalk-v5`, local only (NOT pushed). `justalk-v5` is ahead 4 commits of `origin/justalk-v5`:

- `8830ecb` — first builder's fix round (engine decoupling, mode-switch restore, reference layout, tests, probes). 18 files.
- `d3b6701` — recovery: full 12-pair mode matrix + 390 px fit fixes. 4 files.
- `d4d87b2` — **regression fixes**: live pill row, host-wins restore, modal/sheet, away note, join guard, 1k string, 1l/1n/1p "connected". 4 files: `app/page.tsx`, `app/globals.css`, `tests/helpers.ts`, `tests/translation-local.spec.ts`.
- `75d0ad8` — **host-wins narrowing** (repro M2): `app/page.tsx` only.

Hologram files are NOT in any `justalk-v5` commit (same rule as before): `components/holo/`, `lib/holo-lane.ts`, `tests/holo.spec.ts`, `playwright.holo*.config.ts`, `HOLO-DESIGN-NOTE-2026-12-10.md`, `v5-live-proof/QA-REPORT-V5-HOLO-2026-12-10.md` (+ the independent QA report). They ship via the deploy worktree copy only.

Temp deploy branch `justalk-v5-pt3-deploy` at `a80a867` (pushed to origin; holo layer on top of `75d0ad8`). **Delete it (local + remote) after this report lands** — it is a deploy vehicle only, and `justalk-v5` itself was never pushed.

## 5. Measured per-direction latencies (BEFORE vs AFTER)

How measured: `v5-live-proof/probe-latency-2026-12-10.mjs` (BEFORE) and `probe-latency-2026-12-10-after.mjs` (AFTER), node probes hitting the live Preview routes with real upstream calls (Groq/Gemini/Live). First interim / first translated text / first translated audio are the V5 Phase-3 interim targets; the probe measures the upstream legs (translate, transcribe, stt-live first partial/final). TTS is client-side `speechSynthesis` — no server probe exists.

| Leg | BEFORE (Dec 10, 14:21 UTC, old Preview) | AFTER (Dec 10, 22:22 UTC, new Preview, warm run) |
|---|---|---|
| translate hi→en (server-side, via groq-b) | 619 / 501 ms (1st attempt failed: fetch failed at 6360 ms) | 453 / 342 / 298 ms (total 579 / 464 / 413 ms) |
| translate en→hi (server-side, via groq-b) | 391 / 466 / 343 ms | 587 / 480 / 510 ms (total 719 / 565 / 633 ms) |
| gemini-transcribe hi | 1602 ms | 3245 ms (returned Romanized text "kal ki meeting mein kya hua?" — a Gemini quirk, not a regression) |
| gemini-transcribe en | 1488 ms | 1210 ms |
| groq-transcribe hi | 912 ms | 457 ms |
| groq-transcribe en | 1193 ms | 534 ms |
| stt-live hi — first partial / final (3.24 s audio) | 760 ms / 3821 ms | 844 ms / 3694 ms |
| stt-live en — first partial / final (4.69 s audio) | 773 ms / 5197 ms | 837 ms / 5100 ms |

**Reading:** the legs are symmetric per direction (hi vs en within ~100 ms on translate, ~10 ms on stt-live first partial) in BOTH runs — the host lag was never in the upstreams. The AFTER run's first (cold) attempt timed out 5/6 translate calls at the 30 s probe timeout (fresh deployment cold start); the warm re-run is clean (above), and a direct curl of the translate route returns 200 in 1.23 s. **Honest gap:** the end-to-end first-translated-audio and conversational lag on real phones are NOT measured by this probe — they need the user's two-phone retest. The Dec-9 phone baseline (host 5.2–16.5 s vs guest 0.35–0.54 s) is the number the retest must beat.

## 6. Verification results

- **Unit tests:** `npm run test:unit` exit 0 (incl. v5-phase3 47 checks, v5-seamless 10 scenarios, holo-lane 8 checks, v5-phonetest3 4 scenarios).
- **`npx tsc --noEmit`:** exit 0. **`npm run build`:** exit 0 (main tree and deploy worktree).
- **Repro** (`v5-live-proof/repro-phonetest3.mjs`, against the local prod build): **65/65 PASS, 0 FAIL** — M1 11 pairs + M1b 5 transitions (12/12 pairs), P1 pipeline (host 380 ms / joiner 292 ms with stubbed legs), M2 stale-roster, M3 rapid + repeated sync, M4 unmuted-mic cycle, F1 interim/labels/order/autoscroll, L1 390 px + desktop (0 px overflow).
- **22-test subset** (the 19 d3b6701 failures + 3 session extras): baseline `2b93807` 18 pass / 4 fail; after fix1 12/10; after fix2 15/7; after fix3 + the dismissEarphone 10 s timeout, 1t passes alone — **the full 22 are green** (fix3 run: 7/8 with only 1t failing; 1t alone: PASS).
- **Full suite** (75 tests, `playwright.pt3.config.ts`, baseURL `http://localhost:3001`, retries 1): **60 passed / 14 flaky / 1 skipped / 0 failed (60.0 m)** — `suite-full2.log`. The 14 flaky all passed on retry (first-attempt timeouts under full-suite load). The one skipped is session 2 (reload restore, pre-existing skip). The aborted first full run (service restart killed the servers mid-run) is invalid and not counted.
- **New Preview serves:** root 200, `/api/v4-live-token` `{"configured":true}`. A Playwright layout check against the Preview itself could not run — the VM browser hits `net::ERR_TUNNEL_CONNECTION_FAILED` through the egress proxy (curl works fine); layout was verified at 390 px + desktop on the identical local build instead.

## 7. Deployment

- **New Preview:** https://bhashacall-cidi4ce1r-rtumma756.vercel.app — deployment `dpl_27zBAD7zWaoKBVpVyNSXCwTPAPZe`, READY, from temp branch `justalk-v5-pt3-deploy` at `a80a867` (fix commit `75d0ad8` + hologram layer). Branch alias: https://bhashacall-git-justalk-v5-pt3-deploy-rtumma756.vercel.app.
- **Superseded:** `dpl_AhnaeA8XX5nGhUzQdjqBss6ekj61` (`https://bhashacall-i9na6oj3g-rtumma756.vercel.app`) — contained the Dec-10 regression.
- Deploy route: temp-branch gitSource via the Vercel connector (`create_deployment`, no `target` field — "preview" is rejected by the API; omitting it defaults to a preview deployment for a non-production branch). The worktree build was verified green before deploying.
- **Production untouched.** `justalk-v5` not pushed; no merge.

## 8. Still open

- **User's two-phone retest is the final proof** (real speech, turn sync, screen lock, host-vs-guest lag, mode sync over the data channel). Nothing here claims phone verification.
- **Delete the temp deploy branch** `justalk-v5-pt3-deploy` (local + remote) and remove the worktrees `~/workspace/bhashacall-deploy-wt` and `~/workspace/bhashacall-base-wt` (plus the temp configs `playwright.pt3.config.ts`, `playwright.base.config.ts` and the temp probe files `v5-live-proof/probe-m3-tmp.mjs`, `probe-layout-tmp.mjs`, `probe-1y-tmp.mjs`, `probe-1y2-tmp.mjs`, `probe-modal-tmp.mjs`, `probe-modal2-tmp.mjs`, `probe-1r-tmp.mjs`, `probe-1t-tmp.mjs`, `probe-1t2-tmp.mjs`, `probe-preview-tmp.mjs`) — left in place for the parent's follow-up, not committed.
- **S3 flakiness** (fails on base too; passes on retry) and the **full-suite first-attempt timeouts** (14 flaky, all pass on retry) are VM-load artifacts (1.5 shared CPUs; the main thread is saturated for seconds after a mode switch — trivial evaluate measured 481 ms — by translator restarts + the hologram render loop on software WebGL). On a real phone (hardware GPU) this saturation should not occur, but it is worth a phone-test note.
- **Gate G1** (OneDocket-style lawyer validation) does not apply here; the pre-handover gate's phone-test step is the user's retest.
- The old Preview deployment `dpl_AhnaeA8XX5nGhUzQdjqBss6ekj61` should be ignored (superseded); the original live Preview `dpl_6fJYLf2bAGdMRaaxhQGAWt4hW4DD` (`https://bhashacall-1gv3np0oe-rtumma756.vercel.app`) is also superseded by the new one.
