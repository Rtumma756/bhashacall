# JusTalk conference + avatars — fix report (Dec 11, 2026)

Branch `justalk-v5` (Preview only). Production
`https://bhashacall-one.vercel.app` untouched, no merge to
production/main, no charges, free engines only.
**Not phone-proven.** Independent QA and a 3–4 phone test are the
gate (checklist at the end).

## What was already there

Group calls (max 4) already existed since Dec 1: PeerJS mesh
(media + data between every pair; 4 people = 6 peer connections),
host-held versioned roster, speaking signals, moderated floor
arbitration, host-drop election, rejoin/device-id dedupe, cap/full
rejection, recovery/redial budgets, roster heartbeat + host-silence
watchdog. This round kept that mesh and fixed the conference gaps:
no display names, 2-lane holograms instead of per-person identity,
every listener running their own translation engine per speaker
(duplication + rate-limit pressure), same-language listeners muted
with everyone else in translated mode, no QR, no host mute/end
controls, no per-pair latency instrumentation, and a bug where a
mid-call language change did not restart V4 sessions (old target
language kept running).

## Architecture

- **Identity** (`lib/conference.ts`, pure): optional display name
  (sanitized, ≤24 chars, persisted in `localStorage["justalk-name"]`),
  initials from the name (or Host/Guest N), colour by roster slot
  index — roster order is shared, so the same person is the same
  colour on every phone. Host name shows "(Host)".
- **Avatars replace holograms** in the call UI
  (`components/conference/ConferenceStage.tsx`): one tile per
  person with avatar, speaking ring in their own colour,
  name + language chip (Host/Muted/Away badges), and their latest
  heard + translated bubble. Feed rows carry the speaker's avatar.
  Hologram components remain in the repo but are no longer rendered.
- **Fan-out dedup — designated-translator election.** For each
  speaker, listeners are grouped by target language and exactly one
  designated listener per target language (deterministic: lowest
  peer id in that language group, computed from the shared roster —
  no vote, no messages) runs the translation engine. Everyone else
  in that language receives the designated translator's turn-sync
  broadcast (`fanout: true`, tagged target/source language) and
  renders + voices it locally. Same-language listeners hear the
  original voice and run no engine and no TTS. Example (host Hindi,
  Ana Hindi, Ben English, Cid Telugu): Ben speaking needs Hindi
  once + Telugu once = 2 engine runs, not 3; the whole room needs
  8 engine runs per round of turns instead of 12 naive pairs.
  Takeover is the same rule re-run: designated leaves or changes
  language → next same-language listener is designated and starts
  their engine (routing re-evaluated on roster/profile/leave).
  A registry counts claims per speaker+turn+target; a duplicate
  claim (roster divergence electing two) is counted as refused in
  diagnostics but the turn still syncs — hold/no-drop outranks
  dedup purity. Below 3 people, routing is the legacy 1:1 path
  untouched.
- **Fan-out receive** uses the same transcript store and hold
  semantics as 1:1 (speculative interim holds, final authoritative,
  never blanks). Interim fan-out throttle is 150ms (vs 500ms in
  1:1) for speculative parity. Speaker + same-language listeners
  render heard-only from exactly one copy; other-target copies are
  ignored entirely (their designated translator serves them).
- **Voice queue** (`ConferenceVoiceQueue`): fan-out translated
  finals are voiced serially per listener, active speaker barges
  ahead of queued turns (never interrupts the playing one),
  dedup by turn id, never drops for age or depth. Drain waits up
  to 20s while another voice-over source plays on the same phone,
  then speaks anyway. TTS volume stays pinned at 1 (matched
  loudness), original ducked to 0.2 while TTS speaks.
- **Per-element ducking:** each remote audio element has its own
  target. In translated/moderated mode a same-language
  participant's original stays at volume 1 (ducked only while TTS
  speaks); other originals stay muted. Chain-dead fail-open,
  speaker-off and text/call ducking preserved.
- **Profile propagation:** name/language/mute changes broadcast a
  `profile` message; the host folds it into the roster and
  rebroadcasts. Hello and media-call metadata also carry
  name/muted as backstops (the data channel is the flakiest part;
  identity learned on the media path fixed names showing as
  Guest 1/2/3 when the data channel was down). Speaker language
  change ends + restarts that speaker's engine session on every
  listener; own language change re-elects routing.
