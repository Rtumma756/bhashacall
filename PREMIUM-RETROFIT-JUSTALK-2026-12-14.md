# JusTalk Premium Batch 1 — Dec 14, 2026

User approved recommendations Dec 14, 1:58 p.m. EST. Presentation/journey
ONLY. Preview only; production untouched, no promotion/alias move.
Independent QA follows separately — this is the builder report, not a
QA certification.

## Base / result

- Branch `justalk-hero-deploy`, base `347b9a8` (code `9d79262`).
- Code commit `2a99c90`, pushed. Git auto-deploy Preview:
  https://bhashacall-g7lwizvl9-rtumma756.vercel.app
  (`dpl_2ToetUsfty71jBASJ5tzQJYd4dF3`, READY, `target: null`, branch
  alias only, sha `2a99c90`). This report commit triggers one more
  Preview with identical app code; test the newest Preview on the branch.
- Production https://bhashacall-one.vercel.app UNTOUCHED: latest
  production deployment still `dpl_93KDgmVGwgvUEWo46REGBXvvjchU`;
  production HTML fetched before/after is byte-identical (14,543 bytes).
- Fingerprint: served Preview CSS chunk
  `_next/static/immutable/chunks/32jsu0w8qo7c0.css` contains the new
  premium rules (`jt-status-pulse`, `jt-turn-in`, `jt-menu-in`,
  `data-banner-kind` quiet styling, reduced-motion block).

## Audit gaps vs the premium bar

Bar: `~/workspace/design-templates/references/premium-ui-dark.jpg` +
`premium-ui-light.jpg`, TEMPLATES.md Dec 12 note, audit
`PREMIUM-UI-AUDIT-2026-12-12.md` ("below — call screen ≠ cinematic").

1. Landing hero was already cinematic (golden-monkey plate, glass
   language panel) — gaps were journey polish: no entry motion, flat
   strip inputs/buttons, no focus rings, sub-44px nav/logo/close targets,
   plain below-fold cards on a flat gradient.
2. Call screen was the gap: flat white Bootstrap cards/pills/language
   cards/turns over the plate, weak 1px shadows, turns snapping in,
   status banner always a green check (even "quiet"), live pill flat,
   no speaking glow on language cards.
3. Targets under 44px: info (30), language chevron (~14), swap (36),
   play (36), language options, settings close, joiner name input,
   strip inputs, install-hint close.
4. Legibility defects found in screenshots: conference tile names
   white-on-white; feed-empty and earphone/keep-open notes dark on the
   plate.
5. Tablet stretched the phone column; desktop chrome (header/pills/
   language row/controls) stretched the full 980px measure.

## Changes per screen (diff: 2 files, +226/−1)

`app/globals.css` (+225 lines appended, two blocks) and one glyph line
in `app/page.tsx` (status-banner icon `◐` when kind is "quiet", `✓`
otherwise). No translation/STT/engine/voice/session logic, no routes,
labels or testids changed; hero plate, 73-language searchable dropdowns
(defaults English/Telugu), badge = selected language,
`lib/translation-quality.ts`, top-card language/status-only content and
overlap/echo/holding behaviour all untouched.

- **Landing hero**: staggered rise-in (nav → heading → panel), panel
  ambient cyan glow + layered depth, 48–52px language/strip/join
  targets with press/hover feedback, dropdown menu entry animation +
  44px options, thin scrollbars, disclosure padding.
- **Below-fold sections**: ambient radial washes, glass gradient cards
  with soft depth + hover lift, demo-bubble shadow, gradient Free badge.
- **Language panel / joiner**: menu animation, 44px options, 48px
  search/name inputs, glass joiner card depth.
- **Call screen**: fixed ambient wash behind glass surfaces; glass
  mode pills (active = blue→indigo gradient, fill still instant — no
  colour transition, per the Dec 5 lag lesson); glass language cards
  with cyan speaking glow via `:has(.ref-speaking-dot)` (text dot stays
  the signal); soft-depth conference tiles (names now legible);
  transcript turns arrive with a 0.3s rise, live turn ringed; bubbles
  get inset highlight + shadow; live-status pill gets a pulsing dot;
  status banner turns amber with `◐` in the quiet kind; controls get
  depth + press scale; flow bar/settings sheet depth + sheet entry.
- **Journey/feedback**: `:focus-visible` ring on every interactive
  element; all measured targets ≥44px (the transcription switch visual
  is 52×30 inside its 44px label hit area); disabled states unchanged.
- **Tablet (768–991)**: call measure capped 720px, home panel 760px,
  section cards 2-up. **Desktop (≥992)**: call width 1040px with
  two-lane feed, header/pills/language/status/flow centred at 820px,
  controls at 560px — full layout, not a stretched phone.
- **390px**: header title and "Guest 1 (Speaker)" keep full text with
  the larger targets (round-2 screenshot fix); measured horizontal
  overflow 0 at 390/768/1440 on landing, dropdown, sections, joiner,
  waiting and call.
- **Reduced motion**: all new animations/transitions disabled under
  `prefers-reduced-motion: reduce`.

## Verification (builder, not independent QA)

- Unit regression: `npm run test:unit` — 266 `ok` checks, exit 0,
  before and after the change (baseline preserved).
- `npx tsc --noEmit` exit 0; `npm run build` exit 0 (twice, incl.
  after round-2 CSS).
- Playwright hero spec subset (local, fake media):
  `tests/justtalk-hero.spec.ts` — hero home/overflow, search+select
  non-core both sides, core testids, joiner independent pick: 4/4 pass.
- Screenshots `qa-evidence-premium-justtalk/` (local dev + local peer
  server, two fake-media pages for the call): `landing-390/768/1440`,
  `landing-dropdown-390`, `sections-390/1440`, `joiner-390`,
  `waiting-390`, `call-390/768/1440`, plus `screenshot.mjs`.
  Overflow 0 and no sub-44px targets measured on any shot (switch
  visual excepted, above).

## Honest limits

- Call screenshots are a local fake-media call in Original Voice mode
  (no real speech/translation turns, no real Safari) — transcript-turn
  arrival styling is CSS-verified, not seen with live turns.
- Phone verdict still owed: real-Safari two-phone test on the Preview
  (host Hindi / guest Gujarati natural speed, then Telugu/English —
  the translation-quality verdict from Dec 13 is still open and this
  batch does not change it).
- Backdrop blur is used on cards/pills; very old phones may render the
  translucent fallback — colours/shadows still carry the design.
- No new claims added; all copy unchanged except the quiet-status icon.
