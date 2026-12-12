# QA RE-REPORT — JusTalk hold fix round 2 (independent, adversarial)

Commit under test: `44b3e08` on `justalk-v5`. Prior QA:
`QA-REPORT-2026-12-11-HOLD.md` (CONDITIONAL SHIP, D1–D3 HIGH
conditions). Builder addendum in `FIX-REPORT-2026-12-11-HOLD.md`.
I did not build fix round 2. Always-free: no provider spend
(all probes/tests stubbed or local; Preview deploy is the free
git Preview).

## Verdict: CONDITIONAL SHIP — Preview deployed, phone retest is the gate

All three HIGH conditions (D1, D2, D3) and mediums D4–D8, D10
verify fixed in code, in my own adversarial probes, and — for
the user-visible hold/banner/layout behaviour — live on the
fresh Preview via headless two-window UAT (19/19). Conditions
are the phone proof only (real speech, voice longevity,
loudness, iOS), plus the residuals below. No defect found that
blocks putting this Preview on the user's two phones.

- **Preview:** https://bhashacall-cfykxxd27-rtumma756.vercel.app
  (deployment `dpl_HR9fbfkW8ExXTWm9jUAeycKsqjvY`, READY,
  target null = Preview, commit `44b3e08`, branch alias
  `bhashacall-git-justalk-v5-pt3-deploy-rtumma756.vercel.app`).
  Root GET 200 (1.9 s, correct title). Production
  https://bhashacall-one.vercel.app untouched (GET 200, no
  alias move, no mainline merge). Temp branch
  `justalk-v5-pt3-deploy` force-updated to `44b3e08`
  (holograms now tracked on `justalk-v5`, D10) and pushed —
  same vehicle as the previous Preview. VM POST egress to the
  Preview is not claimed as live proof (known hang); no live
  POST proof is asserted here.
- **UAT:** `v5-live-proof/UAT-HOLD-2026-12-11.md` — 19/19,
  390px, fake mic, no real-speech claim.

## D1–D8, D10 verification (own probes, not builder tests)

14 adversarial probes against the compiled store/helpers, plus
source-wiring reads of `app/page.tsx` / `lib/call-v4.ts`:

- **D1 restart id collision — FIXED.** Epoch ids
  `v4-<epoch>-N`/`groq-<epoch>-N`; 50 same-ms epochs distinct
  and increasing; three restarts (mixed v4/groq) all land in
  chronological order; sync-id of a restart turn doesn't
  collide with the local id. Live UAT: restart-epoch seq-1
  turn appended after the old final as the new latest.
  Residual (LOW): if the device clock moves backwards between
  restarts, the new epoch sorts earlier — the turn still lands
  (no drop/collision), it just inserts before the old finals.
- **D2 voice watchdog — FIXED.** Progress = utterance
  completion only (`enqueueVoiceOver` no longer resets
  `lastVoiceProgressAt`; masking probe: wedged queue recovers
  at >15 s regardless of arrivals). Long utterance exempt
  until expected duration + 15 s (300-char estimate 32 s;
  boundary probed both sides), then recovers. Recovery keeps
  the single drain (never force-unlocks `voiceOverDraining`),
  cancels synth only for a wedged utterance, closes incomplete
  clause entries without cancelling (Repeat/hello safe), gate
  jump only past terminal/unknown seqs, one action per stall
  window (cooldown). In-flight clock includes the ≤1.5 s
  pause-gate hold — well inside the 15 s slack, no false
  cancel. `voiceOver` is only called from the drain, so the
  predecessor-wedge path always has an in-flight record.
- **D3 rescue sync + direction — FIXED.** Rescue success now
  `sendTurnSync`s heard+translated final to the speaker
  (page ~4831/4860, incl. wasted-POST re-sync); own-peer
  rescue returns early; `isRescuableHeardFinal` excludes
  `sync-` ids and guard-dropped turns (probed: base true,
  sync/guard/wrong-peer false). No wrong-direction rescue.
- **D4 failed hides speculative — FIXED.** Probed + live UAT:
  failed turn keeps the shown speculative with retry
  affordance.
