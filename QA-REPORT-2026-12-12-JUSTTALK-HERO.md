# QA Report — Just Talk hero redesign (independent QA, retry)

Date: 2026-12-12 · Scope: uncommitted working tree in `~/workspace/bhashacall`
Reference: `~/workspace/user/files/C24B29A1-A754-4A65-A884-5D3FE15DADDB-photo-62BF09B7-7F56-4495-934A-4C3C05F17EDF.jpg`
Evidence: `qa-evidence-justtalk-hero/independent-retry/` (own screenshots, probe scripts/results, build/unit/Playwright logs). Prior QA agent's `independent/` evidence was not relied on. No code fixed, nothing deployed.

## Verdict: NO-SHIP (to Preview)

The hero itself is excellent and the regression suites are green after reruns, but three honesty/labelling defects in the new 69-language path must be fixed first — they make the app state things that are not true in a non-core call. All three look like a small fix round. Re-QA after fixes, then Preview + phone test.

### Blocking defects

1. **HIGH — Peer language mislabelled in a non-core call.** Host picked French, guest independently picked Spanish (reproduced twice, `probe.mjs` + `probe2.mjs`, screenshots `phone-host-calling.png`, `phone-joiner-calling.png`, `probe2-host-live.png`). Own card is correct (French / Spanish), but the peer card, participant tiles and roster all say **English** on both sides ("Guest 1 (Speaker) English" / "Host (Speaker) English", tiles "English · Host" / "English"). `primaryPeerCode`/`rec.langCode` is not reaching the render (participants carry only core `lang: "en"`), so the source-language hint and non-core caption guard that read `rec.langCode` are also in doubt. The translation *target* is still driven by each side's own code, but the user is told the other person speaks English when they picked Spanish/French.
2. **MEDIUM — Disclosure and engine label claim a backup that non-core pairs don't get.** With French+Japanese selected, the correct engine note says translation "pauses and retries (the backup engine covers Hindi, Telugu, Gujarati and English)", but directly under it the disclosure still says "If it's busy, JusTalk switches to the backup engine automatically" (`phone-noncore-note.png`). In-call, after Gemini 4 failed locally, the engine label read "Backup engine: speculative pipeline … — Gemini 4 unavailable" while `translatorKinds` was null and no backup had been started — by design, for a non-core pair (`app/page.tsx` onFailure sets `setEngineUi("fallback")` unconditionally, then deliberately skips `startV4For`). The label must say paused/retrying for non-core, not backup.
3. **MEDIUM — Read/text mode silently falls back to the core language for non-core pairs.** Code-inspected (live switch was blocked by the earphone modal in my probe, so not live-verified): `startPrimaryFor` forces Gemini 4 for a non-core pair only when mode ≠ text; in Read mode it starts the speculative pipeline, which targets the core fallback (`myLang` = English for a French pick) — captions in the wrong language with no warning. A code comment claims "the hero note says non-core is voice-mode Gemini only", but the actual hero/joiner note does not say that. Either guard Read mode for non-core pairs or label it plainly before Talk and in-call.

### Non-blocking notes

- In-call plate/waveform crosses the toggle row at 390px ("Last 5 minutes" partially obscured, `phone-host-calling.png`); Mute/End Call/Speaker labels are dark-on-dark and clipped at the viewport bottom; third mode pill is cut at the right edge.
- Joiner name placeholder truncates ("Your name (optional — shown to the c…").
- "Talk to anyone, in any language" is reference copy; the 73-language limit is stated in the dropdown footer, Features section and search placeholder, so this is acceptable.
- Mascot states verified live: `idle` (home), `connecting` (waiting), `speaking` (in-call, fake mic). `listening`/`translating`/`interrupted`/`ended` verified by code mapping + CSS only — my End/Read clicks were blocked by the earphone modal. Reduced-motion freeze is in CSS.
- Real Gemini Live Translate audio for a non-core pair was not verified (no provider keys locally; per-code acceptance of all 69 codes is also not individually verified — the catalogue file says so honestly). This needs the Preview/phone test with a real pair (e.g. French↔Spanish) before any production claim.

## What passed

