# Re-QA Report — Just Talk hero fix round (targeted, independent)

Date: 2026-12-12 · Scope: uncommitted working tree in `~/workspace/bhashacall`
Prior verdict: `QA-REPORT-2026-12-12-JUSTTALK-HERO.md` NO-SHIP (1 HIGH, 2 MEDIUM)
Evidence: `qa-evidence-justtalk-hero/reqa/` (own probe `probe.mjs`, `probe-results.json`, `probe.log`, screenshots, build/unit/tsc/Playwright logs). Builder claims were not relied on; every check below was re-run or re-probed independently, with the forced Gemini failure placed on the **guest** side (builder spec forces it on the host). No code fixed, nothing deployed.

## Verdict: NO-SHIP (to Preview) — one residual label

Two of the three defects are fully fixed and the third (disclosure/backup honesty) is fixed everywhere **except the live-status pill**, which still claims a fallback is serving a non-core pair when none was started. That is the same false statement the prior NO-SHIP blocked on, in the most prominent status badge on the call screen, directly above the now-correct paused label. It is a small, contained fix; everything else in this round passes, including the full hero + gemini4 specs re-run by me.

### Residual defect (MEDIUM) — live pill still says "Translation via fallback" for a paused non-core pair

Reproduced live in my own two-page probe (French host / Spanish guest, guest token mint forced 429, guest switched to Hear translation): engine label correctly reads "Translation paused — retrying Gemini Live Translate (the backup engine covers Hindi, Telugu, Gujarati and English)", `engineUi="paused"`, `engineAttempts=["gemini4"]`, `translatorKinds` null — no backup started — but the yellow live pill directly above it reads **"Translation via fallback"** (`noncore-guest-paused.png`).

Root cause (code-inspected): the Gemini 4 `onFailure` handler in `app/page.tsx` calls `setPeerTranslationState(peerId, "failed-over", kind, "gemini4", …)` unconditionally, before the non-core check that sets `engineUi="paused"` and skips `startV4For`. `deriveTranslationDisplay` row 4 (`lib/v5-outcome-ledger.ts`) maps any `failed-over` peer to pill "Translation via fallback" (diagnostics line likewise), with no knowledge of the non-core paused state. The builder's new hero spec asserts the engine label only, so it cannot catch this.

Fix requested: for a non-core pair the pill (and diagnostics) must say paused/retrying — e.g. pass the paused/non-core fact into `deriveTranslationDisplay`, or use a distinct peer state for non-core Gemini failure — and add a `live-pill` assertion to the non-core hero spec so it stays fixed. Core-pair fallback pill behaviour (G4-2, v5-phase3) must stay as-is.

## What passed (own runs)

### Defect 1 (HIGH, peer mislabelled English) — FIXED
Own two-page call, French host / Spanish guest (guest picked independently from the real link shape; link carries `hostLangCode=fr`):
- Cards: host peer "Guest 1 (Speaker) Spanish" / mine "You (Host) French"; guest peer "Host (Speaker) French" / mine "You (Guest) Spanish" — no "English" anywhere.
- Tiles (`conference-stage`): French · Host + Spanish on both sides.
- Roster codes behind them: `conference.participants` langCodes exactly `["es","fr"]` on **both** sides (core `lang` remains the `en` fallback, but nothing renders it as the person's language).
- Info card: host "You hear French · They speak Spanish"; guest "You hear Spanish · They speak French".
- Screenshots: `noncore-host-live.png`, `noncore-guest-live.png`.

### Defect 2 (MEDIUM, disclosure/backup honesty) — FIXED except pill above
- Home note (fr+es selected): "French and Spanish run on Gemini Live Translate — if it's busy, translation in that language pauses and retries (the backup engine covers Hindi, Telugu, Gujarati and English). Read translation captions run on Gemini too, with no spoken translation in that mode."
- Disclosure on home, joiner, and in-call (both sides): "…If it's busy, Hindi, Telugu, Gujarati and English switch to the backup engine automatically; other languages pause and retry." The old blanket "JusTalk switches to the backup engine automatically" is gone.
- Joiner note names Spanish + pause/retry + Read captions.
- Forced failure (guest mint 429): engine label paused/retrying as quoted above, never "Backup engine:"; no speculative attempt, no translator kind. **Only the live pill contradicts it** (residual defect).

### Defect 3 (MEDIUM, Read mode English fallback) — FIXED
Host switched to Read (Live Translation) in the fr/es call:
- New Gemini 4 session started (sessionsStarted 0→1) with `translationConfig {targetLanguageCode:"fr", echoTargetLanguage:false}` — the real French target.
- Captions-only: `speakTranslation=false`; `engineAttempts=["gemini4"]`, no speculative `v4`.
- Engine label "Gemini 4 Live Translate (beta)"; mode description: "Captions run on Gemini Live Translate for this language pair — if it's busy they pause and retry; there is no backup engine for these languages."
- Screenshot: `noncore-host-read.png`.

### Core-pair regression spot check — PASS
Hindi host / Telugu guest two-page call: no non-core engine note on home; joiner heading "They speak Hindi."; cards/tiles/info correct on both sides (Telugu/Hindi, Hindi/Telugu); Read mode stays speculative-first for core (`engineAttempts=["v4"]`, `engineUi="speculative"`, engine label "Backup engine: speculative pipeline…", zero new Gemini sessions) — the H3 core behaviour is intact and the backup label is honest there because the backup really serves.

### Hero visual 390 / 1440 — unchanged, PASS
Own screenshots `desktop-1440.png` / `phone-390.png`: same composition as the prior QA (both monkeys complete with headsets, cyan→purple waveform, glass panel, English/Telugu defaults, gradient Talk, nav collapses to Get Started at 390), horizontal overflow 0 at both widths. Only visible change is the corrected disclosure wording under the panel, as intended.

### Build / unit / specs (own runs, logs in evidence dir)
- `npm run build` — **pass** (exit 0).
- `npm run test:unit` — **pass** (exit 0; incl. gemini4 17 checks, justtalk-languages 4 checks).
- `npx tsc --noEmit` — **pass** (exit 0, no output).
- Playwright `tests/justtalk-hero.spec.ts tests/gemini4.spec.ts --project=local` — **9/9 passed** (hero 5/5 incl. the new non-core two-page test, gemini4 4/4), no retries needed. Builder's counts confirmed.
- Own probe: **39/39 checks passed** (`probe.log`, `probe-results.json`) — visual, non-core labels/roster/info/disclosure, guest-side forced failure, Read target/captions-only, core regression. (First probe run timed out because the default mode is Original Voice and no translator runs until a translation mode is chosen; probe corrected to switch the guest to Hear translation, then 39/39. Not an app defect.)

## Remaining / not verified
- Real Gemini Live Translate audio for a non-core pair still needs the Preview + two-phone test with a real pair (e.g. French↔Spanish) — no provider keys locally; mock sessions prove wiring, target codes and labels, not audio quality or per-code acceptance of all 69.
- Prior non-blocking notes (in-call waveform/contrast at 390, joiner placeholder truncation) were not re-checked in this targeted round.

## Next step
Fix the live-pill/diagnostics wording for the non-core paused state (+ spec assertion), then a targeted re-QA of just that label, then Preview + the user's two-phone test. No other change needed from this round.