- **D5 guard-drop resurrection — FIXED.** Full
  `holdActionForDroppedTurn` table probed: duplicate/
  quiet-speech = terminal guard-drop in all row states;
  page tombstones the id (late patches dropped, probed:
  late final after guard-drop dropped, state hidden), syncs
  removal, receiver tombstones `sync-<id>`. No rescue POST.
  By design a shown speculative on a duplicate/quiet row is
  removed (builder residual stands).
- **D6 length-only hold — FIXED for engine paths.** Equal-seq
  longer stale blocked; final with old seq still
  authoritative; speculative seq captured at request start
  (call-v4 ~1619) so streaming emitted while it flies wins;
  all v4 interim heard/translated emissions carry patchSeq,
  sync carries it too. Live UAT: blank/shorter/stale-longer
  patches never replaced the shown translation. Residual
  (LOW): the legacy Live writer in page (~6759) emits
  seq-less interims — those still rely on the length hold
  only. A seq-less longer stale interim can replace shown
  text (probed). Pre-existing path; final remains
  authoritative.
- **D7 banner — FIXED.** Exhaustive 4-mode × quiet ×
  liveFailed × chainDead matrix probed: failure kind in all
  non-call failure states, "hearing them directly" never
  claimed in translated/moderated liveFailed. Quiet
  recomputed every tick both directions (clears when peer
  stops / interim growing / final lands — probed). Render:
  chain-dead XOR live-error alert, status banner hidden in
  failure state, remote-quiet suppressed under
  quiet/failure. Live UAT: exactly one banner, no stacked
  alerts, before and after turns.
- **D8 bleed/no-speech — FIXED.** Shown translation promotes
  (holds); no-translation row removes cleanly heard-final or
  not (probed, no stuck "Translating…"), tombstoned.
- **D10 branch builds standalone — FIXED.**
  `components/holo/*`, `lib/holo-lane.ts`,
  `tests/unit/holo-lane.test.mjs` tracked at `44b3e08`;
  the Preview built from the pushed branch alone (READY) —
  that is the clean-checkout proof.

## Test evidence (re-QA run)

- `npm run test:unit`: **exit 0, all 17 suites green**
  (126 `ok` lines; incl. v5-hold 12, v5-hold2 10,
  v5-latency 33, holo-lane 8).
- `npx tsc --noEmit`: **exit 0**. `npm run build`: **exit 0**.
- Own adversarial probes: **14/14 passed** (D1 epochs/order/
  clock-back, D6 equal-seq/final-override/seq-less residual,
  D2 masking + long-utterance boundaries, D7 matrix + quiet
  clearing, D5/D8 action table, D4, D3 rescuable).
- Playwright PT3 session 4 rerun attempt (load ~1.3–3.8):
  **flaky-passed** — first attempt failed with the same
  signature as both prior rounds (`peer-speaking-dot` not
  visible in 5 s at 390px, session.spec.ts:419), retry
  passed, exit 0, 1 flaky. Session 4 is now closed as a
  load/timing flake, not a product defect (path untouched by
  this round). Full PT3 65 NOT re-run; 65/65 not claimed.
- Headless UAT on the fresh Preview: **19/19** (see UAT
  note). Fake mic + injectTurn — no real speech,
  transcription, translation-quality, voice-output or
  loudness proof.

## Residuals / phone retest (the gate)

Builder checklist 1–7 + QA items 8–11 stand, on
https://bhashacall-cfykxxd27-rtumma756.vercel.app :
hold/refine/latest, repeat after >10 s, fast exchange,
one banner, no gap/prefix, loudness both sides, 10+ min
voice both sides, Retry mid-call keeps turns landing (D1),
long 20 s+ translation not cut (D2), forced dropped turn
same state both phones (D3), quiet banner clears (D7).
Known LOW residuals: clock-backwards epoch ordering,
seq-less legacy-Live interim length-hold, guard-drop removes
a shown speculative by design, tombstone set grows per call
(negligible), hologram figure faint under VM
reduced-motion (canvas mounts 300×150; visual quality is a
phone check), mode-pill row scrolls at 390px (prior UAT
observation, unchanged).

Production untouched. No merge. No spend.
