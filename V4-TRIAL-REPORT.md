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

## 13. Dec 8 — FULL bench run (180/180) + verdict update

**Bench run:** in-browser bench page `public/v4-bench.html` on Preview
(commit `f13c8f5`, fixes from §12.2/§12.3), **DONE — 180/180 calls in
775 s** (Dec 8, 2026, 03:27–03:43 EST). Full per-call JSON:
`~/workspace/bhashacall/v4-trials/bench-results-2026-12-08.json`
(171,177 bytes; also the browser-downloaded original). Both repaired
bugs held: the run passed the 59th call, and the live leg returned
real transcripts. This section is scored from the JSON, not from the
browser summary — two of the summary's claims were wrong on the raw
data (see §13.1).

### 13.1 Headline results (verified against the JSON)

| Leg / lang | n | Mean WER | Median | p95 | TTFT med | Notes |
|---|---|---|---|---|---|---|
| OpenRouter / hi | 18 | **0.204** | 2,124 ms | 3,911 ms | — | roundtrip; §13.3 |
| OpenRouter / en | 20 | **0.075** | 1,924 ms | 3,612 ms | — | roundtrip |
| OpenRouter / te | 10 | **1.000** | 3,325 ms | 3,814 ms | — | CER 1.000; §13.2 |
| OpenRouter / gu | 10 | **1.000** | 3,271 ms | 5,015 ms | — | CER 1.000; §13.2 |
| Live / hi | 9 | **0.277** | 309 ms* | 413 ms* | 866 ms | *audioEndToFinal; §13.3 |
| Live / en | 10 | **0.063** | 352 ms* | 518 ms* | 737 ms | *audioEndToFinal |
| Live / te | 5 | **1.000** | 24,128 ms | 37,833 ms | — | CER 1.000; §13.2 |
| Live / gu | 5 | **1.000** | 23,348 ms | 34,811 ms | — | CER 1.000; §13.2 |
| Deepgram / all | 0 | — | — | — | — | skipped, no key |

- **F5: PROVEN — OpenRouter STT works** (supersedes §7). Both probes
  HTTP 200, transcript "नमस्ते, आप कैसे हैं?" (webm 2,124 ms, mp4
  1,801 ms), WER 0.000. V3's "not transcribing" was NOT OpenRouter.
- **Live leg fix PROVEN for hi/en** (supersedes §12.4). All 19 hi/en
  calls returned non-empty finals with real partials, e.g. hi-01
  "नमस्ते, आप कैसे हैं?" (WER 0.000, first partial at 1,209 ms,
  audio-end→final 294 ms), en-06 long sentence with 11 progressive
  partials and a correct final. TTFT medians 866 ms (hi) / 737 ms (en);
  audio-end→final 309/352 ms. Total roundtrip is dominated by the
  clip itself (audio is streamed at real-time pace, e.g. 2,264 ms
  for a 1.75 s clip).
- **Translation: Arm A 0/26, Arm B 0/26, Arm D 25/26.** Arm D median
  2,177 ms, p95 3,221 ms; meaning **1.77/2** (hand-scored, §13.5).
  Arms A/B failed on model retirement, not outage (§13.4).
- **8 kHz:** all four 8 kHz rows WER 0.000 on both legs — robust.
- **Silence:** live returns `""` on pure 2 s silence (both clips) —
  honest. OpenRouter hallucinates on pure silence: Telugu
  ("అయితే ఈ రోజుల్లో" / "అయితే ఈరోజు మనం") on the Hindi-silence
  clip and Hindi ("तो फिर आप क्या करेंगे") on the English-silence
  clip. Silence-prefixed "Hello" is returned correctly by both
  legs (the bench's `hallucinated: true` flag on those rows is a
  labelling artefact — the word is really in the clip).
- **Spend (this run):** OpenRouter tokens — STT prompt 18,952 +
  completion 10,519 (66 calls); Arm D prompt 2,877 + completion
  7,051 (25 calls). Dollar cost not computed here; balance
  verification still owed (browser sign-in pending).

### 13.2 Telugu/Gujarati WER 1.000 — real failure, TWO different modes

