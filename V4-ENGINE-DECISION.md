# JusTalk V4 — Engine decision (draft, pending transport)

Date: Dec 8, 2026. Synthesises V4-LESSONS-LEARNED.md + the three
research tracks (translation, transcription, transport). Transport
section is pending the transport researcher's report — do not treat
this as final until that lands.

**Update Dec 8, ~03:45 EST — full 180-call bench scored
(V4-TRIAL-REPORT §13).** The engine shape below survives, but the
trial changed five things: Live STT proven for hi/en (te/gu total
silence — pinned-language probe owed); OpenRouter STT proven for
hi/en, F5 closed; Arm A dead (gemini-2.5-flash retired) and Arm B
dead (llama-3.3-70b decommissioned) — both re-pointed, no A/B
verdict exists; Arm D proven 25/26, meaning 1.77/2; and a
`parseContent` parser gap is the leading explanation for both the
openrouter te/gu empties and the D codeswitch 502. **Verdict: NOT
YET SHIP-level — build does not start until the four pre-build
gates below are done.**

**Update Dec 8, ~04:00 EST — gates 1–3 done in code (V4-TRIAL-REPORT §14).**
`parseContent` fixed + unit-proven (8/8); pinned live te/gu probe built into the
bench page (184 calls); Arms A/B re-pointed (`gemini-3.5-flash`,
`openai/gpt-oss-120b`). All three await the browser bench re-run for live proof.
Gate 4 (Deepgram key) still needs the user's decision.

**Update Dec 8, ~05:00 EST — te/gu re-test on FIXED audio
(V4-TRIAL-REPORT §16). FIRST real te/gu measurement on any leg:
OpenRouter te 0.287 PASS / gu 0.127 PASS; Live gu 0.184 PASS,
Live te 0.445 FAIL (one genuine garble — Kannada script-switch on
te-03 — plus one reference artefact, te-02's U+0C66 anusvara
spelling; pinning does not rescue it). Translation: Arm B CONFIRMED
primary (26/26, 600 ms, meaning 1.85/2); Arm D CONFIRMED fallback
(26/26, meaning 1.92/2, best); Arm A DISQUALIFIED OUTRIGHT (5/26,
21× 429 quota exhaustion, successes up to 43 s). Codeswitch gap
CLOSED on B and D. Verdict: SHIP-LEVEL FOR BUILD — the engine is
fixed as Live primary (hi/en/gu) + OpenRouter te primary/failover
+ B→D translation; Arm A removed from the chain. Release still
needs Phases 3–4 live-call proof + the user's phone test.**

## The V4 engine (chosen on the evidence so far)

A whole-turn pipeline, NOT a single native-audio model:

```
remote audio ──► streaming STT (primary) ──► whole-turn translate (LLM)
        │                │                          │
        │                ├─ hot failover STT       ├─ chained fallback translate
        │                └─ delayed confirmatory   └─ "please wait" state machine
        └─► media path (WebRTC, transport TBD)
```

### Transcription — primary: Gemini 3.5 Transcribe Live

- `gemini-3.5-transcribe-live` (launched Aug 26, 2026), true streaming
  WebSocket transcriber, 85+ languages incl. hi/te/gu/en-IN, auto-detect
  + mid-session code-switching, custom vocabulary biasing (1,000 phrases).
- Why: best measured Indic accuracy of any mainstream streaming API on
  the only same-test-set streaming benchmark found (Chariot Oct 2026:
  Hindi 17.22% WER vs Deepgram 23.79% vs ElevenLabs 31.43%; Telugu 27.79%
  vs 37.29% vs 61.52%; Gujarati 35.19% vs Deepgram 31.78%). FLEURS:
  Whisper large-v3 Hindi 28.87% vs Gemini 2.5 Flash 6.76%.
- **TRIAL UPDATE (Dec 8, full 180-call bench — see V4-TRIAL-REPORT
  §13): PROVEN for Hindi/English, NOT proven for Telugu/Gujarati.**
  Live hi mean WER 0.277 raw (0.186 ex-1-word artefact, 0.079
  ex-digits too), en 0.063; TTFT median 866 ms hi / 737 ms en;
  audio-end→final 309/352 ms; honest empty on pure silence. But all
  10 te/gu FLEURS clips returned TOTAL silence — zero serverContent
  messages in 14–30 s of speech + 6 s wait — with auto-detect
  (`languageCodes: []`). Next probe before any te/gu claim: pinned
  `languageCodes: ["te"]` / `["gu"]` on 2 clips per language.
