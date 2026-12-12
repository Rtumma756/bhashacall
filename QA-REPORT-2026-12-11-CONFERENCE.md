# JusTalk conference + avatars — independent QA (Dec 11, 2026)

Adversarial QA of commit `7222b30` (+ docs `5086cfe`), Preview
https://bhashacall-o0s894xpc-rtumma756.vercel.app . Builder report
`FIX-REPORT-2026-12-11-CONFERENCE.md` read first. No code fixed;
report only. Production untouched (verified below). Not phone-proven.

## Verdict: CONDITIONAL — Preview phone test only, NO production merge

Conditions before any production merge / calling this done:

1. **D1 (HIGH)** host-control sender authentication fixed + regression test.
2. **D2 (HIGH)** conference Playwright test 2 green in a fresh run
   (it failed both attempts here at leave/rejoin; builder's 2/2 not
   reproduced).
3. 3–4 phone test per builder checklist (avatars, fan-out voice,
   same-language original, designated-leaves takeover, QR scan).

Everything else below is fix-or-accept explicitly, not silently.

## What was run (real execution)

| Check | Result |
|---|---|
| `npm run test:unit` (full chain, 18 suites) | **PASS** exit 0 — incl. v5-latency 33, v5-hold 12, v5-hold2 10, v5-conference 12 |
| `npx tsc --noEmit` | **PASS** clean |
| `npm run build` | **PASS** (Next 16.4.6, compiled 14.0s) |
| Playwright `tests/conference.spec.ts` (local, 4 windows, 390px) | **1 passed, 1 FAILED** (11.8m) — see D2 |
| Regression: session.spec 3 mode-sync, 4 host-sees-talking, 5 default Call-only | **3/3 PASS** (58s) |
| Regression: call-quality 4 calls connect+hold (1:1), 8 group max-4 fifth refused | **2/2 PASS** (1.6m) |
| Adversarial pure-logic probe (`lib/conference.ts` compiled, 13 probe groups) | defects D3–D9 evidence below |
| Preview live | 200, new copy "up to 4 people" present; `/api/v4/config` 200 `{groq,gemini,openrouter:true, deepgram:false}` |
| Production live | 200, new copy **absent**; `/api/v4/config` **404** (older build) — production unchanged |

Full local Playwright suite not re-run (VM time/contamination from
parallel agents); latency/hold regression is covered by their unit
suites in the full chain above. No real speech/provider spend.

## Passed / verified as claimed

- **Fan-out dedup counts (pure):** hi/hi/en/te room = 8 designated
  engines vs 12 naive pairs; Ben speaking → targets [hi, te], one
  Hindi designated, one fan-out listener. 3-person hi/hi/en = 3.
- **Takeover (pure):** designated leaves → next same-language
  listener designated; designated changes language → re-election
  correct (probe: host hi→en, Ana becomes Hindi designated).
- **Same-language routing:** action `original`, no engine/TTS;
  all-same-language room = 0 engines (acknowledged: no transcript).
- **Voice queue (pure):** serial, active-speaker barge-in order
  `[b0..b4, old]`, dedup, 50-turn no-drop drain.
- **Roster cap:** pure reducer refuses 5th; live spec call-quality
  8 (fifth joiner refused) passed. Same-device rejoin replaces in
  reducer; UI leave/rejoin **not** proven here (D2).
- **Avatars/identity (spec test 1, passed 1.2m):** 4 tiles, names,
  Hindi/English/Telugu chips, 4 distinct colours, initials RT,
  no hologram stage, no 390px overflow, speaking ring, routing
  election exactly one translate + one receive-fanout, host
  controls present, QR visible on waiting screen.
- **Fan-out receive / mute / language change / host mute (spec
  test 2, steps before leave):** all passed in both attempts —
  fan-out final renders heard+translated once + tile bubble,
  other-target copy never renders, profile mute marks tile,
  Ana hi→gu re-elects to translate/gu, host mute-request honoured
  with notice. (Driven via inject seams for data-channel paths,
  same convention as builder — real wire delivery unproven in VM.)
