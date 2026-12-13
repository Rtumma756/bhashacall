/**
 * echo-guard.ts — layered echo defence (Dec 13, 2026, user:
 * "Have [a fix] for echo").
 *
 * Context: the host-Telugu round removed the voice-over mic
 * hold — the mic now stays OPEN while the translated voice-over
 * plays, because holding it deleted genuine overlapping speech
 * (QUALITY-BAR #58, overlap rule). The residual risk is the
 * same-room speakerphone case: the translated TTS playing on
 * one phone is picked up by a mic (its own, or the other
 * phone's across the room), transcribed as if that mic's owner
 * had spoken, and re-translated — a duplicate echo row, and in
 * the worst case a feedback loop.
 *
 * This module is the text layer of the defence. AEC
 * (lib/stt-capture.ts ladder + applied-settings verification),
 * `echoTargetLanguage:false` (lib/gemini4-live-translate.ts),
 * the bleed band (lib/v4-routing.ts) and dedup carry the audio
 * side; this layer knows WHAT was just played (locally, or on
 * the peer phone for my own turns — the page registers both)
 * and recognises a heard transcript that is that played text
 * coming back.
 *
 * The hard constraint is the overlap rule: genuine speech —
 * including a genuine reply that QUOTES words from the
 * translation, code-mixed speech, and speech overlapping the
 * voice-over — must complete and be retained. So suppression
 * needs a high PROPORTION of the candidate to match the played
 * text (containment), not mere shared words:
 *
 *  - final: suppress when >=4 tokens match and >=80% of the
 *    candidate is played text (partial echo: only the tail was
 *    picked up), or >=3 tokens match with >=85% containment
 *    AND >=60% coverage of the played text (candidate is most
 *    of what played), or a 2-token exact match of a short
 *    played phrase inside the strong playback window.
 *  - interim: stricter (>=4 matched, >=90% containment, strong
 *    window only) — an interim is still growing; a genuine
 *    reply that starts by quoting must not lose its caption.
 *    A suppressed interim is not a dropped turn: the final is
 *    judged again on its full text.
 *
 * A genuine reply quoting a few words sits far below these
 * bars (quoted words are a minority of a real reply), and
 * code-mix adds unmatched tokens that pull containment down.
 * What remains indistinguishable — a person repeating the
 * whole translation back verbatim within seconds — is treated
 * as echo; that is the stated trade, bounded by the time
 * window (playback + estimated duration + STT latency tail).
 *
 * Pure: no DOM, no env — unit-tested in node
 * (tests/unit/echo-guard.test.mjs).
 */

/** Where the played text sounded, for diagnostics. */
export type EchoPlayedSource =
  | "local-tts" // engine voice-over on this phone
  | "peer-tts" // my turn's translation, played on the peer phone
  | "conference-tts" // fan-out device TTS on this phone
  | "repeat" // Repeat button / synth re-speak on this phone
  | "ws-tts"; // peer Web Speech text voiced on this phone

export interface EchoVerdict {
  suppress: boolean;
  /** matched tokens / candidate tokens (0..1). */
  containment: number;
  /** matched tokens / played tokens (0..1). */
  coverage: number;
  matchedTokens: number;
  candidateTokens: number;
  /** The played text matched, when suppressing (diag only). */
  matchedText?: string;
  source?: EchoPlayedSource;
  /** Candidate arrived while playback was (estimated) sounding
   * or within the short tail after it. */
  strongWindow?: boolean;
}

const NO_SUPPRESS: EchoVerdict = {
  suppress: false,
  containment: 0,
  coverage: 0,
  matchedTokens: 0,
  candidateTokens: 0,
};

/**
 * Normalise to comparable tokens across the app's scripts
 * (Latin, Telugu, Devanagari, Gujarati, and the Gemini 4
 * catalogue scripts). Punctuation/symbols drop; Latin
 * diacritics fold (é -> e) but Indic combining marks are KEPT
 * — Telugu/Hindi vowel signs are combining marks and stripping
 * them would mangle every word into a different one. Numbers
 * stay (a repeated "at 5" is evidence like any word).
 */
export function normalizeEchoTokens(text: string): string[] {
  if (!text) return [];
  const folded = text
    .normalize("NFKC")
    .toLowerCase()
    // Latin combining diacritics only (U+0300–U+036F).
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC");
  return folded
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .split(" ")
    .filter((t) => t.length > 0);
}

/** Small edit distance, capped — ASR echo mishears a letter. */
function editDistanceCapped(a: string, b: string, cap: number): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > cap) return cap + 1;
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Token match: exact, a truncation (ASR cut the word), or a
 * near-miss spelling on a long-enough token. Short tokens must
 * match exactly — "to"/"too"-class fuzz on function words
 * would inflate containment for genuine speech.
 */
