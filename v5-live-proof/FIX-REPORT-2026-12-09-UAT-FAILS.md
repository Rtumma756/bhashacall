# JusTalk V5 targeted fix round — Fix report (Dec 9, 2026, UAT fails)

**Branch:** `justalk-v5` · **Commit:** `917293b` (+ this report, see below)
**Base:** `6ae8de2` · **Preview:** https://bhashacall-1gv3np0oe-rtumma756.vercel.app
**Deployment:** `dpl_6fJYLf2bAGdMRaaxhQGAWt4hW4DD` — READY
**Branch alias:** https://bhashacall-git-justalk-v5-rtumma756.vercel.app
**Project:** `prj_ss5H1hu5QXa6di94mLuzyxq3p03p` (`bhashacall`),
team `team_RioNrdga3Q1JDQxnbYBPW1HM`, source git, ref `justalk-v5`,
sha `917293b3e5c49a59e64fd9fc53ff4b950403a004`.
Production, `main`, `justalk-v4-trial` untouched; never merged.

Note on deploy: the push itself triggered this deployment from git
source (bhashacall IS git-linked — unlike the webgpu-bench project
in AGENTS.md). No separate `create_deployment` call was needed;
the auto-created deployment for `917293b` was watched to READY
and verified live below.

## Issue 1 — "Listening — nothing to translate yet" never appears

### What changed (`app/page.tsx`)

- **Fix A (as specified):** `conn.on("open", …)` in `wireDataConn`
  now also sets `callState` to `"connected"` and calls `startTimer()`
  when on the calling screen. Kept as the real-device path.
- **Fix B (as specified):** session-restore path stamps
  `translatedModeEnteredAtRef` when the restored mode is
  `"translated"` or `"moderated"`.
- **Fix C (as specified):** all three `diagTranslatedFinalAtRef`
  stamps now require non-empty text
  (`isFinal === true && text.trim()`), so empty same-language
  finals no longer suppress the note.
- **Note check decoupled:** the listening-empty block moved out of
  the 1 s diagnostics tick (gated on `callState === "connected"`)
  into its own 1 s interval gated only on `screen === "calling"`.
  Same condition, single owner now.

### Fix A audit — and why Fix A alone was NOT enough

Audit of every `callState === "connected"` dependent (read in full):
desirable once the peer is proven present — diagnostics ticks
(:3230/:3344), lag watchdog (:4523), mute-button enable (:12614),
earphone nudge (:1148), speaking signals (:1472; no-op without an
open data conn). Inert without media — mic-dead watchdog (:3497:
`mic === "off"` ⇒ not dead), remote-quiet (:3680: `heardBefore`
false), lag watchdog (no sessions/turns), floor ticks (:3734/:3912:
no take without mic level; 4 s watchdog only frees to "open",
the default). `sendBackgrounded`/`sendReturned`/`sendLeaving`
already accept `"connecting"` too. One real behaviour change:
media-ICE failures now go through the recovery effect (:9406,
re-dial + grace, ends the call if unrecoverable) instead of the
5 s pre-connect end (:9557) — a deliberate trade: the peer is
provably reachable via signaling, so recovery may repair the
media path instead of killing the call in 5 s. `audioStuck`
(:9539) can now label a media-less connected call "Audio
couldn't connect" after its 20 s grace — honest labelling, and
the same banner already fires for connected calls with no audio.
`everConnectedRef` is deliberately NOT set by any of the new
transitions — only a real remote stream sets it — so the
media-down / "Call dropped" labels keep their stream-based
meaning. **Verdict: Fix A is SAFE. It is not unsafe.**

