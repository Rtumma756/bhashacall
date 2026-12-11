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

/** Minimum gap between speculative translate calls (one engine). */
export const SPEC_MIN_GAP_MS = 1100;
/** Rolling cap on speculative calls per minute (one engine).
 * Rate math (Dec 11): Groq gpt-oss free tier is 30 req/min for
 * the whole key (both directions share it). Normal pace = a turn
 * every 8 s per direction = 7.5 final translates/min/direction.
 * Capping speculative at 8/min/direction keeps a normal 1:1 call
 * at ~15.5/min/direction (~31/min both directions — at the Groq
 * cap, and the engine's 429 backoff sheds speculative first, so
 * finals keep priority). A fast pace (turn/4 s/direction) is
 * 15 final + 8 speculative = 23/min/direction; speculative sheds
 * on 429 there too. Without the cap, 2–3 speculative per turn at
 * fast pace would be 45–60/min/direction and would 429 the FINAL
 * translation — the opposite of latency-first. */
export const SPEC_MAX_PER_MIN = 8;
/** A partial needs at least this many words (or a clause-ending
 * punctuation mark) before it is worth translating. */
export const SPEC_MIN_WORDS = 4;
/** …and at least this many NEW words since the last speculative
 * call (a clause boundary also re-arms it), so we never pay a
 * request to re-translate nearly the same text. */
export const SPEC_MIN_NEW_WORDS = 2;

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
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (nowMs < state.shedUntilMs) return false;
  if (trimmed === state.lastText.trim()) return false;
  const words = countWords(trimmed);
  const clauseEnded = CLAUSE_END_RE.test(trimmed);
  if (words < SPEC_MIN_WORDS && !clauseEnded) return false;
  if (state.lastAtMs > 0 && nowMs - state.lastAtMs < SPEC_MIN_GAP_MS) return false;
  const recent = state.callTimesMs.filter((t) => nowMs - t < 60_000);
  if (recent.length >= SPEC_MAX_PER_MIN) return false;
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
 * rolling minute cap and any 429 shed survive across turns. */
export function resetSpeculativeTurn(state: SpeculativeGateState): void {
  state.lastText = "";
  state.lastAtMs = 0;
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
 * If the final was revised (fallback reset / model rewrite),
 * speak everything after the final's own first clause instead
 * of re-speaking the whole final — never double-speak the
 * opening clause. Returns "" when nothing remains.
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
  const first = nextClause(final, 0);
  if (first) return final.slice(first.endIndex).trim();
  return "";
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
 * BOTH sides, speaker-tagged, heard => translated, each side
 * truncated so a line stays ~80 chars. Same-language turns
 * contribute their heard line only. The route additionally caps
 * at the last 4 lines / 160 chars per line.
 */
export function buildConversationContext(
  turns: ContextTurnLike[],
  myPeerId: string | null,
  opts?: { maxTurns?: number; perSideChars?: number },
): string[] {
  const maxTurns = opts?.maxTurns ?? 4;
  const perSide = opts?.perSideChars ?? 38;
  const done = turns.filter(
    (t) => t.final && t.heard.trim() && (t.translated.trim() || t.sameLanguage),
  );
  return done.slice(-maxTurns).map((t) => {
    const who = myPeerId !== null && t.peerId === myPeerId ? "Me" : "Peer";
    const heard = t.heard.trim().slice(0, perSide);
    if (t.sameLanguage || !t.translated.trim()) return `[${who}] ${heard}`;
    const translated = t.translated.trim().slice(0, perSide);
    return `[${who}] ${heard} => ${translated}`;
  });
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
export function createSseDeltaParser(): { push(chunk: string): string[] } {
  let buffer = "";
  return {
    push(chunk: string): string[] {
      buffer += chunk;
      const deltas: string[] = [];
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const data = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: unknown } }>;
          };
          const content = data.choices?.[0]?.delta?.content;
          if (typeof content === "string" && content) deltas.push(content);
        } catch {
          /* a malformed SSE line is skipped, never fatal */
        }
      }
      return deltas;
    },
  };
}

export type TranslateStreamEvent =
  | { t: "delta"; text: string }
  | { t: "reset" }
  | { t: "done"; via: string }
  | { t: "error"; error: string; status?: number };

/**
 * Incremental parser for the /api/v4/translate NDJSON stream:
 * one JSON event per line. `reset` means the streamed partial
 * was abandoned (mid-stream upstream failure) and the fallback
 * leg's text replaces it — the client keeps the partial on
 * screen until the replacement lands.
 */
export function createNdjsonEventParser(): { push(chunk: string): TranslateStreamEvent[] } {
  let buffer = "";
  return {
    push(chunk: string): TranslateStreamEvent[] {
      buffer += chunk;
      const events: TranslateStreamEvent[] = [];
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try {
          const data = JSON.parse(line) as TranslateStreamEvent;
          if (data && typeof data === "object" && typeof data.t === "string") {
            events.push(data);
          }
        } catch {
          /* skip malformed line */
        }
      }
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
  return `Live interpreter: translate spoken ${fromName} into ${toName}, meaning and tone, never word-for-word. The speaker may mix languages in one sentence (Hindi+English Hinglish in Roman/native script, English+Hindi/Telugu/Gujarati words) whatever pair was selected: understand the whole mixed utterance, render its exact meaning naturally in ${toName}, keep names/numbers, leave no fragment untranslated unless a name. Use context for pronouns/references. Translate ONLY the new input; output ONLY the translation. Non-speech: output empty.${contextBlock}`;
}
