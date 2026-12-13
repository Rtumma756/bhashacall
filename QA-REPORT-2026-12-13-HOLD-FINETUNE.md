# Independent QA — Just Talk hold fine-tune + premium scorecard — Dec 13, 2026

Branch justalk-hero-deploy, commits 0cb3346..bad890e, Preview
https://bhashacall-jjnxnpc9a-rtumma756.vercel.app. Production
untouched; nothing deployed/promoted by QA. Mocks only, no
provider burn (translate battery judged from builder numbers,
not re-run). Read FIX-REPORT-2026-12-13-PARITY.md,
QA-REPORT-2026-12-13-PARITY-REQA.md (R1/R3),
FIX-REPORT-2026-12-13-HOLD-FINETUNE.md.

## Verdict: NO-SHIP to phone test yet — one small fix round

The hold policy works for the shapes it was built for
(truncation, shorter-worse, doubled opening, R1, R3 main
shape, context). But D1 below is meaning-critical, squarely
in this round's scope ("meaning and context", numbers), and
trivially triggered: a final that CORRECTS a number is
rejected as if it dropped it, and the wrong number holds
permanently on both phones. Fix D1 (and ideally D2/D3 in the
same round), re-run unit, then phone test.

## Evidence run by QA

- `npm run test:unit` exit 0, **247 ok lines** (claim
  verified; hold-finetune 8/8, parity 16/16, echo 25).
- `npx tsc --noEmit` clean. `npm run build` exit 0
  (re-run by QA, not taken on trust).
- Preview page: HTTP 200, TTFB 0.93 / 0.76 / 0.87 s over
  3 curls — consistent with claimed 0.74–1.02 s. READY /
  target null / commit bad890e not independently verifiable
  from page fetch (same caveat as prior QA rounds).
- Own adversarial probes against compiled modules
  (/tmp/hf-probe.mjs: chooseHeldText / collapseDoubledOpening
  / appendTranscriptionDelta / mergeInterimTranscript /
  buildConversationContext / applyTranscriptTurnPatch) and a
  faithful guard-logic simulation of handleLiveMessage
  (/tmp/hf-r1-sim.mjs, lib/call-v4.ts:1595–1665; the builder
  R1 test is regex-only, hold-finetune.test.mjs:145).

## Defects ranked

### D1 HIGH — number-CHANGE final rejected; wrong number holds forever
`dropsNumber` (lib/transcript-turns.ts) treats a changed
number as a dropped one: shown token absent from incoming
fires even when incoming carries a different number.
Probes (final=true):
- "The train leaves at 5 from platform four" → final
  "…at 6…" ⇒ row keeps **5**.
- "We meet at five tomorrow evening" → "We meet at 5 today
  evening" ⇒ keeps "five tomorrow" (day correction also lost).
- TE heard: "రైలు 5 గంటలకు…" → "రైలు 6 గంటలకు…" ⇒ keeps 5.
- Closed-turn heard-final fill has the same bug (translated
  final first, heard final correcting 5→6 keeps 5).
This is the exact speculative-misheard-then-final-corrects
path the policy claims to serve. Fix: number guard only when
incoming has NO number token at all; a different number is a
correction signal and must win. Add unit probes both
directions, digit + number-word + TE.

### D2 MEDIUM — genuine repeats collapsed / finals segment lost
- `collapseDoubledOpening` destroys unpunctuated genuine
  repetition (ASR finals are often unpunctuated):
  "I love you I love you very much" → "I love you very
  much"; "We will go tomorrow morning we will go tomorrow
  evening" → second sentence only; TE same. Only terminal
  punctuation saves a repeat.
- R3 merge: `mergeInterimTranscript("We will go tomorrow",
  "We will go today also")` → interim only — if the interim
  is the NEXT segment after a final segment (a documented
  merge shape), the completed first sentence vanishes from
  display. Same for appendTranscriptionDelta genuine
  continuation restating the opening.