- **QR/link:** generated locally via `uqr` `renderSVG(shareLink())`,
  link = origin + `?room=<code>&hostLang=<lang>`; no third-party
  QR service. In-call QR hidden at 4/4 with "Call is full" note.
- **1:1 regression:** routing returns legacy `translate` below 3
  people; session + call-quality subsets above green.
- **Latency floors honesty (copy):** floors 700/1000/1200ms + 50ms
  fan-out estimate are labelled simulated/estimate in builder
  report; no UI claim beats them. Instrumentation defects in D6.

## Defects

### D1 HIGH — Host controls are spoofable by any guest
Wire handler (`app/page.tsx` ~9977) honours host-control when
`data.from === hostIdRef.current` — `from` is self-asserted in the
message; it never checks the data connection's actual sender id
(`id`, which neighbouring profile/speaking handlers correctly use).
Host id is known to every guest from the roster. Any guest with a
modified client can send `{type:"host-control",action:"end-for-all",
from:<hostId>}` and end the call for everyone, or mute-request any
participant. Same shape in the `injectHostControl` seam. Fix: require
`id === hostIdRef.current` (connection sender), ignore/validate
`data.from`. Add a spec/unit regression (guest-sent end-for-all refused).

### D2 HIGH — Conference spec test 2 fails here: leave not seen by host
Both attempts (5.8m + retry 2.8m) failed at
`conference.spec.ts:242`: after Cid taps End, host `peerCount`
stays 4 for the full 60s (hook: Cid still in roster/participants,
`dataReady:false, dataOpens:0`, media ICE `new`). Builder claimed
2/2 (test 2 in 2.7m); not reproduced. Likely VM data-channel-down
leave path (bye never arrives; media-close/recovery grace > 60s),
possibly worsened by parallel-agent CPU contention — but twice at
the same step is not noise to wave away. Consequence: leave +
rejoin + designated-takeover-on-leave are **unproven end-to-end**
in this QA. Needs a fresh green run and/or a leave path that does
not depend solely on the data channel.

### D3 MEDIUM — Designated-translator failure starves same-target listeners
Acknowledged by builder, confirmed in code: takeover triggers only
on leave/roster/profile change. If the designated phone's engine
chain dies, is in Call-only mode (mode-sync missed), or its data
channel is down, same-target listeners get nothing and never
self-elect. No failure heartbeat/timeout takeover. Acceptable for
a trusted phone test; not for production without a fallback
(e.g. fan-out silence timeout → next listener self-designates).

### D4 MEDIUM — Fan-out receive has no sender authentication
`applyTurnSync` fan-out branch checks target language and that I
am not designated, but not that `msg.from` is the designated
translator for that target (nor that `speaker`/`sourceLang` match
the roster). Any guest can inject a fake "translation" attributed
to any speaker; it renders and is **voiced** on same-target phones.
Fix with D1 pattern: validate sender == designated id for target.

### D5 MEDIUM — Diagnostics counts are inflated / misleading
- `sendTurnSync` calls `fanoutRegistry.claim()` on **every**
  translated patch (interims + final, even throttled ones), so
  "duplicates refused" counts the designated translator's own
  interim patches. Probe: 6 patches of one turn → translated 1,
  duplicatesRefused 5. The diag strip will show large refused
  counts in a healthy call — exactly the number the phone test is
  told to read.
- `noteReceived()` likewise counts every fan-out patch, not turns.
Fix: claim/count once per (speaker, turn, target), e.g. on final
or first patch only.

### D6 MEDIUM — Latency instrumentation does not measure what it labels
- `"fanout"` stage is defined but **never recorded** anywhere in
  `app/page.tsx` (only partial/final/voice). Per-pair fan-out hop
  p50/p95 cannot appear in diagnostics.