export function echoTokenMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length >= 4 && long.startsWith(short)) return true;
  if (short.length >= 9) return editDistanceCapped(a, b, 2) <= 2;
  if (short.length >= 5) return editDistanceCapped(a, b, 1) <= 1;
  return false;
}

/**
 * Similarity of a candidate transcript to one played text:
 * multiset containment (exact matches first, then fuzzy, so a
 * fuzzy claim never steals an exact token). Order is ignored —
 * echo ASR reorders and drops words; genuine-reply protection
 * comes from the proportion thresholds, not word order.
 */
export function echoSimilarity(
  candidate: string,
  reference: string,
): { containment: number; coverage: number; matchedTokens: number; candidateTokens: number } {
  const cand = normalizeEchoTokens(candidate);
  const ref = normalizeEchoTokens(reference);
  if (cand.length === 0 || ref.length === 0) {
    return { containment: 0, coverage: 0, matchedTokens: 0, candidateTokens: cand.length };
  }
  const refPool = [...ref];
  const unmatched: string[] = [];
  let matched = 0;
  for (const tok of cand) {
    const idx = refPool.indexOf(tok);
    if (idx >= 0) {
      refPool.splice(idx, 1);
      matched++;
    } else {
      unmatched.push(tok);
    }
  }
  for (const tok of unmatched) {
    const idx = refPool.findIndex((r) => echoTokenMatch(tok, r));
    if (idx >= 0) {
      refPool.splice(idx, 1);
      matched++;
    }
  }
  return {
    containment: matched / cand.length,
    coverage: matched / ref.length,
    matchedTokens: matched,
    candidateTokens: cand.length,
  };
}

/** Thresholds — see header. Exported so tests + report pin them. */
export const ECHO_FINAL_MIN_MATCHED = 4;
export const ECHO_FINAL_CONTAINMENT = 0.8;
export const ECHO_FINAL_SHORT_MIN_MATCHED = 3;
export const ECHO_FINAL_SHORT_CONTAINMENT = 0.85;
export const ECHO_FINAL_SHORT_COVERAGE = 0.6;
export const ECHO_INTERIM_MIN_MATCHED = 4;
export const ECHO_INTERIM_CONTAINMENT = 0.9;

/** Does this similarity clear the suppression bar? */
export function echoShouldSuppress(
  sim: { containment: number; coverage: number; matchedTokens: number; candidateTokens: number },
  opts: { isFinal: boolean; strongWindow: boolean },
): boolean {
  if (sim.candidateTokens === 0) return false;
  if (!opts.isFinal) {
    return (
      opts.strongWindow &&
      sim.matchedTokens >= ECHO_INTERIM_MIN_MATCHED &&
      sim.containment >= ECHO_INTERIM_CONTAINMENT
    );
  }
  if (sim.matchedTokens >= ECHO_FINAL_MIN_MATCHED && sim.containment >= ECHO_FINAL_CONTAINMENT) {
    return true;
  }
  if (
    sim.matchedTokens >= ECHO_FINAL_SHORT_MIN_MATCHED &&
    sim.containment >= ECHO_FINAL_SHORT_CONTAINMENT &&
    sim.coverage >= ECHO_FINAL_SHORT_COVERAGE
  ) {
    return true;
  }
  // A short played phrase ("thank you") echoed whole: only
  // inside the strong window, and only when the candidate IS
  // (nearly) the whole played text — a genuine 2-word reply
  // that merely shares words with a longer translation has
  // low coverage and survives.
  if (
    opts.strongWindow &&
    sim.candidateTokens === 2 &&
    sim.matchedTokens === 2 &&
    sim.coverage >= 0.8
  ) {
    return true;
  }
  return false;
}

/**
 * Estimated sounding duration of a played text. TTS runs
 * ~2.6 tokens/s; the estimate only sizes the match window, so
 * it errs long. Clamped so a one-word turn still gets a window
 * and a paragraph cannot claim a minute.
 */
export function estimatePlayedDurationMs(text: string): number {
  const tokens = normalizeEchoTokens(text).length;
  return Math.min(20_000, Math.max(900, tokens * 380));
}

/** Window before playback start a candidate may still be echo
 * (translated-final sync can precede the peer's playback;
 * clocks differ). */
export const ECHO_WINDOW_LEAD_MS = 2_500;
/** Window after estimated playback end: echo audio must travel
 * mic -> engine -> final transcript, which lags seconds. */
export const ECHO_WINDOW_TAIL_MS = 12_000;
/** Strong window tail: playback sounding or just ended. */
export const ECHO_STRONG_TAIL_MS = 3_000;

