/**
 * v5-latency.ts — pure helpers for the Dec 11 latency-first
 * interpreter upgrade (user steering: "get this to real time as
 * close as possible to translate instantly — that's the key").
 *
 * Everything here is pure / dependency-free so it unit-tests in
 * plain node (tests/unit/v5-latency.test.mjs):
 * - speculative partial-translation gate (when a Live partial is
 *   worth translating before the turn flushes),
 * - first-clause splitter (speak the first complete clause of a
 *   streaming translation while the rest still generates),
 * - both-sides conversation-context builder (compact, speaker
 *   tagged, precomputed off the critical path),
 * - SSE delta parser (Groq streaming chat completions) and the
 *   NDJSON stream parser for /api/v4/translate stream mode,
 * - first-success race (parallel STT legs, loser aborted),
 * - voice-queue condense decision (catch-up speaking).
 */

// ----------------------------------------------------------------
// A. Speculative partial translation gate
// ----------------------------------------------------------------

/** Minimum gap between speculative translate calls (one engine).
 * Dec 11 fix round (D7): the gap is enforced ACROSS turns too —
 * resetSpeculativeTurn no longer zeroes lastAtMs, so a partial
 * 200 ms after the previous turn's speculative call cannot fire.
 * Dec 12 STT fix: 1100 -> 700 ms so the rolling translation
 * keeps pace with the rolling partials (the per-minute cap
 * below is the real rate guard; the gap only de-dupes bursts). */
export const SPEC_MIN_GAP_MS = 300; // Dec 20: 450->300 pickup, cap unchanged // Dec 13 parity: 700 -> 450 (caption target 400-700 ms; cap below is the quota guard)
/** Rolling cap on speculative calls per minute (one engine).
 * Astra fix Dec 20 22:11 (Rakesh approved): provider speculative
 * translation is 0 RPM for ALL participants. Dec 20 21:19 the
 * shared Groq gpt-oss-120b 10 RPM budget was exhausted and even
 * 1/min/engine speculation (2/min both directions) competed with
 * finals, which then 429-dropped. Interim heard text is local
 * only (STT partials + validation gateway, no provider POST);
 * the whole 10 RPM concept budget belongs to finals (8/min)
 * + bounded retries (2/min) — see the final scheduler below.
 * shouldSpeculate stays as the pure gate so re-enabling is a
 * one-constant change, but its default cap is now 0 and
 * speculativeMaxPerMin returns 0 at every participant count. */
export const SPEC_MAX_PER_MIN = 0;
export const SPEC_GROUP_DISABLE_PARTICIPANTS = 3;
export const SPEC_429_SHED_MS = 60_000;

/** Speculative budget for a call of `participants` people.
 * Astra Dec 20: always 0 — finals own the provider budget. */
export function speculativeMaxPerMin(participants: number): number {
  void participants;
  return 0;
}
/** A partial needs at least this many words (or a clause-ending
 * punctuation mark) before it is worth translating. */
export const SPEC_MIN_WORDS = 3;
/** …and at least this many NEW words since the last speculative
 * call (a clause boundary also re-arms it), so we never pay a
 * request to re-translate nearly the same text. */
export const SPEC_MIN_NEW_WORDS = 1; // Dec 13 parity (was 2)

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

const CLAUSE_END_RE = /[.!?…।]\s*$|[,;:]\s*$/;

export interface SpeculativeGateState {
  /** Text of the last speculative call ("" = none this turn). */
  lastText: string;
  /** When the last speculative call started (ms epoch, 0 = none). */
  lastAtMs: number;
  /** Start times of speculative calls in the last minute. */
  callTimesMs: number[];
  /** Speculative is shed until this time (429 backoff). */
  shedUntilMs: number;
}

export function newSpeculativeGateState(): SpeculativeGateState {
  return { lastText: "", lastAtMs: 0, callTimesMs: [], shedUntilMs: 0 };
}

/**
 * Decide whether the current partial/final-so-far text should be
 * speculatively translated NOW. Pure: the caller owns the state
 * and records the call (recordSpeculativeCall) when it fires.
 */
export function shouldSpeculate(
  text: string,
  state: SpeculativeGateState,
  nowMs: number,
  opts?: { maxPerMin?: number },
): boolean {
  const maxPerMin = opts?.maxPerMin ?? SPEC_MAX_PER_MIN;
  if (maxPerMin <= 0) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (nowMs < state.shedUntilMs) return false;
  if (trimmed === state.lastText.trim()) return false;
  const words = countWords(trimmed);
  const clauseEnded = CLAUSE_END_RE.test(trimmed);
  // Dec 13 parity: the FIRST speculative of a turn fires at 2
  // words (host te partials arrive slower/shorter than guest
  // en — 9 vs 17 speculative in the 16:53 log); later ones
  // keep the 3-word bar so rolling re-translation stays cheap.
  const minWords = state.lastText ? SPEC_MIN_WORDS : 2;
  if (words < minWords && !clauseEnded) return false;
  if (state.lastAtMs > 0 && nowMs - state.lastAtMs < SPEC_MIN_GAP_MS) return false;
  const recent = state.callTimesMs.filter((t) => nowMs - t < 60_000);
  if (recent.length >= maxPerMin) return false;
  if (state.lastText) {
    const newWords = words - countWords(state.lastText);
    // Re-translate only when meaning moved: >=2 new words, or a
    // clause just closed (the clause is now translatable whole).
    if (newWords < SPEC_MIN_NEW_WORDS && !clauseEnded) return false;
    // A rewrite that SHRANK the text (Live revising) is not new
    // meaning unless a clause closed.
    if (newWords < 0 && !clauseEnded) return false;
  }
  return true;
}

export function recordSpeculativeCall(
  state: SpeculativeGateState,
  text: string,
  nowMs: number,
): void {
  state.lastText = text;
  state.lastAtMs = nowMs;
  state.callTimesMs = state.callTimesMs.filter((t) => nowMs - t < 60_000);
  state.callTimesMs.push(nowMs);
}

