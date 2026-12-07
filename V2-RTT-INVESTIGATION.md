# V2 near-real-time translation — investigation (Dec 6, 2026)

Scope: V2 branch `justalk-v2-multimodel` only (commit `92f56c3`), live at
`https://bhashacall-git-justalk-v2-multimodel-rtumma756.vercel.app`.
Worktree: `~/workspace/bhashacall-variants/v2-multimodel`.
V1, V3 and main untouched.

## 1. The text pipeline end to end (spoken modes: Hear translation / Take turns)

Two engines exist per remote peer, but today they NEVER run together:

| Engine | Role today | Text path |
|---|---|---|
| **Live** (`lib/call-live.ts`, Gemini Live, receiver-side) | PRIMARY in spoken modes | Input transcription (heard) streams as interim chunks; output transcription (translated) streams **while the model SPEAKS the translation in real time**. Text finalises only at `turnComplete` / `outputTranscription.finished` — i.e. only when the model finishes speaking the translation. |
| **Groq session** (`lib/call-groq.ts`) | Fallback when Live fails; PRIMARY only in Text-only mode (Dec 6 fix 3) | MediaRecorder chunks → 500 ms trailing-silence flush (or 15 s cap) → Whisper (`/api/groq-transcribe`, 8 s timeout; Gemini transcribe 15 s fallback) → `/api/groq-translate` (Groq gpt-oss-120b → OpenRouter ERNIE → Gemini chain, 4 s/leg) → optional voice-over. One heard-final + one translated-final per flush. |
| **Web Speech** (`lib/call-webspeech.ts`) | Last fallback (speaker-side, mic only) | Local recognition → translate → fan out over the data channel (`ws-text`). |

Dispatch (`app/page.tsx` `maybeStartTranslatorFor`): Text only → `startGroqFor`;
spoken modes → `startLiveFor`. `startLiveFor` **ends any Groq session**
(`endGroqFor`) on recovery — "Live always wins". `startGroqFor` refuses to
start while `rec.live` is set.

## 2. Where the ~7 s comes from

The Live leg's text is coupled to its audio: the model generates the
translation by speaking it, in real time, and the output transcription
only finalises when the speech ends. Dec 3 live call: p50 13 s, p95 32 s.
Dec 6 phone retest (room W29Y8U, te→gu, Hear translation): p50 6.8 s,
last turn 7.8 s, 17 heard / 23 translated / 7 played / 0 missed.

The fast REST chain is already measured: Whisper ~0.5–1 s + gpt-oss
~0.5–1 s per turn (`lib/call-groq.ts` header; Dec 6 baseline "0.7–0.9 s"
for the same text). It is simply not running while Live is up.

The lag rescue (`rescuePendingTurns`, 6 s staleness, `LAG_RESCUE_MS`)
already translates heard-final turns through the same
`/api/groq-translate` route — but only 6 s after the heard-final, so it
is a stall repair, not the fast path.

## 3. What each side sees today

- A phone's feed (`transcriptTurns`) holds **only the remote peer's
  turns**: heard (original, toggleable via "Original") + translated.
  The feed row already renders both sides of a turn.
- **Own speech never appears on your own phone.** Live/Groq run
  receiver-side on the peer's phone; the Web Speech speaker-side
  session never records locally — `onMyHeardText` exists in
  `lib/call-webspeech.ts` but is **not wired in `app/page.tsx`**
  (no matches), and `onMyTranslatedText` only fans out to peers.
- In Web Speech mode the peer sees the translation only: on success
  only the translated text is sent (`translated=true`); the original
  is sent only when MT fails/exhausts.
- No path exists today for a listener to send a completed turn back
  to the speaker. The data channel carries `ws-text` (one text,
  translated flag) — no paired heard+translated message type.

## 4. How partial / final transcripts flow today

- **Live**: interim `inputTranscription` chunks accumulate into
  `heardTranscript`; interim `outputTranscription` chunks accumulate
  into `translatedTranscript`. `finished` flag or `turnComplete`
  closes each side (turnComplete closes translated first, then heard).
  `finishTurn` resets both buffers.
- **Groq**: one final heard per flush (no interims); translate once;
  last-2-turns context (`recentContext`, 2 × 120 chars) sent with
  every translate call. A 500 ms pause mid-sentence flushes a
  **fragment**, which is translated as a fragment — the sentence
  buffer does not exist yet. (The Live instruction already tells the
  model to wait for complete sentences; the Groq path has no
  equivalent.)
- **Turn store** (`lib/transcript-turns.ts`): FIFO pairing per peer.
  A heard-final on a turn whose heard is already final opens a NEW
  turn. A translated-final attaches to the oldest open turn with
  heard text and no translation. Dedup: same-peer same-translation
  within 10 s dropped; a final already delivered for different heard
  text within 120 s dropped.
