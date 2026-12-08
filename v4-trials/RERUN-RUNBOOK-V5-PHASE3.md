# JusTalk V5 Phase 3 — Bench Rerun Runbook (live-browser task)

**Status: APPROVED by the user Dec 8, 2026, ~4:54 p.m. EST.**
**Do NOT run this from the VM.** VM egress blocks POST to Preview
(see `v4-trials/bench.mjs` header). This rerun goes through a
live-browser task arranged by the parent agent. This file is the
exact procedure for that task. Nothing in this file authorises any
other spend.

## 0. What this rerun is

Re-baseline of the V4 bench on the **`justalk-v5`** branch deployment,
with the Phase 3 bench expansion (Worker B, Dec 8, 2026):

| Change vs the Dec 8 RETEST | Provider calls |
|---|---|
| te↔en translation rows: 26 new text turns (13 te→en + 13 en→te), Arms B + D | +52 |
| Conversational STT rows (Kokoro audio, verified speech): conv-hi-01/02, conv-en-01/02, cs-hi-en-01 — OpenRouter webm+mp4 + Live wav16 each | +15 |
| Code-switch / conversational te/gu audio: conv-te-01, conv-gu-01, cs-te-en-01 — **audio pending, 0 calls**, recorded as explicit skipped rows | 0 |
| LID evaluation rows (8 labelled utterances) — client-side only | 0 |
| **FULL scope total (Arm A skipped)** | **224 provider calls, 228 recorded rows** |

Per-leg FULL breakdown: OpenRouter STT 76, Live STT 40,
Live-pinned 4, Arm B translate 52, Arm D translate 52.
Recorded rows add 1 Deepgram config row (no call — no key) and
3 audio-pending skipped rows.

**The approved "158-call" figure is the PRE-Phase 3 scope.**
Counted from the plan against the files actually served, the old
scope was **157 provider calls / 158 recorded rows** (the 158th row
is the no-call Deepgram config row). The Phase 3 expansion adds
67 provider calls. The tier table in §2 brings the run back inside
the approved envelope when the balance requires it.

**Baseline if this rerun does not happen:** the Dec 8 RETEST JSONs
stand — `v4-trials/bench-results-2026-12-08-tetegu-retest.json`
(184 calls, status `done`). No rerun, no spend, no re-baseline.

## 1. Preconditions (all must hold — if any fails, STOP and report)

1. **User approval: GRANTED** Dec 8, 2026, ~4:54 p.m. EST (live-browser
   task, Arm A skipped, ~13–24 min for the 158-call scope).
2. **Deployment:** the `justalk-v5` branch Preview deployment is live.
   The dispatch message from the parent supplies its exact URL.
   Expected pattern (same as the V4 Preview):
   `https://bhashacall-git-justalk-v5-rtumma756.vercel.app`
   — **verify it with the §3 pre-flight check; if it 404s or serves
   the old manifest, STOP. Do not guess another URL.**
3. **Balance read first (§2).** No bench page is opened before the
   balance is read.
4. **Arm A is skipped** in every tier (URL param `arms=B,D`).

## 2. Step 1 — Read the OpenRouter balance FIRST (before anything else)

1. In the browser, open `https://openrouter.ai/settings/credits`
   (signed in to the account the bench uses).
2. Record, with timestamp (EST):
   - **Remaining credit $___** / **Spent (cumulative) $___**
3. Last verified: **Dec 8, 2026, 8:36 a.m. EST — $8.97 remaining /
   $1.03 spent.** The "~$8.15 remaining" figure in the architecture
   doc is an **estimate, unverified** — never use it as the balance.
4. **Pick the tier from the live balance** (rule: pick the fullest
   tier whose estimated cost + a **$0.50 safety reserve** is ≤ the
   live remaining balance). Estimated cost uses the Dec 8 rate
   (~$0.40 / 158 calls ≈ **$0.00253/call**) — an estimate; the
   actual spend is whatever the balance says afterwards (§6).

| Tier | Scope (cuts applied, in order) | Provider calls | Recorded rows | Est. cost | Run iff remaining ≥ |
|---|---|---|---|---|---|
| **FULL** | No cuts | 224 | 228 | ~$0.57 | **$1.07** |
| **T1** | C1: drop OpenRouter mp4-variant STT rows (keep the 2 F5 probe rows) | 189 | 193 | ~$0.48 | $0.98 |
| **T2** | T1 + C2: drop the 4 live-pinned probe rows | 185 | 189 | ~$0.47 | $0.97 |
| **T3** | T2 + C3: drop Arm D hi↔en rows (26) | 159 | 163 | ~$0.40 | $0.90 |
| **T4** | T3 + C4: drop Live-leg conversational rows (4) | 155 | 159 | ~$0.39 | $0.89 |
| **T5** | T4 + C5: drop Arm D te↔en rows (26) | 129 | 133 | ~$0.33 | $0.83 |
| **DO NOT RUN** | Remaining < $0.83 | — | — | — | — |