/** Reset the per-turn part of the gate (new turn window). The
 * rolling minute cap, any 429 shed, AND the last-call time
 * survive across turns (D7: the minimum gap is a rate limit,
 * not a per-turn nicety — zeroing lastAtMs let the next turn's
 * first partial speculate 200 ms after the previous call). */
export function resetSpeculativeTurn(state: SpeculativeGateState): void {
  state.lastText = "";
}

/**
 * Dec 11 fix round (D3): the guards a speculative partial must
 * pass IN ADDITION to shouldSpeculate — the same guards the
 * final turn passes in deliverHeardTurn. Before this, a
 * filler-only partial ("um um um um") cost a translate POST
 * (guest-stall contract: filler = 0 POSTs) and a pure
 * target-language partial burned Groq budget translating
 * English into English. Code-switched partials are exempt from
 * the same-language block exactly as finals are, and a partial
 * carrying Roman Telugu/Gujarati markers (D5) is never treated
 * as pure target language. Returns the block reason, or null
 * when speculative translation may proceed. Pure: the caller
 * supplies isFillerOnly (lib/peer.ts) and the marker check
 * (lib/v5-lid.ts) so this module stays dependency-free.
 */
export function speculativeBlockedReason(opts: {
  fillerOnly: boolean;
  detectedLang: string | null;
  targetLang: string;
  codeSwitch: boolean;
  romanTeGuMarkers: boolean;
  /** Dec 13 parity: the partial carries non-Latin source script
   * (Telugu/Hindi/Gujarati glyphs) — LID calling it the target
   * language is a mis-tag, not same-language speech, and must
   * not strip the host's speculative translation. */
  hasSourceScript?: boolean;
}): string | null {
  if (opts.fillerOnly) return "filler-only";
  if (
    opts.detectedLang !== null &&
    opts.detectedLang === opts.targetLang &&
    !opts.codeSwitch &&
    !opts.romanTeGuMarkers &&
    !opts.hasSourceScript
  ) {
    return "same-language";
  }
  return null;
}

// ----------------------------------------------------------------
// D. First-clause splitter (clause TTS)
// ----------------------------------------------------------------

/** A clause worth speaking early: sentence end, or a comma /
 * semicolon boundary with enough words behind it that the
 * fragment stands on its own. */
export const CLAUSE_MIN_WORDS = 5;
export const CLAUSE_MIN_CHARS = 24;

const SENTENCE_END_RE = /[.!?…।](?=\s|$)/g;
const CLAUSE_END_CHARS_RE = /[,;:—](?=\s|$)/g;

/**
 * Find the first complete clause in `text` starting the search
 * at `fromIndex` (chars already spoken). Returns the clause and
 * the index just past it, or null when no clause is complete
 * yet. A sentence end always closes a clause (even short —
 * "Yes." is speakable); a comma/semicolon closes one only when
 * the clause is substantial (>= CLAUSE_MIN_WORDS words and
 * >= CLAUSE_MIN_CHARS chars) so we never voice a fragment like
 * "Well," on its own. The boundary must not be the very end of
 * the available text for comma clauses — more text must already
 * exist past it, proving the clause really ended there (a
 * streaming model may still revise a trailing comma).
 */
export function nextClause(
  text: string,
  fromIndex = 0,
): { clause: string; endIndex: number } | null {
  const slice = text.slice(fromIndex);
  if (!slice.trim()) return null;
  let best: { clause: string; endIndex: number } | null = null;
  for (const re of [SENTENCE_END_RE, CLAUSE_END_CHARS_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(slice)) !== null) {
      const end = m.index + m[0].length;
      const clause = slice.slice(0, end).trim();
      const isSentence = re === SENTENCE_END_RE;
      const hasMoreText = slice.slice(end).trim().length > 0;
      if (!isSentence) {
        if (!hasMoreText) continue;
        if (countWords(clause) < CLAUSE_MIN_WORDS) continue;
        if (clause.length < CLAUSE_MIN_CHARS) continue;
      }
      if (!clause) continue;
      if (!best || end < best.endIndex - fromIndex) {
        best = { clause, endIndex: fromIndex + end };
      }
      break; // first boundary of this kind is the candidate
    }
  }
  return best;
}

/**
 * The unspoken remainder of a final translation after clause(s)
 * were already voiced from the interim stream. If the final
 * still starts with what was spoken (the common case — the
 * stream only appended), the remainder is the exact suffix.
 * If the final was REVISED (fallback reset / model rewrite —
 * it no longer starts with the spoken prefix), the WHOLE final
 * is the remainder: the replacement opening clause must be
 * voiced (Dec 11 fix round, D4 — the old rule spoke only after
 * the final's first clause, so the opening meaning was heard
 * only in the abandoned wording, or not at all if that clause
 * had not actually played yet). The caller clears any queued
 * (not yet playing) abandoned clause parts first
 * (finalRevisesSpokenPrefix), so the only possible repeat is a
 * clause that already audibly played — correctness of the
 * opening over a rare repeat, on a rare reset path. Returns ""
 * when nothing remains.
 */
export function unspokenRemainder(finalText: string, spokenPrefix: string): string {
  const final = finalText.trim();
  const spoken = spokenPrefix.trim();
  if (!spoken) return final;
  if (!final) return "";
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  if (norm(final).startsWith(norm(spoken))) {
    return norm(final).slice(norm(spoken).length).trim();
  }
  return final;
}

/** True when the final translation no longer starts with the
 * prefix already clause-voiced from the stream (reset/rewrite).
 * The caller uses this to drop queued abandoned clause parts
 * before enqueueing the whole-final remainder (D4). */
export function finalRevisesSpokenPrefix(finalText: string, spokenPrefix: string): boolean {
  const final = finalText.trim();
  const spoken = spokenPrefix.trim();
  if (!spoken || !final) return false;
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  return !norm(final).startsWith(norm(spoken));
}

// ----------------------------------------------------------------
// E. Both-sides conversation context
// ----------------------------------------------------------------

export interface ContextTurnLike {
  peerId: string;
  heard: string;
  translated: string;
  final: boolean;
  sameLanguage?: boolean;
}

