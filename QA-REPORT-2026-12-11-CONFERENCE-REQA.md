# JusTalk conference fix — independent re-QA (Dec 11, 2026)

Adversarial re-QA of fix commit `78fcd59` (+ report `ce9321d`),
Preview https://bhashacall-1szhmtsry-rtumma756.vercel.app .
Original QA `QA-REPORT-2026-12-11-CONFERENCE.md` (D1–D9) and the
fix-round section of `FIX-REPORT-2026-12-11-CONFERENCE.md` read
first. No code fixed; report only. Not phone-proven.

## Verdict: CONDITIONAL — ship to 3–4 phone test on Preview, NO production merge

D1–D9 are substantially fixed and the conference spec now passes
2/2 in a fresh independent run (the original QA's D2 failure is
not reproduced). Two residual sender-authentication holes found
adversarially (R1, R2) do not block a trusted-participant phone
test, but **must be fixed before any production merge**:

1. **R1 (HIGH)** roster messages are unauthenticated — a guest can
   re-point another guest's `hostIdRef` at themselves and then
   pass the new D1 host-control check legitimately.
2. **R2 (MEDIUM)** D3 takeover copies are accepted whenever the
   designated translator has been silent ≥6 s — including normal
   pauses and before any fan-out ever arrived — reopening D4
   fake-translation injection in those windows.
3. 3–4 phone test per builder checklist (real audio/speech, QR
   scan, designated-kill takeover, leave with data down, iOS
   background/Wi-Fi switch, diag counts, colour stability).

## What was run (real execution, fresh)