But verification exposed that Fix A cannot fire in the only
environment repros can run in: **the data channel never opens
in this VM** — `dataOpens: 0`, `dataReady: false`, data-pc ICE
stuck at `"new"`, in BOTH the mic-blocked repro AND the fake-mic
control (which passes only via `onRemoteStream`). Corroborated
by prior QA logs (`qa-pw-translation-local-rerun.log`: control
host, elapsed 31, `dataOpens: 0`; `QA-REPORT-V5-PHONE-TEST-2.md`
records `dataOpens: 0`) and by the codebase itself ("the data
channel … never opens at all in the VM"). The roster/mode sync
that DOES work here rides the media-call metadata, not the data
channel. So with Fix A alone, P1 mic-blocked still showed
`callState: "connecting"`, timer `00:00`, note count 0.

**Therefore the task's minimal alternative was landed as well,
plus a signaling-based connected transition on the same
"the other side IS there" proof:**

- **Host side — `addToRoster`:** admission (an incoming media
  call arrived via signaling) now also sets `callState`
  `"connected"` + `startTimer()` (guarded, idempotent).
- **Joiner side — `applyRoster`:** a roster that lists me —
  sent by a live host, riding media-call metadata — now also
  sets `callState` `"connected"` + `startTimer()`, placed after
  the membership guard (only an admitting roster qualifies).
- **Issue 3 entry points (as specified):** `startTimer()` in
  `joinCall` after `setScreen("calling")` and in `addToRoster`;
  added to both callbacks' dep arrays (`startTimer` is stable,
  so this is lint-correctness, not behaviour).

## Issue 2 — Sticky bottom bar not sticky at desktop

`app/globals.css`: `.voice-mode-sticky` lifted out of the
`@media (max-width: 991.98px)` query, byte-identical otherwise.
Repro confirms sticky holds inside the `.d-lg-flex` container
at 1920 (no `position: fixed` fallback needed).

## Issue 3 — Call timer stuck at 00:00

Covered by Fix A + the signaling transitions + `startTimer()` at
both calling-screen entry points above. `startTimer` stays
idempotent; `onRemoteStream` still starts it on the normal path.
No new copy: the "Connected — waiting for audio…" /
"Connecting audio…" label already covers timer-running-without-
audio, so no UI text was added.

## Verification (all against local dev + local PeerJS :9000,
## stubbed legs only — zero upstream provider calls, no spending)

- `repro-listening-empty-micblocked.mjs` — **P1 mic-blocked:
  note count 1 on BOTH tabs** ("Listening — nothing to translate
  yet", y 92 host / 120 joiner, visible), **timer 00:17 both**,
  **callState `connected` both** at join, 0 console errors.
  P2 control still green (note 1 both, timer 00:19/00:16).
  Before the signaling transitions, P1 showed `connecting` /
  `00:00` / note 0 — that run is what forced the fallback.
- `repro-listening-empty-restore.mjs` — **host note count 1**
  (restored translated mode, no tap), joiner note 1, both
  `connected`.
- `repro-listening-empty-390px.mjs` — **note count 1, in
  viewport** (y 117, viewport 844).
- `repro-sticky-timer.mjs` — **6/6 PASS, exit 0.** 1920 bar:
  `sticky`, bottom 1000 at scroll 0 AND scroll mid (222);
  390 bar: `sticky`, bottom 844 at scroll 0 and mid.
  Mic-blocked timer 00:02 → 00:27 both tabs, `connected` both.
  (Its B check was a bug-reproduction assertion — it passed
  only while the timer was stuck at 00:00 — so it was flipped
  to assert the fix: timer advances mic-blocked.)
- Gates: `npx tsc --noEmit` 0; `npm run build` 0;
  `npm run test:unit` 0 — **transcript-turns 18 scenarios pass
  (incl. restored scenario 18), 71 ok / 0 not ok**, no
  regression case dropped.
- Live: root 200 and GET `/api/v4-live-token` 200
  `{"configured":true}` on BOTH the deployment URL and the
  branch alias.

## Still owed (NOT done by this round)

- **Live-browser UAT on this Preview** (coordinator's
  live-browser task — generic subagents cannot operate a live
  browser) — the three UAT fails re-checked live, including the
  note/timer/sticky behaviour with a real mic-blocked leg.
- **Phone test** (user, two phones, one room) — the final gate
  per the pre-handover rule; in particular whether the data
  channel opens on real phones (Fix A path) and the note/timer
  behaviour there. The VM proves the signaling path; only his
  phones prove the data-channel path.