/**
 * Build the compact both-sides context the page pushes to the
 * engines on turn final (off the critical path — precomputed,
 * zero added roundtrips). Last `maxTurns` completed turns from
 * BOTH sides, speaker-tagged, heard => translated. Same-language
 * turns contribute their heard line only. The route additionally
 * caps at the last 7 lines / 220 chars per line.
 */
export function buildConversationContext(
  turns: ContextTurnLike[],
  myPeerId: string | null,
  opts?: { maxTurns?: number; perSideChars?: number },
): string[] {
  // Dec 13 fine-tune (meaning + context): wider window and
  // wider sides than the Dec 11 compact cut (4 turns x 38
  // chars/side truncated names, numbers and — Telugu/Hindi
  // being verb-final — the verb itself, so pronouns and
  // references resolved against a sentence with its meaning
  // cut off). Truncation now keeps head AND tail. A trailing
  // glossary line pins names/numbers heard so far so the
  // next turn renders them identically.
  const maxTurns = opts?.maxTurns ?? 6;
  const perSide = opts?.perSideChars ?? 80;
  const clip = (t: string): string => {
    const text = t.trim();
    if (text.length <= perSide) return text;
    const head = Math.ceil(perSide * 0.55);
    const tail = perSide - head - 1;
    return `${text.slice(0, head)}…${text.slice(-tail)}`;
  };
  const done = turns.filter(
    (t) => t.final && t.heard.trim() && (t.translated.trim() || t.sameLanguage),
  );
  const lines = done.slice(-maxTurns).map((t) => {
    const who = myPeerId !== null && t.peerId === myPeerId ? "Me" : "Peer";
    const heard = clip(t.heard);
    if (t.sameLanguage || !t.translated.trim()) return `[${who}] ${heard}`;
    return `[${who}] ${heard} => ${clip(t.translated)}`;
  });
  const glossary = extractContextGlossary(done.slice(-8));
  if (glossary.length > 0) lines.push(`[Names/numbers: ${glossary.join(", ")}]`);
  return lines;
}

/** Names (capitalised, not sentence-initial filler) and
 * number tokens from recent final turns, deduped in hearing
 * order, capped — the rolling glossary the interpreter
 * prompt pins. Pure; exported for tests. */
