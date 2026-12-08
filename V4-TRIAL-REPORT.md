# JusTalk V4 — Trial Report: Phase 0 + Phase 1 (+ Phase 2 context)

**Date:** Dec 8, 2026 (bench run ~00:30–02:30 EST).
**Branch:** `justalk-v4-trial` (from `main`), commit `V4 trials: probe routes…`
**Preview:** https://bhashacall-git-justalk-v4-trial-rtumma756.vercel.app — deployment
`dpl_6kdnz2qkbaVfP29A6cpihSQkmdvv`, **READY** (verified via
`GET /api/v4-trial/config`).
**Main app (control):** https://bhashacall-one.vercel.app
**Scope kept:** main, V1/V2/V3 branches untouched. No purchases, no new
accounts, no new keys. Spend: **$0** (no OpenRouter request ever reached
the provider; everything measured ran on free tiers).

## Headline

- **Groq Whisper is the only STT leg that produced usable Hindi/English
  transcripts — and it cannot transcribe Telugu or Gujarati at all.**
  Hindi mean WER 27.6% (bar <20%: FAIL), English 7.5% (PASS),
  Telugu/Gujarati WER 100% / CER 100% (bar <35%: FAIL by a mile).
  Auto-detect returns fluent **English hallucinations** for native
  Telugu/Gujarati speech; pinning `language=te/gu` returns
  Telugu-script gibberish or empty. This is the current production
  STT leg. It is not a viable te/gu leg on this evidence.
- **Gemini 3.5 Flash-Lite transcribe is fast-ish but script-unreliable
  for Hindi:** it returns Hindi in Latin script about half the time
  (WER 68.8% vs Devanagari reference — the words are mostly right,
  the script is wrong), median roundtrip 2.2 s Hindi / 1.0 s English,
  p95 10.4 s Hindi. Not a primary.
- **F5 verdict: UNPROVEN — blocked, not disproven.** The OpenRouter
  `input_audio` path was never reached from this VM (see §6). No
  400, no empty response, no transcript was ever observed. The V3
  "not transcribing" hypothesis stands exactly where it was.
- **Gemini 3.5 Transcribe Live (primary candidate): NOT RUN** — same
  block. No session was ever opened; no latency or WER exists.
- **Translation arms A/B/D: NOT RUN** — same block. The production
  chain (reference only) scored **meaning 1.77/2** (bar ≥1.7: PASS,
  barely) at median 620 ms, p95 1,547 ms — but it **reproducibly
  returns empty for Romanized Hinglish input** (`"Kal meeting hai,
  please slides bhej do."` en→hi: empty 3/3), a real lost-turn gap.
- **Phase 2 (context):** STT kept the words except one pronoun
  ("वह उसे" → "वे है"); translation preserved cross-turn references
  except "कल वाली बात" → "tomorrow's matter" (context did NOT resolve
  yesterday-vs-tomorrow).

## 1. Phase 0 — verifications done from the VM

| Check | Result |
|---|---|
| Main app `GET /api/groq-transcribe` | `{"configured":true}` (200, 1.9 s) |
| Main app `GET /api/gemini-transcribe` | `{"configured":true}` (200, 0.9 s) |
| Main app homepage | 200 |
| Main app `POST /api/groq-transcribe` (real webm) | 200, 1.7 s, correct Hindi |
| Main app `POST /api/groq-translate` (JSON) | 200, `{"translated":"Hello","via":"groq"}` |
| Preview `GET /api/v4-trial/config` | `{"groq":true,"gemini":true,"openrouter":true,"deepgram":false}` |
| Preview `GET /api/v4-trial/stt-openrouter` | `{"configured":true}` |
| Preview `GET /api/v4-trial/stt-gemini-live` | `{"configured":true,"model":"gemini-3.5-transcribe-live"}` |
| Preview `GET /api/v4-trial/stt-deepgram` | `{"configured":false,"blocked":"no_deepgram_account","model":"nova-3"}` |

**Owed to parent (not attempted):** AI Studio RPD reads for
`gemini-3.5-transcribe-live` + `gemini-2.5-flash`; Groq console
Dec-14 limits check; Deepgram account creation + key in Vercel env;
OpenRouter balance verification.

