# Re-QA #2 Report — Just Talk hero, residual label only (targeted, independent)

Date: 2026-12-12 · Scope: uncommitted working tree in `~/workspace/bhashacall`
Prior verdict: `QA-REPORT-2026-12-12-JUSTTALK-HERO-REQA.md` NO-SHIP — one residual: non-core paused pair's live pill (and diagnostics) still said "Translation via fallback" when no backup was started.
Evidence: `qa-evidence-justtalk-hero/reqa2/` (own probe `probe.mjs`, `probe.log`, `probe-results.json`, screenshots, `unit.log`, `playwright-hero-gemini4.log`; run-1 probe kept as `probe-run1.log` / `probe-results-run1.json`). Builder claims were not relied on. No code fixed, nothing deployed.

## Verdict: SHIP TO PREVIEW

The residual is fixed on the guest side (the side the prior re-QA reproduced on; the builder's hero spec forces failure on the host), diagnostics agree with the pill, and core-pair fallback labelling is unchanged. Preview + the user's two-phone test remain the next gate, as before.

## What I verified independently

### A. Non-core forced failure, guest side — FIXED
Own two-page call, French host / Spanish guest (guest picked independently from the real link shape), guest Gemini token mint forced 429, guest switched to Hear translation. Pill and diagnostics history recorded at 50 ms from before the mode switch, diagnostics strip opened first:

- Live pill settled exactly **"Translation paused — retrying"** and never said "fallback" at any sampled point (history: `Original voice → Translation paused — tap Retry → Translation paused — retrying`; the tap-Retry entry is the pre-existing starting transient before the failure landed).
- Engine label: "Translation paused — retrying Gemini Live Translate (the backup engine covers Hindi, Telugu, Gujarati and English)" — never "Backup engine:".
- Diagnostics: "Translation paused — retrying Gemini 4 Live Translate • Gemini 4 Live Translate failed (rate-limited) • no backup engine for this language pair" — no "via fallback" anywhere in the diagnostics history.
- Behind the label: per-peer state `paused` (cause `rate-limited`, engine `gemini4`), no `failed-over` peer; `engineUi="paused"`, `engineAttempts=["gemini4"]`, translator kind null — no backup was started, and now nothing claims one was.
- Screenshot `noncore-guest-paused-pill.png` shows pill, engine label and diagnostics all saying paused/retrying.

### B. Core fallback pill — UNCHANGED
Own two-page call, Hindi host / Telugu guest, guest mint forced 429, guest switched to Hear translation:

- Pill history: `Original voice → Translation paused — tap Retry → `**`Translation via fallback`**` → Listening via V4 · Transcribe Live` (and the same sequence again on the bounded Gemini retry). The fallback pill is transient by design — once the backup reaches listening the pill honestly names it — so it was captured in the 50 ms history rather than at settle; settled pill "Listening via V4 · Transcribe Live" (`core-guest-fallback-pill.png`).
- Diagnostics history contains "Translation via fallback • Gemini 4 Live Translate failed (rate-limited)".
- Engine label "Backup engine: speculative pipeline (transcribe + translate + voice) — Gemini 4 unavailable"; per-peer state `failed-over`, no `paused` peer; `engineUi="fallback"`, `engineAttempts=["gemini4","v4",…]`, translator kind `v4` — the backup really started, so the fallback wording is honest here.

### Code shape (inspected, matches behaviour)
New per-peer state `paused` in `lib/v5-outcome-ledger.ts` with derivation row 4a (pill "Translation paused — retrying", diagnostics paused/no-backup, beats row 4, suppressed by a live peer like row 4); `app/page.tsx` Gemini 4 `onFailure` sets `paused` for a non-core pair and keeps `failed-over` + `startV4For` for core. Hero spec now asserts `live-pill` exact text, no "fallback", and `paused` / not `failed-over` peer states.

### Unit + specs (own runs)
- `npm run test:unit` — **pass** (exit 0), including the new row-4a checks in `v5-phase3` (paused pill/diagnostics, paused-beats-failed-over, live suppresses) and gemini4 17 / justtalk-languages 4 checks.
- Playwright `tests/justtalk-hero.spec.ts tests/gemini4.spec.ts --project=local` — **9/9 tests passed** (hero 5/5 including the non-core two-page test with the new live-pill assertion; gemini4 4/4). One flaky: G4-3 failed first attempt reading `hook(page).primaryEngine` before the hook existed, passed on retry — a test-timing flake in an unrelated home-disclosure test, not the label under review. Builder's 9/9 claim confirmed with that note.
- Own probe: **12/12 checks passed**. (Run 1 scored 9/12 on probe capture flaws — diagnostics strip not opened on the non-core guest and the core fallback pill asserted at settle after it had already flipped to backup-listening; probe corrected to open diagnostics pre-switch and record pill/diagnostics history, then 12/12. Both runs kept in evidence; no app change between them.)

## Remaining / not verified (unchanged from prior round)
- Real Gemini Live Translate audio for a non-core pair still needs Preview + two-phone test with a real pair (e.g. French↔Spanish); mock sessions prove wiring, target codes and labels, not audio quality or per-code acceptance of all 69.
- Build was not re-run in this label-only round (prior re-QA build passed; unit + hero/gemini4 specs re-run here). Transient "Translation paused — tap Retry" / "Reconnecting…" pill entries during start/transport flapping in the VM are pre-existing behaviour, observed in both probes, and never carried a fallback claim for the non-core pair.

## Next step
Ship to Preview, then the user's two-phone test (core pair + one non-core pair, e.g. French↔Spanish), link + steps to be given with the handover.