export function extractContextGlossary(
  turns: Pick<ContextTurnLike, "heard" | "translated">[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (tok: string) => {
    const key = tok.toLowerCase();
    if (!seen.has(key) && out.length < 12) {
      seen.add(key);
      out.push(tok);
    }
  };
  for (const t of turns) {
    for (const side of [t.heard, t.translated]) {
      const words = side.trim().split(/\s+/).filter(Boolean);
      words.forEach((raw, i) => {
        const tok = raw.replace(/^[("“']|[)"”'.,!?;:।]+$/g, "");
        if (!tok) return;
        if (/\d/.test(tok)) push(tok);
        else if (i > 0 && /^[A-Z][a-z]{2,}$/.test(tok)) push(tok);
      });
    }
  }
  return out;
}

// ----------------------------------------------------------------
// B. Stream parsers (Groq SSE + translate-route NDJSON)
// ----------------------------------------------------------------

/**
 * Incremental parser for OpenAI-style SSE chat streams (Groq):
 * feed raw chunks, get back the delta content strings. Handles
 * lines split across chunks, `data: [DONE]`, keep-alive
 * comments, and reasoning deltas (ignored — only `content`
 * counts; gpt-oss streams reasoning separately and it must
 * never reach the transcript).
 */
export function createSseDeltaParser(): {
  push(chunk: string): string[];
  flush(): string[];
} {
  let buffer = "";
  const parseLine = (raw: string, deltas: string[]): void => {
    const line = raw.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    try {
      const data = JSON.parse(payload) as {
        choices?: Array<{ delta?: { content?: unknown } }>;
      };
      const content = data.choices?.[0]?.delta?.content;
      if (typeof content === "string" && content) deltas.push(content);
    } catch {
      /* a malformed SSE line is skipped, never fatal */
    }
  };
  return {
    push(chunk: string): string[] {
      buffer += chunk;
      const deltas: string[] = [];
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        parseLine(buffer.slice(0, idx), deltas);
        buffer = buffer.slice(idx + 1);
      }
      return deltas;
    },
    /** Dec 11 fix round (D7): parse a final line that arrived
     * WITHOUT a trailing newline — the old parser dropped it,
     * losing the stream's last delta. Call once at stream end. */
    flush(): string[] {
      const deltas: string[] = [];
      if (buffer.trim()) parseLine(buffer, deltas);
      buffer = "";
      return deltas;
    },
  };
}

export type TranslateStreamEvent =
  | { t: "delta"; text: string }
  | { t: "reset" }
  | { t: "done"; via: string; translated?: string }
  | { t: "error"; error: string; status?: number; retryAfterMs?: number };

/**
 * Incremental parser for the /api/v4/translate NDJSON stream:
 * one JSON event per line. `reset` means the streamed partial
 * was abandoned (mid-stream upstream failure) and the fallback
 * leg's text replaces it — the client keeps the partial on
 * screen until the replacement lands.
 */
export function createNdjsonEventParser(): {
  push(chunk: string): TranslateStreamEvent[];
  flush(): TranslateStreamEvent[];
} {
  let buffer = "";
  const parseLine = (raw: string, events: TranslateStreamEvent[]): void => {
    const line = raw.trim();
    if (!line) return;
    try {
      const data = JSON.parse(line) as TranslateStreamEvent;
      if (data && typeof data === "object" && typeof data.t === "string") {
        events.push(data);
      }
    } catch {
      /* skip malformed line */
    }
  };
  return {
    push(chunk: string): TranslateStreamEvent[] {
      buffer += chunk;
      const events: TranslateStreamEvent[] = [];
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        parseLine(buffer.slice(0, idx), events);
        buffer = buffer.slice(idx + 1);
      }
      return events;
    },
    /** Dec 11 fix round (D7): parse a final event line without
     * a trailing newline (see the SSE parser's flush). */
    flush(): TranslateStreamEvent[] {
      const events: TranslateStreamEvent[] = [];
      if (buffer.trim()) parseLine(buffer, events);
      buffer = "";
      return events;
    },
  };
}

/**
 * Assemble a streamed translation from events: deltas append,
 * reset clears the assembly (the fallback replaces it whole).
 * Returns the assembled text + via, or null on an error event /
 * empty assembly. Pure — the client feeds it incrementally for
 * interim display and once at the end for the final.
 */
export function assembleStreamEvents(events: TranslateStreamEvent[]): {
  text: string;
  via: string | null;
  error: string | null;
  status?: number;
} {
  let text = "";
  let via: string | null = null;
  let error: string | null = null;
  let status: number | undefined;
  for (const e of events) {
    if (e.t === "delta") text += e.text;
    else if (e.t === "reset") text = "";
    else if (e.t === "done") via = e.via;
    else if (e.t === "error") {
      error = e.error;
      status = e.status;
    }
  }
  return { text, via, error, status };
}

// ----------------------------------------------------------------
// C. First-success race (parallel STT legs)
// ----------------------------------------------------------------

export interface RaceLeg<T> {
  name: string;
  /** Run the leg; resolve with a result, or null for "this leg
   * failed / produced nothing". The signal aborts when another
   * leg wins (or the race is abandoned). */
  run: (signal: AbortSignal) => Promise<T | null>;
}

/**
 * Race legs in parallel; the first non-null result wins and the
 * losers are aborted. Resolves null only when EVERY leg failed.
 * A leg that throws counts as failed, never crashes the race.
 */
export async function raceFirstSuccess<T>(
  legs: Array<RaceLeg<T>>,
): Promise<{ name: string; value: T } | null> {
  if (legs.length === 0) return null;
  const controllers = legs.map(() => new AbortController());
  return new Promise((resolve) => {
    let remaining = legs.length;
    let settled = false;
    legs.forEach((leg, i) => {
      void (async () => {
        let value: T | null = null;
        try {
          value = await leg.run(controllers[i].signal);
        } catch {
          value = null;
        }
        if (settled) return;
        if (value !== null) {
          settled = true;
          controllers.forEach((c, j) => {
            if (j !== i) {
              try {
                c.abort();
              } catch {
                /* already aborted */
              }
            }
          });
          resolve({ name: leg.name, value });
          return;
        }
        remaining -= 1;
        if (remaining === 0) {
          settled = true;
          resolve(null);
        }
      })();
    });
  });
}

// ----------------------------------------------------------------
// F. Voice-queue catch-up condense
// ----------------------------------------------------------------

/** At this many complete voice-overs waiting, join them into
 * one utterance (text stays full in the transcript) instead of
 * speaking turn-by-turn behind the conversation. */
export const VOICE_CONDENSE_MIN_PENDING = 3;

export function shouldCondenseVoiceQueue(pendingCompleteCount: number): boolean {
  return pendingCompleteCount >= VOICE_CONDENSE_MIN_PENDING;
}

/** Join queued voice-over texts into one speakable utterance. */
export function joinVoiceTexts(texts: string[]): string {
  return texts
    .map((t) => t.trim())
    .filter(Boolean)
    .join(" ");
}

// ----------------------------------------------------------------
// Code-mixing (Dec 11 user requirement): whatever language pair
// is selected, the speaker may mix languages in one sentence —
// Hindi with English words (Hinglish, Roman or Devanagari),
// English with Hindi/Telugu/Gujarati words, etc. Transcription
// legs run auto/multilingual (Live languageCodes: [], Whisper
// language omitted, OpenRouter prompt preserves mixed words);
// this shared prompt makes every translate leg — final,
// speculative, rescue, Groq fallback — understand the whole
// mixed utterance and render its exact meaning in the target.
// One builder so the two routes can never drift apart.
// ----------------------------------------------------------------

export function buildInterpreterPrompt(
  fromName: string,
  toName: string,
  contextBlock = "",
): string {
  // Dec 13 translation-quality round (Hindi host / Gujarati
  // guest phone test): output in ONLY the target language and
  // script even when the input code-mixes; speaker gender and
  // person preserved from the utterance/context, never
  // defaulted masculine (guest બોલી feminine rendered
  // "बोलता हूँ"); never invent words/names or tack on trailing
  // words (the stray इंदू). Deterministic net for the same
  // classes: lib/translation-quality.ts, applied by both
  // translate routes to every leg's output.
  return `Live interpreter: translate spoken ${fromName} into ${toName}, meaning/tone, never word-for-word. Speaker may mix languages in one sentence (Hinglish etc) or switch: render exact meaning in ONLY ${toName} language/script, keep names/numbers exactly, leave no fragment untranslated unless a name; never transliterate/romanize (ayinda/ela undi are not English — render meaning; Telugu/Hindi/Gujarati output in that script, never Latin). Never drop negation, numbers, names, or the final verb; idioms render by meaning (కడుపులో ఎలుకలు=very hungry); preserve speaker gender/person, never default masculine (બોલી/રહી છું=feminine: Hindi बोलती/रही हूँ not बोलता/रहा हूँ; నేను=I: రాను/వస్తాను); never invent words/names or add trailing words. Context for pronouns. ONLY new input; output ONLY the translation. Non-speech: empty.${contextBlock}`;
}

// ----------------------------------------------------------------
// Dec 11 fix round — voice gate (D1), rescue bound (D2/D6),
// reasoning_effort 400 discrimination (D7)
// ----------------------------------------------------------------

/**
 * Ordered voice-over gate state (D1). The gate is INITIALISED
 * at session start to the first sequence number the session
 * will create (turn sequences start at 1), and a skip NEVER
 * moves it: skipping records the sequence as "will never
 * speak" and the drain advances past it only when the gate
 * reaches it. The old lazy init (`if null, gate = seq`) let a
 * silent seq2 terminate while seq1 was still translating, jump
 * the gate to 2, drain to 3, and orphan seq1's voice forever —
 * translation shown, never spoken, turn never delivered.
 */
export interface VoiceGateState {
  nextSeq: number;
  skipped: Set<number>;
}

export function newVoiceGateState(firstSeq = 1): VoiceGateState {
  return { nextSeq: firstSeq, skipped: new Set<number>() };
}

/** Record that `seq` will never speak. Never jumps the gate
 * forward past outstanding earlier sequences; a sequence the
 * gate has already passed needs no record. */
export function voiceGateSkip(state: VoiceGateState, seq: number): void {
  if (seq >= state.nextSeq) state.skipped.add(seq);
}

/** Advance the gate past every contiguous skipped sequence.
 * Returns how many sequences were advanced past. */
export function voiceGateAdvanceSkipped(state: VoiceGateState): number {
  let advanced = 0;
  while (state.skipped.has(state.nextSeq)) {
    state.skipped.delete(state.nextSeq);
    state.nextSeq += 1;
    advanced += 1;
  }
  return advanced;
}

/** Max simultaneous page-rescue translate POSTs (D6). Parallel
 * catch-up without a cap meant N pending turns = N simultaneous
 * POSTs against the same Groq key the finals need. */
export const RESCUE_MAX_CONCURRENT = 3;

/**
 * FIFO concurrency limiter: at most `limit` holders at once,
 * waiters granted in arrival order. `release` hands the slot
 * directly to the oldest waiter (active count unchanged) so
 * the bound can never be exceeded by a release/acquire race.
 */
export function createConcurrencyLimiter(limit: number): {
  acquire(): Promise<void>;
  release(): void;
  active(): number;
} {
  let activeCount = 0;
  const waiters: Array<() => void> = [];
  return {
    acquire(): Promise<void> {
      if (activeCount < limit) {
        activeCount += 1;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        waiters.push(() => {
          // Slot handed over by release(); activeCount already
          // counts this holder.
          resolve();
        });
      });
    },
    release(): void {
      const next = waiters.shift();
      if (next) {
        next();
      } else if (activeCount > 0) {
        activeCount -= 1;
      }
    },
    active(): number {
      return activeCount;
    },
  };
}

/**
 * Dec 11 fix round (D2): is this transcript turn rescuable by
 * the page rescue — a heard-FINAL turn with no final
 * translation yet (and, for the lag watchdog, stale enough)?
 * Deliberately takes NO declared-language input: the old
 * `from === to` early-return meant a code-mixed turn with both
 * sides declared the same language could never be rescued and
 * sat in "Translating…" indefinitely. A pending heard-final
 * turn was being translated by definition, whatever pair was
 * declared; the rescue always runs from:"auto".
 */
// ----------------------------------------------------------------
// Stale "Translating…" watchdog (Dec 20 21:19: both phones stuck)
// ----------------------------------------------------------------

/** Interim heard with no patch this long: the engine died or its
 * final was dropped — promote to heard-final and rescue (bounded),
 * never spin in "Translating…" forever. */
export const STALE_INTERIM_MS = 8_000;
/** Heard-final hard deadline: rescue attempts/backoff/429 parks
 * are bounded inside this; past it the turn is terminal failed. */
export const STALE_HEARD_FINAL_MS = 45_000;
/** My own synced turn (listener owns rescue): if no translated
 * final syncs back within this, my copy fails terminally instead
 * of spinning — the listener's late final can still land first. */
export const STALE_OWN_TURN_MS = 30_000;
/** Shown interim translation with no final this long: close the
 * turn on the shown text (held-final semantics), never spin. */
export const STALE_SHOWN_TRANSLATION_MS = 15_000;

/** Heard-final (or interim) with no translation this long is
 * visibly Delayed — never a silent indefinite "Translating…".
 * The job keeps retrying/rescuing behind the Delayed state. */
export const DELAYED_TURN_MS = 4_000;

export type StaleTurnAction =
  | "none"
  | "delayed" // visible Delayed state; rescue/retry continues
  | "promote-and-rescue" // interim -> heard-final, bounded rescue
  | "close-shown" // interim translation shown -> final on shown text
  | "fail"; // terminal failed (retry UI), never infinite

/**
 * Decide the watchdog action for one open turn. Pure: the page
 * supplies last-activity (last patch time for the turn) and
 * whether this phone owns rescue for it (peer turn) or not
 * (my synced turn). Terminal states never act.
 */
export function staleTurnAction(
  turn: {
    final: boolean;
    failed?: boolean;
    guardDropped?: boolean;
    heard: string;
    translated: string;
    heardFinal?: boolean;
    heardFinalAt?: number;
    at: number;
    sameLanguage?: boolean;
    delayed?: boolean;
  },
  opts: { nowMs: number; lastActivityAt: number; ownsRescue: boolean },
): StaleTurnAction {
  if (turn.final || turn.failed || turn.guardDropped || turn.sameLanguage) return "none";
  if (!turn.heard.trim() && !turn.translated.trim()) return "none";
  const idleMs = opts.nowMs - Math.max(opts.lastActivityAt, turn.at);
  if (turn.translated.trim()) {
    return idleMs >= STALE_SHOWN_TRANSLATION_MS ? "close-shown" : "none";
  }
  if (turn.heardFinal) {
    const sinceFinal = opts.nowMs - (turn.heardFinalAt ?? turn.at);
    if (!opts.ownsRescue) {
      if (sinceFinal >= STALE_OWN_TURN_MS) return "fail";
    } else if (sinceFinal >= STALE_HEARD_FINAL_MS) {
      // Rescue owns it until the hard deadline; the bounded
      // rescue normally fails it long before this.
      return "fail";
    }
    // Authoritative job state: past the delay threshold the
    // turn is Delayed (visible), not stuck "Translating…".
    if (sinceFinal >= DELAYED_TURN_MS && !turn.delayed) return "delayed";
    return "none";
  }
  // Interim heard, never finalised.
  if (idleMs >= STALE_INTERIM_MS) {
    return opts.ownsRescue ? "promote-and-rescue" : "fail";
  }
  if (idleMs >= DELAYED_TURN_MS && !turn.delayed) return "delayed";
  return "none";
}

/** Final-translate 429 retry: bounded backoff before each retry
 * (alternate leg requested from the first retry — see
 * lib/call-v4.ts / route alternateLeg). Speculation is shed for
 * the whole window so finals own the RPM budget. */
export const FINAL_429_RETRY_DELAYS_MS = [1500, 4000];
/** Speculative shed window opened when a final starts. */
export const FINAL_SPEC_SHED_MS = 8000;

// ----------------------------------------------------------------
// Astra Dec 20: final-translate scheduler (8 finals + 2 retries
// of the shared 10 RPM concept budget; speculation 0). One
// scheduler per DEVICE (module singleton below) shared by every
// engine instance + the page rescue, so parallel detached finals
// and rescues cannot burst past the budget together. Finals run
// before queued retries (priority), FIFO within a kind, at most
// FINAL_MAX_CONCURRENT provider calls in flight. A job over its
// rolling-minute budget WAITS for the oldest slot to expire —
// it is never dropped by the scheduler; the watchdog shows it
// Delayed and, past the hard deadline, terminal failed, and a
// late final still reconciles the failed row (transcript-turns).
// Cross-device coordination is impossible client-side (two
// phones share one provider key): the alternate-leg 429 retry
// + retry-after backoff below is the cross-device net.
// ----------------------------------------------------------------
export const FINAL_BUDGET_PER_MIN = 8;
export const RETRY_BUDGET_PER_MIN = 2;
export const FINAL_MAX_CONCURRENT = 2;
export type FinalJobKind = "final" | "retry";

export interface FinalSchedulerStats {
  finalsLastMin: number;
  retriesLastMin: number;
  queued: number;
  active: number;
}

export function createFinalTranslateScheduler(opts?: {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  finalPerMin?: number;
  retryPerMin?: number;
  maxConcurrent?: number;
}): {
  run<T>(kind: FinalJobKind, job: () => Promise<T>): Promise<T>;
  stats(): FinalSchedulerStats;
} {
  const now = opts?.now ?? (() => Date.now());
  const sleep =
    opts?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const caps: Record<FinalJobKind, number> = {
    final: opts?.finalPerMin ?? FINAL_BUDGET_PER_MIN,
    retry: opts?.retryPerMin ?? RETRY_BUDGET_PER_MIN,
  };
  const maxConcurrent = opts?.maxConcurrent ?? FINAL_MAX_CONCURRENT;
  const startedAt: Record<FinalJobKind, number[]> = { final: [], retry: [] };
  interface Queued {
    kind: FinalJobKind;
    seq: number;
    grant: () => void;
  }
  const queue: Queued[] = [];
  let active = 0;
  let seq = 0;
  const prune = (kind: FinalJobKind): void => {
    const t = now();
    startedAt[kind] = startedAt[kind].filter((x) => t - x < 60_000);
  };
  const budgetWaitMs = (kind: FinalJobKind): number => {
    prune(kind);
    if (startedAt[kind].length < caps[kind]) return 0;
    return Math.max(0, startedAt[kind][0] + 60_000 - now());
  };
  let wakeScheduled = false;
  const pump = (): void => {
    // Finals before retries, FIFO within kind. A budget-blocked
    // head does not block the other kind (separate budgets).
    const ordered = [...queue].sort(
      (a, b) =>
        (a.kind === b.kind ? a.seq - b.seq : a.kind === "final" ? -1 : 1),
    );
    for (const q of ordered) {
      if (active >= maxConcurrent) return;
      const w = budgetWaitMs(q.kind);
      if (w > 0) {
        if (!wakeScheduled) {
          wakeScheduled = true;
          void sleep(Math.min(w, 60_000)).then(() => {
            wakeScheduled = false;
            pump();
          });
        }
        continue;
      }
      queue.splice(queue.indexOf(q), 1);
      active += 1;
      startedAt[q.kind].push(now());
      q.grant();
    }
  };
  return {
    async run<T>(kind: FinalJobKind, job: () => Promise<T>): Promise<T> {
      for (;;) {
        const wait = budgetWaitMs(kind);
        if (wait <= 0 && active < maxConcurrent && queue.length === 0) {
          active += 1;
          startedAt[kind].push(now());
          break;
        }
        if (wait > 0 && queue.length === 0 && active < maxConcurrent) {
          // Over budget: wait out the window, then re-compete.
          // Never drop the final.
          await sleep(Math.min(wait, 60_000));
          continue;
        }
        await new Promise<void>((resolve) => {
          queue.push({ kind, seq: seq++, grant: resolve });
          pump();
        });
        break; // granted by pump (slot + budget already counted)
      }
      // Dec 24 slot-leak: a stalled stream/fetch held a slot
      // forever; 2 leaked = every final+rescue Delayed forever.
      // Job deadline frees slot; late settlement ignored.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const jobPromise = job();
      jobPromise.catch(() => { /* late settlement after deadline */ });
      try {
        return await Promise.race([
          jobPromise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("final-translate job timeout")), 12_000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        active -= 1;
        pump();
      }
    },
    stats(): FinalSchedulerStats {
      prune("final");
      prune("retry");
      return {
        finalsLastMin: startedAt.final.length,
        retriesLastMin: startedAt.retry.length,
        queued: queue.length,
        active,
      };
    },
  };
}

/** The device-wide scheduler every final/rescue shares. */
export const sharedFinalTranslateScheduler = createFinalTranslateScheduler();

/** Parse a provider/route retry-after hint: header seconds or
 * HTTP-date, a JSON retryAfterMs / retry_after field, or a
 * Groq-style "try again in 6.5s" detail string. Null = no hint. */
export function parseRetryAfterMs(
  hint: unknown,
  nowMs: number = Date.now(),
): number | null {
  if (hint === null || hint === undefined) return null;
  if (typeof hint === "number" && Number.isFinite(hint) && hint >= 0) {
    return Math.round(hint);
  }
  if (typeof hint === "object") {
    const o = hint as Record<string, unknown>;
    for (const k of ["retryAfterMs", "retry_after_ms"]) {
      const v = parseRetryAfterMs(o[k], nowMs);
      if (v !== null) return v;
    }
    for (const k of ["retryAfter", "retry_after"]) {
      const v = o[k];
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
        return Math.round(v * 1000);
      }
      const parsed = parseRetryAfterMs(v, nowMs);
      if (parsed !== null) return parsed;
    }
    return null;
  }
  const text = String(hint).trim();
  if (!text) return null;
  const groq = /try again in\s+([0-9]+(?:\.[0-9]+)?)\s*(ms|s|m)\b/i.exec(text);
  if (groq) {
    const n = Number(groq[1]);
    return Math.round(groq[2].toLowerCase() === "ms" ? n : groq[2].toLowerCase() === "m" ? n * 60_000 : n * 1000);
  }
  if (/^[0-9]+(?:\.[0-9]+)?$/.test(text)) return Math.round(Number(text) * 1000);
  const date = Date.parse(text);
  if (Number.isFinite(date)) return Math.max(0, date - nowMs);
  return null;
}

/** Bounded 429 retry delay: the backoff floor, raised to the
 * provider's retry-after when present, capped so a hostile or
 * daily-limit hint cannot park a turn past the watchdog. */
export const FINAL_429_MAX_DELAY_MS = 30_000;
export function final429DelayMs(
  attempt: number,
  retryAfterMs?: number | null,
): number {
  const base =
    FINAL_429_RETRY_DELAYS_MS[
      Math.min(Math.max(attempt, 0), FINAL_429_RETRY_DELAYS_MS.length - 1)
    ] ?? 4000;
  const hinted = retryAfterMs ?? 0;
  return Math.min(Math.max(base, hinted), FINAL_429_MAX_DELAY_MS);
}

// ----------------------------------------------------------------
// Astra Dec 20: bounded turn closure. VAD silence is not the
// only closer: an open turn checkpoints at 6 s (finalize the
// incomplete text as its own turn; speech continues into the
// next window — overlap/mic untouched) and finalizes after
// 2.5 s with interim text but no progress (STT stalled or room
// noise holding the VAD open). Silence + the 15 s hard max
// remain. Pure: the engine tick supplies the measurements.
// ----------------------------------------------------------------
export const TURN_CHECKPOINT_MS = 6_000;
export const TURN_NO_PROGRESS_MS = 2_500;
export type TurnClosureAction =
  | "none"
  | "silence"
  | "checkpoint"
  | "no-progress"
  | "max-age"
  | "roll-silent";
export function turnClosureAction(opts: {
  turnAgeMs: number;
  silentMs: number;
  silenceMs: number;
  maxTurnMs: number;
  hasSpeechOrText: boolean;
  hasInterimText: boolean;
  msSinceProgress: number;
  checkpointMs?: number;
  noProgressMs?: number;
}): TurnClosureAction {
  const checkpointMs = opts.checkpointMs ?? TURN_CHECKPOINT_MS;
  const noProgressMs = opts.noProgressMs ?? TURN_NO_PROGRESS_MS;
  if (!opts.hasSpeechOrText) {
    return opts.silentMs >= opts.silenceMs || opts.turnAgeMs >= opts.maxTurnMs
      ? "roll-silent"
      : "none";
  }
  if (opts.silentMs >= opts.silenceMs) return "silence";
  if (opts.turnAgeMs >= opts.maxTurnMs) return "max-age";
  if (opts.turnAgeMs >= checkpointMs) return "checkpoint";
  if (opts.hasInterimText && opts.msSinceProgress >= noProgressMs) {
    return "no-progress";
  }
  return "none";
}

export function isRescuableHeardFinal(
  turn: {
    id?: string;
    peerId: string;
    final: boolean;
    heard: string;
    heardFinal?: boolean;
    heardFinalAt?: number;
    at: number;
    guardDropped?: boolean;
  },
  peerId: string,
  nowMs: number,
  staleMs?: number,
): boolean {
  if (turn.peerId !== peerId || turn.final) return false;
  // Dec 11 hold fix round 2 (D5): a terminal guard drop stays
  // dropped — rescue must never resurrect it (or burn a POST).
  if (turn.guardDropped) return false;
  // Dec 11 hold fix round 2 (D3): a synced copy (`sync-…`, the
  // speaker's own turn mirrored from the listener's phone) is
  // never rescued here — this phone would translate it into the
  // SPEAKER's own language (wrong direction) and sync the wrong
  // result back. The listener's phone owns the rescue and syncs
  // the final here.
  if (turn.id !== undefined && turn.id.startsWith("sync-")) return false;
  if (!turn.heard.trim()) return false;
  if (!turn.heardFinal) return false;
  if (staleMs !== undefined && nowMs - (turn.heardFinalAt ?? turn.at) < staleMs) {
    return false;
  }
  return true;
}

/**
 * Dec 11 fix round (D7): retry-without-reasoning_effort only
 * when the upstream 400 actually names the parameter. Any
 * other 400 (bad model, oversized input, …) would fail the
 * retry identically and double that leg's cost for nothing.
 * `body` is the parsed JSON error body or raw text; an
 * unparseable/empty body is NOT distinguishable, so no retry.
 */
export function isReasoningEffortRejection(status: number, body: unknown): boolean {
  if (status !== 400) return false;
  const text =
    typeof body === "string"
      ? body
      : body !== null && body !== undefined
        ? JSON.stringify(body)
        : "";
  return /reasoning_effort/.test(text);
}

// ----------------------------------------------------------------
// Dec 11 hold round (phone test 5:32pm): one truthful banner,
// full-volume translation TTS, voice-queue watchdog.
// ----------------------------------------------------------------

/** Translation TTS loudness (both sides reported very low).
 * speechSynthesis volume is capped at 1 — there is no gain above
 * it — so every utterance pins volume=1 explicitly instead of
 * relying on a default a ducked/interrupted iOS session may not
 * honour. The raw remote voice ducks UNDER it to RAW_DUCKED_VOLUME
 * (page syncRemoteAudioDuck); ducking never touches the TTS. */
export const TRANSLATION_TTS_VOLUME = 1;
export const RAW_DUCKED_VOLUME = 0.2;

export type StatusBannerMode = "call" | "text" | "translated" | "moderated";

/** Is translation actually quiet? Remote speech arrived recently
 * but no translation final landed for the threshold. The old
 * signal was "no translation AUDIO for 10s" — in Read-translation
 * (text) mode translation never speaks, so the quiet note fired
 * permanently ~10s into every text call and contradicted the
 * real-time banner (Dec 11 screenshot: both at once). */
export const TRANSLATION_QUIET_MS = 12_000;
export function isTranslationQuiet(opts: {
  nowMs: number;
  lastTranslationFinalMs: number;
  lastRemoteSoundMs: number;
  connectedMs: number;
  quietMs?: number;
  /** Dec 11 hold fix round 2 (D7): last interim heard growth.
   * A long sentence still being spoken (interims still landing)
   * is not a stall, however long since the last final — the old
   * signal false-alarmed mid-sentence. */
  lastHeardInterimMs?: number;
}): boolean {
  const quietMs = opts.quietMs ?? TRANSLATION_QUIET_MS;
  if (opts.lastRemoteSoundMs <= 0) return false;
  if (opts.nowMs - opts.lastRemoteSoundMs > quietMs) return false; // peer silent, not stalled
  if (
    opts.lastHeardInterimMs !== undefined &&
    opts.lastHeardInterimMs > opts.lastTranslationFinalMs &&
    opts.nowMs - opts.lastHeardInterimMs < Math.min(quietMs, 6_000)
  ) {
    return false; // sentence still forming — not quiet
  }
  const since = opts.nowMs - Math.max(opts.lastTranslationFinalMs, opts.connectedMs);
  return since > quietMs;
}

/** THE single status banner, derived from actual state. Exactly
 * one message renders: failure/quiet states override the mode's
 * real-time claim instead of contradicting it in a second box. */
export function deriveStatusBanner(opts: {
  mode: StatusBannerMode;
  translationQuiet: boolean;
  liveFailed: boolean;
  chainDead: boolean;
}): { text: string; kind: "ok" | "quiet" | "failed" } {
  if (opts.mode === "call") {
    return { text: "You're hearing their original voice — no translation in this mode.", kind: "ok" };
  }
  if (opts.chainDead || opts.liveFailed) {
    // Dec 11 hold fix round 2 (D7): say only what is true.
    // chainDead fails the raw voice OPEN in every mode (Dec 6),
    // and text mode hears the raw voice anyway — "hearing them
    // directly" is true there. liveFailed without chainDead in
    // translated/moderated leaves the raw voice MUTED by design,
    // so the old text lied in exactly those modes.
    if (opts.chainDead || opts.mode === "text") {
      return {
        text: "Translation stopped right now — you're hearing them directly. Tap Retry translation above.",
        kind: "failed",
      };
    }
    return {
      text: "Translation stopped right now — in this mode their voice is muted until it restarts. Tap Retry translation above, or switch to Original voice.",
      kind: "failed",
    };
  }
  if (opts.translationQuiet) {
    // Text mode hears the raw voice; translated/moderated mute it,
    // so "hearing them directly" would be a lie there.
    return {
      text:
        opts.mode === "text"
          ? "Hearing them directly — translation is quiet right now. Turns still land in the transcript when it catches up."
          : "Translation is quiet right now — turns still land in the transcript when it catches up.",
      kind: "quiet",
    };
  }
  if (opts.mode === "text") {
    return { text: "You're hearing them and reading the translation in real time.", kind: "ok" };
  }
  if (opts.mode === "translated") {
    return { text: "You're hearing and reading the translation in real time.", kind: "ok" };
  }
  return {
    text: "You're taking turns — hearing the translation when it's your turn to listen.",
    kind: "ok",
  };
}

/** Voice-queue watchdog (host voice stopped after a few minutes):
 * speech is queued but the drain made no progress past the
 * threshold — an utterance whose onend never fired (iOS cancel /
 * interruption), a paused synth, or a gate waiting on a sequence
 * that will never enqueue. Recovery (engine): cancel+resume the
 * synth ONLY when an utterance is wedged past its expected
 * duration, advance a dead gate, re-drain through the single
 * drain guard. The call itself is never dropped.
 *
 * Dec 11 hold fix round 2 (D2): progress means utterance
 * COMPLETION only — enqueues must never reset the clock (a
 * wedged queue with finals arriving every <15 s, the normal
 * fast-exchange path, masked the watchdog indefinitely). A
 * legitimate long utterance is exempt until its expected
 * duration (chars-based) plus the stall threshold has passed,
 * so recovery never cuts real speech mid-sentence — including a
 * condensed multi-turn joined utterance, whose expected
 * duration scales with its full text. */
export const VOICE_QUEUE_STALL_MS = 15_000;
/** Expected spoken duration for an utterance: ~10 chars/s is a
 * conservative floor for rate-1 synthesis across hi/te/gu/en,
 * plus a fixed start/pause allowance. Deliberately generous —
 * the watchdog must prefer late recovery over cancelling speech. */
export function estimateUtteranceMs(text: string): number {
  return Math.max(1_500, Math.ceil(text.trim().length / 10) * 1000 + 2_000);
}
export function voiceQueueNeedsRecovery(opts: {
  pendingCount: number;
  /** Last utterance COMPLETION (part spoken / entry closed).
   * Enqueues are arrivals, never progress. */
  lastProgressMs: number;
  nowMs: number;
  stallMs?: number;
  /** In-flight utterance, if any: when it started speaking (or
   * entered the voice-over) and its expected duration. */
  inFlightStartedMs?: number | null;
  inFlightExpectedMs?: number | null;
}): boolean {
  if (opts.pendingCount <= 0) return false;
  const stallMs = opts.stallMs ?? VOICE_QUEUE_STALL_MS;
  if (opts.inFlightStartedMs != null) {
    const expected = opts.inFlightExpectedMs ?? stallMs;
    // Legitimate speech in flight: recover only when it has run
    // past its expected duration AND a full stall window beyond
    // that (wedged onend), never merely because the queue behind
    // it has waited.
    return opts.nowMs - opts.inFlightStartedMs > expected + stallMs;
  }
  return opts.nowMs - opts.lastProgressMs > stallMs;
}
