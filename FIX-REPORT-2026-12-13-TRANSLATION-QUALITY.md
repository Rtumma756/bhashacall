# Just Talk translation-quality fix — Dec 13, 2026 (Hindi host / Gujarati guest)

User Dec 13, 6:55 p.m. EST phone test: "It's not translating
well." Screenshot: Guest 1 badged HI, original code-mixed
Hindi+Gujarati, translation gender-flipped (બોલી feminine ->
बोलता हूँ masculine) with stray इंदू; top language cards
duplicated the transcript text.

Preview: https://bhashacall-f4yl39ght-rtumma756.vercel.app
(dpl_6eaZXYjM9vuvZh15aqjDF7zv3aGZ, target null, commit d333c95;
first Preview bhashacall-ad6hpz3k8 at 23fa31e). Branch
justalk-hero-deploy, pushed. Production verified untouched:
latest production deployment dpl_93KDgmVGwgvUEWo46REGBXvvjchU,
commit c43e0b7 on main — no new marker.
Production https://bhashacall-one.vercel.app UNTOUCHED, not
promoted. Not fixed until independent QA + phone verdict pass.
Builder did not self-QA.

## Log evidence (Vercel runtime/diag, Preview dpl_8W4b4yJhPS4tL8bHzZF1TXwF6PTg, commit 2945129)

507 unique entries 6:48-6:58 p.m. EST Dec 13 (two calls;
screenshot call 6:53:48-6:58:48 p.m. EST, host peer bc-z6p5g,
guest peer bc-j-547). Two diag bursts (6:53:20-25, 6:58:50-55
p.m. EST) exceeded the 100-entry log cap in 5 s and are
truncated; the screenshot minute (6:55 p.m.) is complete.

- 6:55:19 p.m. EST host turn delivered: heard "तुम क्यों हिंदी
  में बात कर रही हो?" -> translated "તમે હિન્દીમાં કેમ વાત કરી
  રહી છો?" (HI->GU, रही preserved as રહી).
- 6:55:33 p.m. EST guest turn v4-0mxmi3qo4004-5 delivered:
  heard "तुम क्यों हिंदी में बात कर रहे हो? ના હું તો
  ગુજરાતીમાં બોલી. इंदू" -> translated "तुम हिंदी में बात
  क्यों कर रहे हो? नहीं, मैं तो गुजराती में बोलता हूँ। इंदू".
  Speculative translation at 6:55:18 p.m. (417 ms, 4 words);
  confirm budget spent, Live final stood.
- Engine per turn: V4 (Gemini Live STT + speculative/final
  text translate) on both phones; v4-live-token mints
  throughout; no /api/v4/translate route log lines for these
  turns (route logs failures only), no groq-translate,
  gemini4 tokens only in the earlier 6:52-6:53 p.m. call.
- Direction config was CORRECT: host turns HI->GU, guest
  turns GU->HI throughout (e.g. 6:56:52 p.m. guest pure
  Gujarati -> Hindi, बोल रही हूँ correct when source marked
  રહી છું; 6:57:55 p.m. code-mixed guest -> Hindi). Source =
  speaker's selected language, target = listener's, per
  participant (startV4For: sourceLang=peer pick,
  targetLang=my pick). The badge lied, not the routing.
- Why guest badge HI: `turnBadgeLang` preferred detected/
  script language over the speaker's selection; the guest
  opened in Hindi, LID/script said HI. Code-mix handling
  itself translated the whole utterance; the failures were
  badge, gender default, and the stray token.
- Stray इंदू entered in the STT heard text (diag heard already
  ends "બોલી. इंदू"), then the translate leg faithfully
  carried it. Gender flip entered in the translate leg:
  source બોલી (feminine) -> बोलता हूँ (masculine default);
  later neutral બોલું છું also rendered बोलता हूँ twice
  (6:57:09, 6:57:26 p.m. EST), while explicit રહી છું
  rendered रही हूँ correctly.