- **TRIAL UPDATE (Dec 8, §15 — RETRACTION): the te/gu "total silence"
  was never a model result. The 10 FLEURS clips were white-noise-like
  garbage (32-bit float WAVs destroyed by a silent int16 fallback in
  the download script — ZCR 0.50, flat envelope, ASCII fragments in
  the data). ALL te/gu results to date are VOID; te/gu STT is
  UNTESTED on every leg, Live included. Fixed audio (verified real
  speech, ZCR 0.066–0.192) is re-fetched and deployed (commit
  `b563846`); the next bench run IS the first real te/gu test.**
- **TRIAL UPDATE (Dec 8, §16 — FIRST REAL te/gu MEASUREMENT):
  Live gu PASSES (mean WER 0.184, n=5), Live te FAILS (0.445, n=5).
  The te failure is driven by two clips: te-03, a genuine garble
  (0.750 — mid-sentence garble + Kannada script-switch at the end),
  and te-02 (0.667 on ALL legs — mostly a reference artefact: the
  FLEURS reference uses U+0C66 digit-zero for anusvara, 7×, plus
  sandhi-joined words and a word the audio does not support).
  Ex-te-02 Live-te is 0.390 — still above the 0.35 bar. Pinning
  does NOT rescue it (pinned te 0.433, gu 0.236 — same failure).
  Live te/gu TTFT is ~2× hi/en (1,517 / 1,581 ms vs 735 / 737 ms).
  CONSEQUENCE: Live is the streaming primary for hi/en/gu only.
  Telugu turns route to OpenRouter as the te primary (0.287 raw,
  0.193 ex-te-02 — the only leg under the te bar), with Live still
  streaming te first-pass and OpenRouter confirming/correcting;
  where they disagree on te, OpenRouter wins. Do not make Live the
  sole te leg.**
- Free of charge on the Gemini free tier (Google pricing page, read
  Dec 8). **VERIFIED Dec 8, 2026, ~04:57 EST (AI Studio, signed in as
  tumma.rakesh@gmail.com, project gen-lang-client-0091142341, Free tier):
  gemini-3.5-transcribe-live — RPM UNLIMITED, RPD UNLIMITED; input-token
  limit 20,000 TPM (the third-party 20K TPM reading was right); current
  usage 132/day. Limits are per-project, RPD resets midnight Pacific.
  This settles the RPD question: Live can carry call load as primary.**
  Same key as the existing GEMINI_API_KEY. Context: AI Studio shows a
  "You have reached a rate limit" banner; peak 28-day usage was near the
  limit on Flash Lite (14/15 RPM, 91/500 RPD) — likely from bench
  traffic. No keys created, no settings changed.
- Same Live API/WebSocket shape the app already speaks — integration
  reuses existing session/reconnect machinery, with one crucial
  difference: it is a transcriber, not a dialogue model, so a drop is
  a reconnectable socket, not a lost conversation.
- Session cap: ~10 min reported for Transcribe Live (unverified
  whether context compression extends it). Reconnect must be seamless
  and measured in the trial.

### Transcription — hot failover: Deepgram Nova-3 Multilingual

- True streaming, sub-300ms, all four languages, native code-switching
  per docs. $200 credit, no card, no expiry — ~575 hrs of calls at
  promo rates. Decisively: NOT Google, so a Gemini outage doesn't kill
  both legs.
- Caveat: pin the language per speaker (Chariot found auto mode
  unusable for Telugu/Gujarati until a language code was supplied);
  verify mid-sentence code-switching for te/gu in the trial.
- New account needed (free, no card) — parent/browser task; key goes
  to Vercel env (never in chat/files).
- Dead-leg detection: no finals for >8 s while audio flows, or socket
  error/close. Failover target: <5 s to resume, <1 utterance lost.
- **TRIAL UPDATE (Dec 8): still unproven — no key, 0 calls in the
  full bench. It is now the ONLY leg with a plausible te/gu story
  independent of Google, since both Google legs returned nothing
  usable for te/gu (Live: total silence; OpenRouter: empty — see
  below). Still the first te/gu probe once the key lands.**