## 2. Bench audio (real recorded audio only)

- **Kokoro TTS** (local venv `~/workspace/many-gitas/voice-test-venv/`,
  `kokoro-onnx`): Hindi `hm_omega`/`hm_psi` lang=`hi` on Devanagari;
  English `af_heart`/`am_adam` lang=`en-us`. 19 STT items + 26
  translation turns + 5 Phase-2 turns. Formats per item: 24 kHz WAV
  source, 16 kHz mono PCM WAV (Live leg), webm/opus (Chrome),
  mp4/AAC (iOS Safari). Plus 2 s-silence probes, silence-prefixed
  single-word probes, and 8 kHz phone-quality variants.
- **FLEURS** (`google/fleurs`, test split, open data): 5 Telugu +
  5 Gujarati utterances, 14–30 s each, 16 kHz. Retrieved via HTTP
  range reads of the parquet (datasets-server rows API trips its scan
  limit; the files are Xet-backed so fsspec fails). **Limitation:
  FLEURS is read speech (Wikipedia sentences), not conversational
  speech, and the clips are long (14–30 s).** Telugu/Gujarati
  conversational audio is still owed.
- All audio + manifest: `~/workspace/bhashacall/v4-trials/audio/`
  (`manifest.json`: reference text per item). Harness:
  `v4-trials/bench.mjs`, scorer `v4-trials/score.mjs`,
  Phase 2 `v4-trials/phase2.mjs`. Raw results:
  `results-phase1.json`, `results-phase1-scored.json`,
  `results-phase2.json`.

## 3. Phase 1 — STT bench (same audio to every leg)

WER normalised (lowercase, punctuation stripped). CER for te/gu is
character-level on the native script. Latency is **roundtrip**
(upload + inference) except the Live leg (blocked — would have been
audio-end→final). n = items scored.

### 3.1 Per-leg tables

| Leg / lang | n | Mean WER | Mean CER | Median rt | p95 rt | HTTP |
|---|---|---|---|---|---|---|
| **Groq Whisper / hi** | 10 | **0.276** | — | 409 ms | 1,770 ms | 200 ×10 |
| **Groq Whisper / en** | 10 | **0.075** | — | 358 ms | 489 ms | 200 ×10 |
| **Groq Whisper / te** | 5 | **1.000** | 1.000 | 608 ms | 919 ms | 200 ×5 |
| **Groq Whisper / gu** | 5 | **1.000** | 1.000 | 534 ms | 807 ms | 200 ×5 |
| **Gemini Flash-Lite / hi** | 10 | **0.688** | — | 2,178 ms | 10,435 ms | 200 ×10 |
| **Gemini Flash-Lite / en** | 6 | **0.167** | — | 979 ms | 4,061 ms | 200 ×6 |
| **Gemini Flash-Lite / te** | 0 | — | — | — | — | no data (cap) |
| **Gemini Flash-Lite / gu** | 0 | — | — | — | — | no data (cap) |
| **OpenRouter gemini-3.5-flash / any** | 0 | — | — | — | — | BLOCKED (§6) |
| **Gemini 3.5 Transcribe Live / any** | 0 | — | — | — | — | BLOCKED (§6) |

Gemini Flash-Lite ran on a 16-call subset only (reported ~20 RPD —
the cap was respected, not tested to failure: 1 smoke + 15 bench
calls; no 429 was seen, so the true RPD is still unknown).

### 3.2 What each leg actually returned

**Groq Whisper (language=auto, the production default):**
- Hindi: mostly correct Devanagari. Failures: fragment "हाँ, ठीक है।"
  → `"Haan, TK."` (WER 1.00); single word "हैलो?" → `"Hello."`
  (WER 1.00 — it *translated* instead of transcribing);
  numbers "तीन बजे, पंद्रह दिसंबर, पाँच हज़ार रुपये।" →
  "तीन बजे, पंद्रह दिसंबर, पांच हजार रुपिये." (spelling variants,
  WER 0.43); fast speech "ट्रेन" → "त्रेन" (WER 0.11).
