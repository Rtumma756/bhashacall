# JusTalk regression suite — the gate for QUALITY-BAR.md

> **V3 variant (Dec 6, 2026):** this checkout is the OpenRouter
> variant — transcribe + translate run on ONE leg,
> `google/gemini-3.5-flash-lite` via paid OpenRouter credit.
> The `local` project is the gate here (`npx playwright test
> --project=local`). The `live` project (`tests/translation.spec.ts`)
> still targets the MAIN production app and is NOT run for V3 —
> test 7 in `call-quality.spec.ts` is the V3 live check instead
> (variant deployment, skips while its keys are unset).

No fix or update ships unless this suite is green. It mirrors
`QUALITY-BAR.md` exactly: one group per heading, one test per
item.

## Run

```sh
npm test            # full gate: local (Call quality + Session) + live (Translation)
npm run test:unit   # voice-pick unit test (node, no browser)
npx playwright test --project=local   # UI/flow only, dev server
npx playwright test --project=live    # API/pipeline only, production (MAIN app — not run for V3)
```

The `local` project starts the dev server plus a local PeerJS
signaling server (`tests/run-dev-with-peer.sh`, port 9000) and
points the app at it (`PEER_HOST=localhost …`). The VM's egress
proxy blocks WebSocket tunnels to the PeerJS public cloud, so two
pages in the VM can never signal through the cloud. The `live`
project tests the MAIN production app (not this V3 variant) and
is NOT run here — see the V3 note at the top.

### What the VM can and cannot do (Dec 3 findings)

- **Signaling works locally** (local PeerServer) — rooms, joins,
  rosters, and the media path (return-call metadata) all work.
- **The data channel never opens in the VM.** ICE gathering takes
  ~40 s (STUN UDP + TURN are blackholed here; only host candidates
  arrive, in ~40 ms) and no ICE pair ever completes, so no
  data channel and no RTP ever flow. The media "connects" (track
  added, callState flips) but carries zero bytes — a phantom.
  Tests that need the wire use the app's own test hooks
  (`injectMode`, `injectSpeaking`, `injectFloor`, `injectRoster`)
  through the same receive handlers the wire uses; the wire
  itself is his two-phone test. The `--disable-features=
  WebRtcHideLocalIpsWithMdns` flag was tried and does not fix it.
- **Playwright's request fixture cannot do TLS to production**
  from the VM (EPROTO "wrong version number" — the proxy). API
  checks against production use node `fetch` instead (same proxy,
  works fine). The local `/api/turn` check uses the local route.
- **wa.me cannot load in the VM** — the WhatsApp-share test stubs
  the navigation so the popup still opens at the wa.me URL.
- **No keys in dev** — `/api/live-token` answers 503 locally
  (expected); the Live session start is a phone test.
- **Slow VM** — first page load compiles the route (~16 s), so
  test 1 warms up before timing and the join budget is 30 s. The
  suite runs serially (`workers: 1`); parallel workers only add
  timing flakiness on 1.5 CPUs.

## What each group proves

### Call quality (`tests/call-quality.spec.ts`, local + live API)

1. Quick connect — room creation < 10 s, room in the URL
   (after a warm-up load; the first compile is not room time).
2. Quick connect — link join < 30 s to connected + mic live
   (VM budget; on a phone with the production build it is far
   faster — the time is reported, so a regression still shows).
3. Good call quality everywhere — TURN chain (STUN + static-auth
   + minted Cloudflare) + offline banner. Headphones /
   speakerphone / cellular combinations are his two-phone test.
4. Calls connect and hold — two pages, still connected after 10 s.
5. Host-drop resilience — survivors keep going, new host elected.
6. First-join sync — a late joiner adopts the host's mode from
   the roster at join (the mode switcher only exists in-call, so
   the host is already in a call in Read translation when the
   guest arrives).
7. OpenRouter fallback live — configured + translating (V3 variant deployment; skips while the keys are unset).
8. Group calls, max 4 — fifth joiner refused with the full-room error.
9. V3 variant label — the header shows "V3 · OpenRouter (paid)" (this build spends paid OpenRouter credit; the main app's "Free" badge is gone here).

### Session (`tests/session.spec.ts`, local)

1. Leaving must not kill the call — minimize (reload = discarded
   tab) auto-rejoins the same room, no tap; WhatsApp share
   opens no new tab and (without Web Share) copies the link with
   no navigation at all; swipe-down (destroyed page) reopens into
   the same room — host (1d) and joiner (1g); a stale session
   shows the restore card instead (1h); the Safari move link
   restores the host in a fresh browser (1j) and re-registers the
   joiner as the same peer (1k); explicit End leaves nothing to
   restore (1e); pagehide never cancels (1f).
2. Reload restore — the call survives a reload, both sides stay in.
   SKIPPED in the VM by design (see the test comment): the
   joiner's recovery re-dial needs a real media transport's
   death signal, which the VM's phantom media path never
   produces — a Dec 3 probe showed the joiner still
   "connected", peerCount 2, recoveryRecalls 0 for 30 s after
   the host reloaded, while the re-registered host sat on
   "waiting". Two-phone proof: reload the host mid-call; the
   call must resume on both sides within ~15 s.
3. Mode sync — host mode wins, guests adopt it, both directions
   (send half: the switch queues while the channel is down;
   receive half: `injectMode` through the real handler; the wire
   itself is his two-phone test).
4. Host sees who is talking — speaking ring + badge + "Listening
   to …" caption react at once (driven through `injectSpeaking`,
   the same handler the wire uses; the audio→signal path is proven
   by his phone test).