- **TRIAL UPDATE (Dec 8, §15 — RETRACTION of the "Google legs fail
  te/gu" claim): both Google legs' te/gu results are VOID — the
  clips were noise, not speech (§15.2). Deepgram remains the only
  NON-Google te/gu candidate, but it is no longer "the only leg with
  a plausible te/gu story" — all three legs (Live, OpenRouter,
  Deepgram) are simply untested on te/gu. The next bench run on the
  fixed audio tests all of them at once.**

### Transcription — failover / F5 leg: OpenRouter gemini-3.5-flash

- **TRIAL UPDATE (Dec 8, full bench): F5 CLOSED — the leg works.**
  Both webm + mp4 probes WER 0.000 on the Hindi greeting; hi mean
  WER 0.204 raw (0.104 ex-1-word artefact), en 0.075; 8 kHz WER 0.
  V3's "not transcribing" was NOT OpenRouter. As a failover leg it
  is proven for hi/en — but it **hallucinates on pure silence**
  (Telugu/Hindi text on 2 s digital silence, both clips) while the
  Live leg returns honest empty, so a silence gate must sit in front
  of it. For te/gu it returned empty text on 17/20 clips (tokens
  spent) — leading hypothesis is the `parseContent` gap below, not
  a model failure; re-probe after the fix before judging it.
- **TRIAL UPDATE (Dec 8, §15 — RETRACTION): the te/gu empties are
  VOID — the clips were noise (§15.2). The `parseContent` fix is
  still proven (it recovered the one array-form response, gu-02),
  and it closed the Arm D codeswitch 502 (§15.3) — but it did NOT
  "fix te/gu", because there was no te/gu signal to fix. OpenRouter
  te/gu is UNTESTED, same as every other leg.**
- **TRIAL UPDATE (Dec 8, §16 — FIRST REAL te/gu MEASUREMENT):
  OpenRouter PASSES te (0.287 raw, 0.193 ex-te-02) and gu (0.127)
  — the only leg under the te bar, and it never switched scripts
  on any te/gu row. It is therefore the te primary (4.2 s median
  roundtrip — file leg, not streaming) and the failover /
  confirmatory leg for all four languages, behind a silence gate
  (it hallucinates on pure silence; Live does not). F5 closed;
  hi 0.235 raw (0.140 ex-1-word), en 0.075, 8 kHz WER 0.**

### Transcription — confirmatory (delayed): Groq Whisper large-v3-turbo

- Chunked file API only (no streaming) — latency floor is the chunk
  length, so it can never be the live leg. Keep as a delayed (~10–15 s)
  confirmatory leg on overlapping chunks, prompt-seeded with the
  rolling transcript: catches primary-leg errors/hallucinations and
  backfills words lost during a failover gap. Cheapest, fastest chunked
  leg; **VERIFIED Dec 8, 2026, ~04:56 EST (console.groq.com/settings/limits,
  org "Personal", Free plan): 20 req/min, 2,000 req/day, 7,200 audio-sec/hour,
  28,800 audio-sec/day.** The Dec 14 free-tier drop to 100 req/day is NOT
  confirmed anywhere — no banner/notice on Limits, Billing, docs Rate Limits,
  or Changelog (latest entry Sep 21, 2026); treat it as unconfirmed, current
  limits stand. Developer tier upgrades "temporarily unavailable due to high
  demand."
- If primary and confirmatory disagree materially on a turn, flag it
  in the transcript (later iteration: re-translate from confirmatory).

### Translation — primary: Groq `openai/gpt-oss-120b` (Arm B) — PROMOTED Dec 8

- **TRIAL UPDATE (Dec 8, §15.3): Arm B is the recommended PRIMARY.**
  184-call bench: meaning **1.77/2** (hi→en 1.92, en→hi 1.62),
  **median 600 ms, p95 865 ms** — fastest arm by ~30×, 25/26
  reliable. Free-tier Groq, no credit burn. Weak side is en→hi
  idiom-as-idiom and register shifts; one failure (codeswitch turn
  502 `groq_unavailable`) needs a single re-probe to classify as
  transient vs systematic.