- English: clean (WER 0.075). Failures: numbers as digits
  ("Three o'clock…" → "3 o'clock…", WER 0.38); code-switch
  "…please slides bhej do." → "…please slide's Bejdu." (WER 0.38).
- Telugu/Gujarati (FLEURS, native read speech): **every clip came
  back as fluent English** — e.g. te-01 → "This is the first time
  I am going to be able to do the same thing.", te-02 → ".",
  gu-02 → "This is the first time I was going to be able to get
  a new car.", the rest → "so" / "The" / ".". WER/CER 1.000 on
  all 10. The files are verified healthy speech (RMS 0.54, 16 kHz,
  not silence — see §3.4), so this is Whisper language
  mis-detection, not a file artifact.
- Pinned-language follow-up (3 extra calls): `language=te` →
  Telugu-script **gibberish** ("ఎఠగ ఇతన దను ఔతెదఴ…");
  `language=gu` → **empty string**; te-04 pinned → more
  Telugu-script gibberish. Pinning does not rescue te/gu.
- 8 kHz phone-quality: hi WER 0.11, en WER 0.00 — robust to
  degradation.
- Silence (2 s digital silence): hallucinated **"Thank you." on
  both clips (2/2)**. Silence-prefixed word ("Hello" after 2 s
  silence): returned just "Hello" — endpointing OK.

