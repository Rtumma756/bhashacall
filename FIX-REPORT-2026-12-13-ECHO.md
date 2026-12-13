# Just Talk echo-hardening — Dec 13, 2026 (user 15:26 EST: "Have prefix for echo")

Preview: https://bhashacall-dywivzljq-rtumma756.vercel.app
(deployment dpl_sbgzToVRMe83tzpWCih9TU1FSt8B, READY,
target null = Preview, githubCommitSha a179fd2)
Commit: a179fd2 (branch `justalk-hero-deploy`)
Production https://bhashacall-one.vercel.app UNTOUCHED — not promoted.

## Why

The host-Telugu round (FIX-REPORT-2026-12-13-HOST-TELUGU.md)
removed the voice-over mic hold: the mic now stays open while
the translated voice-over plays, because holding it deleted
genuine overlapping speech (host Telugu during the Telugu
voice-over never left the phone). The residual risk is the
same-room speakerphone case: the played translation is picked
up by a mic — its own phone's, or the other phone's across
the room — transcribed as if that mic's owner had spoken,
shown as a duplicate row, and re-translated (feedback loop
shape). This round is the layered echo defence that carries
that risk WITHOUT reintroducing the mic hold.

FORBIDDEN REGRESSION, held: voice-over playback never disables
the mic track. Only user mute + Moderated floor hold it
(`micTrackEnabled`, re-pinned in the new tests). Overlapping
genuine speech both sides completes and is retained; host
Telugu→English, guest English→Telugu, code-mix, message hold,
caption-first, preset voices, always-free (no paid
models/services added) all unchanged.

## Layers

1. **AEC constraint ladder, enforced + verified**
   (`lib/stt-capture.ts`, page `getMic`/`reacquireMic`; host
   and guest share the same `getMic`). Rung 1 now asks
   `echoCancellation: { exact: true }` — a bare `true` is only
   an *ideal* in MediaTrackConstraints, so a grant could land
   with AEC silently off. Exact fails the grant where AEC
   cannot be applied; rung 2 is ideal-EC with AGC dropped
   (the iOS Safari / HFP landing spot — Safari honours EC
   inconsistently with Bluetooth hands-free mics); rung 3 is
   processing explicitly off, last resort only (the
   silent-mic escape still goes straight there: AEC
   over-suppression is the suspected fault in that path).
   After grant on an EC-on rung, `enforceEchoCancellation`
   reads the track's actual `getSettings()` and, if AEC
   landed off, tries once to switch it on in place via
   `applyConstraints` (refusal leaves the granted track
   untouched). Diag snapshot `micSettings` now carries the
   full applied settings (echoCancellation, noiseSuppression,
   autoGainControl, sampleRate, channelCount,
   echoCancellationType) + `constraintRung` — the phone test
   can prove which rung landed on each phone.

2. **Echo-row suppression by played-text matching**
   (new `lib/echo-guard.ts`, wired in `app/page.tsx`). Every
   translated voice-over registers its text: engine
   `onTurnPlayed` on all three engines (Gemini 4/Live, V4,
   Groq), conference fan-out drain + enqueue, Repeat, Web
   Speech synth — and, crucially, my own turns' synced
   translated finals register as `peer-tts` (played on the
   peer phone), so echo is recognised on BOTH phones whichever
   mic picked it up. Each heard transcript is checked BEFORE
   it becomes a turn, syncs, or re-translates (all three
   engines' `onHeardText`, peer Web Speech text, and — defence
   in depth — turn-sync/fan-out receipt). A suppressed final
   tombstones the turn, force-removes any interim row already
   shown on both phones (store `removeForce` now deletes even
   a final echo row; plain remove still holds a read genuine
   row), and its translated side is dropped with it.
   Thresholds (proportion, never shared words):
   - final: ≥4 matched tokens and ≥80% of the candidate is
     played text (partial/tail echo), OR ≥3 matched with
     ≥85% containment and ≥60% coverage of the played text,
     OR a 2-token exact match of a short played phrase inside
     the strong playback window.
   - interim: stricter — ≥4 matched, ≥90% containment,
     strong window only; a withheld interim is not a dropped
     turn, the final is rejudged on full text.
   - fuzzy token match for ASR mishearing (truncation,
     1-edit on ≥5-char tokens, 2-edit on ≥9); Indic combining
     marks kept (Telugu/Hindi vowel signs are not stripped).
   - time window: playback start −2.5 s to estimated end
     (tokens × 380 ms, clamped 0.9–20 s) + 12 s STT tail;
     strong window ends +3 s after estimated end.
   Genuine speech protection is tested, not asserted: replies
   quoting words, te+en and hi+en code-mix, common-word
   overlap, verbatim repeat after the window, and interim
   quoting all survive. The stated trade: repeating the whole
   translation back verbatim within seconds is
   indistinguishable from echo and is treated as echo.