Ambiguity is real, but the current bias deletes spoken
content; at minimum collapse should require the first copy
to be a strict prefix-revision (shared opening + divergent
tail already consumed), not any recurrence.

### D3 MEDIUM — negation correction is asymmetric
- Negation REMOVAL shorter final held wrong:
  "I will not come tomorrow morning" → final "I will come
  tomorrow" ⇒ keeps "not". TE: "నేను రేపు ఉదయం రాను అస్సలు"
  → "నేను రేపు వస్తాను" ⇒ keeps రాను. (Negation ADDITION
  final correctly wins via correction signal — verified.)
- Interim negation correction shorter than shown never
  lands until final: shown affirmative long, interim
  "I will not come tomorrow" ⇒ affirmative stays on screen
  (and is what speculative translation reads). TE shorter
  verb correction interim likewise held.
A shown negation the final removed is as meaning-critical
as one it added; treat negation-set change either way as a
correction signal.

### D4 MEDIUM-LOW — R1 residuals (main R1 shape FIXED)
Verified fixed: interim-long → output-short → turnComplete
keeps interim, no promotion; fallback-first grows and
promotes; input final authoritative over later output.
Residuals from guard simulation:
- Fallback-first, then a stale-prefix interim: partial
  correctly held, but `liveFallbackPartial` is cleared
  unconditionally (call-v4.ts:1619), so subsequent fallback
  growth is BLOCKED — row frozen at old fallback until
  turnComplete promotion. Only clear the marker when the
  interim actually replaced the partial.
- turnComplete promotion compares raw character length
  across languages: TE interim "నేను రేపు రాను" (negation)
  + EN output "I will come tomorrow" ⇒ fallback promoted
  as heard final over the interim. Pre-existing length
  guard, but R1 round left it; word-count or
  same-language check would be safer.
- Stale-prefix interim guard is case/punctuation-sensitive:
  shown "We will go tomorrow morning", interim "we will go"
  overwrites and shrinks the engine partial (downstream
  chooseHeldText saves the row; speculative re-fires on the
  shorter text).

### D5 LOW — R3 early-word revision still doubles; glossary edges
- Revision before the halfway word doubles:
  "We will go tomorrow morning" + "We shall go tomorrow
  morning" ⇒ appended whole; "Tomorrow we will go home" +
  "Today we will go home" ⇒ appended whole. R3 fixed only
  when shared opening ≥ half the shorter side.