**Gemini 3.5 Flash-Lite (transcribe fallback leg):**
- Hindi: words mostly right, **script inconsistent** — 4 of 9 items
  returned in Latin script ("Kal Hyderabad mein meeting hai kya?",
  "Main matlab kal nahi parso aata hu.", "Jaldi karo. Train chhoot
  jayegi…", "hello"), 2 in Devanagari, numbers mixed ("3 बजे
  15 दिसंबर ₹5000"). Raw WER 0.688 is therefore a *script* score,
  not a word score — but the transcript a user reads would be in
  the wrong script half the time, and the downstream chain must
  handle Romanized Hindi (see the §4 gap). English: WER 0.167
  (numbers-as-digits + the same code-switch failure: "Please slide
  sledge due.").
- Latency is the problem: median 2,178 ms (hi) / 979 ms (en),
  p95 10,435 ms (hi). One 2-second clip took 10.4 s. The 8 s
  transcribe timeout in production would have abandoned several
  of these turns.

### 3.3 Pass/fail vs the pass bar (V4-ENGINE-DECISION.md)

| Bar | Verdict |
|---|---|
| Hindi WER <20% | **FAIL** — Groq 27.6%, Gemini 68.8% (script-driven) |
| Telugu/Gujarati WER <35% | **FAIL** — Groq 100% / 100% |
| Median final latency <1.5 s | Groq roundtrip 0.41 s hi / 0.36 s en: PASS (as roundtrip); Gemini 2.18 s hi: FAIL |
| p95 <3 s | Groq 1.77 s hi / 0.49 s en: PASS; Gemini 10.4 s hi: FAIL |
| Failover <5 s, <1 utterance lost | **NOT TESTED** (needs Deepgram/live) |
| Zero silent stalls | **NOT TESTED** (no live call) |
| 30-min call, <5% words lost | **NOT TESTED** |
| Meaning ≥1.7/2 | Chain 1.77: PASS (barely — see §4) |
| Wait-state correct 100% | **NOT TESTED** (no live call) |
| No spend beyond $9.80 credit | PASS — $0 spent |

### 3.4 Method notes

- Kokoro Hindi is TTS, not human speech: clean, single-speaker,
  no accent variation, no background noise. WERs here are a
  *ceiling* for accuracy, not a field measurement.
- The Hindi WERs are inflated by two single-word items ("हैलो?" →
  "Hello." counts 1.00 for both legs). Excluding the two 1-word
  items, Groq Hindi mean WER is 0.16 — still above the 20% bar
  only because of the "Haan, TK." fragment (1.00) and the numbers
  item (0.43).
- FLEURS clips are 14–30 s; the production Groq path caps turns at
  15 s, so a FLEURS-length turn would be split in a real call.
  The te/gu failure is nevertheless total (0/10 usable in any
  form), not a length artifact.

## 4. Phase 1 — Translation arms (reference TEXT in)

**Arms A (Gemini 2.5 Flash direct), B (Groq llama-3.3-70b), D
(OpenRouter Gemini): NOT RUN.** Each was probed once on
`tr-hi-en-01-plain` against the Preview deployment and hit the §6
POST block (60 s timeout, no response). No arm produced a single
translation. **No A-vs-B verdict exists on the evidence.**

**Reference: the production translate chain** (Groq gpt-oss-120b →
ERNIE → Gemini, via `POST /api/groq-translate` on MAIN), 26/26
HTTP 200, median 620 ms, p95 1,547 ms, all via Groq (no fallback
fired). Meaning scored 0–2 per turn by hand against the reference
translations in the manifest:

| Direction | Mean | Notes |
|---|---|---|
| hi→en (13 turns) | **1.92** | Idiom→natural idiom, sarcasm carried, polite/blunt distinction preserved, names/numbers exact. One 1: Q9 "will he actually come?" → "will he/she come?" (doubt softened). |
| en→hi (13 turns) | **1.77** | Idiom "raining cats and dogs" → "मूसलाधार बारिश" (2). One 1: fragment "And then, you know?" → "और फिर, समझ रहे हो?" (shifted to "are you following?"). One **0: turn 05 code-switch returned EMPTY** (see below). |
| **Overall** | **1.77/2** | Bar ≥1.7: PASS, carried by one lost turn. |

**Reproducible chain gap — Romanized Hinglish in, empty out.**
Input `"Kal meeting hai, please slides bhej do."` (Romanized Hindi
+ English, declared from=en, to=hi) returned
`{"translated":"","via":"groq"}` **3/3 times** (bench + 2 probes).
The Groq leg answers empty for Romanized code-switched input — the
same "non-speech → empty" contract that correctly drops silence now
drops a real turn. Romanized Hinglish is ordinary real-world input;
a V4 chain must not lose it. (The reverse direction hi→en of the
same sentence translated fine.)

## 5. Phase 2 — context dialogue (Groq STT + chain, MAIN)

5-turn Hindi dialogue, context = last 2 "heard => translated" lines.
Raw transcript and translation scored separately.

| Turn | Heard (Groq) | Translated (chain) | Verdict |
|---|---|---|---|
| p2-01 "मैंने राहुल को बजट वाली फ़ाइल भेज दी है।" | Correct ("फाइल" spelling) | "I've sent the budget file to Rahul." | STT ✓ / Tr 2 |
| p2-02 "उसने कहा कि वह उसे आज शाम तक देख लेगा।" | **"उसने कहा कि वे है, उसे आज शाम तक देख लेगा।"** — "वह उसे" → "वे है" | "He said that it is, and he'll look at it by this evening." | STT ✗ pronoun / Tr 1 (faithful to the broken heard text) |
| p2-03 "अगर उसको कुछ समझ न आए तो उसको फ़ोन कर देना।" | Correct | "If he doesn't understand anything, give him a call." | STT ✓ / Tr 2 ("उसको"→"him" resolved) |
| p2-04 "वह वाला काम पहले कर लो, दूसरा बाद में।" | Correct ("वहेवाला" merged) | "Do that work first, and the other one later." | STT ✓ / Tr 2 |
| p2-05 "कल वाली बात पर भी ध्यान देना।" | Correct | **"Also pay attention to tomorrow's matter."** | STT ✓ / Tr 1 — "कल" resolved as *tomorrow*; reference is *yesterday*. The 2-turn context did NOT disambiguate. |

Net: the STT layer kept the words except the one pronoun that the
test was built around; the translation layer kept cross-turn
references except the yesterday/tomorrow ambiguity, where context
did not help. Both failure modes are single-word, high-impact.

## 6. The blocker: POST to Preview hangs (environment, not code)

**Finding.** From this VM, **POST requests to the Preview deployment
hang indefinitely** (60 s, 45 s, 300 s timeouts all hit; 0 bytes
returned), while GET to the same host answers in ~0.7–1.8 s and
POST to the production host works in ~1.7 s. Evidence:

| Probe | Result |
|---|---|
| `GET` Preview `/api/v4-trial/config` ×3 | 200 in 0.69–1.34 s |
| `POST` Preview `/api/v4-trial/stt-deepgram` (no upstream, instant 503) ×2 | timeout (000) at 10 s |
| `POST` Preview `/api/v4-trial/translate-arm` (JSON) | timeout at 45 s |
| `POST` Preview `/api/v4-trial/stt-openrouter` (multipart webm) | timeout at 60 s / 300 s |
| `POST` Preview `/api/v4-trial/stt-gemini-live` (multipart wav) | timeout at 60 s / 300 s |
| `POST` https://httpbin.org/post | timeout at 12 s |
| `POST` Main `/api/groq-transcribe` (multipart) | 200 in 1.7 s |
| `POST` Main `/api/groq-translate` (JSON) | 200, correct |
| Direct egress, no proxy (`--noproxy`) | fails instantly (000) — no direct internet |

Verbose curl shows the CONNECT tunnel establishes and the TLS
handshake stalls after ServerHello — consistent with the egress
proxy (TLS-intercepting; `https_proxy=http://hatch-egress-proxy:3128`)
allowing POST only to an allowlisted host (the production host).
GET works everywhere; POST works only to the production host.

**Consequences.** Everything that needed a Preview POST could not
run from the VM: the F5 OpenRouter leg (webm AND mp4 — only the
webm probe was attempted before the harness skipped the leg),
Gemini 3.5 Transcribe Live, translation arms A/B/D. The routes are
deployed and their GET config checks pass; the code is ready and
the harness (`bench.mjs`) is ready — they need a POST-capable path:
a live-browser task against the Preview deployment, or a proxy
allowlist change for the Preview host. The exact commands are in
§8. **This is not a code failure and not a provider failure — no
inference about OpenRouter, Gemini Live, or arms A/B/D can be drawn
from the timeouts.**

## 7. F5 verdict

**UNPROVEN.** The hypothesis (V3 "not transcribing" = OpenRouter
`input_audio` 400/empty on real iOS mp4 or Chrome webm audio) was
never tested: no request reached OpenRouter, so there is no error,
no status, no empty response to report. The V3 transcribe path
remains proven only by stubbed-fetch unit tests — exactly the state
F5 described. The F5 question is now answerable in one probe each
for webm + mp4 from any POST-capable path (commands in §8).

## 8. What is still owed

1. **F5 probes (parent / browser task):** from a POST-capable path,
   run against the Preview deployment:
   - `curl -F "file=@v4-trials/audio/stt-hi-01-greeting.webm;type=audio/webm" -F "language=auto" https://bhashacall-git-justalk-v4-trial-rtumma756.vercel.app/api/v4-trial/stt-openrouter`
   - same with `stt-hi-01-greeting.mp4` (`type=audio/mp4`)
   - then `node bench.mjs --legs=openrouter,live --arms=A,B,D` from
     that path (the harness already skips blocked legs after one
     probe; on a working path it runs the full set).
2. **Gemini 3.5 Transcribe Live bench** (same command as above —
   leg `live`, 16 kHz WAVs in `audio/*-16k.wav`).
3. **Translation arms A vs B vs D** (same command — arms `A,B,D`;
   26 turns, reference text in `audio/manifest.json`).
4. **Deepgram Nova-3:** needs the account + key (parent task).
   Harness ready in `lib/v4-deepgram.ts`; route returns 503 until
   the key lands. Then bench te/gu first (it is the only leg with
   a plausible te/gu story).
5. **Azure arm C:** BLOCKED — no account; do not create one
   without the user's call.
6. **Te/gu conversational audio:** FLEURS is read speech. Real
   conversational te/gu recordings are still owed for a fair
   te/gu WER.
7. **Gemini Flash-Lite te/gu:** unmeasured (subset cap hit before
   the FLEURS items). Re-run with the cap raised once the RPD is
   known from AI Studio.
8. **Phase 3 (live 2-phone calls) and Phase 4 (chaos):** need
   phones + parent. Nothing here substitutes for them.
9. **Parent Phase-0 reads:** AI Studio RPD (Transcribe Live +
   Flash), Groq console Dec-14 limits, OpenRouter balance.

## 9. Usage counts (this trial)

| Leg / route | Calls | Success | Notes |
|---|---|---|---|
| Groq Whisper STT (main) | 44 | 44 × 200 | 35 bench + 5 Phase 2 + 3 pinned-lang + 1 smoke. ~6 min audio total. |
| Gemini Flash-Lite STT (main) | 16 | 16 × 200 | Subset only (reported ~20 RPD respected). |
| Production translate chain (main) | 34 | 34 × 200 | 26 bench + 5 Phase 2 + 3 re-probes. All via Groq. |
| OpenRouter STT (preview) | 2 probes | 0 (timeout) | No request reached OpenRouter — **$0 spent**. |
| Gemini Transcribe Live (preview) | 2 probes | 0 (timeout) | No session opened. |
| Arms A/B/D (preview) | 3 probes | 0 (timeout) | No request reached any provider. |
| Deepgram | 0 | — | No key. |
| **Estimated spend** | | | **$0.00.** No OpenRouter credit used; Groq/Gemini free tiers only. (OpenRouter balance could not be read from the VM — parent to verify.) |

## 10. Files

- Report: `~/workspace/bhashacall/V4-TRIAL-REPORT.md` (this file)
- Routes (branch `justalk-v4-trial`, pushed): `app/api/v4-trial/{config,
  stt-openrouter, stt-gemini-live, stt-deepgram, translate-arm}/route.ts`
- Lib: `lib/openrouter-client.ts` (from V3 branch + upstream
  status/detail on failures), `lib/v4-trial.ts`,
  `lib/v4-deepgram.ts` (prepared, blocked)
- Harness + data: `~/workspace/bhashacall/v4-trials/` —
  `bench.mjs`, `score.mjs`, `phase2.mjs`, `generate_audio.py`,
  `download_fleurs2.py`, `convert.sh`, `audio/` (bench audio +
  `manifest.json`), `results-phase1.json`,
  `results-phase1-scored.json`, `results-phase2.json`
- Untracked in the repo (left as workspace files, not committed):
  the audio binaries under `v4-trials/audio/`.

## 12. Dec 8 — browser bench partial results + FIXES (bench crash + live leg)

**Bench run:** in-browser bench page `public/v4-bench.html` on Preview
deployment `dpl_497BFqoDVb2GdFywAakvkiSWaA4d` (branch `justalk-v4-trial`,
commit `942f876`). Ran **58/180 calls, then crashed and hung**.

### 12.1 Partial results (recorded, not re-run)

- **F5 VERDICT: OpenRouter STT WORKS.** Both probes HTTP 200, correct
  transcript "नमस्ते आप कैसे हैं", WER 0.000 (webm 2422 ms, mp4
  1696 ms). V3's "not transcribing" was therefore NOT OpenRouter.
  Usage: promptTokens 139 / completionTokens ~93 per call.
- **OpenRouter STT so far:** hi mean WER 0.218 (18 calls, bar <20% —
  marginal fail), en 0.063 (20 calls, pass). Outliers: hi-09-word
  "Hello" WER 1.000 both formats; hi-04-numbers mp4 0.714;
  en-04-numbers webm 0.625.
- **LIVE LEG (Gemini 3.5 Transcribe Live) FUNCTIONAL FAILURE:** all 19
  calls HTTP 200 but EMPTY transcripts (`text ""`, `finalText ""`,
  `turnComplete false`, `timeToFirstPartialMs null`; only "open" and
  "setupComplete" events). WER 1.000 hi + en. Median ~9 s per call.
- Deepgram skipped by design (no key).

### 12.2 FIX 1 — bench crash (the blocker)

The summary builder created a malformed entry `"openrouter/hi-8k":
{"n": 1, "http": 200, "wer": 0}` — `http` a scalar, not an array —
and the summary renderer called `(v.http || []).join()`, which threw
`TypeError` and halted the run after the 59th STT entry
(`openrouter stt-hi-08-fast-8k`, WER 0). Fixed:
- the -8k entry now uses the array shape
  (`http: [...new Set(rows.map(...))]`, like every other entry);
- the silence entries likewise changed to array shape;
- `renderSummary` is defensive (`Array.isArray` check, scalar
  tolerated);
- `record()` / finish / error paths use `safeRender()` with the
  summary computation guarded, so a render/summary error can never
  abort a run again. Bench-page JS syntax-checked (`node --check`).

### 12.3 FIX 2 — live leg empty transcripts (root cause)

Three compounding defects vs the official Live Transcribe quickstart
(aistudio.google.com/docs/live-api/live-transcribe), found by reading
the installed `@google/genai` SDK (v3.6.1) source + the docs:
1. `inputAudioTranscription` was OMITTED for `language=auto` — the
   quickstart always sets it (`languageCodes: []` for auto-detect).
   Without it the session never enables input transcription. (Ruled
   out as the send path: the SDK's `liveSendRealtimeInputParameters-
   ToMldev` DOES accept `audio: {data, mimeType}`, `tAudioBlob`
   passes `audio/pcm;rate=16000` through, and `connect()` awaits
   `setupComplete` before returning — so audio was sent, after setup,
   in a valid shape; the server just never transcribed it.)
2. `audioStreamEnd` was never sent after the frames — the quickstart
   sends it; without it, and with bench clips ending abruptly (no
   trailing silence for VAD endpointing), the turn never finalised,
   so no finalized `inputTranscription` ever arrived.
3. `interimInputTranscription` (the partials) was never read, and a
   serverContent message with no recognised text left no trace — so
   any partials the server DID send were silently dropped; and an
   `inputTranscription` arriving without `turnComplete` was recorded
   as a "partial" and never reached `finalText`.
Fix in `app/api/v4-trial/stt-gemini-live/route.ts`: always set
`inputAudioTranscription` (`[]` for auto, `[code]` pinned); read
`interimInputTranscription` → partial and `inputTranscription` →
final (a final is a final regardless of `turnComplete`); send
`audioStreamEnd: true` after the last frame; record every
serverContent message's sub-keys (`content:<keys>`) so nothing is
silent again. `npx tsc --noEmit` clean.

### 12.4 Proof status — HONEST: live-leg fix NOT proven live yet

No live proof was possible from the VM before redeploy, and the
reasons are evidenced, not assumed:
- No local `GEMINI_API_KEY` on the VM; the Vercel connector exposes
  no env-var read tool (only `create_project_env` / `edit_project_env`);
  subagents cannot run browser tasks.
- POST to the Preview host from the VM is still blocked by the
  egress proxy (re-verified Dec 8: POST → `http=000` at 30 s timeout;
  GET → 200 in ~1 s). So the Preview route cannot be called from
  the VM at all — only a browser-origin call works.
The fix follows the official quickstart exactly (config, send
pattern, stream-end, message fields) and the SDK source confirms
each conversion, but **the parent's browser bench is the proof**:
it must show at least one hi clip (`stt-hi-01-greeting`, reference
"नमस्ते आप कैसे हैं") and one en clip returning a non-empty
`finalText` from the live leg, plus `interim` partial events in the
event log. If the live leg still returns empty after this fix, the
next hypotheses in order are: (a) the project key lacks access to
the transcribe model (unlikely — connect/setup succeed), (b) the
model needs a different API version, (c) the session needs the
audio sent as `media` chunks instead of `audio`.

## 11. Incidents during the trial (for the record)

- **Harness bug, found and fixed:** the first translation run sent
  the *reference translation* as the input text (26 rows of
  `{"translated":"","via":"groq"}`); re-run with the source text
  after the fix. The invalid rows were deleted, not scored.
- **FLEURS retrieval:** datasets-server rows API scan-limit;
  Xet-backed parquet defeats fsspec; first range-reader attempt
  OOM-killed the VM (whole-column `to_pylist()`); fixed by
  single-row-group read + scalar extraction + WAV-bytes decode.
- **Exec approval flags:** several long exec calls in this session
  returned with `userConfirmationRequired: timed_out`, and a runtime
  notice said an approval was not answered in time and "what it
  covered was not performed". All work reported here completed and
  its outputs were verified on disk; nothing in this report depends
  on an action that did not run. Parent to check whether any
  approval is still outstanding.