- **Latency measurement** (`lib/call-diag.ts`): `noteHeard` /
  `noteTranslated` pair per peer → `translationLatenciesMs`
  (heard-final → translated-final). No per-engine split. Quality bar
  in the header: p50 < 3 s, p95 < 6 s.

## 5. Gaps vs the requirement

1. **Latency**: the fast REST chain is idle in spoken modes; Live's
   text finalises only after its spoken translation ends (~7 s).
2. **Sentence completion**: Groq flushes on a 500 ms pause and
   translates the fragment immediately. No hold-and-merge for
   mid-sentence pauses; no completeness check.
3. **Both sides see both**: own turns are absent from your own feed;
   the listener never sends the completed pair back.
4. **No per-path latency split**: the diag cannot report fast-path
   p50 vs Live-fallback p50 separately, and nothing records
   pause→text-on-screen (end-to-end).

## 6. Design chosen (to implement)

- **Text leg alongside Live**: in spoken modes start the Groq session
  next to Live (Live first, then Groq — test 1b only requires a `live`
  attempt in spoken modes). Groq is the primary TEXT path;
  `speakTranslation=false` while Live is up (Live owns the voice).
  Live failure flips Groq to voicing; Live recovery demotes Groq to
  text-only (no longer ends it). Text-only mode unchanged (Groq
  primary, no Live). All five Dec 6 fixes, the retry budgets and the
  mode-flip restart are untouched in behaviour.
- **Text ownership**: while a Groq session exists for a peer, Live's
  *translated* patches are suppressed at the page level (its heard
  patches still land, so the turn exists for the 6 s lag rescue if
  Groq's transcribe dies). Live's diag notes are gated the same way,
  so heard/translated counts and latency pairing stay 1:1. When the
  Groq session fails, ownership returns to Live; `turnComplete` in
  `lib/call-live.ts` is reordered to close the heard side before the
  translated side so a resuming in-flight turn lands heard-first.
- **Sentence buffer** (`lib/sentence-buffer.ts`, pure + unit-tested):
  a flushed Groq fragment that does not end in sentence-final
  punctuation (`. ! ? । …`) is held up to 1500 ms; the next flush
  merges into it and re-checks; on expiry it translates as-is.
  Complete sentences translate at once (0 ms added). Long turns
  (≥ 20 words) and 15 s cap flushes count as complete. Held text is
  shown as interim (heard, not final) so the caption keeps moving.
- **Heard refinement** (`lib/transcript-turns.ts`): a heard-final
  that overlaps the existing heard-final text of the same sentence
  (word overlap ≥ 50% of the shorter, or containment) updates the
  turn in place instead of opening a duplicate turn — this is what
  lets Live's heard and Groq's Whisper heard share one turn.
- **Both sides see both**: when a peer turn's translated-final lands
  (Live / Groq / rescue), the listener sends the completed pair back
  over the data channel as a new `peer-turn` message
  (`lib/peer.ts`); the speaker records it as an own turn
  (peerId = self, label "You") with heard + translated, final at
  once. Sent once per turn (guard set). No send-back of a send-back
  (receiver path never re-sends). Group guard: a peer-turn whose
  heard text matches a final own turn from the last 10 s is ignored.
  Web Speech mode: wire `onMyHeardText` (own turn, heard) and send
  the original alongside the translation, so the peer sees both and
  the speaker sees their own turn locally.
- **Latency split** (`lib/call-diag.ts`): `noteHeard` /
  `noteTranslated` take an optional path (`groq` | `live` |
  `rescue` | `ws`); latencies land in the legacy array AND in
  per-path arrays (`groqLatenciesMs`, `liveLatenciesMs`). The Groq
  session also reports pause→translated-final (end-to-end) via a new
  `onTurnLatency` callback into `fastPathLatenciesMs`. Legacy array
  and summary shape unchanged.
- **Risks / honest limits**:
  - Running Live + Groq together doubles the per-turn work on the
    listener's phone (MediaRecorder + Whisper calls alongside the
    Live socket). Accepted for the latency win.
  - If Groq's transcribe legs die while Live is healthy, up to 3
    turns show heard immediately and translate late via the 6 s
    rescue (or when Groq's 3-failure budget flips ownership back to
    Live). Bounded; the existing Groq retry (fix 1) re-arms the leg.
  - A sentence in flight at the exact moment the Groq text leg
    (re)starts loses its head (Groq only records from its start).
    Same class as today's mode-switch restart tail loss.
  - Voice and text may differ slightly in wording (Live speaks its
    own translation; the feed shows Groq's). They already can today
    (rescue text vs Live voice).