- Glossary: sentence-initial names missed ("Priya met
  Rakesh in Hyderabad" → Rakesh, Hyderabad; no Priya);
  12-token cap fills earliest-first, so after 6 number-heavy
  turns the newest name (Priya/Rakesh) is excluded while
  stale numbers pin. Latin-capitalised names only — TE/HI
  script names never enter. Cap should prefer most recent.
- Stale final (old patchSeq) still closes the turn and a
  fresher final after it is dropped as closed (text held is
  the longer shown line, so bounded; seq guard applies to
  interims only). Pre-existing shape, noted.

## Verified good

- Held row: interim grow + same-length correction (EN+TE),
  shorter interim held, truncation final held, number-DROP
  final held, negation-addition final wins, doubled opening
  collapses to revised copy, punctuated genuine repeat
  stands, turn still closes on held final. Both TE→EN and
  EN→TE shapes.
- Stale-seq interim never overwrites (patchSeq captured at
  speculative request start, call-v4.ts:1784); sync-shaped
  id-less shorter final holds shown text and closes;
  overlap both peers same turnId: attribution/order correct;
  genuine repeat same pair on new turnId kept as second row.
- R3: cumulative revision EN+TE replaces; fragment appends;
  ≥2-word overlap merges; 1-word genuine repeat preserved.
- R1 main sequences above.
- Context: 6 turns × 80 head+tail (verb-final tail survives,
  ellipsis marked), glossary line appended, 6+1=7 lines and
  ~171-char lines fit route caps slice(-7)/220 in BOTH
  groq-translate and v4/translate (grepped + read). Prompt
  854 chars (<900 bound), negation/number/name/final-verb,
  idiom-meaning, TE person rules present.
- Regression: full unit green incl. echo/holding/parity;
  no diff to echo/mic paths in 0cb3346..bad890e.

## Premium scorecard honesty

Mostly honest — FAILs are named, not buried (page/token
TTFB, p95 tail, hungry idiom, visual not re-verified).
Caveats QA adds:
- "11/12 after retries" inflates: first-run was 7/12 with
  4 timeouts/connection-closed — that is a reliability
  result, retries don't erase it. Honest headline: 7/12
  first attempt, 11/12 eventual, 1 idiom fail.
- "p50 ~1.1 s, p95 FAIL": n=12+retries cannot support a
  p95 statistic; direction (tail 7.4/14.6 s + timeouts) is
  right, the percentile label is not measured.
- "First caption PASS" rests on Dec 13 logs + mock from
  before this change; "row stability PASS mechanism" is
  refuted in part by D1–D3 above. Both need the phone test,
  which the scorecard does say.
- TTFB claim verified by QA curls (0.76–0.93 s).
- Unit/tsc/build claims verified by QA re-run.

## Phone test (after D1 fix + re-QA spot-check)

Link https://bhashacall-jjnxnpc9a-rtumma756.vercel.app
(or the fix-round Preview) — real Safari both phones
(long-press → Open in Safari, never in-app), host Telugu /
guest English, Hear translation, no login:
1. Host 3 Telugu normal + 3 quiet; guest 3 English normal
   + 3 quiet. Pass: original+translation both phones, rows
   hold, never shrink/vanish/double, comparable delay.
2. Meaning: name+time ("రాకేష్ రేపు 5:30 కి వస్తాడు"),
   negation ("నేను రేపు రాను"), a corrected time said twice
   ("5 గంటలకు… కాదు, 6 గంటలకు"), code-mix each way. Pass:
   name/time/negation/person correct, corrected number wins.
3. Repeat a sentence twice in one turn. Pass: both copies
   or one complete row, nothing silently cut.
4. Overlap over voice-over; both at once. Pass: both
   complete, correct attribution, both hold.
5. Alternate several minutes. Pass: late turns hold, status
   never frozen, latest always visible.
Not fixed until D1 fix, re-QA, and phone verdict pass.

---

## Re-QA spot-check — fix round d329067 — Dec 13, 2026

Preview https://bhashacall-r5r7wbers-rtumma756.vercel.app:
page fetch HTTP 200 x3 (TTFB 1.48/0.94/1.03 s, 20,143 B,
title "JusTalk — Free translated calls") — READY by fetch;
commit/target not verifiable from fetch alone. Production
untouched; nothing deployed/promoted by QA. Mocks only.
Own probes: /tmp/hf-reprobe.mjs + /tmp/hf-extra.mjs against
compiled transcript-turns/stt-capture, /tmp/hf-d4-sim.mjs
faithful guard simulation of call-v4.ts:1600-1675.

Evidence: hold-finetune 9/9, parity 16/16, holding 4/4,
echo-guard 25/25; full `npm run test:unit` exit 0, 248 ok
lines; `npx tsc --noEmit` clean.

### Verdict: NO-SHIP to phone test yet — one more small round

D1/D3 fixes work for the exact builder probes (digit number,
EN "not") but not for the QA shapes in word form / Telugu
verb negation / contractions. Those are meaning-critical
and squarely in scope; fix is small and local.

### Residual defects ranked

**R1 HIGH — D3: Telugu verb-negation flip still lost, both
ways, interim + final.** NEGATION_TOKENS
(transcript-turns.ts:393) has కాదు/లేదు/వద్దు but no verb
forms. QA's own example still fails:
"నేను రేపు ఉదయం రాను అస్సలు" -> final "నేను రేపు వస్తాను"
keeps రాను; addition "…తప్పకుండా వస్తాను" -> final
"నేను రేపు రాను" keeps affirmative; interim both ways
likewise held. Same వెళ్ళను, తెలియదు. EN contractions too:
heldWords strips the apostrophe ("can't"->"can t"), so
can't/won't/don't never match the token set — final
"I can't come to office tomorrow morning" -> "I can come
tomorrow" keeps can't; interim won't-removal held. (EN
not/never and TE కాదు flips verified fixed; HI नहीं fixed.)
Fix: common TE negative verb tokens (రాను/రాదు/వెళ్ళను/
చేయను/తెలియదు/కుదరదు/లేను…) or a curated suffix list —
careful, affirmative వస్తాను also ends -ను; normalise
contractions to dont/cant/wont before stripping.

