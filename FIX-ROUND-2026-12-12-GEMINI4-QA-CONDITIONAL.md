# JusTalk Gemini 4 — QA CONDITIONAL fix round (Dec 12, 2026)

Fix round on `justalk-v5` against
`QA-REPORT-2026-12-12-GEMINI4-LIVE-TRANSLATE.md` (subject
`08d3442`, Preview `bhashacall-qko44wdms-rtumma756.vercel.app`).
Production UNTOUCHED, no merge. Always-free unchanged.

Preview: https://bhashacall-36h6q51tm-rtumma756.vercel.app
(deployment `dpl_94JpEPTszTVApugAqbfWABuX9Jjv`, READY, target null/Preview)
Commit: `4f2c090` on `justalk-v5` (pushed; Git-triggered Preview)

## Fixes

- **H1 — pill/diagnostics name the serving engine.**
  `deriveTranslationDisplay` (`lib/v5-outcome-ledger.ts`) derives
  the engine name from the per-peer `engine` field in every row
  (5–9 pill + diagnostics, row 4 failed-engine): Gemini 4 →
  "Listening via Gemini 4 Live Translate", Gemini Live / Groq /
  Web Speech named plainly, V4 keeps its STT-leg suffix
  ("Listening via V4 · Transcribe Live"). No hardcoded V4 while
  another engine serves (QUALITY-BAR Translation-28). The global
  engine label also no longer flips to Gemini 4 at dispatch —
  only when the session is established (listening); Read mode
  and same-language dispatch label speculative honestly.
- **H2 — streamed voice is display-first + pause-gated.**
  Streamed chunks buffer until (a) the earliest translated text
  chunk is DISPLAYED and (b) the pause gate is open (remote
  quiet + I am not speaking + no other voice-over sounding,
  incl. conference fan-out TTS), with the exact legacy max-wait
  escapes (polite cap 5 s, local-quiet in 1:1; absolute 10 s).
  Pure decision: `streamVoiceGateOpen`. A turn completing while
  still gated hands over to the legacy pause queue; the stale
  flush escape stays armed. Once released, chunks play gaplessly
  as they arrive (start-gate semantics, same as the legacy
  voice-over: local speech starting mid-turn does not cut it).
  Latency cost is real and measured (gate wait is inside the
  first-audio sample) — no latency claim is made.
- **H3 — Read/text mode is speculative-first again.**
  `shouldUseGemini4` refuses `text`/`call` modes: no AUDIO
  Live Translate session, no token mint/burn in Read mode
  (QUALITY-BAR Translation-11 restored). Gemini 4 runs only in
  Hear / Take turns. Switching Read↔voice with Gemini 4 primary
  now restarts V4-only peers too, so the engine actually changes
  across the boundary (pinned speculative keeps the in-place
  speak flip).
- **M1 — GoAway processes co-bundled content first.**
  `handleMessage` no longer returns early on `goAway`:
  transcription/audio/`turnComplete` in the same frame are
  processed and the turn closed before resumption is armed, so
  the next turn never merges into the previous turn id/row.
- **M2 — retry pre-emption rechecks the world.**
  The 15/30/60 s retry never starts a session directly: it
  rechecks peer-present/teardown/in-call/mode/already-Gemini-4
  (`gemini4RetryAction`), rescues open heard turns
  (`catchUpPendingTurns`), rechecks again, then re-enters
  through `maybeStartTranslatorFor` — routing designation,
  same-language and Read mode are re-derived, so no duplicate
  session, double fan-out, or echo-off session.
- **M5 — honest instrumentation.**
  Latency clock starts at speech onset (capture-RMS
  quiet→speech transition, claimed by the next turn; fallback
  first heard interim in continuous speech); first-audio stamps
  at gate-release/queue-play + 200 ms playback lead, and audio
  beating the heard interim is sampled, not missing. Stage
  labels say exactly this. Usage is per-session: call total =
  sum of each session's latest cumulative (conference-safe),
  tokens/min = summed per-session deltas with a 15 s minimum
  span (the QA 480,000/min probe now reports null), cumulative
  resets re-baseline without the total dropping.
  `sessionsStarted` counts established sessions
  (connecting→listening, incl. resumptions);
  `sessionsAttempted` counts dispatches separately.
- **M7 — held input is rescued/surfaced, never silent.**
  On session failure, held remote input (echo-filtered exactly
  as a normal flush) is handed to the page and seeded into the
  speculative fallback (`CallV4Session.seedHeldInput`, ahead of
  its 8 s capture cap) before it starts. Cap overflow surfaces
  via diag event + `heldInputLostMs` counter in the diagnostics
  strip and hook; rescued volume shows as `heldInputRescuedMs`.
  Gated streamed chunks are held state too (`takeHeldState`
  hands them over as a queued turn).

Not in this round (QA M3/M4/M6/M8 + Lows, unchanged residuals):
global engine label can still flip in mixed-engine conference;
mint-path tier refusal still bounded-retries; token-route abuse
bound unchanged; classification false positives unchanged.
Conference fan-out listeners still voice via device TTS; two
Gemini 4 sessions sounding on one phone are not mutually gated
(only non-Live voice-overs are). Real speech/phone behaviour
remains UNPROVEN until the phone test.

## Tests (fresh runs, this round)

- `npm run test:unit` full chain: PASS (gemini4 17 checks incl.
  H2 gate, M2 retry, M5 quota; v5-phase3 48 incl. H1 rows).
- `npx tsc --noEmit`: clean. `npm run build`: PASS.
- Playwright local: `tests/gemini4.spec.ts` 4/4 PASS — G4-1
  (H1 pill, H2 hold/release, M1 combined GoAway+content,
  resumption reconnect), G4-2 (429 fallback + M2 retry recovery,
  exactly one Gemini 4 connect), G4-3 disclosure, G4-4 (H3 Read
  speculative-first, zero Gemini 4 mints, Hear switches engine).
  `tests/conference.spec.ts` 2/2 PASS (incl. H3 Read-mode
  assertions in conference). V4-1 + translation-local 1b/1k PASS
  (1b/V4-1 updated to H3 Read behaviour; 1k stale source
  assertions from the Dec 11 conference change refreshed).

## Preview verification

- Deployment READY, target null (Preview), branch `justalk-v5`,
  commit `4f2c090`. Production unchanged: latest production
  deployment still `dpl_93KDgmVGwgvUEWo46REGBXvvjchU`, `main`
  `c43e0b7`. No merge, no alias move.
- `GET /` → 200. `GET /api/gemini4-live-token` → 200
  `{"configured":true,"model":"gemini-4-live-translate"}`.
- Quota used this round: zero — no token mint, no session.
  Whether the free-tier key accepts the Live Translate setup,
  real latency/voice/subtitle timing remain phone-test items.

Gate unchanged: independent re-QA + live-browser UAT + phone
test (real Safari, Preview link) before any production merge,
with explicit approval. Phone checklist in
`FIX-REPORT-2026-12-12-GEMINI4-LIVE-TRANSLATE.md` stands, plus:
pill reads "Listening via Gemini 4 Live Translate" while it
serves; translated voice never starts before its text is on
screen or over your own voice; Read mode label reads backup/
speculative and subtitles flow; diag shows established/attempted
sessions and sane tokens/min.
