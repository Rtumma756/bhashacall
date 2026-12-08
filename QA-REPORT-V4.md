# JusTalk V4 — Independent QA Report

**Date:** Dec 8, 2026
**Branch:** `justalk-v4-trial` — commit `20f60c7` ("V4 engine: build lib/call-v4.ts + B→D chain + per-language STT routing, wire into page")
**Deployment under test:** `dpl_7PEZKRBTU4D9WNHyusaVQShMx9Kj` — READY, commit `20f60c742df877e35bf4caa625ccf7517894a095`, branch `justalk-v4-trial`, URL `https://bhashacall-82kvvblke-rtumma756.vercel.app`, alias `https://bhashacall-git-justalk-v4-trial-rtumma756.vercel.app` (confirmed via Vercel `get_deployment`, not via the builder's word)
**QA agent:** independent — no code was fixed, no file was modified except this report (and the `next-env.d.ts` regeneration from `tsc`/`build`, reverted at the end). Main, V1, V2, V3 and production were not touched.
**Verdict: NO SHIP** — one High-severity regression (BUG-1): the Dec 4 6 s lag watchdog, a numbered QUALITY-BAR safety net, never fires for V4 peers. Everything else verified green. The fix is small (see BUG-1); re-QA after the fix round.

## 1. Counts (re-run by QA, not taken from the builder)

| Suite | Passed | Failed | Skipped | Flaky (failed once, passed on retry) |
|---|---|---|---|---|
| Unit (`npm run test:unit`, 7 files) | 7 files green | 0 | 0 | 0 |
| `npx tsc --noEmit` | clean (exit 0) | 0 | — | — |
| `npm run build` | clean (exit 0, all 18 routes incl. all `/api/v4/*` + `/api/v4-live-token`) | 0 | — | — |
| Playwright full (`npx playwright test`, local + live) | **69** | **0** | **2** | **5** (1i, 1u, 1ad, V4-4, live-1 — each failed once, passed on retry #1) |
| Preview GET checks (9 endpoints) | 9 × 200 | 0 | 0 | 0 |

Unit detail (all re-run by QA, Dec 8): voice-warmup PASS; translate-chain 22 checks green; gemini-client 10 green; transcript-turns 13 scenarios pass; diag-pairing pass; no-speech pass; **v4-engine 26 stubbed checks green** (routing, silence gate incl. the 2 s silence case, te/gu OpenRouter-wins, digit normalisation, B→D with stubbed D, direct Gemini never called, hung legs time out at 4 s) — matches the builder's claimed 26.

Playwright detail (re-run from scratch, 76 tests, 47.2 min, log at `~/workspace/qa-v4-playwright-full.log`): **69 passed, 0 failed, 2 skipped, 5 flaky**. Skipped: session test 2 (reload restore — skipped by design per QUALITY-BAR) and live test 4 (translation on a real call — phone proof is manual, by design). Flaky, all passed on retry #1:
- 1i (same-device rejoin) — failed 1st attempt (1.0 m), passed retry.
- 1u (new tab auto-rejoin) — failed 1st attempt (3.0 m), passed retry.
- 1ad (rejoin after both sides ended) — failed 1st attempt (1.1 m), passed retry.
- **V4-4 (chunked fallback) — failed 1st attempt (1.9 m), passed retry in 12.5 s. Root cause of the failure was NOT the V4 engine: it failed in `twoPageV4Call` → `joinRoom`, the joiner never reaching `connected` in 30 s (`callState: "connecting"`, `dataOpens: 0`, ICE `new`, TURN 701 host-lookup error on the Metered relay) — a VM harness join-setup flake. The chunked-fallback assertions themselves passed on the retry.**
- live-1 (near-instant text translation probe, p50 < 3 s) — failed 1st attempt (1.0 m), passed retry; timing-sensitive production probe.

Note: the first Playwright run (before a VM/service restart wiped `/tmp` including its log at 63/76, all passing at that point) showed the same pattern — 1i and 1t flaky-first-attempt — so flakiness is a property of VM harness timing (joins, long tests), not of the V4 code; no test failed twice in either run. The re-run above is the counted run.

## 2. What the builder claimed vs what QA verified

| Builder claim (commit message / task handoff) | QA verdict |
|---|---|
| `lib/call-v4.ts` ~1,500 lines | **Verified** — 1,553 lines on disk. |
| `lib/v4-translate.ts` B→D only | **Verified** — 155 lines; unit test asserts only `api.groq.com` and `openrouter.ai` are fetched; `grep` over the whole V4 path finds no direct-Gemini translate call (see §5). |
| `lib/v4-routing.ts`, `lib/v4-normalize.ts` | **Verified** — 155 / 173 lines; routing, silence gate (0.02 RMS), te/gu OpenRouter-wins, digit/spelling normalisation incl. context-aware Telugu U+0C66→U+0C02, all unit-proven. |
| Routes `/api/v4-live-token`, `/api/v4/translate`, `/api/v4/stt-openrouter`, `/api/v4/stt-live`, `/api/v4/config` | **Verified present + GET 200 with expected shapes on the live Preview** (see §4). POST behaviour from the VM is egress-blocked — NOT verified live (see §7). |
| "every translation mode dispatches to the V4 engine" | **Verified in source** — all translator start sites funnel through `maybeStartTranslatorFor` → `startV4For` (`app/page.tsx` lines 4867, 5263, 5372, 6302, 6676, 7260, 7355, 7708, 9703, 9750); zero remaining `startLiveFor(` call sites (definition only, line 5330 sets `rec.translatorKind = "live"` inside the retained-but-undispatched function); `startGroqFor` appears only as the fallback in `onFailure` paths. Playwright 1b proves V4 is the first attempt in every mode (passed). |
| Unit v4-engine 26 checks | **Verified** — 26/26 green on re-run. |
| Playwright `tests/v4.spec.ts` (4 tests, stubbed legs, `injectTestTurn` seam) | **Verified real pipeline, not stubs-on-stubs** — `injectTestTurn` (`lib/call-v4.ts` ~1094) feeds the real `processTurn → resolveHeard → translate → page callbacks` chain; only the audio bytes are synthetic (16 kHz sine / zeros) and the Live final is passed as an argument. The spec header is honest about this. All 4 tests passed in the first (lost-log) run; re-run pending for final counts. |
| `translation-local` 1b/1c/1e/1h updated for V4 | **Verified** — 1b (V4 first in every mode), 1c (source check for `startV4For`), 1e (lag rescue via `/api/v4/translate`, first-wins), 1h (stale-interim rescue via `/api/v4/translate`) all passed in the first run. **Caveat on 1e/1h:** they invoke the rescue through the `__BHASHACALL__.rescueTurns` test hook, so they prove the rescue machinery, not that the automatic 6 s watchdog trigger fires for V4 peers — it does not (BUG-1). |
| Scorer WER normalisation + §16.4 p95 non-null fix; `download_fleurs2.py` float-decode fix, silent int16 fallback deleted | **Verified in source** — `v4-trials/score.mjs` strips `\u200b`, normalises spelling/digits, p95 over non-null `audioEndToFinalMs` only; `download_fleurs2.py` decodes IEEE-float WAVs via manual RIFF parse, has a `verify_speech` gate, and the old whole-file `np.frombuffer(..., int16)` fallback is gone (the remaining `np.frombuffer` uses at lines 163/193/195 are inside the typed float/int16/int32 decode branches, not a raw fallback). |
| Bench page + `/api/v4-trial/*` still work | **Verified** — `GET /v4-bench.html` 200 (28,237 bytes); `GET /api/v4-trial/config` 200 `{"groq":true,"gemini":true,"openrouter":true,"deepgram":false}`; `GET /api/v4-trial/stt-openrouter` and `/api/v4-trial/stt-gemini-live` 200 with expected shapes. Trial route `stt-gemini-live` now delegates to `lib/v4-live-chunk.ts` (`runTranscribeLiveChunk`), the same code `/api/v4/stt-live` uses. |
| Transport unchanged (PeerJS + TURN, no Oracle/LiveKit) | **Verified** — no `livekit`/`LiveKit` string in `app/page.tsx` or `lib/peer.ts`; `lib/call-v4.ts` header states "No Oracle, Cloudflare, LiveKit or other accounts"; PeerJS references intact. |

## 3. Bugs found

### BUG-1 — HIGH — The 6 s lag watchdog never rescues V4 turns (QUALITY-BAR item 12 broken on the V4 path)

**What should happen (QUALITY-BAR item 12):** a heard-final turn with no translation after 6 s is translated through the fallback while the session is STILL UP — no teardown, no restart gap. This is the Dec 4 safety net for a session that transcribes without completing.

**What actually happens on V4:** the watchdog loop skips every V4 peer, so a stalled V4 translation is never rescued in-call. The turn is dropped after the V4 engine's own 10 s translate timeout (`V4_TRANSLATE_TIMEOUT_MS`, `lib/call-v4.ts:182`) via `countTurnFailure`, with no retry of that turn; only after 3 consecutive turn failures does the session fail and the catch-up rescue run.

**Evidence (source, read by QA):**
- `app/page.tsx` lag-watchdog effect (~lines 4010–4027): the 1 s call-timer effect runs `rescuePendingTurns(rec.id, { onlyStaleMs: LAG_RESCUE_MS /* 6000 */, reason: "lag-rescue" })` only for peers where `rec.live` is set:
  ```js
  for (const rec of peersRef.current.values()) {
    if (!rec.live) continue;   // <-- V4 peers never pass this
    void rescuePendingTurns(rec.id, { onlyStaleMs: LAG_RESCUE_MS, reason: "lag-rescue" });
  }
  ```
  The effect is also gated to `translated`/`moderated` modes, so Text-only V4 turns have no rescue trigger at all.
- `startV4For` (`app/page.tsx` ~4774–4974) sets `rec.v4 = session`, `rec.translatorKind = "v4"`, `rec.v4SttLeg` — it never sets `rec.live`. The only place `rec.live` is assigned is inside the retained-but-undispatched `startLiveFor` (line 5334). `grep` for `startLiveFor(` call sites returns zero.
- `lib/call-v4.ts` `translate()` (~1362–1400): on timeout or non-OK it calls `countTurnFailure("translate")` and returns `null`; `processTurn` then returns — the turn is dropped, never re-queued for rescue.
- **Why the suite stays green while the behaviour is absent:** tests 1e/1h invoke the rescue through the `__BHASHACALL__.rescueTurns` test hook (`tests/translation-local.spec.ts:356` and ~:471), bypassing the watchdog gate entirely. Test 1f ("Dec 4 mechanisms are wired in source") is a source-presence check, not a behavioural proof for V4 peers. So the suite proves the rescue machinery works when called, and never proves the production trigger calls it for a V4 session.

**Repro (behavioural, for the builder's fix round):** in a two-page local call with the V4 engine up in Translated-only mode, inject a heard-final turn whose `/api/v4/translate` hangs (route stub that never responds) — wait 6 s, then 10 s: no rescue fetch fires at 6 s; at 10 s the turn is dropped (`countTurnFailure`), and the feed shows the heard text with no translation until the session fails after 3 such turns.

**Fix direction (builder's call):** include `rec.v4` peers in the lag-watchdog loop (e.g. `if (!rec.live && !rec.v4) continue;`), and consider whether the Text-only gate still makes sense now that Text-only has a real session (V4) that can stall. Re-prove with a behavioural test that drives the watchdog itself (no manual `rescueTurns` call) on a V4 peer.

**Scope note:** the V4 engine does mitigate the *other* Dec 4 stall shape on its own — a Live leg that never finalises is handled per-turn (flush on silence → 1.5 s late-final grace → chunked fallback, proven by V4-4). BUG-1 is specifically the heard-final + translation-stalled shape. It is bounded (10 s timeout, 3-failure session fail + catch-up, Groq fallback on session failure), but it is a direct violation of a numbered quality-bar item on the new engine path, and the suite cannot see it — hence NO SHIP rather than SHIP WITH NOTES.

### BUG-2 — LOW — V4's 10 s dedup compares raw text, so digit/spelling variants escape it

**Evidence:** `lib/call-v4.ts:1155` — `const norm = heard.text.trim().toLowerCase().replace(/\s+/g, " ");` — raw lowercase/whitespace only. The same module already has `sameTurnText()` (`lib/v4-normalize.ts`, spelling + digit normalisation) which the routing uses for te/gu disagreement. So a repeated turn rendered once as "3 बजे" and once as "तीन बजे" (or "हैलो" vs "हेलो") within 10 s is delivered twice instead of being dropped. The page-level item-13 dedupe (`lib/transcript-turns.ts:164`, normalised) still guards the *translated* side, so the user-visible impact is a duplicate heard line + a second translation, not a mis-pairing.

**Repro:** inject two identical turns 5 s apart, the second with digits rendered as words (e.g. "3 बजे मिलते हैं" then "तीन बजे मिलते हैं") — both are delivered; with `sameTurnText` the second would be dropped.

**Fix direction:** use `sameTurnText(heard.text, lastDeliveredHeard.raw, sourceLang)` (store the raw text alongside the norm) for the 10 s dedup comparison.

### No other bugs found

The following were specifically hunted and came back clean (evidence in §5–§6):
- Arm A (direct `gemini-3.5-flash`) is called nowhere in the V4 path.
- No API key material in any route response, log, or committed file.
- `/api/v4-live-token` is locked to `gemini-3.5-transcribe-live`, TEXT modality, with the origin + 20/hour/IP rate-limit guards intact.
- Per-language routing, silence gate, te/gu OpenRouter-wins, digit normalisation, B→D chain, 4 s per-leg timeout, chunked fallback order (Live-chunk → OpenRouter → Groq Whisper hi/en only, never te/gu) — all verified in source and unit-proven.
- First-wins dedupe, FIFO pairing (rescue re-checks the turn BY ID), "Translating — please wait…" pill (derived from transcript turns, engine-agnostic, so it covers V4 turns), pill naming the live STT leg ("V4 · Transcribe Live / OpenRouter / …"), dead-chain plain-words card + Retry (engine-agnostic `chainDead`/`chainDeadStep`, V4 `onFailure` feeds it), fail-open raw audio (`syncRemoteAudioDuck` un-mutes on `chainDead`, engine-agnostic), no-speech turns dropped (engine + page double net).
- Voice-over hold: `V4_TTS_MAX_HOLD_MS = 8000` — plays at the next pause (300 ms silence confirm) and never waits more than 8 s, inside the 10 s absolute ceiling of QUALITY-BAR item 14.

## 4. Preview verification (live deployment, GET only)

All from this VM, Dec 8 (re-run after the VM restart; identical results before and after):

| Endpoint | Result |
|---|---|
| `GET /` | 200, 14,578 bytes, ~1.1 s. HTML shell carries no V4 strings (expected — it is a shell); the served page chunk `/_next/static/immutable/chunks/3eml617du-7c_.js` (761,143 bytes) contains `gemini-3.5-transcribe-live`, `Transcribe Live`, and `__CALL_V4` — V4 markers present in the served JS. |
| `GET /api/v4-trial/config` | 200 `{"groq":true,"gemini":true,"openrouter":true,"deepgram":false}` |
| `GET /api/v4/config` | 200, same shape as above |
| `GET /api/v4-live-token` | 200 `{"configured":true}` (no token minted — GET only, by design) |
| `GET /api/v4/translate` | 200 `{"configured":true,"groq":true,"openrouter":true}` |
| `GET /api/v4/stt-openrouter` | 200 `{"configured":true}` |
| `GET /api/v4/stt-live` | 200 `{"configured":true,"model":"gemini-3.5-transcribe-live"}` |
| `GET /api/v4-trial/stt-openrouter` | 200 `{"configured":true}` |
| `GET /api/v4-trial/stt-gemini-live` | 200 `{"configured":true,"model":"gemini-3.5-transcribe-live"}` |
| `GET /v4-bench.html` | 200, 28,237 bytes |
| Alias `https://bhashacall-82kvvblke-rtumma756.vercel.app/api/v4/config` | 200 |

Deployment identity confirmed via Vercel `get_deployment` for `dpl_7PEZKRBTU4D9WNHyusaVQShMx9Kj`: state READY, `githubCommitSha 20f60c742df877e35bf4caa625ccf7517894a095`, `githubCommitRef justalk-v4-trial`, url `bhashacall-82kvvblke-rtumma756.vercel.app`.

## 5. Scope / security checks (source)

- **Arm A absent:** the only `generativelanguage.googleapis.com` URL in the V4 path is the `auth_tokens` endpoint in `app/api/v4-live-token/route.ts:53` (token minting, not translation). `lib/v4-translate.ts` fetches only `api.groq.com` and `openrouter.ai` (unit test asserts this per call). `lib/v4-live-chunk.ts` uses only `V4_TRANSCRIBE_MODEL = "gemini-3.5-transcribe-live"`. No `gemini-3.5-flash` direct-API call anywhere in `lib/call-v4.ts`, `lib/v4-*.ts`, `app/api/v4/*`, or `app/api/v4-live-token/`.
- **No key material:** `git grep` for `sk-…`, `sk-ant-`, `xox[baprs]-`, `AKIA…` across the repo returns nothing; no `.env`/credential/secret/`.pem`/`.key` files are tracked; no `GEMINI_API_KEY = "…"` literal exists in code; all Preview GET responses above contain only booleans/model names, no key material.
- **Token route guards:** `POST /api/v4-live-token` checks `isAllowedOrigin` (403 otherwise) and `checkRateLimit(req, "v4-live-token", 20)` (429 otherwise) before reading the key; the minted token is locked to `models/gemini-3.5-transcribe-live` with `responseModalities: ["TEXT"]`, `uses: 1`, 30-min expiry, 1-min new-session window; the long-lived key is never returned or logged. (Real mint unproven — see §7.)
- **Transport unchanged:** no LiveKit/Oracle references in the call path; PeerJS + TURN intact.
- **No new spending / accounts / keys:** the commit adds no env vars; `/api/v4/config` reports the pre-existing groq/gemini/openrouter keys, `deepgram: false` as before.
- **V4 spec honesty:** `tests/v4.spec.ts` header states plainly what it does and does not prove (stubbed legs, synthetic audio, no upstream proof). The `injectTestTurn` seam exists only when `__CALL_V4_TEST__` is installed; the page never calls it. `__CALL_V4_SESSION__` is exposed only under the same test hook.

## 6. Failover / regression / edge cases — what was actually proven

Proven (by the re-run unit suite + the Playwright suite + source read):
- **Kill Groq B → Arm D answers:** unit test (B 429 → D serves `openrouter-d`, model `google/gemini-3.5-flash`); B 502 + D 502 → `unavailable` with no direct-Gemini call; B empty answer → treated as failure, D attempted; both 429 → `rate_limited` naming the leg; hung B aborted at the timeout and D serves.
- **Kill Live leg (no finals) → chunked fallback:** Playwright V4-4 (no Live final → `/api/v4/stt-live` serves a valid 16 kHz mono PCM WAV, pill leg flips to `live-chunk`, turn completes). The engine's per-turn fallback order is Live-chunk → OpenRouter → Groq Whisper (hi/en only). Note the fallback engages at turn flush + 1.5 s late-final grace — it is not gated on the 8 s stall watchdog; the watchdog itself closes a silent Live session and reconnects (max 3), then stays chunked.
- **Kill both translate legs → plain-words dead-chain card with Retry:** engine-agnostic `chainDead`/`chainDeadStep` path; V4 `onFailure(kind, step)` feeds `chainDeadStep`, `catchUpPendingTurns` runs on failure, Retry restarts the V4 engine too (`retryTranslation` ends `rec.v4`). No silent stall by construction of the card — but see §7: the dead-chain card on a real V4 call is not live-proven.
- **Silence → OpenRouter NOT called:** unit (2 s digital silence RMS 0 → gate closed) + Playwright V4-3 (silent turn with a Live final: 0 OpenRouter POSTs, no hallucinated turn surfaced). No-speech turns dropped (engine `hasSpeechText` + page second net; Playwright 1ag).
- **te/gu OpenRouter-wins:** unit + Playwright V4-2 (Live "నమస్తే" replaced by OpenRouter "నమస్కారం, ఎలా ఉన్నారు?", pill leg flips to `openrouter`, Live text never surfaces).
- **10 s dedup (same text, same speaker):** unit + engine code; genuine repeats after the window pass (window is a plain time comparison). Digit/spelling variants escape it (BUG-2, Low).
- **FIFO pairing / first-wins:** `rescuePendingTurns` claims turns first-wins and re-checks the live turn BY ID after the fetch (Playwright 1a, 1e, 1h); page-level item-13 re-delivery drop lives in `lib/transcript-turns.ts` (engine-agnostic).
- **"Translating — please wait…" pill:** `translationPending` is derived from transcript turns (heard-final, no translation yet) at `app/page.tsx:10187` — engine-agnostic, so it covers V4 turns; pill names the live STT leg via `activeEngine` (`V4 · Transcribe Live / OpenRouter / …`). Playwright 1d asserts the pill clears after translation.
- **Invalid inputs:** `/api/v4/translate` 400s empty text, text > 2000 chars, and bad/missing `from`/`to` (source-verified; live POST not possible from the VM — see §7). Over-long turns: engine caps turns at 15 s (`V4_MAX_TURN_MS`); `blobToWav16k` bounds the chunked path.
- **Romanized Hinglish:** B→D both handle the codeswitch turn per the §16.5 bench; unit test proves the chain returns a translation (never empty) on a Romanized input with stubbed legs. Live proof needs a real call (§7).
- **Digit-heavy turns:** `normalizeDisplayText` renders standalone digit tokens as words per language; times/decimals/out-of-table numbers keep digits (unit-proven).
- **Mode switches / session restart / rejoin:** Playwright 1b (V4 restarts on every mode switch), 1v/1w/1y/1z/1x/1ad/1af (reload, rejoin, mode persistence) all passed in the first run; re-run pending for final confirmation.
- **390px mobile layout:** NOT proven — no test in the suite asserts no-horizontal-overflow at 390px (grep for `scrollWidth`/`overflow` across `tests/` returns nothing). The session spec resizes to 390×844 for one avatar-ring assertion only. Listed as NOT TESTED in §7.
- **Every button/form/link on the V4 call flow:** exercised through the suite's mode buttons, share, retry, room-code join, and call flows (no V4-specific UI was added beyond the pill leg label and the V4 engine itself); no V4-specific dead control found in source. The pill leg label is asserted in V4-1.

## 7. BLOCKED / NOT TESTED (from the VM — never counted as passed)

- **Real browser Live session (client-side Transcribe Live):** no real token has ever been minted from this VM; the client-side `GoogleGenAI.live.connect` path is stub-proven only (`__CALL_V4_TEST__.connect` in the V4 spec). The route's own header says this plainly. Needs a real browser UAT.
- **Real token mint:** `POST /api/v4-live-token` from the VM is egress-blocked (as are all POSTs to the Preview host). A real browser must prove a minted token opens a Transcribe Live session.
- **Real POST to Preview** (`/api/v4/translate`, `/api/v4/stt-openrouter`, `/api/v4/stt-live` with real audio/keys): egress-blocked from this VM. Route-level B→D failover with real legs is proven only by stubbed unit tests + the §13–§16 bench (which used the trial routes, not these production-named routes — though `/api/v4/stt-live` shares `lib/v4-live-chunk.ts` with the proven trial route, and `/api/v4/translate` shares `translateV4` logic with the bench arms).
- **Real two-phone calls (Phase 3):** hold, failover < 5 s with < 1 utterance lost, 30-min hold < 5% words lost, wait-state correctness on a live call, real-phone proof — all still owed, per the §16.7 build verdict. Nothing here substitutes for them.
- **8 s stall watchdog at its production value:** the V4 spec overrides it to 60 s (`v4WatchdogMs: 60000` in `tests/v4.spec.ts`) and pushes the Whisper confirm out of the test window (`v4ConfirmDelayMs: 120000`), so neither the 8 s watchdog timing nor the delayed Whisper confirmatory leg is behaviourally proven. The watchdog code path itself was read (see §3, BUG-1 context) but its firing at 8 s was never observed.
- **390px no-overflow on the call screens:** no overflow assertion exists in the suite (§6).
- **Deepgram:** no key, `deepgram: false` — still the pre-release gate, not a build blocker (unchanged from §16.7).
- **OpenRouter balance:** 121,314 tokens spent across the three bench runs; dollar cost still unverified — balance read still owed (parent/browser).
- **First Playwright run lost:** a VM/service restart mid-run wiped `/tmp` (including the first run's log) at 63/76 tests, all passing at that point except two flaky-first-attempts (1i, 1t — both passed on retry #1). The full suite was re-launched from scratch with its log at `~/workspace/qa-v4-playwright-full.log`; final counts in §1 are from the re-run.

## 8. Remaining limitations (carried from §16.7, unchanged by this build)

- Live te is the known weak leg (0.445 WER); te turns pay the OpenRouter roundtrip (~4.2 s median) on every turn by design.
- Groq Whisper confirmatory is hi/en only and diag-only (never re-translates); te/gu turns with no Live/OpenRouter text fail honestly.
- TTS is device `speechSynthesis` (V3's approach); the TTS option decision (Orpheus / Gemini native voice) is still owed.
- README documents no V4 section (minor doc gap — the engine is documented in code headers and this report, but not in the README a new reader would start from).

## 9. Release recommendation

**DO NOT SHIP this build.** Fix BUG-1 first (extend the 6 s lag watchdog to V4 peers; add a behavioural test that drives the watchdog itself on a V4 peer, with no manual `rescueTurns` call), fold in the BUG-2 one-liner if cheap, then re-run the full unit + Playwright suites and re-QA the fix. After that, the remaining gates are the ones §16.7 already named: Phases 3–4 live-call proof (failover, hold, wait-state), the user's phone test, the Deepgram key decision, and the OpenRouter balance read. The engine is otherwise sound — routing, gating, B→D chain, chunked fallback, pill, pairing, dedupe (modulo BUG-2), and the Preview deployment all verified — so the fix round should be short.

## 10. Files

- This report: `~/workspace/bhashacall/QA-REPORT-V4.md`
- Playwright re-run log: `~/workspace/qa-v4-playwright-full.log`
- Served-homepage capture: `~/workspace/qa-v4-home.html`; served page chunk: `~/workspace/qa-v4-page-chunk.js`

---

# RE-QA — Fix round (commit `323020b`), Dec 8, 2026

**Re-QA agent:** independent — no code was fixed. The only files I created/modified are this report (this appendix) and a temporary Playwright config (`playwright.qa-reqa.config.ts`, deleted at the end); `next-env.d.ts` was regenerated by `tsc`/`build` runs and reverted. Main, V1, V2, V3 and production were not touched.
**Fix commit under test:** `323020b` ("V4 fix round (QA NO SHIP): watchdog rescues V4 turns; dedup uses sameTurnText"), parent `20f60c7`, branch `justalk-v4-trial`. Diff `20f60c7`→`323020b` touches exactly 3 files: `app/page.tsx` (+22/−), `lib/call-v4.ts` (+20/−), `tests/v4.spec.ts` (+284). No other file in the diff.
**Deployment under test:** `dpl_FjTYR6DiCRhLeeCeTgJ2cBdgdMxZ` — READY, `githubCommitSha 323020b26dc51b1c14bb189b48e8b62d3b0b5426`, `githubCommitRef justalk-v4-trial`, url `bhashacall-rgr44tzi7-rtumma756.vercel.app`, alias `https://bhashacall-git-justalk-v4-trial-rtumma756.vercel.app` (confirmed via Vercel `get_deployment`, not via the builder's word).
**Verdict: SHIP WITH NOTES** — both QA bugs closed with behavioural proof run by me; no regression evidence in the 9 failed tests (all load/egress timeouts, no assertion implicating the fix). Notes: the 9 failed tests are unverified rather than proven-broken and should be re-run on a quieter VM; the user's phone test is still owed; the <20000 ms rescue bound proves the watchdog fires, not 6 s promptness. See §R-6.

## R-1. Re-run counts (by me, not taken from the fix agent)

| Suite | Passed | Failed | Skipped | Flaky (failed once, passed on retry) |
|---|---|---|---|---|
| Unit (`npm run test:unit`, 7 files) | 7 files green | 0 | 0 | 0 |
| `npx tsc --noEmit` | clean (exit 0) | 0 | — | — |
| `npm run build` | clean (exit 0, all 18 routes incl. all `/api/v4/*` + `/api/v4-live-token`) | 0 | — | — |
| Playwright full (79 tests, 1.7 h, local + live) | **61** | **9** | **2** | **7** |
| Preview GET checks (10 endpoints) | 10 × 200 | 0 | 0 | 0 |

Unit detail (re-run by me, log `/tmp/qa-reqa-unit.log`): voice-warmup PASS; translate-chain 22 checks green; gemini-client 10 green; transcript-turns 13 scenarios pass; diag-pairing pass; no-speech pass; **v4-engine 26 stubbed checks green** — matches the original QA count exactly.

Preview GETs (all 200, curl from the VM): `/` 200 (14,578 bytes); `/api/v4/config` 200 `{"groq":true,"gemini":true,"openrouter":true,"deepgram":false}`; `/api/v4-live-token` 200 `{"configured":true}`; `/api/v4/translate` 200 `{"configured":true,"groq":true,"openrouter":true}`; `/api/v4/stt-openrouter` 200 `{"configured":true}`; `/api/v4/stt-live` 200 `{"configured":true,"model":"gemini-3.5-transcribe-live"}`; `/api/v4-trial/config` 200 (same shape as `/api/v4/config`); `/api/v4-trial/stt-openrouter` 200; `/api/v4-trial/stt-gemini-live` 200 `{"configured":true,"model":"gemini-3.5-transcribe-live"}`; `/v4-bench.html` 200 (28,237 bytes). Served-homepage chunk list differs from the original QA's chunk (content-derived hashes prove a different build is served); page chunk `1s55zjeghz1n3.js` (761,142 bytes) contains `gemini-3.5-transcribe-live` and `__CALL_V4` (saved at `/tmp/qa-reqa-chunk-1s55zjeghz1n3.js`).

## R-2. Per-bug verdicts

### BUG-1 (HIGH) — CLOSED

**Source (verified by me):** `app/page.tsx` ~4015–4042 — the watchdog loop now reads `if (!rec.live && !rec.v4) continue;` and calls `rescuePendingTurns(rec.id, { onlyStaleMs: LAG_RESCUE_MS, reason: "lag-rescue" })` for V4 peers. The mode gate is `translated || moderated || text`. `LAG_RESCUE_MS = 6000` (line 356); the effect runs on the 1 s call-timer tick (`[elapsed]`). Comments explain V4 peers carry `rec.v4`, never `rec.live`.

**Behaviour (run by me, not the fix agent):** V4-5 passed **first attempt** (1.8 m) in my full-suite run — the hang-first `/api/v4/translate` stub, no `rescueTurns` hook call, `translatePosts === 2`, exactly 1 turn, rescue within the <20000 ms bound. The watchdog itself rescued the stalled V4 turn. V4-7 (Text-only, same stub) also passed **first attempt** (40.2 s).

### BUG-2 (LOW) — CLOSED

**Source (verified by me):** `lib/call-v4.ts` ~1164 — the 10 s dedup now compares `sameTurnText(heard.text, this.lastDeliveredHeard.raw, this.sourceLang)`; `sameTurnText` (`lib/v4-normalize.ts:171`) normalises via `normalizeForWer` (spelling + digit→words per language + punctuation strip), so "3 बजे" vs "तीन बजे" normalise equal in Hindi. Import present (`lib/call-v4.ts:93`).

**Behaviour (run by me):** V4-6 passed on **retry #1** (44.7 s) — back-to-back inject "3 बजे मिलते हैं" then "तीन बजे मिलते हैं", 1 turn + 1 translate POST. Its first attempt (2.4 m) failed in `joinRoom` before any dedup assertion: the joiner sat at `callState: "connecting"`, `dataOpens: 0`, ICE `new`, with a STUN 701 host-lookup error (`stun1.l.google.com`) — a VM harness join-setup failure, not a dedup failure. The fix agent's own run showed the identical first-attempt join-timeout pattern for V4-6 (then 42.1 s on retry); that log is builder-side evidence only — my retry pass is the independent proof.

### Text-only mode-gate lift — verdict: KEEP

The concurrent edit (watchdog mode gate extended to include Text-only via `voiceModeRef.current !== "text"`, 2 lines + comment in `app/page.tsx`) is **correct and safe — keep it**.

Reasoning, verified in source: `maybeStartTranslatorFor` (`app/page.tsx` ~5376) returns early only when `voiceModeRef.current === "call"`; otherwise it calls `startV4For`. So Text-only **does** start a real V4 session (translation on, `speakTranslation` off) and therefore has real stallable turns with the same dropped-turn harm as Translated mode. Call-only starts no translator session at all, so its exclusion is preserved — the gate lift does not rescue anything that has no session. Rescue semantics are unchanged (first-wins claim, FIFO pairing). Behavioural proof: V4-7 passed first attempt in my run (40.2 s) — the watchdog rescued a stalled V4 turn in Text-only mode. Cleanly revertible if the user ever disagrees, but there is no reason to revert.

### The <20000 ms rescue bound — honest, with a stated limit

The bound is **honest as a regression test for "the watchdog fires at all while the session is up"** and adequate against the session horizon (3 consecutive 10 s turn failures ≈ 30 s before the session fails). It is **not** a proof of 6 s promptness: promptness at 6 s rests on code inspection (`LAG_RESCUE_MS = 6000` + the 1 s tick), because the tick drifts under VM load (fix agent measured 9.5 s / 12.7 s rescues). The tests do not log the exact `rescuedMs`, only the <20000 assertion, so no observed rescue time can be quoted from my run — V4-5's 1.8 m total includes join/setup. On a real phone the 1 s tick should be reliable; 6 s promptness on a real device remains unobserved (see §R-5).

## R-3. Playwright full suite — 61 passed / 9 failed / 2 skipped / 7 flaky (79 tests, 1.7 h)

Full log: `/tmp/qa-reqa-playwright-prod.log`. Skipped (by design): session test 2 (reload restore) and live test 4 (translation on a real call — phone proof is manual).

**V4 spec 7/7 in my run** (all first attempt except V4-6): V4-1 43.1 s, V4-2 36.9 s, V4-3 50.5 s, V4-4 47.0 s, V4-5 1.8 m, V4-6 retry 44.7 s, V4-7 40.2 s. V4-4 (flaky in the original QA) passed first attempt here.

**Watchdog-rescue focus (translation-local):** 1e flaky-first-attempt, passed retry (16.0 s); 1f passed first attempt (285 ms, source check); 1h passed first attempt (14.4 s).

**Flaky 7 (all passed on retry #1):** session 1g (destroyed joiner auto-rejoin), translation-local 1e, 1i, 1v, 1ac, 1ah, V4-6. First-attempt failure modes are the known VM-harness pattern: joins stuck at `callState: "connecting"` with `dataOpens: 0` and STUN/TURN 701 host-lookup errors, or bare 60 s timeouts. 1ad (flaky in the original QA) passed first attempt in this run (1.1 m).

**Failed 9 — failure-detail analysis (from the run-end failure section + error-context dumps):**

| Test | Failure mode | Classification |
|---|---|---|
| 5. host-drop resilience | 180 s timeout both attempts; election never completed (`winner` null at `call-quality.spec.ts:143`) | Load — multi-peer (3+ contexts) election under VM load. No assertion failure. Watchdog link implausible: the watchdog effect is gated on calling+connected and only calls `rescuePendingTurns`; election is roster/PeerJS logic. |
| 7. Groq fallback live | Bare 60 s timeouts both attempts (no assertion reached) | Egress — fetches production `https://bhashacall-one.vercel.app/api/groq-transcribe` via node fetch. Production verified reachable after the run (curl: groq-transcribe 200 in 2.9 s, home 200 in 2.4 s). |
| 8. group calls, max 4 | Bare 180 s / 60 s timeouts both attempts | Load — 5-context join under VM load. No assertion failure. |
| 9. fully free | Bare 60 s timeouts both attempts (no assertion reached) | Egress — fetches production `/api/live-token` via node fetch (same cause as 7; live-token answered <redacted> on post-run curl). The source half of this test (no stripe/checkout/priceId/billing in `app/page.tsx`) is unaffected. |
| session 1e. explicit end disconnects | 60 s timeout at `page.reload` waiting for navigation `"load"`; retry died in `page.goto` teardown | Load — the reload never completed in 60 s. The no-restore assertion was never reached as a failure. Watchdog link implausible: after End the effect returns early. |
| session 1h. joiner restore card | Hook condition not met in 30 s: joiner stuck `callState: "connecting"`, `dataOpens: 0`, TURN 701 "Failed to establish connection" | Load/network — ICE host-lookup failure under VM load. Retry died in `browserContext.newPage` teardown. |
| session 1j. Move to Safari — host link | `locator.click` timed out: `create-btn` never visible/stable in 60 s | Load — page load slow under VM load. |
| session 1k. Move to Safari — joiner link | Same as 1j (`create-btn` never visible/stable in 60 s) | Load — same cause. |
| live 1. near-instant text translation probe | 1st attempt: 60 s timeout (production fetch). Retry: assertion `p95 < 6000` failed (`translation.spec.ts:84`; p50 passed) | Egress/production latency — a probe of production translation latency through the slow egress proxy at that moment, not a local-code failure. Original QA had live-1 flaky too. |

**No failure shows a wrong translation, a duplicate turn, a missed rescue, or a watchdog misfire.** None of the 9 is a regression attributable to the fix on the evidence: every one is a timeout whose root error is join/election/page-load slowness or an ICE 701 host-lookup failure, and the suite ran under heavy concurrent VM load (load averages 20–47 during the run; other agents' ffmpeg renders and builds were running — I did not touch them). Test 4 (calls connect and hold) passed first attempt here (53.5 s) after failing first attempt in all three dev-server runs — consistent with load, not code. The 9 are therefore **unverified, not proven-broken**; they go back as "re-run on a quieter VM", not as fix items.

**Regression (non-V4 modes):** no regression evidence. All non-V4 failures above are timeouts with no assertion implicating the fix; the watchdog/dedup changes touch only V4 turn handling, and the shared-page watchdog loop's only behavioural change for non-V4 peers is nil (the loop previously skipped nothing it now processes for live peers — `rec.live` peers were already rescued; V4 peers are additive).

## R-4. Harness deviation — disclosed, not hidden

The task asked for the full suite against local dev. It could not complete that way: `next dev` exited mid-run **4 times** with no error — `/tmp/justalk-dev.log` ends with normal 200s + `\x1b[?25h` (cursor-restore escape = clean shutdown, not a crash); after each death every subsequent test failed fast (2–5 s) at page load. Logs: `/tmp/qa-reqa-playwright-full.log` (run 1), `/tmp/qa-reqa-v4spec.log` (targeted v4 run, 2 passed then dead server), fix agent's `qa-v4-fix-playwright3.log` (same death signature). Likely cause is VM resource exhaustion / cell memory pressure (load 16–47, peaks 89.59; swap in use; many concurrent heavy jobs); the exact mechanism is unproven (`dmesg`/`journalctl` show no OOM lines, likely no permission).

After the 4th death I switched the harness to a **local production build** (`next start -p 3000`, same commit `323020b`, same tests, same config minus the `webServer` block — temp config `playwright.qa-reqa.config.ts`, deleted at the end) with local PeerJS on 9000. Justification, verified before running: the test hooks are **not** dev-gated — `__BHASHACALL__` is set unconditionally (`app/page.tsx:2165`), `__CALL_V4_TEST__` is read unconditionally (`lib/call-v4.ts:290`), no `NODE_ENV` gating found; local tests need no API keys (tests 7/9 fetch production; local V4 routes are stubbed in tests). The prod server stayed alive for the entire 1.7 h run (`prod:200` on every check). Code and tests are identical to the dev path; only the server binary differs. This is the counted run in §R-1/§R-3.

## R-5. Scope / security spot re-check (re-run by me)

- **Arm A still absent:** `gemini-3.5-flash` mentions in the V4 path are comments/docs or the OpenRouter-routed model name only; `groqTranslateLlama` (`lib/v4-trial.ts`) fetches only `https://api.groq.com/openai/v1/chat/completions`; the direct-Gemini helper `geminiTranslateWithModel` is called ONLY from `app/api/v4-trial/translate-arm/route.ts` (bench route), never from the production V4 path (`lib/call-v4.ts`, `lib/v4-translate.ts`, `app/api/v4/*`); the only `generativelanguage.googleapis.com` URL in the V4 path is the `auth_tokens` endpoint in `app/api/v4-live-token/route.ts:53` (token minting, not translation).
- **No key material:** `git grep` for `sk-…`, `sk-ant-`, `xox[baprs]-`, `AKIA…`, `AIza…` across tracked files returns nothing; no tracked `.env`/credential/secret/`.pem`/`.key` files. No LiveKit/Oracle references in the call path (only a comment in `lib/call-v4.ts:64` stating none). `lib/v4-translate.ts` fetches only via Groq + OpenRouter clients (unit test asserts only `api.groq.com` and `openrouter.ai`).
- **Transport unchanged; bench page + `/api/v4-trial/*` still work** (10 × 200 in §R-1, incl. `/v4-bench.html`, `/api/v4-trial/config`, `/api/v4-trial/stt-openrouter`, `/api/v4-trial/stt-gemini-live`).

## R-6. BLOCKED / NOT TESTED (from the VM — never counted as passed; carried from §7)

- **Real browser Live session (client-side Transcribe Live):** still stub-proven only. Needs a real browser UAT.
- **Real token mint:** `POST /api/v4-live-token` from the VM is egress-blocked (as are all POSTs to the Preview host).
- **Real POST to Preview** (`/api/v4/translate`, `/api/v4/stt-openrouter`, `/api/v4/stt-live` with real audio/keys): egress-blocked from this VM.
- **Real two-phone calls (Phase 3):** hold, failover < 5 s with < 1 utterance lost, 30-min hold < 5% words lost, wait-state correctness on a live call — still owed.
- **6 s watchdog promptness on a real device:** the <20000 ms bound proves firing, not 6 s promptness (see §R-2). Unobserved on a real phone.
- **390px no-overflow on the call screens:** no overflow assertion exists in the suite (unchanged from §6/§7).
- **Production p95 translation latency:** live-1's retry measured p95 ≥ 6 s through the egress proxy at run time (p50 passed) — a probe result to watch, not a pass and not a local-code failure.
- **Deepgram:** no key, `deepgram: false` — still the pre-release gate, not a build blocker (unchanged from §16.7).
- **OpenRouter balance:** dollar cost still unverified — balance read still owed (parent/browser).

## R-7. Release recommendation

**SHIP WITH NOTES this build to the trial branch (Preview only).** Both QA bugs are closed with behavioural proof run independently by me (V4-5 first attempt, V4-6 retry, V4-7 first attempt; V4 spec 7/7 in my run), the Text-only gate lift is correct and kept, and the 9 failed tests show no regression evidence — all are load/egress timeouts, and they are recorded above as unverified rather than passed. Do **not** promote to production/main until the standing gates are met: the user's phone test, Phases 3–4 live-call proof, the Deepgram key decision, and the OpenRouter balance read (§16.7). The 9 failed tests should be re-run on a quieter VM before the next phase; if any reproduces there with an assertion failure, it becomes a new bug, not a re-QA dispute. The fix agent's own v4.spec 7/7 log (`qa-v4-fix-v4spec.log`) was read but is builder-side evidence only and was not counted as mine.

## R-8. Files (re-QA)

- This report: `~/workspace/bhashacall/QA-REPORT-V4.md` (this appendix)
- Playwright full run (prod server, counted): `/tmp/qa-reqa-playwright-prod.log` (61 passed / 9 failed / 2 skipped / 7 flaky, 1.7 h)
- Dev-server death runs (reference): `/tmp/qa-reqa-playwright-full.log`, `/tmp/qa-reqa-playwright-run1-deadserver.log`, `/tmp/qa-reqa-v4spec.log`
- Unit / tsc / build: `/tmp/qa-reqa-unit.log`, `/tmp/qa-reqa-tsc.log`, `/tmp/qa-reqa-build.log`, `/tmp/qa-reqa-build2.log`
- Preview captures: `/tmp/qa-reqa-home.html`, `/tmp/qa-reqa-chunk-1s55zjeghz1n3.js`
- Temp config (deleted at end of task): `~/workspace/bhashacall/playwright.qa-reqa.config.ts`