**R2 MEDIUM-HIGH — D1: number-WORD change in a shorter
final still rejected.** dropsNumber now passes, but
hasCorrectionSignal (transcript-turns.ts:415) counts only
digits, so a shorter final whose changed number is a word
falls through to the 70% rule: EN "…at five from platform
four" -> "The train leaves at six" keeps five (five->6
wins); TE "రైలు ఐదు గంటలకు స్టేషన్ నుండి…" -> "రైలు ఆరు
గంటలకు" keeps ఐదు; ఏడు->ఎనిమిది same. Builder's TE probe
was same-length, so it passed on length, not correction.
Fix: changed-number signal = shown has a number token and
incoming has a different one (digit or NUMBER_WORDS);
guard "one"/"do" homographs. Verified fixed: digit change
EN+TE, five->5+day, 5:30->6:30, closed-turn heard fill
5->6, number-DROP final held EN+TE (shorter and equal).

**R3 MEDIUM — D4: turnComplete still promotes cross-
language fallback over a live interim.** Word-count replaced
char-count, but QA's shape still promotes: TE interim
"నేను రేపు రాను" (3w, negation) + EN output "I will come
tomorrow" (4w) => EN promoted as heard final; 6w TE interim
vs 8w EN fallback likewise. Word counts are not comparable
across languages/streams. Safer: promote only when partial
is empty or IS the fallback. Also stale-prefix guard is
case-insensitive now (verified) but still punctuation-
sensitive: interim "We will go," overwrites "We will go
tomorrow morning", clears the marker, and fallback growth
is then blocked (row frozen short until turnComplete).
Verified fixed: fallback-first + stale-prefix interim no
longer freezes fallback growth; R1 main shapes hold.

**R4 MEDIUM-LOW — D2/D5 ambiguous shapes remain; one clear
loss.** Verified fixed: exact repeat+extend stands EN+TE,
punctuated completed sentence not revised away (merge +
append), first-word suffix revision replaces EN+TE.
Still: varied repeat "We will go tomorrow morning we will
go tomorrow evening" collapses to evening only (QA shape;
indistinguishable from revision accumulation — name the
tradeoff or bias to speech); trailing repeat "We will go
tomorrow morning we will go" collapses to the fragment
"we will go" (clear loss — collapse should never return
shorter than the first segment); unpunctuated completed
segment still revised away in merge/append (QA shape, same
ambiguity); D5 second-word revision "We will go tomorrow
morning"->"We shall go…" and two-word-start change and
suffix+extension still append whole/doubled; new suffix
rule deletes a genuine subject-swap segment ("Rakesh will
come home" + "Priya will come home" -> Priya only, merge
and append).