- `"voice"` latency is measured from queue-enqueue (fan-out
  receipt) to TTS start — queue wait only, not speech→voice.
  It will read far below the honest 1200ms floor and can be
  misread as end-to-end.
- partial/final recorded on every patch (incl. throttled), start
  time = first heard patch seen by the *designated* phone, not
  speech start. Percentiles are upper-median picks (p50 of
  [700,900] = 900); samples >120s silently dropped.
- Diag strip shows first 4 arbitrary `speakerId->lang:stage`
  entries with raw peer ids. Relabel/repair before using these
  numbers as phone-test evidence.

### D7 MEDIUM — Voice queue can drop / mis-dedup in page integration
Pure queue never drops, but `drainConfVoiceQueue` dequeues then
`continue`s (dropping the turn, `seen` prevents re-enqueue) if
mode became text/call or speaker is off at drain time. Also dedup
key is turnId alone (`sync-<engineTurnId>`), not speaker+turnId:
engine epochs are `ms-timestamp + per-page counter`, so two
phones starting sessions in the same ms with the same counter mint
identical turn ids — a second speaker's final can be deduped out
of the voice queue (and merge into the wrong transcript row).
Low probability, cheap fix: key by `speakerId|turnId`.
Barge-in starvation is by design (active speaker's backlog jumps
ahead; old turns wait, never drop) — probe order verified.

### D8 LOW — Same-language original does not duck under engine TTS
`syncRemoteAudioDuck`'s `ttsSpeaking` counts only Live
`speaking` + the conference queue source; v4/groq/synth voice-over
sources don't trigger it and `setVoiceOverSource` never re-syncs
ducking. On the designated phone, a same-language speaker stays
at volume 1 over the engine's translated TTS for another speaker.
Fan-out-queue TTS ducks correctly (explicit sync in drain).

### D9 LOW — Identity edge cases
- Guest can name themselves `Ana (Host)` — `displayNameFor` only
  suffixes the real host; nothing strips a guest's "(Host)".
  Bidi override (U+202E) and zero-width names survive
  `sanitizeDisplayName`. Host tile also reads
  "Rakesh Tumma (Host) (You)" + chip "· Host" (redundant).
- Avatar colour is roster-slot, so it **changes mid-call when
  someone ahead leaves** (probe: Cid #be185d → #b45309 after Ana
  leaves) — consistent across phones, but not a stable identity.
- Unknown speaker language: `myRoutingAction` = `none`, and
  `maybeStartTranslatorFor` falls through to starting an engine —
  every listener translates until language is known (dedup
  temporarily broken at join). `conferenceEnginePlan` also lists
  designated translators for a null-language speaker.
- `applyRosterEvent`/`canHostControl` pure rules are unit-tested
  but the reducer is **not wired into the page** (real cap is
  `addToRoster`/`MAX_PARTICIPANTS=4`); reducer itself allows a
  second `isHost` join (who can then end-for-all) and a same-device
  host rejoin that drops the host flag entirely (probe: hosts []).
  Test theatre risk: green unit ≠ page behaviour.
- Registry/queue pruning (>2000) allows re-claim/re-voice of very
  old turn ids; negligible in practice.

## Not tested / honest gaps

- Real multi-phone audio, real speech, engine quality, code-mix,
  moderated floor with fan-out, QR scan by a real camera, iOS
  Safari behaviour, background/Wi-Fi toggle recovery, 10-min soak
  on devices (unit soak is a logic simulation only).
- Data-channel wire delivery of fan-out/profile/host-control in
  the VM (inject seams used, as builder disclosed).
- Full local Playwright suite; live translation suite (provider
  spend / production) not run.

## Recommendation

Ship to the 3–4 phone test on the current Preview (trusted
participants; D1/D4 need a modified client). Fix D1 + D4 + D5
(sender checks + count-once) and get conference spec test 2 green
before any production merge; decide D3 fallback explicitly.
Re-QA after the fix round: conference spec 2/2, guest-spoof
regression, diag counts sane in a simulated multi-patch turn.