interface PlayedEntry {
  text: string;
  tokens: number;
  source: EchoPlayedSource;
  startedAt: number;
  endsAt: number;
}

/**
 * Registry of recently played translated text (both phones'
 * playback, as known here). The page registers every voice-over
 * start and every synced translation of my own turns (played
 * on the peer), then checks each heard transcript against it
 * BEFORE the transcript becomes a turn or re-translates.
 */
export class EchoGuardRegistry {
  private entries: PlayedEntry[] = [];
  /** Voice-overs registered this call (diag). */
  registeredTotal = 0;

  recordPlayed(text: string, source: EchoPlayedSource, atMs = Date.now()): void {
    const clean = (text ?? "").trim();
    const tokens = normalizeEchoTokens(clean).length;
    if (tokens === 0) return;
    const endsAt = atMs + estimatePlayedDurationMs(clean);
    // Re-registering the same text (enqueue + actual start, or
    // a repeat) refreshes the window instead of stacking.
    const existing = this.entries.find((e) => e.text === clean && e.source === source);
    if (existing) {
      existing.startedAt = Math.min(existing.startedAt, atMs);
      existing.endsAt = Math.max(existing.endsAt, endsAt);
    } else {
      this.entries.push({ text: clean, tokens, source, startedAt: atMs, endsAt });
    }
    this.registeredTotal++;
    this.prune(atMs);
  }

  private prune(nowMs: number): void {
    this.entries = this.entries.filter(
      (e) => nowMs <= e.endsAt + ECHO_WINDOW_TAIL_MS,
    );
    while (this.entries.length > 24) this.entries.shift();
  }

  /** Entries still inside their match window (diag). */
  get activeCount(): number {
    return this.entries.length;
  }

  clear(): void {
    this.entries = [];
    this.registeredTotal = 0;
  }

  /**
   * Judge a heard transcript. Returns the strongest verdict;
   * suppress=false carries the best similarity seen so diag can
   * show how close a kept turn came (threshold tuning evidence
   * from the phone test, not guesswork).
   */
  check(candidate: string, opts: { isFinal: boolean; nowMs?: number }): EchoVerdict {
    const now = opts.nowMs ?? Date.now();
    this.prune(now);
    if (!candidate?.trim() || this.entries.length === 0) return { ...NO_SUPPRESS };
    let best: EchoVerdict = { ...NO_SUPPRESS };
    for (const entry of this.entries) {
      if (now < entry.startedAt - ECHO_WINDOW_LEAD_MS) continue;
      if (now > entry.endsAt + ECHO_WINDOW_TAIL_MS) continue;
      const strongWindow = now <= entry.endsAt + ECHO_STRONG_TAIL_MS;
      const sim = echoSimilarity(candidate, entry.text);
      const suppress = echoShouldSuppress(sim, { isFinal: opts.isFinal, strongWindow });
      const verdict: EchoVerdict = {
        suppress,
        containment: sim.containment,
        coverage: sim.coverage,
        matchedTokens: sim.matchedTokens,
        candidateTokens: sim.candidateTokens,
        strongWindow,
        ...(suppress ? { matchedText: entry.text, source: entry.source } : {}),
      };
      if (
        verdict.suppress !== best.suppress
          ? verdict.suppress
          : verdict.containment > best.containment
      ) {
        best = verdict;
      }
      if (best.suppress && best.containment >= 1) break;
    }
    return best;
  }
}

/**
 * Playback-aware local-speech bar (layer 3): while a voice-over
 * sounds on THIS phone, my own mic hears my speaker — that echo
 * must not read as "I am speaking" (it would hold the pause
 * gate and stall the next voice-over, the two-phones-one-room
 * shape). The bar rises ONLY for the local-speech signal; the
 * mic track is never disabled and STT capture is untouched, so
 * genuine overlapping speech still transcribes and is retained
 * (overlap rule). Close-mic genuine speech clears 0.05 RMS;
 * speaker echo at the same phone's mic, post-AEC, sits below
 * it. The instant playback stops the bar is back at 0.02 —
 * computed per call, no timer, no tail.
 */
export const LOCAL_SPEECH_RMS_THRESHOLD = 0.02;
export const LOCAL_SPEECH_RMS_THRESHOLD_DURING_PLAYBACK = 0.05;

export function localSpeechRmsThreshold(voiceOverPlaying: boolean): number {
  return voiceOverPlaying
    ? LOCAL_SPEECH_RMS_THRESHOLD_DURING_PLAYBACK
    : LOCAL_SPEECH_RMS_THRESHOLD;
}