**R5 LOW — interaction edges.** One changed digit licenses
dropping a second number + name ("Pay 2000 rupees to Rakesh
tomorrow at 5 in office" -> final "Pay at 6" wins whole);
final negation-removal + number-drop keeps shown negation
(dropsNumber checked before negationFlip; interim lands —
inconsistent); shorter interim number correction held
until final (acceptable, note only); exact-extension
doubling now stands doubled (D2 tradeoff, R3 prevents the
accumulation upstream).

### Verified good in this round

D1 digit/closed-turn/drop shapes above; D3 EN not/never +
TE కాదు + HI flips interim+final; D2 exact repeat +
punctuated completion; D4 freeze + case-insensitive prefix
+ R1 mains; D5 first-word suffix EN+TE; fragment append
unchanged; full unit/tsc green; Preview 200.

### Phone test (after R1+R2 fix, R3 ideally, + re-QA)

Link: the fix-round Preview (current:
https://bhashacall-r5r7wbers-rtumma756.vercel.app) — real
Safari both phones (long-press -> Open in Safari, never
in-app), host Telugu / guest English, Hear translation,
no login:
1. Host 3 Telugu normal + 3 quiet; guest 3 English normal
   + 3 quiet. Pass: original+translation both phones, rows
   hold, never shrink/vanish/double, comparable delay.
2. Meaning: name+time ("రాకేష్ రేపు 5:30 కి వస్తాడు"),
   negation both ways ("నేను రేపు రాను" then corrected
   "వస్తాను"), corrected time in words ("ఐదు గంటలకు… కాదు,
   ఆరు గంటలకు"), code-mix each way. Pass: name/time/
   negation/person correct, corrected number wins.
3. Repeat a sentence twice in one turn. Pass: both copies
   or one complete row, nothing silently cut.
4. Overlap over voice-over; both at once. Pass: both
   complete, correct attribution, both hold.
5. Alternate several minutes. Pass: late turns hold,
   status never frozen, latest always visible.
Not fixed until R1/R2 fix, re-QA, and phone verdict pass.

---

## Re-QA #2 spot-check — fix round 9b323b3 — Dec 13, 2026

Preview https://bhashacall-d4j5e8veu-rtumma756.vercel.app:
page fetch HTTP 200 (TTFB 1.49 s, 20,143 B, title "JusTalk
— Free translated calls") — READY/target null/commit per
builder Vercel list, not verifiable from fetch. Production
untouched; nothing deployed/promoted by QA. Mocks only.
Own probes: /tmp/hf-reqa2.mjs, /tmp/hf-reqa2b.mjs,
/tmp/hf-reqa2-r3.mjs (compiled modules + faithful guard
simulation of call-v4.ts:1600-1675).

Evidence: hold-finetune 10/10, parity 16/16, holding 4/4,
echo-guard 25/25 (minimum set, all exit 0).

### Verdict: NO-SHIP — one final small bounded round, then phone test

This is QA round 3, so plainly: the remaining defects are
NOT only low/ambiguous. S1/S2 are the same meaning-flip
class as R1 in more common word forms, and S3 is a priority
inversion between R2 and R5. All three are small, local
(token lists + one ordering/threshold). Fix exactly these,
re-run minimum, then phone test — further verb-list gaps
after that are accepted bounded residuals, no round 5 for
list-chasing.

### Verified fixed (R1-R5 as tasked)

- R1: TE verb-negation flip both ways, interim + final
  (రాను/వెళ్ళను/తెలియదు/చేయను/కుదరదు); can't/won't/don't
  both ways interim + final.
- R2: number-word shorter final EN five->six and TE
  ఐదు->ఆరు, ఏడు->ఎనిమిది win; digit 5->6 wins;
  number-DROP final held EN + TE.
- R3: turnComplete promotes ONLY empty/own-fallback — TE
  interim (3w and 6w) + longer EN output no longer promotes
  cross-language; empty and own-fallback growth still
  promote. Stale-prefix guard now punctuation-insensitive
  ("We will go," no longer overwrites/freezes fallback).
- R4: trailing repeat stands whole; subject-swap segment
  preserved in merge + append ("Rakesh will come home
  Priya will come home"); exact repeat stands.
- R5: second-number drop guard holds ("Pay 2000 … at 5"
  -> "Pay at 6" held; word form too; duplicate-number
  licensing shape also held).

### Residual defects ranked by real-call likelihood

**S1 HIGH — contraction set still half-dead.** heldWords
strips apostrophes, but NEGATION_TOKENS only gained
stripped forms for dont/cant/wont. isn't/aren't/didn't/
doesn't remain in the set WITH apostrophes and can never
match; haven't/hasn't/couldn't/wouldn't/shouldn't absent.
All flip-lose both ways, interim + final (probed: didn't,
doesn't, isn't, haven't, couldn't, wouldn't). "Didn't"
is among the most common negations in a family call.
Fix: add stripped forms for the full contraction set.

**S2 MEDIUM-HIGH — TE negative paradigm incomplete for
the same curated verbs.** Person/past forms flip-lose:
రాడు (he won't come), రావు, రారు, వెళ్ళడు, చేయడు, and
past రాలేదు/వెళ్ళలేదు/చేయలేదు (addition final probed);
also చెప్పను/మాట్లాడను/తినను, అవ్వదు spelling,
కుదరలేదు. Third-person and past negation are routine
("అతను రాలేదు"). Fix: complete the person/past paradigm
for verbs already listed + -లేదు past forms; do not chase
an exhaustive verb dictionary.

**S3 MEDIUM — R5 count guard inverts R2 priority.** Prior
QA R2 shape now held wrong: "The train leaves at five
from platform four" -> final "The train leaves at six"
keeps five (digit form too), because dropsNumber counts
platform four as a dropped second number and is checked
before correction signals. Builder's test was reshaped to
a single-number shown line, dodging the conflict. R2
(wrong corrected number holds forever, was MEDIUM-HIGH)
must outrank R5 (second number lost, was LOW): e.g.
correction signal + high overlap / incoming >= ~50% of
shown wins, while "Pay 2000 … at 5" -> "Pay at 6" (3/9
words) stays held. Same ordering issue: negation flip +
number-drop final keeps shown negation both ways (was R5
low, now part of this fix).

**S4 LOW / accepted bounded residuals (named, not
blocking after S1-S3):** varied repeat collapses to
second copy; trailing repeat + one word collapses short
("…tomorrow morning we will go now" -> "we will go
now"); first/second-word revision doubles (speech-
preserving trade, subject-swap now safe); one->two /
two->one and thirteen->fourteen shorter finals held
(one/do homograph exclusion + teen words absent);
do/one homograph counts as dropped number in
dropsNumber; longer final may drop a second number;
stale-prefix guard misses apostrophe/quote variants
("I cant come" overwrites "I can't come tomorrow
morning", fallback growth then blocked — bounded, row
held downstream).

### Phone test (after S1-S3 fix + minimum re-run)

Link: the fix-round Preview (current:
https://bhashacall-d4j5e8veu-rtumma756.vercel.app) — real
Safari both phones (long-press -> Open in Safari, never
in-app), host Telugu / guest English, Hear translation,
no login:
1. Host 3 Telugu normal + 3 quiet; guest 3 English normal
   + 3 quiet. Pass: original+translation both phones, rows
   hold, never shrink/vanish/double, comparable delay.
2. Meaning: name+time ("రాకేష్ రేపు 5:30 కి వస్తాడు"),
   negation both ways ("నేను రేపు రాను" / "అతను రాలేదు",
   guest "I didn't go" corrected), corrected time in words
   ("ఐదు గంటలకు… కాదు, ఆరు గంటలకు"), code-mix each way.
   Pass: name/time/negation/person correct, corrected
   number wins.
3. Repeat a sentence twice in one turn. Pass: both copies
   or one complete row, nothing silently cut.
4. Overlap over voice-over; both at once. Pass: both
   complete, correct attribution, both hold.
5. Alternate several minutes. Pass: late turns hold,
   status never frozen, latest always visible.
Not fixed until S1-S3 fix, minimum re-run, and phone
verdict pass.