- **Host controls (minimal):** copy invite link (anyone), QR code
  on the waiting screen and in-call invite (generated locally with
  `uqr@0.1.2`, MIT, zero-dependency — the room link never goes to
  a third-party QR service), per-person Mute (host sends a
  mute-request; that person's own app mutes itself and shows a
  plain notice — a page cannot force another phone's mic),
  End call for everyone (host only; receivers honour it only from
  the current host id).
- **Latency instrumentation:** per speaker→target-language pair,
  per stage (speculative partial, final text, voice start,
  fan-out hop), count/p50/p95/max, exposed in the diagnostics
  strip and the test hook.
- **Recovery:** existing mesh recovery/watchdogs unchanged;
  routing re-evaluation added on leave/roster change so a
  designated translator dropping hands over without a restart.

## Files

- New: `lib/conference.ts`, `components/conference/ConferenceStage.tsx`,
  `tests/unit/v5-conference.test.mjs`, `tests/conference.spec.ts`,
  this report.
- Changed: `app/page.tsx` (routing gate, fan-out send/receive,
  voice queue drain, per-element duck, profile/host-control
  handlers, identity in roster/participants/feed, name inputs,
  QR, conference stage, host controls, diagnostics, test hook),
  `lib/peer.ts` (profile + host-control messages/validators,
  name/muted on hello/roster, fanout fields on turn-sync),
  `app/globals.css` (conference tiles/avatars/chips/bubbles/QR),
  `package.json`/`package-lock.json` (`uqr@0.1.2` exact,
  conference unit suite in `test:unit`),
  `playwright.config.ts` (conference spec in local project),
  `tests/helpers.ts` (hook types).

## Tests

- **Unit:** `npm run test:unit` — full chain green, including new
  `v5-conference` 12 checks: identity; routing election + dedup
  counts (8 vs 12 naive); 1:1 legacy untouched; takeover on leave
  and language change; registry duplicate refusal; voice queue
  serial/barge-in/dedup/never-drops (50 turns); roster cap,
  same-device rejoin replaces, leave, profile; host-control
  permissions; latency percentiles + floors; **simulated 10-minute
  soak** (4 people, 240 turns rotating speakers: translations =
  distinct target languages, strictly fewer than naive pairs,
  duplicates refused as expected, every queued turn voiced);
  fan-out receiver transcript hold; page/peer/stage source wiring.
- **TypeScript:** `npx tsc --noEmit` clean. **Build:**
  `npm run build` green.
- **Playwright** (`tests/conference.spec.ts`, local project, 4
  windows at 390px, fake mics, local PeerJS): create room with
  name/language + QR visible; join via link with name/language
  (Hindi/Hindi/English/Telugu); 4 avatar tiles with names, chips,
  distinct colours, initials, no hologram stage, no 390px
  overflow; routing election (exactly one Hindi listener
  designated for the English speaker, the other receive-fanout;
  same-language = original); speaking ring; fan-out final renders
  heard+translated once in feed and on the speaker's tile;
  other-target copy never renders; mute + profile receive;
  mid-call language change re-elects; host mute-request honoured
  with notice; leave drops room to 3, rejoin via link restores 4
  with identity. **Result: 2/2 passed** (test 1: 1.3m; test 2:
  2.7m, after fixing name propagation on the media path, the
  live-line feed testid, participants-strip expansion and
  earphone-modal dismissal in the spec).
  Data-channel-only paths (profile/host-control delivery) are
  driven through the page's inject seams where the VM data channel
  cannot open — same convention as `session.spec.ts`; the receive
  handlers exercised are the real ones.
- **Regression:** full unit chain green (latency 33, hold 12,
  hold2 10, conference 12, plus all earlier suites). Existing
  Playwright spot checks green: session.spec test 4 (host sees who
  is talking) + test 5 (default mode Call only), 2/2. Full local
  Playwright suite not re-run this round (VM time); independent
  QA should run it.

## Latency — measured vs simulated (honest floors)

- **Measured (prior rounds, Dec 11):** free engines cannot hit
  under-600ms speculative partials; Hindi/English speculative
  partials measured ~734ms. Those floors stand:
  speculative partial ~700ms, final text ~1000ms, voice start
  ~1200ms (constants in `lib/conference.ts`).
- **Simulated (this round):** the 10-minute soak is a logic
  simulation (routing/dedup/queue counts), not a network or engine
  measurement. Fan-out hop (~50ms budget) is an estimate from
  data-channel relay size, **not phone-measured**. Per-pair
  instrumentation now records real values on device (diagnostics
  strip) so the phone test can read actual p50/p95.
- Conference adds one relay hop for non-designated listeners
  versus running their own engine, in exchange for one engine run
  per target language (rate-limit headroom) and identical text for
  everyone in that language.

## Limitations (honest)

- Fan-out receivers depend on the designated translator. If that
  engine fails without the person leaving or a roster/profile
  change, same-target listeners may miss that translation (no
  automatic engine-failure takeover yet). Takeover triggers on
  leave, roster change, profile/language change.
- All-same-language conference: no engine runs, original voice
  only, no transcript bubbles; code-mixed speech is not translated
  for a same-language listener (per the same-language rule).
- Web Speech fallback is speaker-side and sends to one peer; in a
  conference it does not fan out to every target language.
- TTS overlap residual: `speechSynthesis.cancel()` interactions
  between an engine voice and the conference queue can cut an
  utterance; the queue serializes fan-out turns but cannot fully
  arbitrate with engine TTS on the same phone.
- Fan-out/profile/host-control ride the data channel; identity and
  roster have media-metadata backstops, turn fan-out does not.
- Moderated-mode floor handover on fan-out receivers is not
  separately proven.
- QR, names, host controls and fan-out are **not phone-proven**.

## Multi-phone retest checklist (the gate)

1. 3–4 phones, mixed languages with two people sharing one
   (e.g. Hindi, Hindi, English, Telugu). Host creates, others join
   by link and by QR scan; each sets name + language.
2. Avatars: right initials/colour per person on every phone,
   speaking ring follows the talker, name+language chips correct.
3. Each person speaks in turn, then two at once: translation
   bubble per speaker, chronological transcript pinned to latest,
   no missed turns, no overlap chaos, barge-in feels sane.
4. Same-language pair hears original voice, no translated TTS;
   other languages hear only their own translation, loudness
   matched, original ducked under TTS.
5. Code-mixed speech (Hinglish) understood by meaning, not
   word-for-word; context from previous turns holds.
6. Mute/unmute each person; host mute-request and End for
   everyone; copy link mid-call to add the 4th person.
7. Mid-call language change by one guest — translations re-route
   without restarting the call.
8. Designated translator leaves mid-call (the Hindi listener who
   was translating for both Hindi phones) — the other Hindi phone
   takes over, turns keep landing.
9. Leave + rejoin via link; background the app 1 minute and
   return; toggle Wi-Fi/data once — call recovers, no phantom
   fifth person.
10. 10+ minute soak conversation; read diagnostics strip
    (fan-out counts, duplicates refused, per-pair p50/p95) and
    compare against the floors above.
11. 1:1 regression: two phones, Hindi/English, speculative
    translation + hold behaviour unchanged from the Dec 11 build.

## Preview

- Preview: https://bhashacall-o0s894xpc-rtumma756.vercel.app
  (deployment `dpl_6ZVjihnczPtJ88m88kq55DTjoaWZ`, READY,
  target null = Preview, branch `justalk-v5`, commit `7222b30`).
  Branch alias pattern from prior rounds also pushed
  (`justalk-v5-pt3-deploy` at the same commit).
- Verified: Preview GET 200 with new conference copy
  ("up to 4 people"); `/api/v4/config` 200 with groq/gemini/
  openrouter present (env attached, booleans only).
- Production untouched: `https://bhashacall-one.vercel.app`
  GET 200 without the new copy; latest production deployment is
  still `main` commit `c43e0b7`
  (`dpl_93KDgmVGwgvUEWo46REGBXvvjchU`). No alias moved, no charges.

---

## Fix round — Dec 11 late (QA D1–D9, commit `78fcd59`)

Independent QA (`QA-REPORT-2026-12-11-CONFERENCE.md`, CONDITIONAL)
found D1–D9. All addressed in code commit `78fcd59` on
`justalk-v5` (+ `justalk-v5-pt3-deploy` fast-forwarded to same).

- **D1 HIGH host-control spoof:** host-control honoured only when
  the *connection* peer id is the host, claimed `from` agrees, and
  `canHostControl` allows the action (`verifyHostControlSender`,
  wired into the page; floor-take/clarify/ws-text also bound to
  connection sender).
- **D4 fan-out spoof:** fan-out copy accepted only from the
  designated translator for speaker+target (roster language
  authoritative, speaker/source checks) via `verifyFanoutSender`;
  1:1 turn-sync sender mismatch also refused.
- **D2 leave detection (data down):** guest presence heartbeat to
  host every 5 s (data, else media-metadata), host prune after
  20 s silence (backgrounded 3-min grace exempt; wrongly-pruned
  live guest re-admits on next presence), peer-unavailable
  evidence (3×, no proof-of-life → prune), media/data close arms
  leaving grace, redial budget now exhausts on hanging conns,
  media-bye to all roster members with empty-stream fallback and
  900 ms flush. Backgrounded/leaving also get media fallback.
- **D3 designated failure:** 1 s takeover tick — if speaker spoke
  and no designated fan-out landed within 6 s of speech end (or
  15 s continuous speech), next same-target listener self-
  designates, starts its engine, tags fan-out `takeover:true`;
  receivers accept takeover copies only while designated is
  silent; designated delivery stands takeover down. Honest
  limit: the sentence that exposed the failure may be missed;
  subsequent turns are saved. A transition turn can rarely
  duplicate if the designated recovers mid-takeover.
- **D5 diag counts:** claim/received counted per turn, not per
  patch (claimant-scoped claims; keyed `noteReceived`).
- **D6 latency honesty:** stage labels (`heard→translated
  interim/final`, `voice queue wait`, `fan-out hop (clock-skew
  affected)`), fan-out hop now recorded once per turn,
  partial/final once per turn, interpolated percentiles,
  implausible samples counted as `dropped`, diag strip shows
  speaker names not raw peer ids.
- **D7 voice:** drain holds (polls) instead of dropping when
  text/call mode or speaker off; dedup key speaker+turn;
  transcript sync ids speaker-scoped.
- **D8 ducking:** same-language original ducks under ALL TTS
  sources (Live + every voice-over source), re-synced on
  start/stop/clear.
- **D9 identity:** names strip `(Host)`/`(You)` suffixes, bidi
  overrides and zero-width chars; tile no longer reads
  `(Host) (You)`; avatar colour is a stable roster slot
  (`colorIndex`) that survives leaves/rejoins; unknown speaker
  language elects no designated translator; roster reducer
  strips a second `isHost` and preserves host flag/colour on
  same-device rejoin (reducer still not fully page-wired — page
  mirrors colour/host rules; noted honestly).

### Tests (this fix round, fresh runs)

- `npm run test:unit` full chain: PASS (conference suite now
  19 checks incl. D1/D3/D4/D5/D7/D9 pure tests + wiring asserts).
- `npx tsc --noEmit`: clean. `npm run build`: PASS.
- Conference Playwright (`--project=local`): test 1 PASS (1.3 m);
  test 2 first attempt timed out at mute click (8.0 m, during
  mid-run edits), retry PASS (2.7 m); clean re-run of test 2
  with `--retries=0`: PASS (2.3 m) — incl. new D1 guest-spoof
  end-for-all refused, D4 spoofed fan-out not rendered, D5
  received-count stable across patches, D9 colour stability
  across leave, and leave/rejoin dropping host to 3 and back
  to 4. Spec 2/2 green.
- Session spot regression (QA's subset): tests 3 mode-sync,
  4 host-sees-talking, 5 default Call-only — 3/3 PASS (51.9 s).

### Preview / production

- Fresh Preview: https://bhashacall-1szhmtsry-rtumma756.vercel.app
  (deployment `dpl_CnGfuLCqo7wrT59YC2dGExSF6cNH`, READY, target
  null = Preview, branch `justalk-v5-pt3-deploy`, commit
  `78fcd59`; twin `justalk-v5` Preview
  https://bhashacall-c4ne2htft-rtumma756.vercel.app also READY).
  Preview GET 200; `/api/v4/config` 200 groq/gemini/openrouter
  true, deepgram false (env attached).
- Production untouched: latest production deployment still
  `main` `c43e0b7` (`dpl_93KDgmVGwgvUEWo46REGBXvvjchU`),
  https://bhashacall-one.vercel.app GET 200. No alias moved,
  no charges, free tiers only.

### Still owed (gate unchanged)

Independent re-QA of this fix round, then 3–4 phone test on the
Preview above (real audio/speech, QR scan, iOS background,
Wi-Fi switch, designated-translator kill → takeover, leave with
data down, diag counts sane, colour stability, guest named
"Ana (Host)" shows as Ana). No production merge without that
plus explicit approval.