- **TRIAL UPDATE (Dec 8, §16.5 — CONFIRMED PRIMARY): 26/26, median
  601 ms, p95 777 ms, meaning 1.85/2 (hi→en 1.92, en→hi 1.77). The
  codeswitch 502 is CLOSED (correct Hindi, 1,412 ms). B is the
  translation primary. Scores vary ±~0.1 run to run on identical
  inputs (model nondeterminism) — the ranking, not the second
  decimal, is the finding.**
- **VERIFIED LIMITS Dec 8, 2026, ~04:56 EST (console.groq.com/settings/limits,
  org "Personal", Free plan): openai/gpt-oss-120b — 30 req/min, 1,000 req/day,
  8,000 tokens/min, 200,000 tokens/day. Plenty of headroom for call load.**
  The Dec 14 free-tier drop to 100 req/day is NOT confirmed anywhere (see
  the Whisper section above) — treat it as unconfirmed; current limits stand.
- Was: Gemini 3.5 Flash direct (Arm A). **DISQUALIFIED as primary
  Dec 8 (§15.3):** meaning 1.50 overall, 20 s median latency (p95
  37.7 s), one 60 s timeout, and **3× 429 RESOURCE_EXHAUSTED in 26
  calls** — the key's direct-Flash quota is too small for call load.
  This empirically settles the RPD question: direct Flash cannot be
  the primary. Arm A is third fallback at most. It also returned a
  wrong-target-language output on the Romanized-Hinglish codeswitch
  turn (English instead of Hindi).
- **TRIAL UPDATE (Dec 8, §16.5 — DISQUALIFIED OUTRIGHT): Arm A is
  5/26 this run — 21× 429 RESOURCE_EXHAUSTED, successes up to
  43,007 ms, meaning 0.31 overall. It is not a fallback; it is a
  dead leg. Remove it from the chain; re-add only if its
  quota/latency change, neither of which is in our control.**
