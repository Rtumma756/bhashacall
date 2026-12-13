# Just Talk hold fine-tune + premium performance scorecard — Dec 13, 2026

User Dec 13 5:45 p.m. EST: "fine tune so the translation hold
on screen on our side" + "With meaning and context"; 5:54 p.m.:
"How would a premium product show performance - make sure all
those things are taken care on quality".

Preview: https://bhashacall-pv8lfnhzm-rtumma756.vercel.app
(target null = Preview, commit 2945129 incl. QA fix rounds, branch
justalk-hero-deploy). Production untouched, not promoted.
Not fixed until independent QA + phone verdict pass.

## Changes

1. **Held-text revision policy** (`chooseHeldText`,
   lib/transcript-turns.ts, wired into heard + translated,
   interim + final, incl. closed-turn heard fill):
   interim grows or corrects at same word count with high
   overlap, never shrinks; final replaces only when
   comparably complete (>=70% of shown words), carrying a
   correction signal (negation/number), or shown was never
   meaning-complete; truncation finals and number-dropping
   finals keep the shown line (turn still closes) — longest
   meaning-complete version wins. Doubled openings collapse
   to the revised copy; genuine repeated complete sentences
   stand.
2. **R3 cumulative revision** (lib/stt-capture.ts):
   `appendTranscriptionDelta` + `mergeInterimTranscript`
   replace on cumulative restatement with a revised word
   (EN+TE), never append whole. Fragment/overlap/genuine
   repeat shapes unchanged.
3. **R1 output fallback** (lib/call-v4.ts): fallback partial
   emits only when no input partial is on screen or the
   partial IS the previous fallback; shorter stale interim
   prefix no longer overwrites the held partial.
4. **Meaning/context**: conversation context 4 turns x
   38 chars/side -> 6 turns x 80 head+tail clip (Telugu/
   Hindi verb-final tail survives truncation) + trailing
   names/numbers glossary line; routes cap last 7 lines /
   220 chars; interpreter prompt: never drop negation/
   numbers/names/final verb, idioms by meaning never literal
   image, speaker person exact (Telugu నేను -> రాను/వస్తాను),
   compact idiom glossary.

Pin changes with reasons: v5-latency context window/clip,
prompt bound 800->900; v5-hold2 D6 shorter-worse final now
keeps shown line.

## Verification (builder)

- `npm run test:unit` exit 0, 247 ok lines (new
  hold-finetune 8/8). `npx tsc --noEmit` clean.
  `npm run build` exit 0.
- Meaning battery vs Preview `/api/v4/translate`, 12 fixed
  phrases TE->EN + EN->TE (idiom, names/numbers, negation
  verb-final, code-mix, context pronoun): first run 7/12
  pass, 4 provider timeout/connection-closed, 1 literal
  idiom fail. Retries: dizzy, code-mix, context (both
  directions), person-agreement (after prompt fix: రాను)
  pass. **Residual fail: Telugu hungry idiom still renders
  literal mice or times out on groq-b.** Tail latency:
  most legs 1.0-1.2 s, outliers 7.4 s / 14.6 s / timeouts —
  provider tail, named below.
- Independent QA round 1 NO-SHIP (D1 number-change rejected,
  D2 genuine repeat deleted, D3 negation asymmetry, D4 R1
  residuals, D5 suffix revision) — fixed in d329067 with
  probes. Re-QA #1 NO-SHIP R1-R3 (TE verb negation,
  number-word change, promote guard) fixed; re-QA #2
  NO-SHIP S1-S3 (contraction set, TE paradigm, correction
  ordering) fixed in 2945129, builder-verified
  hold-finetune 11/11 + parity/holding/echo green, tsc
  clean. QA loop note: 3 QA rounds; further verb-list gaps
  are accepted bounded residuals, phone test next.
  QA-REPORT-2026-12-13-HOLD-FINETUNE.md.

## Premium performance scorecard

| Item | Budget | Measured | Verdict |
|---|---|---|---|
| Page TTFB (Preview, warm) | <300 ms premium | 0.74-1.02 s (20 KB HTML) | FAIL — SSR/dynamic shell; residual |
| Time-to-connect (token route) | <500 ms | 0.86 s TTFB | FAIL tail; phone proof pending |
| First caption while speaking | 400-700 ms | speculative median host 514 / guest 373 ms (Dec 13 logs); mock 623 ms | PASS (log/mock), phone retest |
| First held translation | held quickly both phones | shown speculative now promotes/holds; sync interim 150 ms throttle, finals unthrottled+queued per peer | PASS mechanism, phone proof |
| Translate leg latency | p50 <1.5 s, tail <4 s | p50 ~1.1 s (n=12, no true p95); outliers 7.4/14.6 s, timeouts | p50 PASS, tail FAIL provider |
| Row stability | no flicker/shrink/double/vanish | held-text policy + R1/R3, unit-pinned | PASS mechanism, phone proof |
| Auto-scroll latest | latest always visible | new final/turn pins live, interim respects scroll-up, rAF | PASS mechanism |
| Honest status | connecting/listening/translating/reconnecting, never frozen | status banner + quiet latch + failed+retry rows | PASS mechanism, phone proof |
| Meaning battery | 12/12 first run | 7/12 first run (4 timeouts, 1 literal idiom); retries pass except hungry idiom | FAIL reliability + idiom |
| Attribution/order/overlap/echo/quiet/code-mix | both preserved, correct side | regression suites green (echo 25, holding, parity 16) | PASS automated, phone proof |
| Long-session/reconnect | minutes, no dropped turns | resumption handle + context priming + final-sync queue; sustained unit sequence | PASS mechanism, phone proof |
| Visual premium 390px+web | hero reference, no clipping | hero build + reduced-motion CSS; no fresh visual audit this round | NOT RE-VERIFIED this round |
| Error recovery plain language | named leg, retry, no silent loss | failed+retry rows, leg notices, guard-drop holds shown text | PASS mechanism |

Honest residuals: page/token TTFB ~0.8-1.0 s is not
premium-instant (dynamic shell; fixing = static shell/
prerender round, not done here); translate provider tail
latency + intermittent connection-closed; Telugu hungry
idiom literal on groq-b; first-voice latency, 60 fps/jank,
real connect time and visual level are phone/browser proof,
not claimed from mocks.

## Phone test (final proof)

Open https://bhashacall-pv8lfnhzm-rtumma756.vercel.app in
**real Safari on both phones** (long-press -> Open in
Safari, never in-app), host Telugu / guest English, Hear
translation, no login:

1. Host 3 Telugu normal + 3 quiet; guest 3 English normal
   + 3 quiet. Pass: original+translation both phones,
   rows hold, never shrink/vanish/double, comparable delay.
2. Meaning: say a sentence with a name + time ("రాకేష్ రేపు
   5:30 కి వస్తాడు"), a negation ("నేను రేపు రాను"), code-mix
   each way. Pass: name/time/negation/person correct,
   meaning natural not word-for-word.
3. Overlap over voice-over; both at once. Pass: both
   complete, correct attribution, both hold.
4. Same-room speakerphone echo, 2 turns each. Pass: no
   echo row/loop.
5. Keep alternating several minutes; watch status line.
   Pass: late turns hold, status never frozen, latest
   always visible without scrolling.
6. Report: vanished/shrunk/doubled row, wrong meaning,
   host-vs-guest delay, echo, frozen status.