3. **Playback-aware bar, mic never disabled.** While a
   voice-over sounds on this phone, the local-speech signal
   threshold rises 0.02 → 0.05 RMS (`localSpeechRmsThreshold`)
   so my speaker echo at my mic does not read as "I am
   speaking" and stall the pause gate. Signal only — capture
   and STT untouched, genuine overlapping speech still
   transcribes; playback stops → bar back at 0.02 instantly
   (computed per call, no timer). Barge-in: heard ASR words
   matching the text being played never cut playback
   (`bargeInShouldCut.asrWordsAreEcho`, computed in the Live
   engine against the playing/last-played text); genuine
   cut-in words still cut, and the transcript is retained
   either way.

4. **Bleed/dedup + `echoTargetLanguage:false` verified.**
   Bleed band unchanged (other-peer language at RMS
   0.001–0.019, `isBleedSegment`); dedup registries unchanged;
   `buildGemini4Config` still sets `echoTargetLanguage:false`
   — now pinned by the echo test in code + config assertion,
   alongside the existing gemini4/justtalk-languages pins.
   The text layer covers what bleed cannot: loud speakerphone
   echo above the bleed band.

5. **Diagnostics.** Diag snapshot gains
   `echo: { suppressed, interimSuppressed, registeredPlayed,
   activePlayed, lastSuppressed }`; every suppression also
   logs a diag engine event with source, containment,
   coverage and token counts. Registry + counts clear on
   teardown (a stale registry must never suppress the next
   call's genuine speech).

QUALITY-BAR #59 added (echo never becomes a turn).

## Tests

- New `tests/unit/echo-guard.test.mjs`: 16 checks (wired into
  `test:unit`) — echo whole/partial/misheard/short-phrase EN+TE
  suppressed; quoting reply, code-mix te+en/hi+en, common-word
  overlap, after-window repeat, interim quoting retained;
  overlap during playback passes + mic-never-held re-pin; AEC
  ladder/enforcement/diag; `echoTargetLanguage:false`;
  barge-in echo words; store force-remove final echo row;
  page wiring pins.
- Full `test:unit` exit 0, 210 ok lines (194 before + 16 new);
  last round's host-telugu-overlap 13 checks green inside it.
- `tsc --noEmit` clean; `npm run build` exit 0.
- Playwright local gemini4 + justtalk-hero: exit 0, 8 passed
  + 1 flaky (G4-3 passed on retry), 4.6m.

## Phone test (final proof — real Safari, two phones)

Open https://bhashacall-dywivzljq-rtumma756.vercel.app in
real Safari on both phones
(long-press → Open in Safari; never the in-app webview).
Host Telugu, guest English, Hear translation.

1. **Same-room speakerphone echo (the new test).** Both
   phones on speaker, same table, ~30 cm apart, nobody
   touching either phone after joining. Guest says a full
   sentence in English ("We will meet at the office tomorrow
   morning"). PASS: host phone shows guest EN original +
   Telugu translation and plays it once; NO new row appears
   attributed to the host repeating that Telugu, and no
   English row bounces back. Then host says a full Telugu
   sentence; same check mirrored (no guest row repeating the
   English translation). Repeat 3 turns each way. PASS = zero
   duplicate/echo rows on either phone, no feedback loop.
2. **Overlap still completes.** While the Telugu voice-over
   is playing on the host phone, host talks over it in Telugu
   with a NEW sentence; guest talks over the English
   voice-over likewise. PASS: both overlapping sentences
   appear complete with correct attribution on both phones
   and hold.
3. **Genuine quoting reply survives.** After a translation
   plays, reply quoting part of it with new words (e.g.
   guest: "Office tomorrow morning works for me, I will
   bring the files"). PASS: the reply row appears whole.
4. **Host Telugu→English + guest English→Telugu** normal
   turns, code-mix sentence each way, quiet voice. PASS:
   originals + translations live on both phones, TE/EN
   badges correct, rows hold.
5. **Numbers to report back:** any echo row seen (which
   phone, which direction), and whether overlapping speech
   completed. Diag carries `echo.suppressed` +
   `micSettings.echoCancellation`/`constraintRung` per phone
   for triage.

## Residual phone-only risks

- Real AEC behaviour on iOS Safari speakerphone/HFP is
  device-dependent; the exact rung may reject and land on
  ideal — diag `constraintRung` + `micSettings` say which.
- Read-translation mode plays no TTS; raw-original echo
  there still relies on AEC + bleed/dedup (unchanged).
- A verbatim repeat of a whole translation within ~15 s is
  treated as echo (stated trade above).
- Gemini 4 live session itself still not driven headless;
  phone test is the proof. No live-browser UAT this round
  (HTTP checks only — see below).

## Live checks

HTTP checks only (no live browser available to this
builder — stated limit; phone test above is the real UAT):
Preview GET / 200 (20,143 B, "Just Talk"); served page chunk
`0ec2buruz004x.js` contains the "echo suppressed" marker —
the new code is what the Preview serves. Production GET /
200 with a different page hash and NO echo marker in its
chunks — production untouched, not promoted. Deployment
metadata verified via Vercel: READY, target null (Preview),
commit a179fd2 on justalk-hero-deploy.