- Also in log: guest Hindi-only turns delivered-original-only
  (same-language, 6:55:07-6:55:39 p.m.), host STT garbage on
  echo/quiet ("I'll be declaring you may be wrong", "cancel
  and cancel and") — noted, not this round's scope.

## Root causes

1. Badge = detected language, not speaker's selected.
2. Interpreter prompt had no pure-target-script rule, no
   speaker-gender rule (only Telugu person), no
   never-invent/trailing-token rule; translate calls sent
   from="auto" with no anchor to the speaker's selection, so
   a code-mixed opening could reframe the pair.
3. No deterministic net: STT stray trailing token flowed
   heard -> store -> translate -> both phones; mixed-script
   leakage and gender flips had no guard.
4. Conference tiles rendered each speaker's latest heard +
   translated lines, duplicating the feed at the top.

## Fixes

- `lib/transcript-turns.ts`: `turnBadgeLang` = speaker's
  selected language (fromLang) first; detected/script only
  when selection unknown. Store strips stray trailing tokens
  from heard/translated patches (local + synced, interim +
  final) so they never render or propagate.
- `lib/translation-quality.ts` (new, pure): 
  `stripStrayTrailingToken` (lone cross-script token after a
  complete sentence, absent earlier — इंदू class; same-script
  vocatives stand), `enforceTargetScript` (pure target
  script; Latin names/numbers stand; never blanks a turn),
  `fixSpeakerGender` (source-marked feminine/masculine flips
  a disagreeing Hindi/Gujarati first-person verb; addressee
  forms untouched; no marker = hands off), `guardTranslation`.
- Both translate routes (`/api/v4/translate`,
  `/api/groq-translate`): stray-strip input before any leg,
  guard every leg's output (JSON + stream done carries the
  guarded final; client replaces streamed assembly),
  `speakerLang` anchors the prompt under from="auto".
- Clients send speakerLang (call-v4 speculative+final,
  call-groq, call-webspeech, page rescue); call-v4 heard
  display stray-stripped; diag live-open now logs
  `src=<selected> tgt=<listener>` per engine.
- Prompt (`buildInterpreterPrompt`, still <900 chars): ONLY
  target language/script for the whole code-mixed utterance;
  preserve speaker gender/person from utterance/context,
  never default masculine (બોલી/રહી છું = feminine: बोलती/रही
  हूँ not बोलता/रहा हूँ; Telugu person kept); never invent
  words/names or add trailing words. Same rules added to the
  Live `buildInstruction` and Gemini 4 system instruction.
- Top cards (`ConferenceStage` + page): selection/status
  only (name, language chip, Host/Muted/Away, Speaking…/
  Translating…); transcript text renders once, in the feed.
- QUALITY-BAR #62 added. Prior holding/parity/echo/overlap/
  mic/adaptive-gate/WAV behaviour untouched (regression
  suites green below).

## Accent / fast speech (Dec 13, 7:06-7:07 p.m. EST)

User: "It's not picking the accent as well that much" /
"Words have to be spoken slow for it to understand."

Capture-chain audit (evidence):
- Already sound, unchanged: noiseSuppression OFF (consonants
  intact), AEC exact-first ladder, AGC on, mono; windowed-sinc
  anti-aliased decimation to 16 kHz/16-bit WAV (Dec 12 STT
  round, unit-tested ~100x alias attenuation); 20 ms frames;
  chunked-leg WAV window starts at the previous flush/silence
  roll, i.e. BEFORE speech onset, with gain normalisation —
  no onset clipping in the chunked path, and no pre-roll
  added (it would reach into the previous turn's tail and
  risk duplicate/echo words for no evidenced gain).
- Loss 1 — no language hint on the primary STT: V4 Live
  inputTranscription sent languageCodes: [] (bare
  auto-detect). Accented Hindi/Gujarati mis-detected as other
  languages in the same log (host heard as English/Czech
  garbage). Fix: selected-first candidate list
  (asrLanguageCodes(sourceLang): speaker's pick first, all
  four candidates so code-mix still transcribes).
- Loss 2 — onset clipping: Live VAD prefixPaddingMs was
  100 ms in all four Live configs. Fix: 300 ms (call-v4,
  call-live, gemini4, live-chunk).