### Visual side-by-side vs reference (own screenshots)
- **1440×900** (`desktop-1440.png`): near-identical composition — clean plate, both monkeys complete with headsets, cyan→purple waveform between them, transparent nav (How it Works / Features / Use Cases / Get Started), "Just Talk" + both taglines, frosted glass panel, English/Telugu defaults, gradient Talk button. Extra functional strip below the panel (name, join code, disclosure) fits without pushing the panel off-screen. No baked-in UI artefacts from the plate. Horizontal overflow 0.
- **834×1112** (`tablet-834.png`): mobile plate, both monkeys complete, panel full-width, defaults correct, overflow 0. More sky than the reference (portrait art direction) — acceptable.
- **390×844** (`phone-390.png`): both monkeys complete (smaller), waveform overlaps the faces slightly, panel fits with both labels/names untruncated, name + join-code strip stacked, disclosure visible, nav links collapse to Get Started only. Overflow 0. (The "N" badge in screenshots is the Next.js dev indicator, not the app.)
- Dropdowns (`phone-dropdown-your.png`, `phone-dropdown-their-jap.png`): search field, flags, per-option engine chips, footer honesty line; menu fits 390px.

### Functional (own probe, dev server + local PeerJS, fake mic)
- Your-Language menu contains exactly **73 options**; footer: "Hindi, Telugu, Gujarati & English run on every engine. The other 69 run on Gemini Live Translate."
- Search/select non-core both sides: "fren" → French + French (Canada), both chipped "Gemini Live Translate"; picked French. "jap" → Japanese; picked Japanese. Empty search ("klingon") shows "No language matches". Core pick (Hindi) chips "All engines" and shows no engine note.
- Non-core note appears before Talk naming both languages and the pause/retry behaviour; guest-independent-pick sentence included.
- **Talk → waiting**: room code + QR + share link carrying the codes (`?room=us6an6&hostLang=en&hostLangCode=fr&guestLang=ja`), hero state `connecting`, overflow 0.
- **Joiner independent pick**: opening the real link shows "They speak French. What do you speak?", Japanese pre-selected with its Gemini-only note; guest searched and picked **Spanish** instead and joined in one pick; both sides reached `calling/connected`, hero state `speaking`.
- **Join by code**: invalid code `ZZZZ99` from the home strip gives the plain error "Nobody is waiting in that room yet — check the code with the other person." on the hero, no crash.
- Wiring (code + unit): `langCode` rides hello/profile/presence; receiver builds Gemini 4 config with `targetLanguageCodeOverride` = own catalogue code; core config unchanged; speculative backup suppressed for non-core pairs; joiner/host language names resolve from the catalogue.

### Build / unit / Playwright (own runs, logs in evidence dir)
- `npm run build` — **pass** (Next 16.4.6, TypeScript clean).
- `npm run test:unit` — **pass**, exit 0 (incl. justtalk-languages 4 checks: exactly 73, core four, search, Gemini 4 target override).
- Playwright `conference + translation-local + session + gemini4 + justtalk-hero` (61 tests, 1 skipped):
  - First run: 24 passed, 5 flaky (passed on the config retry), 31 failed. Of the 31, **27 were infrastructure** — the dev server died mid-run (`ERR_CONNECTION_REFUSED` ×54 from translation-local 1h onward; log preserved as `dev-server-died.log`) — and 4 were session timeouts (1e/1g/1h/1k).
  - Rerun once: session 1e/1g/1h/1k **4/4 passed**; the 27 translation-local tests **27/27 passed** (19 clean, 8 flaky-passed-on-retry).
  - Net: **60/61 passed, 1 skipped**, hero spec **4/4**. Flakiness is heavy under VM load (13 tests needed a retry across the runs) but every failure passed on its one rerun; no test failed twice in the rerun round.

## Fix round requested before Preview
1. Propagate the peer's catalogue code to the peer card/tiles/roster/info (and confirm `rec.langCode` is stored, so source hint + caption guard work).
2. Non-core wording: disclosure and in-call engine label must not claim backup-engine cover for the 69; say paused/retrying.
3. Read/text mode for non-core pairs: guard it or label it plainly (hero note + in-call).
4. Optional same round: in-call waveform/contrast at 390px, joiner placeholder truncation.

Then: targeted re-QA (non-core two-page call labels + labels in failure/Read mode), Preview deploy, and the user's two-phone test with a real non-core pair — that remains the final proof for actual Gemini Live Translate audio in the 69.