| Check | Result |
|---|---|
| `npm run test:unit` (full chain, 18 suites) | **PASS** exit 0 — v5-conference now 19 checks |
| `npx tsc --noEmit` | **PASS** clean |
| `npm run build` | **PASS** |
| Playwright `tests/conference.spec.ts --project=local --retries=0` | **2/2 PASS** (7.8m; test 1 1.2m, test 2 6.3m — slower than builder's 2.3m, VM contention; leave→3 and rejoin→4 both landed inside the 60 s waits) |
| Session spot: 3 mode-sync, 4 host-sees-talking, 5 default Call-only | **3/3 PASS** (56s) |
| Adversarial pure-logic probe (`lib/conference.ts` compiled, ~35 cases) | D1–D9 evidence + R2 below |
| Preview live | 200, "up to 4 people" present; `/api/v4/config` 200 `{groq,gemini,openrouter:true, deepgram:false}` |
| Production live | 200, new copy **absent**; `/api/v4/config` **404** (older build); `origin/main` still `c43e0b7`, `78fcd59` only on `justalk-v5`/`justalk-v5-pt3-deploy` — production untouched |

Full local Playwright suite not re-run (VM time); no real
speech/provider spend. Data-channel paths in the spec still ride
inject seams (builder-disclosed convention) — real wire delivery
of fan-out/host-control/presence remains phone-test territory.

## D1–D9 verification

- **D1 host-control spoof — FIXED (direct path).** Wire handler
  passes the connection sender id (`app/page.tsx` host-control
  branch); `verifyHostControlSender` requires connection == host,
  `from` agrees if present, sender ≠ me; `canHostControl` also
  checked. Probe: guest claiming `from=host` refused, real host
  accepted, self refused. Spec regression (guest connection
  end-for-all) passed in test 2. **But see R1** — the host id it
  checks against can be moved by an unauthenticated roster.
  floor-take/clarify/ws-text/mode fromHost are likewise bound to
  the connection sender (verified in code).
- **D2 leave detection — FIXED as far as VM can prove.** Presence
  heartbeat 5 s (data, else media-metadata call), host prune at
  20 s silence (conference only, backgrounded 3-min grace exempt,
  re-admit on next beat), peer-unavailable ×3 prune, media/data
  close arms leaving grace. Probe: prune at 21 s yes / 19 s no /
  1:1 exempt / backgrounded exempt until grace expiry /
  `lastSeenAt=0` never prunes; parse correct. Spec test 2
  leave→3 + rejoin→4 passed fresh (original QA failed this twice).
  Phone checks still owed: presence media-fallback call every 5 s
  while data is down (ICE/battery churn on iOS), and a throttled
  foreground guest being pruned then re-admitted (should be
  invisible; verify no tile flicker / routing flap).
- **D3 designated failure — FIXED with honest limit.** 1 s tick,
  speech tracked via RMS/speaking signal; takeover after speech
  end +6 s silence or 15 s continuous speech; engine starts,
  fan-out tagged `takeover:true`, designated delivery stands it
  down. Probe: delivered-during-speech → no takeover; silent
  after 2 s speech → takeover; 500 ms blip → no; continuous 15 s
  → yes. The exposing sentence may still be missed (builder
  disclosed); a transition turn can rarely duplicate. See R2 for
  the receiver-side acceptance window.
- **D4 fan-out spoof — FIXED while designated is active.** Sender
  must be designated for speaker+target, roster language
  authoritative, speaker/source/sender-language checks; probe
  refuses wrong-language, speaker-self, source-mismatch, and
  non-designated senders. 1:1 turn-sync `from` mismatch refused.
  Spec spoof regression passed — but it spoofs from Cid (Telugu,
  wrong language for the Hindi target), the weakest case; a
  same-language non-designated spoof is covered only by the pure
  probe/unit, not the spec. **See R2** for the takeover window.
- **D5 diag counts — FIXED.** Claimant-scoped claim: 6 own patches
  → translated 1, duplicatesRefused 0 (probe); received counts
  turns (6 patches → 1). Spec asserts received stable across a
  re-patch. Residual nit: a *different* claimant's repeated
  patches each count as refused (probe: 2 patches → 2), so a real
  roster-divergence episode still inflates the number per patch,
  not per turn. LOW.
- **D6 latency honesty — FIXED.** Fan-out hop recorded once per
  turn; partial/final once per turn; labels are
  `heard→translated interim/final`, `voice queue wait`,
  `fan-out hop (clock-skew affected)`; interpolated percentiles
  (probe p50 of [700,900] = 800); implausible samples counted as
  `dropped` (probe: −5 s and 999 s hops → dropped 2, no fake
  p50); diag strip shows speaker names, sorted, top 6. Start
  point is still first-heard-interim on the designated phone —
  now labelled as such, not speech start.
- **D7 voice no-drop — FIXED.** Drain peeks and holds (polls) in
  text/call mode or speaker-off instead of dequeue-drop; dedup
  key speaker+turn (probe: same turn id from two speakers both
  queue, exact duplicate refused); transcript sync ids
  speaker-scoped. Note by design: a long text-mode stretch queues
  finals that all voice stale when voice mode returns — no-drop
  outranks freshness; phone test should confirm it feels sane.
- **D8 ducking — FIXED in code.** `ttsSpeaking` counts Live plus
  every voice-over source (v4/groq/synth/conference);
  `setVoiceOverSource` re-syncs ducking on start/stop and clear
  re-syncs too. Not audible-verifiable in VM — phone test item.
- **D9 identity — FIXED, one nit.** `(Host)`/`(You)` suffixes,
  bidi overrides and zero-width stripped (probe incl.
  `Ana\u202E(Host)` → `Ana`, zero-width-only → empty→fallback);
  tile no longer reads `(Host) (You)`; stable `colorIndex`
  assigned at join, carried in roster, spec asserts Ben's colour
  survives Cid leaving; unknown speaker language elects nobody
  and the page gate waits in conference; reducer strips a second
  `isHost` and preserves host flag + colour on same-device host
  rejoin (probe). Nit: mid-name role claims survive —
  `Ana (Host) Smith` stays as typed. LOW, cosmetic. Reducer is
  still not fully page-wired (builder disclosed); page mirrors
  colour/host rules — test-theatre risk reduced, not eliminated.

## Residual defects (new)

### R1 HIGH — Roster is unauthenticated; D1 can be defeated via host re-pointing
The data-channel roster branch (`app/page.tsx` ~10384) applies a
roster from **any** connection: sender id is never checked
against `data.host` or the current host. A guest with a modified
client sends another guest `{type:"roster", v:999999,
host:<attackerId>, peers:[victim, attacker, …]}`; `applyRoster`
sets `hostIdRef = attackerId` (and `lastRosterVersion = 999999`,
permanently poisoning real roster updates, which then read as
stale). The attacker's subsequent host-control now passes
`verifyHostControlSender` + `canHostControl` legitimately —
end-for-all / mute-request against that victim. The host itself
is protected by the outranks check (original host never steps
down), so this is guest-on-guest, but D1's guarantee ("only the
host can end/mute") does not hold room-wide. Same unauthenticated
shape: `full` (any guest can teardown a victim via `handleFull`),
`floor-state`, and `replaced` messages are honoured from any
sender. Pre-existing (not introduced by `78fcd59`), but it
undermines the D1 fix claim. Fix before production: accept
roster/full/floor-state/replaced only from the current host
connection (with the host-handover election as the explicit
exception), and bound roster version jumps. Add a spec regression:
guest-sent roster naming themselves host is refused.

### R2 MEDIUM — Takeover acceptance window reopens D4 during normal silence
`verifyFanoutSender` accepts a `takeover:true` copy from any
same-target listener when `lastDesignatedFanoutAt` is 0 (never
delivered) **or** ≥6 s old (probe-verified both). Six seconds of
designated silence is a normal conversational pause, and "never
delivered" is the state at call start — so in those windows any
same-language guest can inject a fake translation attributed to
any speaker and it renders + voices, exactly D4. The receiver
does not check that the speaker actually spoke recently (the
sender-side tick does; the receiver-side verdict doesn't).
Mitigation: require receiver-side speech evidence for takeover
acceptance (speaker speaking signal/RMS within the window, as
the D3 tick already tracks), so idle-room injection is refused
while genuine designated-death takeover still lands.

## Not tested / honest gaps

- Real multi-phone audio/speech, engine quality, code-mix,
  moderated floor with fan-out, QR camera scan, iOS Safari
  background/Wi-Fi recovery, presence-fallback churn, ducking
  audibility, 10-min device soak.
- Real wire delivery of fan-out/profile/host-control/presence in
  the VM (inject seams, as disclosed).
- Full local Playwright suite; live translation suite (spend).

## Recommendation

Ship this Preview to the 3–4 phone test now (trusted
participants; R1/R2 need a modified client). Before any
production merge: fix R1 (authenticate roster + host-only
messages, bound version) and R2 (speech-evidence gate on
takeover acceptance), strengthen the spec D4 spoof to a
same-language non-designated sender, then re-QA those three
regressions + conference spec 2/2. Phone-test verdict remains
the final gate either way.