5. Default mode is Call only — source + live.
6. Batch 2 UX — mode names, "Show what they said", pill, share,
   offline banner.

### Translation (`tests/translation.spec.ts`, live)

1. Near-instant text translation — 10 fixed probe turns, p50 < 3 s,
   p95 < 6 s; 5 s voice-over cap + catch-up present in code.
2. Meaning-based, always — the instruction is in every path (Live,
   OpenRouter, Web Speech OpenRouter-only) + the greeting renders naturally.
3. Text-only floor — same probes, no regression: non-empty,
   numbers intact, no hallucination, code-mixed Hinglish
   translates, and the same numbers as the committed baseline
   (`tests/fixtures/groq-baseline.json`) survive.
4. Translation works end to end — SKIPPED in the VM: a production
   two-page call needs WebSocket signaling to the PeerJS cloud,
   which the VM's proxy blocks. The body is kept as the manual
   procedure for a real network / his two-phone test. The Live
   token mint itself is verified separately (production
   `/api/live-token` answers 200 in ~0.7–0.9 s).
5. Meaning and essence — complete natural sentences + streaming
   captions wired (interim path + streaming indicator).
6. Voice pick is quick — warm-up wired (mount + Create/Join),
   every speak path picks from the cache; the instant pick is
   proven by `tests/unit/voice-warmup.test.mjs`.
7. TTS is clean — Orpheus WAV, no clipping (peak ≤ −0.5 dBFS),
   clearly audible (RMS > −35 dBFS). Dec 3 review: peak −1.3,
   RMS −16.
8. Code-mixed auto-detect (Dec 3 fix) — five realistic te/hi/en
   mixed turns (incl. Hindi in Telugu script, the exact Dec 3
   log lines) sent with from:"auto": each must actually translate
   (never echo, never empty), keep every digit, carry at least
   one meaning keyword, and come back in the target script.
9. Context (Dec 3 fix) — a fragment sent with the last turns as
   context must resolve against that context ("give that to me",
   "it got cancelled") and must never repeat the context lines
   as the translation.

### Translation — local (`tests/translation-local.spec.ts`, local)

Dec 3 fix — proves the two live-call regressions without real
speech (the VM has none):

1a. FIFO pairing — a lagged translation attaches to the turn it
    belongs to, not the next one (injectTurn drives the page's
    own updateTranscriptTurn through a lagged heard/translated
    sequence); the live caption mirrors the patched turn.
1b. Engine routing — Text only starts OpenRouter first, the spoken
    modes start Live first, and switching back to Text only
    starts OpenRouter again (the mode-switch restart loop must not
    skip an OpenRouter-primary peer).
1c. Source assertions — every path detects the spoken language
    ("auto", never the declared one), carries the last two turns
    as context, translates whole sentences (never a fragment or
    a guess), never repeats the original words back, and the
    OpenRouter turn cap is 15 s.
1d. No repeats + wait pill (Dec 4) — a late duplicate final is
    dropped in the live page (the turn it would have mis-paired
    onto stays empty); while a heard-final turn has no
    translation the pill reads "Translating — please wait…",
    and it leaves the wait state once every turn is translated.
1e. Lag rescue, exactly once (Dec 4) — the shared rescue path
    (same as the watchdog and the catch-up) translates a stalled
    heard-final turn through /api/openrouter-translate (intercepted —
    no key in dev) with from:"auto" + context, and a second
    rescue fires no second fetch (first-wins claim).
1f. Dec 4 mechanisms in source — the lag watchdog (6 s), the
    voice-over absolute ceiling (10 s), the mic mute during
    voice-over (Live / synth sources), the duplicate-final
    drop, the wait pill, and the pause-tolerant instruction.

Unit tests (node, no browser): `tests/unit/transcript-turns.test.mjs`
(10 scenarios: 6 FIFO-pairing + Dec 4 no-repeats — a late
duplicate final is dropped, a genuine repeat is kept, interim ->
final refine still works, heardFinalAt is stamped),
`tests/unit/diag-pairing.test.mjs` (the same rule at the
diagnostics level), and `tests/unit/voice-warmup.test.mjs`
(instant pick from cache + Dec 4 natural-voice preference). Run
the voice one with `npm run test:unit`; the others directly with
`node tests/unit/<name>.test.mjs`.

## Cost per run

- Local project: no paid calls (all OpenRouter routes are
  intercepted in the tests). Test 7 in call-quality hits the V3
  deployment: 1 translate call (~$0.0001) + a couple of Live
  token mints (prefetch at create/join, Gemini free tier). Do
  not run the live project in a tight loop.

## Fixtures

- `tests/fixtures/probe-turns.json` — the 10 fixed probe turns
  (greetings, numbers, dates, code-mixed Hinglish, hi/te/gu/en).
- `tests/fixtures/groq-baseline.json` — the Dec 3 pre-fix Groq
  outputs for those turns (the before-proof for the no-regression
  check).
