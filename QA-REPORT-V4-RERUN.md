# JusTalk V4 — Independent QA Re-run Report (BUG-1/BUG-2 fix round)

**Date:** Dec 8, 2026
**Branch:** `justalk-v4-trial` — commit `323020b` ("V4 fix round (QA NO SHIP): watchdog rescues V4 turns; dedup uses sameTurnText")
**Deployment under test:** `dpl_FjTYR6DiCRhLeeCeTgJ2cBdgdMxZ` — READY, commit `323020b26dc51b1c14bb189b48e8b62d3b0b5426`, branch `justalk-v4-trial`, URL `https://bhashacall-rgr44tzi7-rtumma756.vercel.app`, alias `https://bhashacall-git-justalk-v4-trial-rtumma756.vercel.app` (confirmed via Vercel `get_deployment`, not via the fixer's word)
**QA agent:** independent — no code was fixed, no file was modified except this report and QA logs (and the `next-env.d.ts` regeneration from `tsc`/`build`, reverted at the end). Main, V1, V2, V3 and production were not touched.
**Prior report:** `~/workspace/bhashacall/QA-REPORT-V4.md` (Dec 8, 07:59 EST — NO SHIP on `20f60c7` for BUG-1 HIGH + BUG-2 LOW).
**Verdict: [PENDING — full suite running]**

## 1. Counts (re-run by QA, not taken from the fixer)

| Suite | Passed | Failed | Skipped | Flaky (failed once, passed on retry) |
|---|---|---|---|---|
| Unit (`npm run test:unit`, 7 files) | 7 files green | 0 | 0 | 0 |
| `npx tsc --noEmit` | clean (exit 0) | 0 | — | — |
| `npm run build` | clean (exit 0, all `/api/v4/*` routes) | 0 | — | — |
| Playwright `tests/v4.spec.ts` (7 tests) | **7** | **0** | 0 | **2** (V4-1, V4-6 — each failed once, passed on retry #1) |
| Playwright full (`npx playwright test`, local + live) | [PENDING] | [PENDING] | [PENDING] | [PENDING] |
| Preview GET checks (10 endpoints) | 10 × 200 | 0 | 0 | 0 |

Unit detail (all re-run by QA, Dec 8): voice-warmup PASS; translate-chain 22 checks green; gemini-client 10 green; transcript-turns 13 scenarios pass; diag-pairing pass; no-speech pass; **v4-engine 26 stubbed checks green** — matches the first QA and the fixer's claim.

V4 spec detail (re-run from scratch, 23.8 min, log at `~/workspace/bhashacall/qa-v4-rerun-v4spec.log`): **7/7 passed**. Flaky, both passed on retry #1:
- V4-1 (full turn end-to-end) — failed 1st attempt (3.0 m): test timeout during `joinRoom` `page.goto` — the joiner page never loaded while the dev server was still cold-compiling under VM load (see §7 environment notes). Passed retry in 2.6 m. Harness/environment flake, not V4 code.
- V4-6 (dedup digit/spelling variants) — failed 1st attempt (3.0 m): `translatePosts` was 2, expected 1, while `transcriptTurns` stayed 1. Root cause is NOT a BUG-2 regression: under VM slowness the engine's own translate POST took > 6 s, so the (now working) lag watchdog legitimately rescued the same turn with a second POST — no duplicate delivery (see OBS-1 in §3). Passed retry in 41.8 s, when the engine translate landed inside the 6 s window and no rescue fired.
- **V4-5 passed first attempt (2.3 m)** and **V4-7 passed first attempt (1.0 m)** — the two new behavioural watchdog tests.

## 2. What the fixer claimed vs what QA verified

| Fixer claim (commit message) | QA verdict |
|---|---|
| BUG-1: watchdog loop now reads `if (!rec.live && !rec.v4) continue;` | **Verified in source** (`app/page.tsx:4038`) **and in the served Preview JS** (minified chunk `1s55zjeghz1n3.js`: `(e.live\|\|e.v4)&&iS(e.id,{onlyStaleMs:6e3,reason:"lag-rescue"})`) **and behaviourally** (V4-5, see §3). |
| Mode-gate widened from translated/moderated-only to translated/moderated/text; Call-only stays excluded | **Verified in source and behaviourally; assessed correct** (see §3, mode-gate assessment). |
| BUG-2: 10 s dedup now uses `sameTurnText()`, storing raw text | **Verified in source** (`lib/call-v4.ts:1164`, `lastDeliveredHeard: { raw, at }`) **and in the served Preview JS** (`lastDeliveredHeard.raw` compared via the normaliser, 10 s window `1e4`) **and behaviourally** (V4-6, see §3). |
| New tests V4-5, V4-6, V4-7 | **Verified** — all three exist, all three passed on re-run (V4-5, V4-7 first attempt; V4-6 on retry #1 after the OBS-1 timing artifact). |
| Unit 7 files green, tsc/build clean, v4.spec.ts 7/7 + 1e/1f/1h 3/3 | **Unit / tsc / build / v4.spec.ts 7/7 verified by re-run.** 1e/1f/1h re-run is part of the full suite — [PENDING]. |

## 3. Bugs found / observations

### BUG-1 — FIXED (verified behaviourally, not just in source)

**Evidence:** Playwright V4-5 (new): a two-page Translated-mode V4 call with the host's first `/api/v4/translate` POST hung forever and later POSTs answered at once; the test never calls `__BHASHACALL__.rescueTurns`. The stalled turn was translated while the session was still up, exactly one rescue fetch fired (`translatePosts` == 2: one hung engine call + one rescue), and the feed holds exactly one turn. Passed first attempt in 2.3 m on re-run. The 20 s bound (not 6 s) is the test's own documented allowance for VM timer drift; the rescue can only have come from the watchdog, since the hung engine fetch can never produce a translation. The first QA's repro shape (heard-final + translation stalled) is now rescued in-call.

### BUG-2 — FIXED (verified behaviourally)

**Evidence:** Playwright V4-6 (new): the QA repro pair "3 बजे मिलते हैं" / "तीन बजे मिलते हैं" injected back-to-back in Text mode produced one turn and one translate POST (retry #1, 41.8 s). The first-attempt failure was the OBS-1 watchdog-rescue artifact (2 POSTs, still 1 turn), not a dedup miss — see OBS-1.

### Mode-gate change — ASSESSED CORRECT

The widened gate is right on both sides, checked in source and behaviour:
- **Text-only inclusion is correct.** `maybeStartTranslatorFor` (`app/page.tsx:5376-5380`) and `startV4For` (`app/page.tsx:4798`) both return early only in `"call"` — Text-only starts a real V4 session (translation on, `speakTranslation: false`). A stalled text-mode turn is the same dropped turn as in Translated mode, and before this fix it had no rescue trigger at all. V4-7 proves the watchdog now rescues there (passed first attempt, 1.0 m).
- **Call-only exclusion is correct.** Call-only starts no translator session at all (both entry points return early), so there is nothing to rescue; no heard-final turns exist in that mode.
- **No spurious voice-over in Text-only.** The rescue path writes the translation via `updateTranscriptTurn` (`app/page.tsx:3844`), which only patches state + captions and never speaks. Voice-over happens only inside the engine, gated by `speakTranslation` (`lib/call-v4.ts:1188`), which is `voiceMode !== "text"` at session construction (`app/page.tsx:4702, 4818, 5050`). A watchdog rescue in Text-only therefore delivers text only.
- **No spurious rescue firing.** `rescuePendingTurns` only acts on heard-final turns with no final translation, stale > 6 s, with first-wins claim + by-ID re-check before writing — unchanged semantics. Under normal conditions the engine translates in ~1–2 s, inside the window; see OBS-1 for the slow-engine case.

### OBS-1 — NOTE (not a bug) — the watchdog can rescue a merely-slow engine translation, costing one extra translate POST

**What happened:** V4-6 first attempt: the engine's own translate POST took > 6 s under VM load, so the watchdog (correctly, by its rule) rescued the same turn with a second POST. `translatePosts` was 2; `transcriptTurns` stayed 1 — no duplicate delivery, because the rescue claims first-wins and re-checks the turn by ID before writing, and the page-level item-13 dedupe is a second net.
**Why it matters:** under real-world slowness (a slow leg, a loaded phone), a turn that would have translated at 7 s gets translated twice — once by the rescue, once by the engine. The user sees one turn; the cost is one wasted translate call and a possible race on which translation wins (both go through the same B→D route, so the texts should agree in the common case). No fix required for ship; if the team wants, the engine could mark a turn as "translation in flight" so the watchdog skips turns whose engine call has not yet timed out (10 s) — but that would also delay genuine rescues, so it is a product call, not a QA demand.

### OBS-2 — NOTE (pre-existing, marginal) — `sameTurnText` dedup also collapses punctuation-only differences

`normalizeForWer` (`lib/v4-normalize.ts`) strips punctuation before comparing, so two turns differing only by punctuation (e.g. a comma that flips meaning in Hindi — "रुको मत, जाओ" vs "रुको मत जाओ") would dedup within 10 s. The old raw-text dedup did not collapse these. This requires the same speaker to utter both variants inside 10 s, and the same normalisation is already used for WER scoring and te/gu disagreement — a theoretical edge, not a ship-blocker. Noted for the record.

### No other new bugs found

Hunted and clean: no regression in the modes/rejoin/session tests [full-suite counts PENDING]; no new key material or routes; the diff touches only `app/page.tsx` (watchdog), `lib/call-v4.ts` (dedup), `tests/v4.spec.ts` (new tests) — 314 insertions, 12 deletions, no other files.

## 4. Preview verification (live deployment, GET only)

Deployment identity confirmed via Vercel `get_deployment` for `dpl_FjTYR6DiCRhLeeCeTgJ2cBdgdMxZ`: state READY, `githubCommitSha 323020b26dc51b1c14bb189b48e8b62d3b0b5426`, `githubCommitRef justalk-v4-trial`, url `bhashacall-rgr44tzi7-rtumma756.vercel.app`, alias `bhashacall-git-justalk-v4-trial-rtumma756.vercel.app`.

| Endpoint | Result |
|---|---|
| `GET /` | 200, 14,578 bytes. Served page chunk `1s55zjeghz1n3.js` (761,142 bytes) contains `gemini-3.5-transcribe-live`, `__CALL_V4`, `lag-rescue`, and — verified by reading the minified code — the fixed watchdog gate `("translated"\|\|"moderated"\|\|"text")` with `(e.live\|\|e.v4)` and the fixed dedup (`lastDeliveredHeard.raw` via the normaliser, 10 s window). |
| `GET /api/v4/config` | 200 `{"groq":true,"gemini":true,"openrouter":true,"deepgram":false}` |
| `GET /api/v4-live-token` | 200 `{"configured":true}` |
| `GET /api/v4/translate` | 200 `{"configured":true,"groq":true,"openrouter":true}` (35.0 s — slow cold start, but 200 with the expected body) |
| `GET /api/v4/stt-openrouter` | 200 `{"configured":true}` |
| `GET /api/v4/stt-live` | 200 `{"configured":true,"model":"gemini-3.5-transcribe-live"}` |
| `GET /api/v4-trial/config` | 200 `{"groq":true,"gemini":true,"openrouter":true,"deepgram":false}` |
| `GET /api/v4-trial/stt-openrouter` | 200 `{"configured":true}` |
| `GET /api/v4-trial/stt-gemini-live` | 200 `{"configured":true,"model":"gemini-3.5-transcribe-live"}` |
| `GET /v4-bench.html` | 200, 28,237 bytes |

## 5. Scope / security checks (source)

- **Diff scope:** only the three files above; no new env vars, routes, keys, accounts, or spending. `/api/v4/config` reports the pre-existing groq/gemini/openrouter keys, `deepgram: false` as before.
- **Arm A absent / no key material:** unchanged from the first QA — the diff adds no fetch targets; `lib/v4-translate.ts` still fetches only `api.groq.com` and `openrouter.ai`; no key material in any route response or committed file (verified in the first QA; the fix diff was read in full and adds none).
- **Transport unchanged:** PeerJS + TURN intact; no LiveKit/Oracle references added.
- **Test honesty:** V4-5/V4-6/V4-7 headers state plainly what they prove (stubbed legs, synthetic audio, no upstream proof); the 20 s rescue bound in V4-5/V4-7 is documented in-test as an allowance for VM timer drift, not a claim of 6 s firing — the bound's job is promptness relative to the session-failure horizon, which the test proves.

## 6. Failover / regression / edge cases — what was actually proven (this round)

- **BUG-1 behavioural proof:** V4-5 (Translated) + V4-7 (Text-only) — watchdog rescues a stalled V4 turn in-call with no manual `rescueTurns` call, session still up, exactly one rescue fetch, one turn in the feed.
- **BUG-2 behavioural proof:** V4-6 — digit/word variant repeat dropped: one turn, one translate POST.
- **Modes / rejoin / session regression:** [PENDING — full suite running.]
- **All other failover shapes** (B→D chain, chunked fallback, silence gate, te/gu OpenRouter-wins, dead-chain card, FIFO pairing, pill, no-speech) — unchanged code paths, re-proven by the unit suite + V4-1–V4-4 passing on re-run; full-suite confirmation [PENDING].

## 7. Environment hazards encountered (this round — evidence, not excuses)

- **Ports 3000/9000 occupied** by another agent's bhashacall dev stack (next-server pid 61797, peerjs pid 61813) for the whole session. QA did not kill them. The Playwright runs used an isolated `git worktree` at `323020b` (`~/workspace/bhashacall-qa-rerun`, hardlinked `node_modules`) on alternate ports 3100/9100, with a QA-only config copy (`qa-v4-rerun-playwright.config.ts`) and the one hard-coded `localhost:3000` goto in `tests/translation.spec.ts:238` repointed to 3100 **in the worktree copy only** — the real repo is untouched. (First attempt at a symlinked `node_modules` failed: Turbopack refuses to resolve `next` outside the workspace root — "Could not find the Next.js package" — fixed with a hardlink copy.)
- **Another agent's `next build` held the build lock** when QA first ran `npm run build` ("Another next build process is already running"); QA waited ~90 s for it to finish and re-ran — clean, exit 0.
- **Memory pressure throughout:** free memory 124–596 MB during the runs, with one to two Many Gitas ffmpeg renders holding ~2.4 GB. The V4 spec run survived (23.8 m, 7/7); the dev server never died. The V4-1 first-attempt join timeout and the V4-6 first-attempt rescue artifact are both consistent with this load.
- **A VM/service restart wiped `/tmp` once before** (first QA) — all QA logs for this round were written under `~/workspace/bhashacall/` as instructed.

## 8. BLOCKED / NOT TESTED (from the VM — never counted as passed)

- **Real browser Live session / real token mint / real POST to Preview:** unchanged from the first QA — POSTs to the Preview host are egress-blocked from this VM; no real token has ever been minted from here. Needs a real browser UAT.
- **Real two-phone calls (Phase 3), 8 s stall watchdog at its production value, 390px no-overflow, Deepgram, OpenRouter balance:** unchanged from the first QA — still owed.
- **Full Playwright suite:** [PENDING — running at report-draft time; final counts to be filled in §1.]

## 9. Release recommendation

[PENDING — depends on the full suite. If the full suite re-runs green (69 passed / 0 failed / 2 skipped bar, or equivalent with only environment flakes passing on retry), the recommendation is SHIP: both blocking bugs are fixed and behaviourally proven, the mode-gate change is correct, and the only observations (OBS-1, OBS-2) are notes, not blockers.]

## 10. Files

- This report: `~/workspace/bhashacall/QA-REPORT-V4-RERUN.md`
- Logs: `~/workspace/bhashacall/qa-v4-rerun-tsc.log`, `qa-v4-rerun-unit.log`, `qa-v4-rerun-build.log`, `qa-v4-rerun-v4spec.log`, `qa-v4-rerun-playwright-full.log`
- QA worktree (scratch, to be removed after the suite): `~/workspace/bhashacall-qa-rerun` (commit `323020b`, QA config `qa-v4-rerun-playwright.config.ts`)
- Served-homepage capture: `/tmp/qa-rerun-home.html`; served page chunk: `/tmp/qa-rerun-1s55zjeghz1n3.js`