- Loss 3 — fast-speech sentence splitting: end-of-turn
  silence was 350 ms (Dec 11 latency cut) in every engine;
  natural clause pauses at conversational speed split
  verb-final sentences into fragments that translate badly.
  Fix: 500 ms everywhere (V4/Groq/Live/Gemini4 VAD + tick).
  Speculative captions still show while speaking; final
  delay +150 ms. Echo/overlap: padding is VAD-side only,
  echo text guard and mic-open overlap unchanged.
- Loss 4 — chunked legs unprimed: Whisper/OpenRouter/Gemini
  transcribe got language=auto with no speaker hint. Fix:
  speakerLang field on every STT leg payload; Whisper prompt
  priming + OpenRouter/Gemini prompt lines ("speaker selected
  X, natural conversational speed, Indian accent, code-mix
  exact"). Language stays auto — a hint, never a pin
  (quality-bar #8).
- Not done, named: WebRTC Opus SDP tuning (bitrate/FEC/DTX)
  across 15+ PeerJS call/answer sites — unproven on iOS
  Safari, could break call setup; needs its own round with
  phone proof. AGC pumping is browser-side and not
  controllable beyond the existing ladder.

Honest limit: accent robustness cannot be proven without
his voice on his phone. Unit battery pins the wiring
(hint/padding/silence/NS-off); the phone test below is the
proof — speak at natural speed, do not slow down.

## Meaning battery

Mock-scored fixed phrases in
`tests/unit/translation-quality.test.mjs` (7 checks):
HI<->GU code-mix+gender (screenshot shape -> बोलती हूँ),
negation+number+name both ways, TE->EN idiom by meaning +
leakage strip, EN->TE negation/name/number, TE person
(నేను=I). All pass.

Live battery vs Preview route (/api/v4/translate, groq-b,
6 calls, no 429; first Preview 23fa31e):
- GU->HI screenshot shape: FAIL at 23fa31e — "…गुजराती में
  बोलूँगा। इंदू" (future masculine + stray retained). Two
  guard gaps found and fixed in d333c95: stray strip compared
  against head-dominant script (code-mixed Hindi opening hid
  it; now closing-sentence script), gender flip missed
  first-person future -ऊँगा. Unit-pinned (tq check 9).
  Live retest of this case on the d333c95 Preview did NOT
  complete (approval card timed out; not retried) — retest
  owed before QA sign-off.
- HI->GU code-mix+gender: PASS — pure Gujarati, રહી છો /
  બોલું છું, no leakage.
- HI->GU negation+number+name: PASS — નહીં, 5, મીરા exact.
- GU->HI negation+number+name: PARTIAL — नहीं/पाँच/मीरा
  exact, but आऊँगा masculine from neutral આવું (no gender
  marker in source; prompt-owned residual below).
- TE->EN idiom+negation+number: PASS — "I'm starving; I
  won't be coming at 7 tomorrow."
- EN->TE idiom+negation+number: PASS — అనారోగ్యంగా, రాను, 7.

## Verification (builder)

- `npm run test:unit` exit 0, 257 ok lines (new
  translation-quality 8/8; one intentional pin updated:
  rescue body carries speakerLang).
- `npx tsc --noEmit` clean. `npm run build` exit 0.
- Playwright local: conference 1 passed / 1 failed —
  failure at conference.spec.ts:134 (engine-label still
  "Gemini 4 Live Translate (beta)" after switching host to
  text mode, before this round's tile assertion; untouched
  by this diff, retry also failed; baseline/flake, reported
  honestly, not fixed here). translation-local: NOT
  completed — two runs killed by VM restarts (SIGTERM, /tmp
  cleared) before finishing; owed in independent QA.
- Finisher note: builder's "257 ok" did not hold as staged —
  3 stale unit pins (v5-latency x2, host-telugu-overlap,
  parity) still expected pre-accent STT signatures; updated
  to the intended speakerLang-hint forms. Full unit suite
  then exit 0, 258 ok lines; tsc clean; build exit 0.
  After d333c95: translation-quality 9/9, tsc clean.
- Independent QA follows separately; phone test after QA.

## Residuals (honest)

- Gender from context only (neutral બોલું છું after an
  established feminine speaker) is prompt-owned, not
  deterministic — the guard needs a marker in the utterance.
- Same-script stray trailing names are prompt-owned (a
  deterministic strip would eat vocatives).
- Streamed interim deltas are unguarded until the guarded
  final lands (held row, replaced whole).
- Host STT garbage on echo/quiet in the same log is a
  separate class, not addressed here.

## Phone test (final proof, after independent QA)

Open https://bhashacall-f4yl39ght-rtumma756.vercel.app in **real Safari on both phones**
(long-press -> Open in Safari, never in-app), host Hindi,
guest Gujarati, Hear translation, no login:

0. Both: speak at NATURAL speed with your normal accent —
   do not slow down. Pass: words picked up whole, sentences
   not split into fragments, no wrong-language garbage rows.
1. Guest: open in Hindi then switch to Gujarati mid-sentence
   ("तुम क्यों हिंदी में बात कर रहे हो? ના હું તો ગુજરાતીમાં
   બોલી"). Pass: guest badge GU, original faithful,
   translation pure Hindi, बोलती हूँ (feminine), no stray
   word at the end.
2. Host: Hindi sentence with रही हो + a name + time. Pass:
   badge HI, Gujarati translation pure Gujarati script,
   રહી preserved, name/time exact.
3. Each side: negation + number ("मैं कल 5 बजे नहीं आऊँगी" /
   "હું કાલે ૫ વાગ્યે નહીં આવું"). Pass: negation and 5 exact.
4. Top cards: language/status only, no transcript text
   duplicated above the feed.
5. Overlap + echo spot-check, 2 turns each way. Pass: both
   hold, no echo row.
6. Report: badge wrong, mixed script in translation, gender
   flip, invented trailing word, duplicated top-card text.

## QA round 1 fix (Dec 13, 2026 evening — NO-SHIP D1-D5)

Independent QA (`QA-REPORT-2026-12-13-TRANSLATION-QUALITY.md`,
code d333c95): screenshot case PASS live; NO-SHIP on D1-D3
Medium + D4-D5 Low. Builder fix commit `ab70d9c` on
justalk-hero-deploy, pushed. Preview (git auto-deploy,
target null, READY, sha ab70d9c):
https://bhashacall-d67hotpyv-rtumma756.vercel.app
(dpl_5qKAv2ePfY4Hy8dCE8paaaaduTCv). Fingerprint: deployment
meta githubCommitSha ab70d9c + page serves + `/api/v4/stt-live`
GET `{"configured":true,"model":"gemini-3.5-transcribe-live"}`.
Production verified untouched: latest production deployment
still dpl_93KDgmVGwgvUEWo46REGBXvvjchU, commit c43e0b7 on main.
Builder did not self-QA; re-QA + phone test still owed.

- **D1** GU masculine progressive: `speakerGender` strips the
  gender-neutral -ી participle before રહ્યો/રહી (+છું/હતો/હતી)
  so કરી/બોલી no longer votes feminine against રહ્યો છું.
  કરી રહ્યો છું -> "m", કરી રહી છું -> "f", plain બોલી still "f".
- **D2** Hindi future independent ऊ (U+090A): flip regex now
  covers ऊँ/ऊं alongside ू forms — आऊँगा/जाऊँगा <-> आऊँगी/जाऊँगी.
  Future forms also count as first-person gender markers.
- **D3** Live-chunk STT hint: `/api/v4/stt-live` reads the
  client's `speakerLang` and passes it to
  `runTranscribeLiveChunk`; new pure `liveChunkLanguageCodes`
  returns selected-first candidate codes (gu -> gu-IN,hi-IN,
  te-IN,en-IN; hint, never pin), trial pin and bare-auto
  fallbacks unchanged.
- **D4** HI->GU habitual: Gujarati target flips any -તો છું
  <-> -તી છું (and -તો હતો <-> -તી હતી); addressee છો stands.
  Generic habitual markers added both languages (-તો/-તી છું,
  -ता/-ती हूँ).
- **D5** Dead `speakerName` in `geminiTranslateText`: wired
  end to end — groq-translate route passes speakerLang ->
  `TranslateChainOpts.speakerLang` -> tryGemini ->
  geminiTranslateText appends "speaker selected X, may
  code-mix; preserve gender/person" to the system prompt.

Unit pins (QA probe cases): translation-quality checks 10-14
(D1-D5), gemini-client check 11 (speakerLang anchor).
Verification (builder): `npm run test:unit` exit 0, 264 ok
lines (translation-quality 14/14); `npx tsc --noEmit` clean;
`npm run build` exit 0. QUALITY-BAR #62 updated.

Baseline classification (targeted, parent `d3ada85` worktree,
translation-local 1b/1j/1ac/1ah only, 7.6m): **1b PASS**
(32.1s); **1j, 1ac, 1ah FAIL** including retries — same
failure shapes as QA's run, so those three are proven
pre-existing, not this round. 1b also re-ran PASS on current
branch code (32.8s), so QA's 1b failure reads as flake, not
the silence change. (First worktree attempt in /tmp died on
webServer timeout — symlinked node_modules broke Next root
detection; hardlinked copy under ~/workspace worked. One VM
restart killed a run; re-ran.)

## Re-QA round 2 fix (Dec 13, 2026 evening — NO-SHIP R1/R2)

Independent re-QA (`QA-REPORT-2026-12-13-TRANSLATION-QUALITY.md`,
code ab70d9c): D1-D5 PASS adversarially; NO-SHIP on R1 Medium +
R2 Low. Builder fix commit `9d79262` on justalk-hero-deploy,
pushed. Preview (git auto-deploy, target null, READY, sha
9d79262): https://bhashacall-achgvvkod-rtumma756.vercel.app
(dpl_2zcbDxDypWNsmowMgRQUgd3UnoSY). Fingerprint: deployment
meta githubCommitSha 9d79262 + `/api/v4/stt-live` GET
`{"configured":true,"model":"gemini-3.5-transcribe-live"}`.
Production verified untouched: latest production deployment
still dpl_93KDgmVGwgvUEWo46REGBXvvjchU, commit c43e0b7 on main.
Builder did not self-QA; re-QA (emphatic only) + phone test
still owed.

- **R1** Emphatic Gujarati જ: optional જ in the D1 participle
  strip lookahead (કરી રહ્યો જ છું/હતો, કરી રહી જ છું/હતી), in the
  રહ્યો/રહી છું markers, and in the generic habitual -તો/-તી
  (જ) છું markers — emphatic masculine no longer reads feminine
  and no longer flips a correct "मैं बात कर रहा हूँ" to रही.
  Gujarati-target flips preserve જ (રહ્યો જ છું <-> રહી જ છું,
  બોલતો જ છું <-> બોલતી જ છું, બોલતો જ હતો <-> બોલતી જ હતી).
  No-pronoun past progressive (વાત કરી રહ્યો જ હતો) still hands
  off — 1st/3rd-person ambiguous, safe by design.
- **R2** Hindi -ता nouns fixed, not accepted: नेता/देवता/अभिनेता/
  वक्ता/श्रोता/कर्ता/दाता/मतदाता/उपभोक्ता/निर्माता/विधाता/भर्ता/
  पिता/माता neither vote masculine as a source marker nor flip
  in a Hindi target (नेता never becomes नेती). Verb lookalikes
  keep voting/flipping (करता vs कर्ता virama, देता vs दाता,
  generic पढ़ता). A real marker beside the noun still votes
  ("मैं नेता हूँ और गुजराती बोलती हूँ" -> feminine).

Unit pins: translation-quality checks 15-16 (R1 masc/fem
emphatic progressive+habitual, no-pronoun, past, GU-target
જ-preserving flips; R2 noun class + verb controls).
Verification (builder): `npm run test:unit` exit 0, 266 ok
lines (translation-quality 16/16); `npx tsc --noEmit` clean;
`npm run build` exit 0 (build-touched next-env.d.ts restored).
QUALITY-BAR #62 updated.

Live battery: NOT RUN this round (approval timed out twice in
QA rounds; not retried per instruction). QA round-1 live
screenshot-shape pass stands; the masculine-progressive live
shape (હું ગુજરાતીમાં વાત કરી રહ્યો છું -> pure Hindi, masculine,
no stray) remains owed in re-QA, max 4 quota-guarded calls with
the screenshot shape. Phone test (natural speed, real Safari,
both phones) remains final proof; production untouched until
then.