The references are correct native-script FLEURS sentences (verified
in `audio/manifest.json`, e.g. te-01 "చిన్న ద్వీపాలలో చాలా వరకు
స్వతంత్ర దేశాలు…", gu-02 "મહિલાઓ એવી સલાહ છે કે…"). The 1.000 is
NOT a scoring mismatch. But the browser summary's claim that "live
te/gu rows returned Telugu/Gujarati text" is **wrong on the JSON**:
no live te/gu row returned any text at all. The two legs fail
differently:

**OpenRouter (gemini-3.5-flash via `input_audio`): mostly EMPTY
with tokens spent.** 17/20 te/gu rows returned `text: ""` (HTTP 200)
while spending 63–189 completion tokens each — the model ran and
generated tokens, but the route surfaced an empty string. The other
3 rows returned English text: gu-02 → "one two three four five six
seven eight nine ten" (both formats), gu-04 webm → "An empty
string." Root-cause hypothesis (§13.6): the shared `parseContent`
in `lib/openrouter-client.ts` returns `null` unless
`choices[0].message.content` is a plain string — array-form content
is dropped. The transcribe path turns that `null` into an empty
success (`text ?? ""`); the translate path turns it into a 502.
The raw upstream body was not logged, so whether the model returned
array-form content or genuinely empty content is **unproven** — a
one-probe raw-response capture settles it.

**Live (Gemini 3.5 Transcribe Live): TOTAL silence.** All 10 te/gu
rows: `finalText ""`, `timeToFirstPartialMs null`, events exactly
`[open, setupComplete]` — **zero serverContent messages in 14–30 s
of streamed speech + the 6 s post-audio wait** (route waits
`waitUntil = +6000 ms` after `audioStreamEnd`). The event logging
is proven working by the hi/en rows (partials, finals,
`generationComplete` all logged), so this is a genuine model-side
silence, not a logging gap. Frames were sent (136–299 per clip),
audio is verified healthy speech (Groq returned English
hallucinations on the same files in Phase 1, proving audio reaches
a model). Hypotheses, in order: (a) auto-detect (`languageCodes:
[]`) never locks onto te/gu and the model stays silent instead of
mis-transcribing; (b) the model cannot transcribe these long read-
speech clips at all. Discriminator: a pinned-language probe
(`languageCodes: ["te"]` / `["gu"]`) on 2 FLEURS clips per language.

**Net: NO leg passes te/gu on current evidence.** This is now a
narrow, testable question, not a blanket model gap: Chariot's
same-test-set benchmark has Gemini te 27.79% / gu 35.19% and
Deepgram te 37.29% / gu 31.78% — both around the <35% bar — so the
models can in principle do te/gu. The three probes owed: (1)
`parseContent` array handling + raw-response capture (openrouter);
(2) pinned-language live probe; (3) Deepgram (still no key).

### 13.3 Hindi WER drivers — both legs fail the raw bar on artefacts

Raw means (bar <20%): openrouter 0.204, live 0.277 — both FAIL,
but neither fails on dropped words. The drivers, from the JSON:

**OpenRouter hi (18 scored, sum 3.666):**
- `stt-hi-09-word` ("हैलो?") → "Hello" in BOTH formats: 2 × 1.000.
  The model translated the single-word greeting instead of
  transcribing it — the same behaviour Groq showed in Phase 1.
- `stt-hi-04-numbers` webm 0.857: "3:15, 15 दिसंबर, ₹5,000" vs
  Devanagari-word reference "तीन बजे, पंद्रह दिसंबर, पाँच हज़ार
  रुपये" — digits vs words. The mp4 of the same item scored 0.143
  ("तीन बजे, 15 दिसंबर, पाँच हज़ार रुपये"), so digit rendering is
  format-dependent, not systematic.
- `stt-hi-02-fragment` mp4 0.333: "हां" vs "हाँ" (chandrabindu) —
  spelling normalisation.
- `stt-hi-05-codeswitch` 0.111 / 0.222.
- **Excluding the two 1-word "Hello" rows: mean 0.104 — PASSES.**
  Excluding the numbers-digit row too: 0.054.

**Live hi (9 scored, sum 2.491):**
- `stt-hi-09-word` 1.000: "हेलो" vs "हैलो?" — a one-letter
  spelling variant (ए vs ऐ) on a 1-word item scores as total
  failure.
- `stt-hi-04-numbers` 0.571 and `stt-hi-05-codeswitch` 0.444:
  both digit rendering ("3 बजे", "3:00 बजे" vs "तीन बजे").
- `stt-hi-02-fragment` 0.333, `stt-hi-07-hesitation` 0.143.
- **Excluding hi-09-word: mean 0.186 — just under the bar.**
  Excluding the two digit rows too: 0.079.

**English is clean on both legs** (openrouter 0.075, live 0.063);
the only >0.2 rows are numbers-as-digits (en-04-numbers 0.625
both legs) and one codeswitch 0.25 (openrouter). Digits vs words
is a display difference, not a meaning loss — "3:15" and "तीन बजे"
mean the same thing and downstream translation handles both. The
honest statement: **Hindi word accuracy is good on both legs; the
raw mean WER fails the bar on two artefacts (1-word item +
digit normalisation), not on lost words.** A production WER should
normalise digits↔words before scoring; the bar itself is unchanged.

### 13.4 Arms A/B 502s — model retirement, NOT an outage

All 53 failures are HTTP 502 with `upstream 502` and empty output,
but the error bodies name the cause exactly — and it is not
downtime. Health watch at 07:45Z, minutes before the run, had all
legs up (`gemini-transcribe`, `groq-transcribe`, `groq-translate`,
homepage all `up`), and both arms failed fast (upstream 55–93 ms),
identically on all 26 turns:

- **Arm A (Gemini 2.5 Flash direct):** Google 404
  `gemini_unavailable` — *"This model models/gemini-2.5-flash is no
  longer available to new users. Please update your code to use
  models/gemini-3.5-flash-lite for the latest features and
  improvements."* The model was retired/renamed between the
  research and the trial. The route wraps the 404 as a 502.
  Consequence: the Arm A RPD question for 2.5 Flash is now moot;
  the arm must be re-pointed to `gemini-3.5-flash` (or
  `-flash-lite`) and re-run. **No A-vs-anything verdict exists.**
- **Arm B (Groq llama-3.3-70b-versatile):** Groq 404
  `groq_unavailable` — *"The model `llama-3.3-70b-versatile` does
  not exist or you do not have access to it."* Groq decommissioned
  the model. Re-point to `openai/gpt-oss-120b` (already proven in
  the production chain via Groq) and re-run. **No B verdict
  exists.**

### 13.5 Arm D meaning score — 1.77/2 (hand-scored, same rubric as §4)

The bench did not store meaning scores in the JSON, so all 25
successful Arm D outputs were hand-scored 0–2 against the manifest
references (2 = meaning fully preserved, natural; 1 = mostly
preserved with a shift; 0 = lost/empty).

| Direction | Mean | Notes |
|---|---|---|
| hi→en (13) | **1.92** | Twelve 2s. One 1: Q9 "Do you think he will come?" drops the "actually" doubt emphasis. Idiom, sarcasm, codeswitch, numbers, names all 2. |
| en→hi (13) | **1.62** | Nine 2s, three 1s, one 0. 1s: idiom "raining cats and dogs" → "बहुत तेज़ बारिश" (meaning right, idiom-as-idiom lost — the chain scored 2 here with "मूसलाधार बारिश"); fragment "तुम"→"आप" register shift; interrupt "रुको"→"रुकिए" register shift. 0: codeswitch 502 (§13.6). |
| **Overall** | **1.77/2** | Bar ≥1.7: **PASS, barely** — exactly the production chain's 1.77 (§4). |

Arm D is ~3.5× slower than the production chain (median 2,177 ms
vs 620 ms; p95 3,221 ms vs 1,547 ms) but matches it on meaning.
The hi→en direction is strong (1.92); en→hi is the weaker side
(1.62), dragged by register shifts and the codeswitch failure.

### 13.6 The Romanized-Hinglish gap persists — in a new form

The §4 gap was: input `"Kal meeting hai, please slides bhej do."`
(en→hi) → production chain returns **empty, 3/3**. Arm D on the
identical input now returns **HTTP 502 `openrouter_unavailable`,
3,040 ms** (upstream status 200, `ms: 2817`) — a different symptom
for the same input. The reverse direction (Devanagari codeswitch
hi→en, `tr-hi-en-05`) translated fine through D (score 2). The
shared `parseContent` gap (§13.2) is the leading explanation for
both the D failure and the te/gu empties: if the model returns
non-string `content`, the translate path reports failure and the
STT path reports empty. Whether the codeswitch 502 is input-
triggered or transient is unproven from one data point — re-probe
after the parser fix. **V4 must still not lose Romanized Hinglish.**

### 13.7 Revised pass/fail vs the pass bar (supersedes §3.3)

| Bar | Verdict after full bench |
|---|---|
| Hindi WER <20% | **FAIL on raw mean, PASS ex-artefacts** — openrouter 0.204 → 0.104 ex-1-word; live 0.277 → 0.186 ex-1-word, 0.079 ex-digits too. No dropped words. |
| Telugu/Gujarati WER <35% | **FAIL — no leg passes.** OpenRouter empty/hallucinated; live total silence; Groq 100% (§3). Parser + pinned-language probes owed. |
| Median final latency <1.5 s | Live TTFT 0.87 s hi / 0.74 s en: PASS. OpenRouter roundtrip 2.1 s hi: FAIL as roundtrip (but it is a file leg, not streaming). Arm D median 2.18 s: slow. |
| p95 <3 s | Live audioEndToFinal p95 0.41 s hi: PASS. OpenRouter p95 3.9 s hi: FAIL. Arm D p95 3.22 s: marginal fail. |
| Failover <5 s, <1 utterance lost | **NOT TESTED** (needs Deepgram/live + a live call). |
| Zero silent stalls | Live: honest silence on pure silence (PASS as a leg property); te/gu silence is a model gap, not a stall. |
| 30-min call, <5% words lost | **NOT TESTED** (Phase 3). |
| Meaning ≥1.7/2 | Arm D 1.77: PASS (barely). Chain 1.77: PASS (barely). Arms A/B: no data. |
| Wait-state correct 100% | **NOT TESTED** (no live call). |
| No spend beyond $9.80 credit | Tokens in §13.1; dollar cost unverified — balance read still owed. |

### 13.8 What is still owed (updates §8)

1. **`parseContent` fix (one place, `lib/openrouter-client.ts`):
   join array-form `content` parts instead of returning `null`;
   log the raw `choices[0].message` on null-content so the next
   empty is diagnosable.** Then re-probe: one openrouter te clip,
   one gu clip, and the D codeswitch turn. This single fix may
   close both the te/gu-empty and the codeswitch-502 questions.
2. **Pinned-language live probe:** `languageCodes: ["te"]` /
   `["gu"]` on 2 FLEURS clips per language (bench page or route
   flag). Distinguishes auto-detect failure from model inability.
3. **Arms A/B re-point + re-run:** A → `gemini-3.5-flash` (or
   `-flash-lite`); B → `openai/gpt-oss-120b`. Then the A-vs-B-vs-D
   verdict exists.
4. **Deepgram Nova-3:** still the only leg with a plausible te/gu
   story independent of Google; needs account + key (parent).
5. **Production WER normalisation:** digits↔words and the
   chandrabindu/spelling variants should be normalised before
   scoring, or the bar should be word-weighted; otherwise the
   1-word items dominate the mean.
6. Unchanged from §8: te/gu conversational audio; Phase 3 live
   2-phone calls; Phase 4 chaos; parent Phase-0 reads (AI Studio
   RPD is now for `gemini-3.5-transcribe-live` + `gemini-3.5-flash`,
   not 2.5 Flash; Groq Dec-14 limits; OpenRouter balance).

### 13.9 Usage counts (this run)

| Leg / route | Calls | Success | Notes |
|---|---|---|---|
| OpenRouter STT (preview) | 66 | 66 × 200 | 58 scored + 8 silence/8k. Tokens: prompt 18,952, completion 10,519. |
| Gemini Transcribe Live (preview) | 35 | 35 × 200 | 19 hi/en with finals; 10 te/gu empty; 6 silence/8k. |
| Arm A translate (preview) | 26 | 0 | All 502, model 404 (§13.4). |
| Arm B translate (preview) | 26 | 0 | All 502, model 404 (§13.4). |
| Arm D translate (preview) | 26 | 25 × 200 | 1 × 502 codeswitch (§13.6). Tokens: prompt 2,877, completion 7,051. |
| Deepgram | 0 | — | No key. |
| **Total** | **179 + 1 config skip = 180** | | **OpenRouter tokens this run: prompt 21,829, completion 17,570.** |

## 14. Dec 8 — pre-build gates 1–3 done (code), browser proof owed

**Branch:** `justalk-v4-trial`. Changes below are committed on the
branch (commit id in §14.5); the Preview redeploy serves them.
No live proof was possible from the VM (POST to Preview still
egress-blocked; no keys on the VM) — the parent's browser bench
(184 calls) is the proof for all three gates.

### 14.1 Gate 1 — parseContent fix (DONE, unit-proven)

- `lib/openrouter-client.ts` `parseContent` now handles array-form
  `choices[0].message.content`: parts with a string `text` field
  are joined (contiguous fragments of one answer); reasoning-only
  parts are skipped. A null result returns a shape descriptor
  (`contentShape`: `"string"` | `"array:N:types"` | `"null"` |
  `"missing"` | `"other:<typeof>"`) plus the truncated raw
  `choices[0].message` (`rawMessage`, key-free — model output
  only), logged server-side via `console.warn` as well.
  `OpenRouterResult` carries both fields on the ok and failure
  variants. The trial routes pass them through so the bench JSON
  records them: `stt-openrouter` 200 body, `translate-arm` Arm D
  failure body.
- Same array-join hardening applied to `parseChatContent` in
  `lib/v4-trial.ts` (Arm B path — gpt-oss-120b is a reasoning
  model, so non-string content is plausible there).
- Unit proof (stubbed fetch, TS compiled to /tmp, ad hoc — no
  `openrouter-client` unit test file exists on disk despite the
  header comment referencing one): **8/8** parseContent cases
  (string trimmed; array joined incl. Telugu text; reasoning
  parts skipped; array-with-no-text → failure with shape+raw;
  null content → failure with shape+raw; transcribe array →
  real text; transcribe empty-string → empty ok; transcribe
  null → empty ok WITH diagnostics) and **3/3** Groq parser
  cases (string; array joined; 404 detail preserved).
- What the re-run must show: openrouter te/gu rows with non-empty
  text and `contentShape` starting `"array:"` (proves the empties
  were parser-dropped), OR `contentShape` `"string"`/`"null"`
  with `rawMessage` (proves genuinely-empty model output). D
  codeswitch turn: HTTP 200 with a translation (proves the 502
  was parser-caused) or a 502 carrying `contentShape`/`rawMessage`
  naming the cause.

### 14.2 Gate 2 — pinned-language live probe (READY, browser proof owed)

- No route change needed: `stt-gemini-live` already pins
  `languageCodes: ["te-IN"]` / `["gu-IN"]` when `language` is
  te/gu — the bench just never sent anything but `"auto"`.
- Bench page (`public/v4-bench.html`): `postForm`/`callLeg` take
  a language (default `"auto"`); `buildPlan` adds 4 pinned steps
  after the STT loop — live + `fleurs-te-01`, `fleurs-te-02`
  (language `te`) and `fleurs-gu-01`, `fleurs-gu-02` (language
  `gu`), 16 kHz WAV, leg label `"live-pinned"`; `computeSummary`
  gains `live-pinned/te` and `live-pinned/gu` entries (same shape
  as the live leg: WER/CER, audioEndToFinal, TTFT). Bench total:
  180 → **184 calls**.
- Discriminator: non-empty finals with WER near the Chariot
  numbers (te ~28% / gu ~35%) → auto-detect failure, and the
  live leg becomes a te/gu candidate with pinning; still total
  silence (zero serverContent) → model inability on these clips.

### 14.3 Gate 3 — Arms A/B re-point + re-run (READY, browser proof owed)

- Arm A: `gemini-2.5-flash` → **`gemini-3.5-flash`**
  (`lib/v4-trial.ts` `GEMINI_FLASH_MODEL`). Verified Dec 8
  against Google's docs: Model ID `gemini-3.5-flash`, GA,
  GenerateContent API supported at
  `v1beta/models/gemini-3.5-flash:generateContent` — the exact
  shape the route uses (`GEMINI_API_BASE` + `:generateContent`
  with `x-goog-api-key`).
- Arm B: `llama-3.3-70b-versatile` → **`openai/gpt-oss-120b`**
  (`GROQ_LLAMA_MODEL`). Model id proven by the production chain
  (`lib/translate-chain.ts` `GROQ_TRANSLATE_MODEL`); budget 512
  `max_completion_tokens` unchanged — matches the chain's proven
  Groq leg, and gpt-oss reasoning tokens share that budget
  there too.
- Re-run: the full bench re-run covers all 26 turns per arm (and
  re-proves Gate 1 on the te/gu rows). **No A-vs-B-vs-D verdict
  exists until it lands.**

### 14.4 Proof status — HONEST

- Bench JS: `node --check` clean (script extracted from the HTML).
  `npx tsc --noEmit` clean. Existing unit suite 6/6 green
  (`node --test tests/unit/*.test.mjs`).
- The fixes follow the evidence exactly (Google's own 404 message
  named `gemini-3.5-flash-lite`; the re-point uses `gemini-3.5-flash`
  per the engine decision, verified GA above — if the key's access
  differs, the bench will surface the provider 404 in the row's
  `detail`, as it did for 2.5-flash).
- Gate 4 (Deepgram key) untouched — needs the user's decision.

### 14.5 Commit / deployment

- Commit: `3513b30` on `justalk-v4-trial` (pushed, no force-push).
- Files: `lib/openrouter-client.ts`, `lib/v4-trial.ts`,
  `app/api/v4-trial/stt-openrouter/route.ts`,
  `app/api/v4-trial/translate-arm/route.ts`,
  `public/v4-bench.html`, this report (§14),
  `V4-ENGINE-DECISION.md` (gates section).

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

## 15. Dec 8 — 184-call bench scored + THE te/gu FINDING: the audio was never speech

**Bench run:** in-browser bench page `public/v4-bench.html` on Preview
(commit `3513b30` + `fc6a122`, gates 1–3), **DONE — 184/184 calls in
1,431 s** (Dec 8, 2026, 03:53–04:22 EST). Full per-call JSON:
`~/workspace/bhashacall/v4-trials/bench-results-2026-12-08-gates.json`
(178,616 bytes; also the browser-downloaded original). Scored from
the JSON, not the browser summary.

### 15.1 Headline results (verified against the JSON)

| Leg / lang | n | Mean WER | Median | p95 | TTFT med | Notes |
|---|---|---|---|---|---|---|
| OpenRouter / hi | 18* | **0.212** | 2,263 ms | 4,240 ms | — | roundtrip; *18 scored + 8k row; §15.4 |
| OpenRouter / en | 20 | **0.050** | 2,086 ms | 12,310 ms | — | roundtrip |
| OpenRouter / te | 10 | **1.000** | 2,554 ms | 3,563 ms | — | **VOID — §15.2** |
| OpenRouter / gu | 10 | **1.000** | 3,247 ms | 5,326 ms | — | **VOID — §15.2** |
| Live / hi | 9* | **0.277** | 320 ms† | 374 ms† | 879 ms | †audioEndToFinal; §15.4 |
| Live / en | 10 | **0.063** | 339 ms† | 418 ms† | 752 ms | †audioEndToFinal |
| Live / te | 5 | **1.000** | 23,583 ms | 37,158 ms | — | **VOID — §15.2** |
| Live / gu | 5 | **1.000** | 23,217 ms | 34,479 ms | — | **VOID — §15.2** |
| Live-pinned / te | 2 | **1.000** | 30,207 ms | — | — | **VOID — §15.2** |
| Live-pinned / gu | 2 | **1.000** | 29,254 ms | — | — | **VOID — §15.2** |
| Deepgram / all | 0 | — | — | — | — | skipped, no key |

- **Translation: Arm A 22/26, Arm B 25/26, Arm D 26/26** (§15.3).
  Arm A median 20,379 ms, p95 37,663 ms; Arm B median 600 ms, p95
  865 ms; Arm D median 2,513 ms, p95 4,059 ms.
- **8 kHz:** all four 8 kHz rows WER 0.000 on both legs — robust.
- **Silence:** live returns `""` on pure 2 s silence (both clips) —
  honest. OpenRouter hallucinates on pure silence (Telugu/Hindi
  text, e.g. "तो ये जो है", "అయితే ఈ రోజుల్లో"). Silence-prefixed
  "Hello" returned correctly by both legs.
- **Parser fix PROVEN:** the one array-form response in the run
  (gu-02) was parsed and recovered "one two three..." — but see
  §15.2: that transcript is the model's reading of noise, not of
  Gujarati speech.
- **Spend (this run):** OpenRouter STT prompt 18,953 + completion
  10,876 (66 calls); Arm D prompt 2,994 + completion 7,209 (26);
  Arm B prompt 4,702 + completion 2,573 (25). Dollar cost
  unverified — balance read still owed.

### 15.2 THE te/gu FINDING — the bench audio was never speech (all te/gu results VOID)

**Verdict: BAD AUDIO, not bad models. No STT leg has ever been
tested on Telugu or Gujarati.** Every te/gu result in all three
bench runs — Groq's English hallucinations (§3.2), OpenRouter's
empties (§13.2), Live's total silence (§13.2), pinned-language
silence (§14.2) — is a response to garbage input, not to
Telugu/Gujarati speech. The models were never given te/gu speech
to transcribe.

**The numbers (all 10 FLEURS clips, all formats):**

| Measure | Corrupt te/gu files | Real speech (hi clip, control) |
|---|---|---|
| 1 s RMS envelope | **~17,700 CONSTANT, CV 0.004** (no modulation at all) | 2,514–6,535, varying |
| Zero-crossing rate | **0.50** (white-noise signature) | 0.084 |
| Spectrum | **flat** 300–7,500 Hz (~300–600 everywhere) | low-pass (341 @300 Hz → 5 @4 kHz) |
| Lag-1 autocorrelation | **−0.006** | ~0.7+ (speech) |
| Peak | **32,767** (full-scale clipping) on every clip | 18,970–29,960 |
| RIFF/WAVE in data | **0 occurrences**; 1,712 ASCII runs ≥4 chars, incl. "QIEF1", "VAUEems ", "eabt", "casa" | n/a |

The mp4/webm derivatives are equally corrupt (mp4-decoded te-01:
RMS 16,388, ZCR 0.499) — the corruption is in the source WAVs, so
every format derived from them is noise too.

**Root cause (proven end-to-end, not hypothesised).** FLEURS
`audio.bytes` are **32-bit float WAVs (WAVE_FORMAT_IEEE_FLOAT,
format 3)**, 16 kHz mono. Python's stdlib `wave` module rejects
format 3 (`Error: unknown format: 3` — reproduced on the fresh
download). `download_fleurs2.py::decode_audio_bytes` caught that
exception and silently fell through to its fallback:
`np.frombuffer(b, dtype=np.int16)` on the WHOLE file (header +
float32 data), then `save_wav` wrote it out as "16-bit PCM". The
float32 bytes read as int16 pairs are white-noise-like — hence the
flat envelope, ZCR 0.50, and the ASCII fragments (the RIFF header
reinterpreted: "RIFF" bytes → int16 18,769 / 17,989 → written back
as bytes 51 49 45 46 = "QIEF"). The transcription column survived
(the manifest references are correct FLEURS sentences — verified
byte-identical against the fresh download), so only the audio was
destroyed. Two further fingerprints: the corrupt durations are
exactly 2× the true ones (float32 = 4 bytes/sample read as int16
= 2 bytes/sample doubles the sample count: te-01 16.56 s corrupt
vs 8.28 s true), and the OpenRouter reasoning traces were RIGHT —
"only static/white noise", "no discernible speech".

**The fix (done this session, verified).** Re-downloaded both
parquets directly (te 331.7 MB, 472 rows; gu 671.8 MB, 1,000 rows;
files at `v4-trials/fleurs-{te,gu}-test.parquet` — NOT committed),
decoded the float WAVs properly (ffmpeg float→s16le), and verified
all 10 clips as real speech before saving:

| Clip | True dur | RMS | ZCR | Env CV | Ref match |
|---|---|---|---|---|---|
| te-01 | 8.28 s | 514 | 0.124 | 0.359 | ✓ |
| te-02 | 11.64 s | 2,004 | 0.066 | 0.283 | ✓ |
| te-03 | 14.94 s | 226 | 0.192 | 0.332 | ✓ |
| te-04 | 7.56 s | 3,375 | 0.085 | 0.505 | ✓ |
| te-05 | 7.02 s | 2,306 | 0.072 | 0.452 | ✓ |
| gu-01 | 11.16 s | 457 | 0.127 | 0.312 | ✓ |
| gu-02 | 6.90 s | 1,270 | 0.096 | 0.170 | ✓ |
| gu-03 | 6.78 s | 1,340 | 0.142 | 0.198 | ✓ |
| gu-04 | 13.44 s | 1,053 | 0.104 | 0.250 | ✓ |
| gu-05 | 7.98 s | 1,038 | 0.190 | 0.430 | ✓ |

Manifest `duration_s` corrected (were 2×) in
`v4-trials/audio/manifest.json` and `public/v4-audio/manifest.json`.
Fixed `-16k.wav` / `.webm` / `.mp4` derivatives regenerated and
spot-verified as speech (e.g. te-01 webm ZCR 0.109, mp4 ZCR 0.124).
**Deployed:** commit `b563846` on `justalk-v4-trial` (pushed, no
force-push) — 30 fixed audio files + corrected manifest in
`public/v4-audio/`. One scoring nuance found in the fresh data:
gu-01's reference contains zero-width spaces (`\u200b`) — WER
normalisation must strip them or gu-01 scores artificially high.

**What this changes:** §3.2, §13.2 and §14.2's te/gu conclusions
are RETRACTED as model measurements. The correct statement is:
**te/gu STT is UNTESTED on every leg** (Groq, OpenRouter, Live,
Live-pinned). The Chariot same-test-set numbers (Gemini te 27.79%
/ gu 35.19%, Deepgram te 37.29% / gu 31.78%) are the only te/gu
evidence in play, and they are someone else's benchmark, not ours.
A valid te/gu re-test is now one bench run away — the fixed audio
is deployed; the parent's next browser bench (184 calls) IS the
re-test. Also owed: fix `download_fleurs2.py` (decode float WAVs
properly — e.g. via ffmpeg or a manual RIFF parse — and VERIFY
speech stats before saving; never silently fall back to raw-int16
reinterpretation).

### 15.3 Translation arms — hand-scored meaning (0–2, same rubric as §4)

All 78 outputs hand-scored against the manifest references
(failures = 0). The bench publishes no meaning score.

| Arm | Overall | hi→en (13) | en→hi (13) | Median | Failures |
|---|---|---|---|---|---|
| **A gemini-3.5-flash** | **1.50** | 1.77 | 1.23 | 20,379 ms | 4 (1 timeout-60s, 3× 429) |
| **B gpt-oss-120b (Groq)** | **1.77** | 1.92 | 1.62 | **600 ms** | 1 (502 codeswitch) |
| **D OpenRouter credit** | **1.85** | 1.92 | 1.77 | 2,513 ms | 0 |

- **Arm A — DISQUALIFIED as primary.** Meaning is fine on
  successes (1.77) but the leg is unusable live: 20 s median
  latency (p95 37.7 s), one 60 s timeout, and **3× 429
  RESOURCE_EXHAUSTED in 26 calls** — the key's direct-Flash quota
  is too small for call load. This empirically answers the RPD
  question the engine decision left open: direct Flash cannot be
  the primary. New failure mode: on the Romanized-Hinglish
  codeswitch turn (en→hi) A returned the translation **in English**
  ("There is a meeting tomorrow, please send the slides.") instead
  of Hindi — wrong-target-language output, scored 0. Other
  en→hi drags: register shifts (blunt "करो" → polite "कर दीजिए").
- **Arm B — RECOMMENDED PRIMARY.** Fastest by ~30× (600 ms median,
  p95 865 ms), meaning 1.77 overall / 1.84 on successes, hi→en
  1.92. Weak side is en→hi idiom-as-idiom ("raining cats and
  dogs" → "बहुत तेज़ बारिश", 1) and register shifts (1s on
  fragment + negation). One failure: the codeswitch turn 502'd
  (`groq_unavailable`, 1,416 ms) — transient-looking, single data
  point; re-probe owed. Free-tier Groq, no credit burn.
- **Arm D — RECOMMENDED FALLBACK/RESERVE.** Best meaning (1.85),
  26/26 reliable, hi→en 1.92, en→hi 1.77 (up from 1.62 in §13.5 —
  the **codeswitch gap is CLOSED**: D now returns correct Hindi
  "कल मीटिंग है, कृपया स्लाइड्स भेज दीजिए।", the §13.6 502 fixed
  by the parser fix). But 4× slower than B (2,513 ms) and burns
  OpenRouter credit. One defect to note: the fragment turn's output
  contains literal replacement characters ("पता है न���?") —
  mojibake in the model output, scored 1.
- **Net:** B primary → D fallback is the translation shape.
  A drops to third (emergency fallback only, and only if its
  quota/latency improve — neither is in our control).

### 15.4 STT hi/en — confirmed (recomputed from the JSON)

Raw means (bar <20%): openrouter hi **0.212** (18 scored, ex-8k;
0.200 incl. the 8k row), live hi **0.277** (9 scored, ex-8k;
0.249 incl. 8k). English clean on both (openrouter 0.050, live
0.063). Same artefact drivers as §13.3, unchanged:

- **OpenRouter hi** (sum 3.809): 2× 1-word "हैलो?" → "Hello"
  (2.000); numbers-digit row webm 0.714 + mp4 0.429; fragment
  spelling 0.333; codeswitch 0.222/0.111. **Ex-1-word: 0.106 —
  PASSES.**
- **Live hi** (sum 2.491): 1-word "हेलो" vs "हैलो?" spelling
  1.000; numbers 0.571; codeswitch 0.444 (digits "3:00 बजे");
  fragment 0.333; hesitation 0.143. **Ex-1-word: 0.166 — PASSES
  (just under bar). Ex-digits too: 0.068.**
- No dropped words on either leg. The raw-mean "fail" is the two
  artefacts (1-word item + digit normalisation), as in §13.3.
  Production WER must normalise digits↔words and spelling
  variants before scoring (gate 5 in §13.8, still owed).

### 15.5 Revised pass/fail vs the pass bar (supersedes §13.7)

| Bar | Verdict after 184-call bench + audio fix |
|---|---|
| Hindi WER <20% | **FAIL raw, PASS ex-artefacts** — openrouter 0.212 → 0.106; live 0.277 → 0.166. No dropped words. |
| Telugu/Gujarati WER <35% | **UNTESTED — all prior results VOID (§15.2).** Fixed audio deployed; re-test is the next bench run. |
| Median final latency <1.5 s | Live TTFT 0.88 s hi / 0.75 s en: PASS. OpenRouter roundtrip 2.3 s hi: FAIL as roundtrip (file leg). Arm B translate 0.60 s: PASS. |
| p95 <3 s | Live audioEndToFinal p95 0.37 s hi: PASS. Arm B p95 0.87 s: PASS. Arm D p95 4.06 s: FAIL. Arm A p95 37.7 s: FAIL. |
| Failover <5 s, <1 utterance lost | **NOT TESTED** (needs Deepgram/live + a live call). |
| Zero silent stalls | Live honest silence on pure silence: PASS as a leg property. |
| 30-min call, <5% words lost | **NOT TESTED** (Phase 3). |
| Meaning ≥1.7/2 | B 1.77: PASS. D 1.85: PASS. A 1.50: FAIL (dragged by 4 failures). Chain 1.77: PASS. |
| Wait-state correct 100% | **NOT TESTED** (no live call). |
| No spend beyond $9.80 credit | Tokens in §15.1; dollar cost unverified — balance read still owed. |

### 15.6 What is still owed (updates §13.8)

1. **te/gu re-test on the fixed audio** — the parent's next browser
   bench (184 calls) IS this test. It scores Groq (not in the
   bench — add if wanted), OpenRouter, Live auto + Live-pinned,
   and Deepgram if the key lands. The bench must also strip
   `\u200b` in WER normalisation (gu-01 reference).
2. **Deepgram Nova-3 key** (parent) — still the only te/gu leg
   independent of Google; bench te/gu first when it lands.
3. **Arm B codeswitch re-probe** — single 502, transient or
   systematic unknown; one re-run of that turn settles it.
4. **Arm A** — no further work unless its quota/latency change;
   third fallback at most.
5. **Production WER normalisation** (digits↔words, spelling
   variants, `\u200b`) — otherwise 1-word items dominate the mean.
6. **Fix `download_fleurs2.py`** — decode float WAVs properly and
   verify speech stats before saving; delete the silent int16
   fallback. (The corrupt-file bug is fixed in the DATA; the
   SCRIPT still contains the bug.)
7. Unchanged: te/gu conversational audio (FLEURS is read speech);
   Phase 3 live 2-phone calls; Phase 4 chaos; parent Phase-0 reads
   (AI Studio RPD now for `gemini-3.5-transcribe-live` +
   `gemini-3.5-flash` — A’s 3× 429 already says direct-Flash quota
   is small; Groq Dec-14 limits; OpenRouter balance).
8. **OpenRouter balance read still owed** (browser sign-in card
   pending since ~02:41 EST; the 184-call run spent a further
   ~29,829 STT + 10,203 Arm D tokens — dollar cost unverified).

### 15.7 Usage counts (this run)

| Leg / route | Calls | Success | Notes |
|---|---|---|---|
| OpenRouter STT (preview) | 66 | 66 × 200 | 58 scored + 8 silence/8k. Tokens: prompt 18,953, completion 10,876. |
| Gemini Transcribe Live (preview) | 35 | 35 × 200 | 19 hi/en with finals; 10 te/gu VOID; 6 silence/8k. |
| Live-pinned te/gu (preview) | 4 | 4 × 200 | All VOID (§15.2). |
| Arm A translate (preview) | 26 | 22 × 200 | 1 timeout, 3× 429. No token counts reported. |
| Arm B translate (preview) | 26 | 25 × 200 | 1 × 502. Tokens: prompt 4,702, completion 2,573. |
| Arm D translate (preview) | 26 | 26 × 200 | Tokens: prompt 2,994, completion 7,209. |
| Deepgram | 0 | — | No key. |
| **Total** | **183 + 1 config skip = 184** | | **OpenRouter tokens this run: prompt 21,947, completion 18,085.** |

## 16. Dec 8 — te/gu re-test on FIXED audio (184/184) + FINAL build verdict

**Bench run:** in-browser bench page `public/v4-bench.html` on Preview
(commit `b563846`, fixed te/gu audio + corrected manifest durations),
**DONE — 184/184 calls in 750 s** (Dec 8, 2026, 04:34–04:50 EST).
Full per-call JSON:
`~/workspace/bhashacall/v4-trials/bench-results-2026-12-08-tetegu-retest.json`
(271,107 bytes; also the browser-downloaded original). Scored from
the JSON, not the browser summary — the summary's headline numbers
were verified against the JSON and match (one reporting quirk noted
in §16.4). This is the FIRST real te/gu test on any leg: every
te/gu row returned a real Telugu/Gujarati transcript in the correct
script, HTTP 200, no empty rows, no English.

### 16.1 Headline results (verified against the JSON)

| Leg / lang | n | Mean WER | Mean CER | Median | p95 | TTFT med | Notes |
|---|---|---|---|---|---|---|---|
| OpenRouter / hi | 18* | **0.235** | — | 2,207 ms | 7,368 ms | — | roundtrip; *ex-8k row (0.223 incl.); §16.3 |
| OpenRouter / en | 20 | **0.075** | — | 2,054 ms | 4,682 ms | — | roundtrip |
| OpenRouter / te | 10 | **0.287** | 0.083 | 4,189 ms | 8,241 ms | — | roundtrip; §16.2 |
| OpenRouter / gu | 10 | **0.127** | 0.023 | 3,096 ms | 3,686 ms | — | roundtrip; §16.2 |
| Live / hi | 9* | **0.277** | — | 304 ms† | 493 ms† | 735 ms | †audioEndToFinal; §16.3 |
| Live / en | 10 | **0.063** | — | 310 ms† | 344 ms† | 737 ms | †audioEndToFinal |
| Live / te | 5 | **0.445** | 0.152 | 152 ms† | 350 ms† | 1,517 ms | †audioEndToFinal; §16.2 |
| Live / gu | 5 | **0.184** | 0.048 | 341 ms† | 14,633 ms†‡ | 1,581 ms | ‡see §16.4 |
| Live-pinned / te | 2 | **0.433** | 0.062 | 14,761 ms | — | 1,679 ms | pinning: no accuracy gain |
| Live-pinned / gu | 2 | **0.236** | 0.056 | 436 ms | — | 1,109 ms | pinning: no accuracy gain |
| Deepgram / all | 0 | — | — | — | — | — | skipped, no key |

- **Translation: Arm A 5/26, Arm B 26/26, Arm D 26/26** (§16.5).
  Arm A median 3,920 ms (on 5 successes), p95 43,007 ms; Arm B
  median 601 ms, p95 777 ms; Arm D median 2,379 ms, p95 3,768 ms.
- **8 kHz:** all four 8 kHz rows WER 0.000 on both legs — robust.
- **Silence:** live returns `""` on pure 2 s silence (both clips) —
  honest. OpenRouter hallucinates on pure silence (Telugu/Hindi
  text, e.g. "तो फिर आप क्या कर रहे हैं", "అయితే ఈరోజు మనం").
  Silence-prefixed "Hello" returned correctly by both legs.
- **Failures: exactly 21, all Arm A HTTP 429** (RESOURCE_EXHAUSTED,
  §16.5). Zero STT failures (all 106 STT rows HTTP 200).
- **Spend (this run):** OpenRouter STT prompt 14,156 + completion
  17,423 (66 calls); Arm D prompt 2,992 + completion 7,312 (26).
  **Cumulative across the three browser bench runs: 121,314
  OpenRouter tokens** (prompt 60,924 + completion 60,390) — dollar
  cost unverified; balance read still owed (§16.7).

### 16.2 Telugu/Gujarati verdicts per leg vs the <35% bar

| Leg / lang | Raw mean | Ex-te-02 | Verdict |
|---|---|---|---|
| OpenRouter / te | **0.287** | 0.193 | **PASS** (raw and ex-artefact) |
| OpenRouter / gu | **0.127** | 0.127 | **PASS** |
| Live / te | **0.445** | 0.390 | **FAIL** (raw and ex-artefact) |
| Live / gu | **0.184** | 0.184 | **PASS** |
| Live-pinned / te | 0.433 | 0.200 (te-01 only) | **FAIL** — pinning does not rescue te |
| Live-pinned / gu | 0.236 | 0.236 | **PASS** |

Per-row (from the JSON; references from `audio/manifest.json`):

- **te-01** (0.100 / 0.100 openrouter; 0.200 live; 0.200 pinned):
  near-perfect on all legs.
- **te-02 — 0.667 on ALL THREE legs, and it is mostly a REFERENCE
  artefact, not a model error.** The FLEURS reference uses U+0C66
  DIGIT ZERO "౦" where anusvara "ం" belongs — 7 occurrences in
  this one reference (`ప్రప౦చవ్యాప్త౦గా`,
  `ప్రఖ్యాతిగా౦చబడిన`, `స్థల౦`, `స౦దర్శి౦చ౦డి`) — plus
  sandhi-joined words the models split (`ఉత్తరదిక్కున` vs
  `ఉత్తర దిక్కున`, `ప్రఖ్యాతిగా౦చబడిన` vs `ప్రఖ్యాతి
  గాంచబడిన`) and a reference word the audio does not support:
  reference `అప్రిసియోన్స్` vs all three legs' `అపారిషన్`
  (apparition — the audio is about the Marian apparition site of
  Our Lady of Fatima; all three legs independently heard the same
  word). All three legs produced essentially identical
  transcripts, which is strong evidence the audio was heard
  correctly and the reference is the odd one. With
  ౦→ం normalisation + de-joining, te-02's errors fall to ~2–3
  words. **The scorer must normalise Telugu ౦→ం (§16.7).**
- **te-03 — the genuine Live-te failure (0.750).** OpenRouter
  scored 0.333 / 0.500 on the same clip; Live returned
  "గత అక్టోబర్ నుండి ఇల్లు ఎత్తిన పరిపాలన వ్యతిరేక నేరా
  ఛానల్‌కు స్పందనగా మార్టెల్లిಪರಿಶೀಲಿಸದೆ ಈ ಕಮಿಷನ್" — it
  garbled the middle ("వెల్లువెత్తిన" → "ఇల్లు ఎత్తిన",
  "నిరసనలకు" → "నేరా ఛానల్‌కు") and **switched scripts
  mid-sentence**, ending in Kannada
  ("ಪರಿಶೀಲಿಸದೆ ಈ ಕಮಿಷನ್" for reference "ఏర్పరచినదే ఈ
  కమీషన్"). A real Live-specific defect: script-switching on
  Telugu. OpenRouter did not switch scripts on any te/gu row.
- **te-04** (0.154 / 0.154 openrouter; 0.308 live): Live wrote
  "నగదు" (cash) for "నదుల" (rivers) and "20%" for "ఇరవై శాతం"
  — digit rendering again.
- **te-05** (0.100 / 0.100 openrouter; 0.300 live): clean on
  openrouter; Live dropped one word ("విస్తృతంగ" vs
  "విస్తృతంగా" spelling + one dropped word).
- **gu rows:** all five pass on both legs. Best: gu-05 WER 0.000
  on all three legs. Worst: gu-02 (0.227 / 0.318 openrouter;
  0.318 live) — reference "પરણેલા" vs transcript "પરણિત/પરણીત"
  spelling + "કહેવું" dropped. gu-01's reference contains
  `\u200b` zero-width spaces (noted §15.2) — normalisation must
  strip them; its 0.077/0.154 scores are already low despite
  that. Live gu-04 wrote "ફિલાડેલ્ફિયા" (Philadelphia) for
  "ફિલેટેલિસ્ટ" (philatelist) — a real word error, WER still
  only 0.160.

**Live-te's 0.445 is driven by two clips, not broad failure:**
ex-te-02 it is 0.390 (still above the 0.35 bar), ex-te-02 AND
te-03 it is 0.269 (passes). But with n=5 clips, one clip swings
the mean by ~0.09 — the te sample is thin and the honest verdict
is **Live-te FAILS the <35% bar on this set**, on one genuine
garble (te-03, Kannada script-switch) plus one reference
artefact (te-02). OpenRouter-te PASSES on the same set (0.287
raw, 0.193 ex-te-02). **Pinning does not help Live-te:**
pinned te-02 is still 0.667 and pinned te-01 is 0.200, identical
to unpinned — the pinned mean (0.433) is the same failure as
auto (0.445). (One curiosity: pinned te-01's TTFT was 736 ms
vs 1,512 ms unpinned — n=1, do not overclaim.)

**Live te/gu TTFT is ~2× hi/en** (te 1,517 ms, gu 1,581 ms vs
hi 735 ms, en 737 ms) — still near the 1.5 s bar, but te/gu
first partials arrive measurably later.

### 16.3 Hindi/English ex-artefact recompute (this run, from the JSON)

Raw means (bar <20%): openrouter hi 0.235 (18 scored, ex-8k;
0.223 incl. the 8k row), live hi 0.277 (9 scored, ex-8k; 0.249
incl. 8k). English clean (openrouter 0.075, live 0.063).

- **OpenRouter hi:** sum 4.235 over 18. Drivers unchanged from
  §13.3/§15.4: 2× 1-word "हैलो?" → "Hello" (2.000); numbers-digit
  rows webm 0.857 + mp4 0.714 (this run's mp4 digit rendering was
  worse than last run's 0.429 — digit rendering varies run to
  run, i.e. nondeterministic); fragment spelling 0.333;
  codeswitch 0.111/0.222. **Ex-1-word: 0.140 — PASSES.
  Ex-digits too: 0.047.**
- **Live hi:** sum 2.491 over 9. Drivers: 1-word "हेलो" vs
  "हैलो?" spelling 1.000; numbers 0.571; codeswitch 0.444
  (digits "3:00 बजे"); fragment 0.333; hesitation 0.143.
  **Ex-1-word: 0.166 — PASSES (just under bar). Ex-digits too:
  0.115.** (Live hi rows are identical to the §15.4 run —
  deterministic on the same clips; openrouter hi is not.)
- No dropped words on either leg. The raw-mean "fail" is the same
  two artefacts (1-word item + digit normalisation) as §13.3/
  §15.4. Production WER must normalise digits↔words and spelling
  variants before scoring (gate in §16.7).

### 16.4 Method note — one bench reporting quirk

The summary's live/gu **p95 audioEndToFinal of 14,633 ms is a
reporting artefact, not a leg problem**: the gu-05 row's
`audioEndToFinal` is `null` in the JSON body (its transcript is
perfect, WER 0.000, TTFT 2,084 ms) and the summary's p95 falls
back to that row's wall-clock `ms` (14,633). The real
audioEndToFinal values on live te/gu are 20–436 ms. The bench
should record p95 over non-null values only.

### 16.5 Translation arms — hand-scored meaning (0–2, same rubric as §4)

All 78 outputs hand-scored against the manifest references
(failures = 0). The bench publishes no meaning score. Scores
vary ±~0.1 run to run on identical inputs (model
nondeterminism) — the ranking, not the second decimal, is the
finding.

| Arm | Overall | hi→en (13) | en→hi (13) | Median | Failures |
|---|---|---|---|---|---|
| **A gemini-3.5-flash** | **0.31** | 0.62 (5 succ.) | 0.31 (5 succ.) | 3,920 ms* | **21 (all 429)** |
| **B gpt-oss-120b (Groq)** | **1.85** | 1.92 | 1.77 | **601 ms** | 0 |
| **D OpenRouter credit** | **1.92** | 1.92 | 1.92 | 2,379 ms | 0 |

\*Arm A median is over its 5 successes only; p95 43,007 ms.

- **Arm A — DISQUALIFIED OUTRIGHT.** 21/26 HTTP 429
  `RESOURCE_EXHAUSTED` (all with empty output, ~200 ms each —
  the quota is exhausted before the call starts, not
  mid-call). Worse than last run (3× 429 → 21× 429): the key's
  direct-Flash quota is now effectively zero for this load —
  likely consumed by the earlier runs' calls plus the bench's
  own traffic. Its 5 successes include a 43,007 ms latency
  (Q9) and a 10,359 ms one (07b-blunt) — even when it answers,
  it is too slow for a live turn. Meaning on successes 1.60
  (Q9 1, interrupt 1, the rest 2). **No further work on A
  unless its quota/latency change; it is not a fallback, it is
  a dead leg. The RPD question for direct Flash is answered
  empirically: the quota cannot carry call load.**
- **Arm B — CONFIRMED PRIMARY.** 26/26, median 601 ms, p95
  777 ms, meaning **1.85/2** (up from 1.77 in §15.3 — the
  codeswitch 502 is now a 2: "कल मीटिंग है, कृपया स्लाइड्स भेज
  दें।", 1,412 ms). hi→en 1.92 (twelve 2s; one 1: Q9 drops the
  "actually" doubt emphasis). en→hi 1.77 (ten 2s; three 1s:
  idiom "raining cats and dogs" → "बहुत तेज़ बारिश" — meaning
  right, idiom-as-idiom lost; fragment तुम→आप register shift;
  negation "इसे अभी मत भेजो" — "इसे" added, scored 1 for the
  shift). Free-tier Groq, no credit burn.
- **Arm D — CONFIRMED FALLBACK.** 26/26, median 2,379 ms, p95
  3,768 ms, meaning **1.92/2 — best of any arm** (up from 1.85
  in §15.3: idiom now renders "मूसलाधार बारिश हो रही है।"
  (2) and the fragment is a clean "और फिर, पता है?" (2) this
  run; the only 1 is the interrupt register shift
  रुको→रुकिए). hi→en 1.92 (twelve 2s; one 1: Q9 merges "What
  do you think" + drops "actually"). en→hi 1.92. Codeswitch
  correct Hindi both directions. Burns OpenRouter credit and is
  4× slower than B, so it stays behind B. No mojibake this run
  (the §15.3 fragment replacement characters did not recur).
- **Codeswitch gap CLOSED on both live arms.** The §4 /
  §13.6 Romanized-Hinglish gap ("Kal meeting hai, please
  slides bhej do." → empty/502) now returns correct Hindi on B
  ("कल मीटिंग है, कृपया स्लाइड्स भेज दें।") and D ("कल मीटिंग
  है, कृपया स्लाइड्स भेज दीजिए।"). A 429'd on it, as on
  everything else.
- **Arm B codeswitch 502 from §15.3: CLOSED.** Single data
  point then; clean 200 this run. No re-probe owed.

### 16.6 Revised pass/fail vs the pass bar (supersedes §15.5)

| Bar | Verdict after te/gu re-test |
|---|---|
| Hindi WER <20% | **FAIL raw, PASS ex-artefacts** — openrouter 0.235 → 0.140 ex-1-word; live 0.277 → 0.166 ex-1-word. No dropped words. |
| Telugu/Gujarati WER <35% | **MIXED — first real measurement.** OpenRouter te 0.287 PASS, gu 0.127 PASS. Live gu 0.184 PASS, **Live te 0.445 FAIL** (one genuine garble + one reference artefact; n=5). Pinning does not rescue Live-te. |
| Median final latency <1.5 s | Live TTFT 0.74–0.88 s hi/en, 1.52–1.58 s te/gu: PASS hi/en, marginal te/gu. OpenRouter roundtrip 2.1–4.2 s: FAIL as roundtrip (file leg). Arm B translate 0.60 s: PASS. |
| p95 <3 s | Live audioEndToFinal p95 0.34–0.49 s hi/en: PASS (gu p95 is the §16.4 reporting artefact). Arm B p95 0.78 s: PASS. Arm D p95 3.77 s: FAIL. Arm A: dead. |
| Failover <5 s, <1 utterance lost | **NOT TESTED** (needs a live call — Phase 3/4). |
| Zero silent stalls | Live honest silence on pure silence: PASS as a leg property. OpenRouter hallucinates on silence — silence gate required in front of it. |
| 30-min call, <5% words lost | **NOT TESTED** (Phase 3). |
| Meaning ≥1.7/2 | B 1.85: PASS. D 1.92: PASS. A 0.31: FAIL (quota, not meaning). Chain 1.77: PASS. |
| Wait-state correct 100% | **NOT TESTED** (no live call). |
| No spend beyond $9.80 credit | **121,314 OpenRouter tokens across the three bench runs**; dollar cost unverified — balance read still owed and now more urgent. |

### 16.7 BUILD VERDICT — SHIP-level for BUILD (not for release)

**The V4 engine is now SHIP-level for build.** The trials have
answered every question that can be answered on recorded audio,
and the remaining unknowns (hold, failover, phone) can only be
measured on a built V4 — waiting longer buys nothing. The build
scope is fixed by the evidence below; the release still needs
Phases 3–4 live-call proof and the user's phone test, and nothing
in this verdict claims otherwise.

**The engine to build:**

- **STT primary: Gemini 3.5 Transcribe Live** — streaming,
  TTFT 0.74 s hi / 0.74 s en / 1.52 s te / 1.58 s gu,
  audio-end→final ~0.1–0.4 s, honest on silence. Passes hi
  (0.166 ex-artefact), en (0.063), gu (0.184). **Fails te
  (0.445)** — see routing below.
- **STT per-language routing for te:** Telugu turns route to
  **OpenRouter (gemini-3.5-flash) as the te primary** — it is
  the only leg under the te bar (0.287 raw, 0.193 ex-te-02),
  and it never switched scripts. Cost: 4.2 s median roundtrip
  for te turns (file leg, not streaming). Live still streams
  te first-pass (partials visible fast) and OpenRouter confirms
  / corrects the te turn with a short delay; where they
  disagree on te, OpenRouter wins. For gu the gap is small
  (Live 0.184 vs OpenRouter 0.127) — Live stays primary with
  OpenRouter confirmation. **Do not make Live the sole te leg.**
- **STT failover / confirmatory: OpenRouter** (proven hi/en/gu/
  te, F5 closed) behind a silence gate (it hallucinates on pure
  silence; Live does not). Groq Whisper stays as the delayed
  confirmatory leg for hi/en only — it cannot do te/gu at all
  (§3.2) and must never be the te/gu fallback.
- **Translation primary: Arm B (Groq gpt-oss-120b)** — 26/26,
  600 ms median, meaning 1.85/2, free tier, no credit burn.
- **Translation fallback: Arm D (OpenRouter credit)** — 26/26,
  2,379 ms median, meaning 1.92/2 (best), codeswitch closed.
  Balance must be verified before further spend.
- **Arm A (gemini-3.5-flash direct): DEAD — do not build on
  it.** 21/26 429s this run, successes up to 43 s. Remove from
  the fallback chain; re-add only if its quota/latency change,
  neither of which is in our control.
- **Transport: hybrid P2P as decided** (engine doc) — unchanged
  by this bench; its gates are Phase-0 items below.

**What is still owed (exact gates, owners):**

1. **Deepgram Nova-3 key** (owner: user/parent decision — NOT a
   build blocker). It is the only non-Google streaming te/gu
   leg; if the key lands it becomes the te hot failover
   (replacing OpenRouter's slow file leg for te) and the first
   te/gu probe on it. Without it, the build proceeds with
   OpenRouter as the te failover. It remains a pre-RELEASE
   gate, not a pre-build gate.
2. **OpenRouter balance read** (owner: parent/browser — sign-in
   card pending since ~02:41 EST; 121,314 tokens spent across
   the three bench runs). Verify before any further spend.
   Pre-build gate.
3. **WER normalisation in the scorer** (owner: trial branch,
   small): digits↔words, spelling variants (हाँ/हां,
   हैलो/हेलो), `\u200b` strip, Telugu U+0C66 "౦"→"ం"
   normalisation. Also fix the §16.4 p95 null-handling quirk.
   Pre-build (cheap; stops future benches re-litigating
   artefacts).
4. **Fix `download_fleurs2.py`** (owner: trial branch): decode
   float WAVs properly and verify speech stats before saving;
   delete the silent int16 fallback. (Data fixed in `b563846`;
   the script still contains the bug.)
5. **AI Studio RPD for `gemini-3.5-transcribe-live`** (owner:
   parent): call-load quota unknown. (Direct-Flash RPD is now
   moot for translation — A is dead — but Live RPD decides
   whether the primary can carry call load.)
6. **Groq Dec-14 limits check** (owner: parent).
7. **Transport Phase-0 gates** (owner: parent): Cloudflare TURN
   key/card question, Oracle A1 VM, Metered quota.
8. **Phase 3 live 2-phone calls + Phase 4 chaos** (owner:
   parent + user's phones) — post-build, pre-release: failover
   <5 s, zero silent stalls, 30-min hold <5% words lost,
   wait-state correctness, real-phone proof. Nothing here
   substitutes for them.
9. Unchanged: te/gu conversational audio (FLEURS is read
   speech; n=5 clips per Live language is thin — one clip
   swings the mean ~0.09); TTS option decision (engine doc).

### 16.8 Usage counts (this run)

| Leg / route | Calls | Success | Notes |
|---|---|---|---|
| OpenRouter STT (preview) | 66 | 66 × 200 | 58 scored + 8 silence/8k. Tokens: prompt 14,156, completion 17,423. |
| Gemini Transcribe Live (preview) | 35 | 35 × 200 | 19 hi/en with finals; 10 te/gu real transcripts; 6 silence/8k. |
| Live-pinned te/gu (preview) | 4 | 4 × 200 | No accuracy gain vs unpinned. |
| Arm A translate (preview) | 26 | 5 × 200 | 21 × 429 RESOURCE_EXHAUSTED. No token counts reported. |
| Arm B translate (preview) | 26 | 26 × 200 | Tokens: prompt 4,889, completion 3,066. |
| Arm D translate (preview) | 26 | 26 × 200 | Tokens: prompt 2,992, completion 7,312. |
| Deepgram | 0 | — | No key. |
| **Total** | **183 + 1 config skip = 184** | | **OpenRouter tokens this run: prompt 17,148, completion 24,735 (41,883). Cumulative 3 runs: 121,314.** |