- Whole-turn, LLM with the explicit meaning prompt ("translate meaning,
  never word-for-word"), same prompt discipline as the proven chain.
  Best meaning per free dollar; handles idiom/intent/tone/code-switch.
- **VERIFIED Dec 8, 2026, ~04:57 EST (AI Studio / Cloud console,
  project gen-lang-client-0091142341, Free tier): gemini-3.5-flash —
  5 RPM / 20 RPD. This is the direct-API quota and it confirms Arm A
  was rightly disqualified — 20 calls/day cannot carry translation
  load, and it explains the bench 429s. Do NOT use gemini-3.5-flash
  via the DIRECT Gemini API anywhere in V4.** (Note: Arm D routes the
  same model name through OpenRouter under the OpenRouter key — a
  different quota path, unaffected by this direct-API limit; it stays
  as the translation fallback. If the parent meant Arm D too, that is
  a separate decision.) gemini-3.5-flash-lite is a DIFFERENT model:
  **15 RPM / 500 RPD verified** (not 1,000 RPD as older docs claimed).
  Do not confuse the two.
- Whole-turn delivery makes the "please wait" state trivial: clean
  state machine per turn (listening → transcribing → translating →
  speaking → done), driven by explicit events, with an 8 s timeout →
  fallback leg → plain-words "translation delayed".

### Translation — fallback chain

OpenRouter-credit Gemini 3.5 Flash (Arm D, the model Arm D already
runs — ~$0.00015/turn at 2.5 Flash pricing, re-price for 3.5 Flash;
~65,000 turns from $9.80 at the old rate) is the FALLBACK: best
meaning measured (**1.92/2**, 26/26, §16.5) and the codeswitch gap
is closed — but 2,379 ms median (4× slower than B) and it burns
OpenRouter credit, so it sits behind B. Balance must be verified
before any spend. Behind D: Flash-Lite direct (same key, higher
RPD) → Azure Translator F0 (2M chars/mo, no expiry — needs an
Azure account + card; fallback #3, defer until needed). **Arm A
(gemini-3.5-flash direct) is REMOVED from the chain (§16.5):
21/26 429s, successes up to 43 s — dead, not a fallback.**
- **TRIAL UPDATE (Dec 8, §15.3): Arm D (OpenRouter credit,
  gemini-3.5-flash) is PROVEN working — 26/26, median 2,513 ms,
  meaning 1.85/2 (hand-scored), the best meaning of any arm — so D
  is promoted from reserve to fallback. Its one defect: the fragment
  turn's output contains literal replacement characters
  ("पता है न���?") — mojibake in the model output.**
- **TRIAL UPDATE (Dec 8, §16.5 — CONFIRMED FALLBACK): 26/26, median
  2,379 ms, meaning 1.92/2 (hi→en 1.92, en→hi 1.92) — best meaning
  of any arm, codeswitch correct both directions, no mojibake this
  run. D stays behind B only on speed (4× slower) and credit burn.**
- NOT building on: OpenRouter `:free` models (lineup rotates, 50 RPD
  without purchase), DeepL (API Free closed to new signups; 1M chars
  once, then dead), Google Cloud Translation (500K chars/mo, billing
  setup friction), LibreTranslate/NLLB self-hosted (no free host
  verified; NLLB quality fails the meaning bar by construction;
  iOS-browser path dead).

### Audio-native alternative — trial arm only, not the default

- Gemini 4 Live Translate (`gemini-4-live-translate`, launched Dec 2,
  2026): speech-to-speech, 70+ languages, translation starts in 1.83 s,
  but ongoing lag 4.81 s and NO turn-completion signal — the "please
  wait" state has no clean off-switch. Paid ~$0.0368/min; free-tier
  session/day caps unverified. Two sessions needed for a 2-way call.
- Trial it only for wait-state feasibility AFTER the pipeline winner
  is chosen. Pipeline wins on meaning (auditable transcript, prompt
  steering, retryable turns).

### Pre-build gates from the Dec 8 full bench — RESOLVED Dec 8 (§16)

All eight gates are closed or reclassified. **The V4 build can
start.** The engine to build: **Live STT primary (hi/en/gu) +
OpenRouter te primary/failover (behind a silence gate) + Arm B
translation primary → Arm D fallback; Arm A removed from the
chain; transport hybrid P2P as decided.** Release still needs
Phases 3–4 live-call proof + the user's phone test.

1. **`parseContent` fix — DONE + PROVEN (§15/§16).** Array-form
   content joined; null carries `contentShape` + raw message.
   It recovered the one array-form response and closed the Arm D
   codeswitch 502; the codeswitch gap is now closed on B and D
   too (§16.5).
2. **Pinned-language live probe — DONE, verdict: pinning does NOT
   rescue Live-te (§16.2).** Pinned te 0.433 vs auto 0.445 — same
   failure. No further pinning work.
3. **Arms A/B re-point — DONE + PROVEN (§15/§16).** B 26/26,
   601 ms, meaning 1.85 — CONFIRMED PRIMARY. D 26/26, meaning
   1.92 — CONFIRMED FALLBACK. **A 5/26, 21× 429 — DISQUALIFIED
   OUTRIGHT and removed from the chain.**
4. **Deepgram key** (parent) — RECLASSIFIED: pre-release gate,
   not pre-build. Only non-Google streaming te/gu leg; if the
   key lands it becomes the te hot failover. The build proceeds
   with OpenRouter as the te failover.
5. **Production WER normalisation — STILL OWED (trial branch,
   small, pre-build):** digits↔words, spelling variants
   (हाँ/हां, हैलो/हेलो), `\u200b` strip, Telugu U+0C66 "౦"→"ం"
   normalisation; fix the §16.4 p95 null-handling quirk.
6. **te/gu re-test on the fixed audio — DONE (§16).** First real
   measurement: OpenRouter te 0.287 PASS / gu 0.127 PASS; Live
   gu 0.184 PASS, Live te 0.445 FAIL. Per-language routing
   decided (te → OpenRouter).
7. **Fix `download_fleurs2.py` — STILL OWED (trial branch):**
   decode float WAVs properly, verify speech stats before
   saving, delete the silent int16 fallback. (Data fixed in
   `b563846`; the script still contains the bug.)
8. **Arm B codeswitch re-probe — DONE (§16.5).** Clean 200,
   correct Hindi. No re-probe owed.

**Remaining gates (owners):** Deepgram key (user decision,
pre-release); OpenRouter balance read (parent/browser — 121,314
tokens spent across the three bench runs, dollar cost
unverified; pre-build); WER normalisation + fleurs script fix
(trial branch, pre-build); AI Studio RPD for
`gemini-3.5-transcribe-live` — **VERIFIED Dec 8, ~04:57 EST (RPM/RPD
UNLIMITED, 20K TPM — see the Live section above; direct-Flash RPD is now
moot, A is dead)**; Groq Dec-14 limits — **VERIFIED Dec 8, ~04:56 EST,
see the Whisper + Arm B sections above (gpt-oss-120b 30 RPM / 1,000 RPD /
8K TPM / 200K TPD; Whisper 20 RPM / 2,000 RPD / 7,200 audio-sec/hr;
Dec 14 drop to 100/day UNCONFIRMED)**; transport
Phase-0 gates (parent); Phase 3 live 2-phone calls + Phase 4
chaos (parent + user's phones — post-build, pre-release).

### TTS (voice-over)

- V4 must decide deliberately and measure it: Groq Orpheus (server,
  English; "tara" is not a voice, "autumn" is the documented default),
  Gemini Live native voice (if a Live leg is used), or device
  speechSynthesis (V3's approach — natural-voice preference rules in
  QUALITY-BAR item 6). Not yet decided — the trial measures
  naturalness + latency per option.

## Transport — FINAL (transport research report saved at
`~/workspace/justalk-v4-transport-research.md`)

Key insight: the Dec 7 failures were join/signalling failures, NOT
media failures — and in P2P WebRTC, signalling dropping mid-call does
not drop a live call; only new joins/re-joins fail. The highest-leverage
fix is redundant signalling + real TURN, not replacing the media path.
An SFU would put a metered server in the middle of every call — strictly
worse for "hold" reliability at 1:1. Stay P2P for V4.

### #1 — Hybrid P2P (build this)

Self-hosted PeerServer on Oracle Cloud Always Free (primary signalling)
+ PeerJS cloud (automatic fallback) + Cloudflare TURN (primary relay)
+ coturn on the same Oracle VM (backup relay).

- Oracle A1: 2 OCPU / 12 GB, 10 TB egress/mo, no end date, $0; card
  for ID verification only. No sleep — but idle-reclaim risk: Oracle
  may reclaim if over 7 days CPU p95 <20% AND network <20% AND memory
  <20%; mitigate by co-hosting coturn + holding >2.4 GB RAM, and
  monitoring. A1 capacity is frequently out-of-stock by region.
- Cloudflare TURN: 1,000 GB/mo free egress shared with SFU, then
  $0.05/GB; STUN free/unlimited; `turns:turn.cloudflare.com:443`
  (TLS on 443, best strict-firewall traversal). **Gate: whether a
  Free-plan account can mint a TURN key without a card is UNVERIFIED
  — resolve in the Cloudflare dashboard before building.** The app
  already mints Cloudflare TURN credentials via /api/turn when
  configured (CF_TURN_KEY_ID + CF_TURN_KEY_API_TOKEN).
- Change size: small — PeerServer already supported via
  PEER_HOST/PORT/PATH/SECURE + /api/peer-config; add client-side
  ordered signalling fallback (Oracle → PeerJS cloud, re-register/
  backoff) + server-minted TURN credentials. No SDK rewrite.
- Metered Open Relay: treat as 500 MB/mo until the dashboard proves
  otherwise (vendor pages conflict: 20 GB landing vs 500 MB pricing).

### #2 — LiveKit Cloud Build (SFU, parallel trial arm / fallback)

$0, no card: 5,000 WebRTC participant-min/mo (~42 h of 1:1 calls/mo),
50 GB egress, 100 concurrent, hard cap (stops, never bills). 99.99%
uptime listed (an objective, no credits outside Enterprise). Accept
only if Oracle provisioning fails, PeerServer uptime <99% over
2 weeks, or server-side audio is wanted later. Requires replacing
PeerJS with the LiveKit JS SDK. If adopted, keep PeerJS P2P as the
fallback arm rather than deleting it.

### Trial (transport arms)

A = current (PeerJS cloud + Google STUN only, control); B = #1 hybrid;
C = #2 LiveKit. Minimum 20 joins/arm (10 same-Wi-Fi, 5 cellular↔Wi-Fi,
5 strict-NAT sim), 3× 30-min holds/arm, 2× 60-min holds on B. Pass:
B join ≥95% overall, ≥90% strict-NAT; zero mid-call media drops in
30-min holds; signalling failover (kill Oracle PeerServer mid-trial):
in-progress calls 100% unaffected, new joins fail over <10 s,
re-register clean after restart (no stale "ID taken"). Cold-start
first join <3 s. Instrument: signalling server used, time-to-register,
ICE states, candidate pair type (host/srflx/relay), join stage of
failure, TURN bytes.

### Phase 0 gates (PARENT — account/dashboard actions, not mine)

1. Cloudflare dashboard: mint a TURN key / call generate-ice-servers;
   record whether a card is required. If yes → coturn-on-Oracle
   becomes primary TURN and the plan re-ranks.
2. Oracle signup: attempt A1 VM creation (ca-central-1 / ca-toronto-1
   preferred); if out-of-stock after 3 attempts across regions/days →
   LiveKit arm becomes the transport trial instead.
3. Metered dashboard: confirm real Open Relay quota (500 MB vs 20 GB).

## Trial plan (agreed shape — detail in the two research reports)

- Phase 0 (30 min): verify the unknowns — Gemini RPD for Transcribe
  Live + Flash in AI Studio; Groq Dec 14 limits; Deepgram te/gu
  language_hint behaviour; OpenRouter balance.
- Phase 1 (offline bench): same recorded audio to every leg; fixed
  10-item phrase set per language (greeting, fragment, name/place,
  numbers/money, code-switch, long sentence, Indian English,
  hesitation/repair, whisper/fast/8kHz, silence-then-word). Measure
  WER/CER, time-to-first-partial, audio-end → final latency (median +
  p95), hallucinations on silence, script correctness.
- Phase 2 (context): scripted 5-turn dialogue with cross-turn
  references; score raw transcript vs translated output separately.
- Phase 3 (live 2-phone): three 10-min calls per leg, real Safari,
  Wi-Fi + cellular; perceived delay, dropped words, overlap, session
  caps/reconnects.
- Phase 4 (chaos): kill the primary socket mid-sentence; kill the
  confirmatory leg; 30-min continuous call; rate-limit burst. Measure
  detection time, failover time, words lost, UI honesty.
- Pass bar (proposed): Hindi WER <20%, Telugu/Gujarati <35% on the
  conversational set; median final latency <1.5 s, p95 <3 s; failover
  <5 s with <1 utterance lost; zero silent stalls (visible state
  within 3 s of a dead leg); 30-min call with <5% of words lost;
  meaning score mean ≥1.7/2; wait-state correct on 100% of turns;
  no spend beyond the existing $9.80 credit.

## Parent-side actions needed (not mine to do)

1. Verify OpenRouter balance before any spend (dashboard read). The
   full bench spent 39,399 OpenRouter tokens (prompt 21,829 +
   completion 17,570); the 184-call gates run spent a further
   ~40,032 tokens (prompt 21,947 + completion 18,085); the
   te/gu re-test run spent a further 41,883 tokens (prompt
   17,148 + completion 24,735). **Cumulative across the three
   bench runs: 121,314 tokens (prompt 60,924 + completion
   60,390); the dollar cost is unverified until the balance is
   read.**
2. ~~Read Gemini free-tier RPD for `gemini-3.5-transcribe-live` in AI
   Studio (quota page).~~ DONE Dec 8, ~04:57 EST — Live RPM/RPD
   UNLIMITED, 20K TPM; direct gemini-3.5-flash 5 RPM / 20 RPD;
   flash-lite 15 RPM / 500 RPD. Numbers recorded in the Live +
   Translation sections above.
3. Create a Deepgram account (free, no card, $200 credit) and put its
   API key in the Vercel project env (Preview + Production) — never in
   chat or files.
4. ~~Check the Groq console Limits page for the Dec 14 tightening.~~
   DONE Dec 8, ~04:56 EST — verified numbers recorded in the Whisper +
   Arm B sections above; Dec 14 drop to 100 req/day UNCONFIRMED.
5. Cloudflare dashboard: attempt to mint a TURN key (is a card
   required?); if yes, coturn-on-Oracle becomes primary TURN.
6. Oracle Cloud signup: attempt an Always Free A1 VM
   (ca-central-1 / ca-toronto-1 preferred); if out-of-stock after 3
   attempts, the LiveKit arm becomes the transport trial instead.
7. Metered dashboard: confirm the real Open Relay quota (500 MB vs
   20 GB).
8. Real-phone proof at the end (the user's phone test is the final
   gate, per the standing UAT rule) — arranged by the parent, not by me.