**What each cut loses (so the loss is a choice, not a surprise):**
- **C1 (mp4 variants):** loses the webm-vs-mp4 format-parity check
  (F5). Every item stays covered once (webm). The F5 smoke pair
  (hi-01 webm+mp4, the first two rows) is always kept.
- **C2 (live-pinned):** loses the pinned-language confirmation.
  Gate 2 was already answered Dec 8 (pinning does not rescue te);
  this is confirmatory only.
- **C3 (Arm D hi↔en):** loses the fallback-arm re-measure on hi↔en.
  Arm D hi↔en was measured 3× already; Arm B (primary) is untouched.
- **C4 (Live conversational):** loses the Live-leg conversational
  measure; OpenRouter conversational rows still run.
- **C5 (Arm D te↔en):** loses the fallback-arm measure on the NEW
  te↔en rows; Arm B te↔en (the primary-path measurement) still runs.

**NEVER cut, in any tier:** FLEURS te/gu OpenRouter rows (Telugu
primary baseline), Live hi/en FLEURS rows (routing baseline),
Arm B te↔en rows (the new mandatory measurement), the codeswitch
rows (cs-hi-en-01 STT + tr-*-05-codeswitch translate rows — the
Phase 3 exit criterion), the F5 probe pair, or the LID rows
(client-side, free). If the balance cannot fund even T5, **do not
run** — report the balance and let the RETEST JSONs stand.

## 3. Step 2 — Pre-flight: verify the deployment serves Phase 3

**Before opening the bench page**, in the same browser, open:

```
<deployment-url>/v4-audio/manifest.json
```

Search the page (Ctrl+F) for **`tr-te-en-01-plain`**.
Also confirm `conv-hi-01`, `cs-hi-en-01`, and `"lid"` are present.

- **Found → proceed to §4.**
- **Not found → the deployment is STALE (pre-Phase 3). STOP. Do not
  run the bench.** Report: deployment URL + "manifest lacks Phase 3
  rows". A run on the stale manifest would spend credit re-measuring
  the old scope and prove nothing about te↔en.

## 4. Step 3 — Open the bench page (it auto-runs — do NOT click Run again)

Open the tier URL (replace `<deployment-url>` with the §1 URL):

| Tier | URL |
|---|---|
| FULL | `<deployment-url>/v4-bench.html?arms=B,D` |
| T1 | `<deployment-url>/v4-bench.html?arms=B,D&skipMp4=1` |
| T2 | `<deployment-url>/v4-bench.html?arms=B,D&skipMp4=1&skipPinned=1` |
| T3 | `<deployment-url>/v4-bench.html?arms=B,D&skipMp4=1&skipPinned=1&skipArmDHi=1` |
| T4 | `<deployment-url>/v4-bench.html?arms=B,D&skipMp4=1&skipPinned=1&skipArmDHi=1&skipLiveConv=1` |
| T5 | `<deployment-url>/v4-bench.html?arms=B,D&skipMp4=1&skipPinned=1&skipArmDHi=1&skipLiveConv=1&skipArmDTe=1` |

- The page **auto-runs on load**. Do **not** click "Run bench" —
  a second click is ignored while running, but do not risk it.
- **Never open the bare `/v4-bench.html` URL**: without
  `?arms=B,D` it runs Arm A too (+52 calls, ~+$0.13) — outside
  the approval.
- The status line shows the active scope
  (e.g. `RUNNING — arms B,D · skipMp4 …`); confirm it matches
  the tier picked in §2 before letting it run. If it does not,
  close the tab immediately (only the first rows will have run)
  and report.

## 5. Step 4 — While it runs

- **Keep the tab visible and focused.** Do not navigate away, do
  not close the laptop lid, do not let the tab sleep. Background
  throttling stalls the run.
- **Expected duration** (Dec 8 RETEST rate: 184 calls in 16 min,
  ≈5.2 s/call): FULL ~20–28 min; T3 ~14–18 min (the approved
  13–24 min window); T5 ~11–15 min. The timer is the status line,
  not a deadline.
- **Stall rule:** if no new row appears for **>5 minutes**, wait
  5 more minutes. If still stalled, note the last row number and
  time, leave the tab open, and report — **do not refresh**.
  A refresh restarts the run from row 1 and **double-spends**.
- **Errors are data:** a row with http ≠ 200 is recorded with its
  error and the run continues. Do not stop the run for a failed row.
  Only a page crash or a `status: error` end-state stops it.
- **If the tab crashes:** re-open the page, copy whatever JSON is
  in the "Full JSON dump" box, and report it as a partial run.
  Do not re-run without a fresh instruction.

## 6. Step 5 — Finish, save, re-read the balance

1. Wait for the status line to read **`DONE — N/M calls …`**.
2. Click **"Download results JSON"**. The browser downloads
   `v4-bench-results.json` — **rename on save to the exact name:**
   **`bench-results-2026-12-08-v5phase3.json`**
   and place it in the repo at:
   **`v4-trials/bench-results-2026-12-08-v5phase3.json`**
   (hand the file to the parent agent; do not rename it anything else).
