# JusTalk Dec 17 fix — ambient hallucination + session resurrection

Status: Preview only, NOT fixed until Rakesh's live phone verdict.
Loop flag: hallucination round after the Dec 16 fix. Materially
different approach (below), not a re-tune of the Dec 16 gate.

## Log evidence (Vercel runtime logs, deployment dpl_824QgZnEa27NSBucR5Sz9GixRcn6, 1418103)

Queried 23:09-23:12 EST. Hobby retention is 1 hour: 22:04-22:54 EST
returned no logs on this deployment; first activity 22:54:38 EST.
No confidence/no_speech_prob was logged anywhere; delivered turns
logged no engine leg and no RMS (RMS only in drop reasons).

Room gzse79, en/en, both sides Gemini Live (v4 live session
src=en tgt=en), 23:04:04-23:08:27 EST. Heard + delivered
(delivered-original-only), call offsets 13-37 s:
"Teremo de Deem, Teremo de Deem, Teremo de Deem.", "Thank you.",
"Okay.", "That's okay.", "Thank you.", "Good evening, Ms.", "Bello."
7 heard, 0 translated, 7 missed. Guards that did fire: rms 0.000
"There you go." and "Unko Hindi mein story bhejo." retracted;
Hindi script at rms 0.005 language-locked; filler "Mm-hmm." dropped;
dedup caught repeats. Groq Whisper 429 (10 RPM) 23:04:52 EST,
speculative shed 60 s. Live stall/close cycles every ~10 s.

Root cause: Dec 16 guard only confirmed finals BELOW the adaptive
gate (min 0.0012). Ambient/other-phone energy clears that, so the
stock phrases above delivered with no corroboration. Live text
also set turnHadSpeech and showed as interim instantly with no
energy check. Whisper verbose_json segment confidence
(no_speech_prob/avg_logprob/compression_ratio) was discarded.

Room 6jnns8: te/en call ended "You ended the call." 22:57:38 EST,
then four fresh loads re-entered the same room 23:01:45-23:02:07
EST (4-8 s, pagehide) — saved-session auto-rejoin resurrecting an
old room on reopen, incl. URL arrivals and duplicate tabs.

## Changes

- lib/hallucination-guard.ts (new): stock-phrase set EN/HI/TE/GU
  native+roman (exact, <=4 words), subtitle-credit reject,
  repetition-loop reject, ambient-band (<0.004) stock/implausible-
  duration finals require second-leg agreement or retract;
  voice-like sustained evidence and long quiet sentences/code-mix
  pass untaxed. Whisper segment confidence filter + RMS buckets.
- lib/call-v4.ts: per-turn audio evidence (speechMs/peak) at flush;
  interim withheld when window has no energy >=0.001; guard applies
  to every leg, not only quiet Live; privacy-safe turn-gate diag
  (leg, RMS bucket, gate, speechMs, words, risk, decision — no text).
- app/api/groq-transcribe: verbose_json always, segment filter,
  confidence buckets in response + server log (no transcript text).
- lib/session-lifecycle.ts (new) + app/page.tsx: explicit End
  clears session + diag transcript store and tombstones the room
  (1 h); reopening shows "Previous call ended — start new or join
  with code", never auto-rejoins. URL arrivals and duplicate tabs
  confirm via card/joiner question. Pagehide/drop still
  auto-rejoins the same code (multi-drop preserved); same-tab
  reload still auto-rejoins. Tab-lock heartbeat with
  destroyed-tab recheck. Page-level repetition/credit final net
  for Groq/WebSpeech/Live engines.

## Tests

- Unit: 336 ok (baseline 322), incl. new hallucination-session
  14 checks (tonight's phrases, quiet Telugu sentence, code-mix,
  cough burst, Whisper segments, tombstone/duplicate/URL/drop).
- tsc clean, next build green.
- Playwright local session+multi-drop: multi-drop 5/5; session
  18 passed + 1 skipped in first run with 1a/1d/1x/1y failing on
  the new duplicate/URL rules; after fixes targeted 1a/1d/1x/1y/1z
  pass (1x updated: duplicate confirms, then alias-joins or card
  returns, never "room code is busy").

## Residual risks

- Genuine quiet short stock phrase ("thank you" whispered) now
  needs a confirming leg; if all confirm legs are cooled/429 it
  retracts instead of showing. Trade stated; diag names it.
- Ambient TV speech with real sentences above 0.004 still passes
  energy checks — only stock/repetition/confidence nets catch it.
- Confirm probe adds latency only to ambient-band short finals.
- Tombstone is per-device/browser: ending in the in-app webview
  does not tombstone Safari (different storage); Safari arrival
  still confirms instead of auto-joining.

## Phone test (real Safari, both phones)

1. Open Preview, create EN room, join from second phone EN.
2. Both silent 30 s with room noise/TV: pass = nothing appears.
3. Say "Thank you" normally, then a quiet Telugu/English sentence,
   then code-mix: pass = each appears once, correctly.
4. Cough/knock near mic: pass = no words appear.
5. End call, reopen same link in Safari: pass = "Previous call
   ended", no auto-rejoin; join with code only after confirm tap.
6. New 3-person call, one drops (close tab), reopen bare link:
   pass = rejoins same code, other two never dropped.