3. Verify the saved file before reporting: search it for
   `tr-te-en-01-plain`, `conv-hi-01`, `cs-hi-en-01`, and `"summary"`.
   If any is missing, the run was not the Phase 3 scope — report that.
4. **Re-read the balance** at `openrouter.ai/settings/credits`
   (same account, timestamp it):
   - **Remaining credit $___** / **Spent (cumulative) $___**

## 7. Step 6 — Report back (paste this, filled in)

```
RERUN RESULT — JusTalk V5 Phase 3 (Dec 8, 2026)
Tier run: FULL / T1 / T2 / T3 / T4 / T5 (bench URL used: …)
Deployment URL: …
Balance BEFORE: $___ remaining / $___ spent (time ___ EST)
Balance AFTER:  $___ remaining / $___ spent (time ___ EST)
SPEND: $___ (before − after)
Calls: ___ provider calls in ___ recorded rows (stt ___ / translate ___)
  http mix: 200×___, 4xx×___, 5xx×___, 0/timeout×___
  usage tokens (from JSON usage block): …
Status line at finish: DONE — ___/___ calls in ___s
Results file: v4-trials/bench-results-2026-12-08-v5phase3.json (verified: contains tr-te-en-01-plain / conv-hi-01 / cs-hi-en-01 / summary)
LID summary (from JSON lid block): per-span accuracy ___ / switch-point within ±1 word ___ / false-switch rate ___ (n=8)
Notable failures / stalls: …
```

The **spend to report alongside results** is the balance difference
(before − after), not the §2 estimate. If actual spend exceeds the
tier estimate by more than 2×, flag it in the report — do not
re-run to "check".

## 8. If the user declines, or the balance is too low

- Do **not** run. Do **not** spend.
- The baseline stands: `v4-trials/bench-results-2026-12-08-tetegu-retest.json`
  (Dec 8, 04:34–04:50 EST, 184 calls, status `done`) remains the
  only run on verified-real te/gu speech, and the Phase 3 exit
  reporting uses it plus the (unrun) new rows marked **not run**.
- Report: "Rerun declined / balance $___ — RETEST JSONs stand as baseline."

## Appendix A — Pending te/gu audio capture (NOT part of this rerun)

`conv-te-01`, `conv-gu-01`, `cs-te-en-01` have no audio: Kokoro has
no te/gu voice and no other free/offline TTS for te/gu was available
in the environment. Do **not** attempt to capture this audio during
the rerun. The procedure for a later, separate browser task:

1. In a desktop browser, open a blank page and run in the console:
   `speechSynthesis.getVoices()` — confirm a `te-IN` and a `gu-IN`
   voice exist on that machine (they are OS voices; availability
   varies — on many systems neither exists, in which case this
   procedure cannot run and the rows stay pending).
2. For each pending item, speak its manifest `text` with the matching
   voice (`speechSynthesis.speak`, rate 1.0) while capturing the tab
   audio (e.g. browser tab-capture / OS recorder) to 16 kHz mono WAV.
3. Verify each capture with the F-7 speech gate
   (`v4-trials/download_fleurs2.py: verify_speech` — peak ≥0.02,
   RMS ≥0.002, ZCR 0.005–0.6, ≥20% active windows) before saving.
4. Save as `v4-trials/audio/<id>.wav`, convert with
   `v4-trials/convert.sh` commands, mirror the `-16k.wav` / `.webm` /
   `.mp4` variants to `public/v4-audio/`, set `audioStatus: "ready"`
   and `duration_s` in **both** manifest copies.
5. The pending rows then join a later bench run — they are **not**
   back-filled into this rerun's JSON.

## Appendix B — How the counts were derived

- The bench page's `buildPlan()` was replicated in Node
  (`/tmp/count-plan.mjs`, `/tmp/count-tiers.mjs` — scratch, not
  committed) against `v4-trials/audio/manifest.json` and the files
  actually served from `public/v4-audio/`. A row counts as a provider
  call only if its audio file exists (STT) or it is a text turn
  (translate). Missing audio → http-0 row, no call.
- Pre-Phase 3 recount: **157 provider calls / 158 recorded rows**
  (openrouter 66, live 35, live-pinned 4, B 26, D 26) — this is the
  source of the approved "158-call" figure: 158 rows including the
  no-call Deepgram config row.
- Post-Phase 3 FULL recount: **224 provider calls / 228 recorded
  rows** (openrouter 76, live 40, live-pinned 4, B 52, D 52).
- Cost rate: Dec 8 estimate ~$0.40 per 158-call run
  (≈$0.00253/call), scaled linearly per tier. It is an estimate:
  OpenRouter STT and translate rows do not cost the same per call,
  and model pricing may differ. The balance difference is the truth.
- Duration rate: Dec 8 RETEST, 184 calls in 16 min (≈5.2 s/call).
