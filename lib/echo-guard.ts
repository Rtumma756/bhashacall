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
 *  - final, evidence scales with length (QA Dec 13 D2: a
 *    3-word subset of a 5-word played text and a 4-of-5-word
 *    quoting reply were suppressed — beyond the stated trade):
 *    >=6 matched at >=80% containment (or >=7 at >=75% with a
 *    >=6-token contiguous run — long echo with ASR insertions);
 *    4-5 matched needs >=90% containment (4/5 quoting survives,
 *    a 4-5 token verbatim fragment does not); 3 matched needs
 *    100% containment, >=75% coverage, contiguity AND the
 *    strong window (3-of-5 quoting survives); a 2-token exact
 *    contiguous match of a short played phrase in the strong
 *    window. Matched tokens must also arrive in played order
 *    (contiguous run) — word order is evidence, not noise.
 *  - interim: stricter (>=5 matched, >=90% containment, strong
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
 * Dec 20 21:19: the registry also fingerprints the PEER's source
 * speech and translated text (applyTurnSync / update path, sources
 * peer-source / peer-translated, identity-scoped per turn), so an
 * incoming transcript matching peer speech/TTS — same-room
 * cross-talk attributed to either phone — suppresses interim+final.
 *
 * QA NO SHIP on d6faf61 (Dec 20 late): as shipped, fingerprints
 * reused the played-TTS window (estimated duration + 12 s tail,
 * refreshed by every growing patch) and thresholds, so in a
 * NORMAL remote call a genuine repeat / agreement / code-mixed
 * quote of the peer's words seconds later was deleted as echo.
 * Fingerprints are now narrow by construction: near-verbatim
 * only (>=90% containment, >=4 matched final), concurrent only
 * (peer-source anchored to the last patch, not +duration; both
 * expire 2.5 s after sounding ends — no 12 s tail), voice modes
 * only (page gate). A genuine reply after the window, a quote
 * with new words, code-mix, or a short phrase survives; only a
 * concurrent near-verbatim duplicate — the same-room cross-talk
 * shape — suppresses.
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
  | "ws-tts" // peer Web Speech text voiced on this phone
  | "peer-source" // peer's own spoken source text (Dec 20 fingerprint)
  | "peer-translated"; // peer turn's translated text (Dec 20 fingerprint)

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
 * Token match: exact, an inflectional variant, or a near-miss
 * spelling on a long-enough token. Short tokens must match
 * exactly — "to"/"too"-class fuzz on function words would
 * inflate containment for genuine speech.
 *
 * QA Dec 13 D2 (prefix-fuzz inflation): a bare prefix rule
 * matched meet/meeting and office/officer, inflating genuine
 * replies toward suppression. A prefix relation now matches
 * ONLY when the extra suffix is inflectional (s/es/ed/ing/d/
 * ly/er/est) on a >=5-char stem — meeting (meet is 4) and
 * officer (suffix "r" is not inflectional) no longer match,
 * while offices/confirmed-style variants still do. Indic
 * scripts suffix agglutinatively, so a non-Latin prefix with
 * a short suffix still matches. The edit-distance path is
 * closed to prefix pairs for the same reason (office/officer
 * is edit-1) — prefix pairs live or die by the suffix rule.
 */
const INFLECTIONAL_SUFFIXES = new Set(["s", "es", "ed", "ing", "d", "ly", "er", "est"]);
export function echoTokenMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (long.startsWith(short)) {
    const suffix = long.slice(short.length);
    if (short.length >= 5 && INFLECTIONAL_SUFFIXES.has(suffix)) return true;
    // Non-Latin (Indic etc.): agglutinative suffixing is the
    // norm and ASR truncation drops a short tail.
    if (short.length >= 4 && suffix.length <= 3 && /[^\u0000-\u007f]/.test(short)) return true;
    return false;
  }
  if (short.length >= 9) return editDistanceCapped(a, b, 2) <= 2;
  if (short.length >= 5) return editDistanceCapped(a, b, 1) <= 1;
  return false;
}

export interface EchoSimilarity {
  containment: number;
  coverage: number;
  matchedTokens: number;
  candidateTokens: number;
  /** Longest run of candidate tokens matching a contiguous,
   * in-order span of the played text (QA D2: word order is
   * evidence — a scrambled genuine reply sharing the same
   * words is not echo; echo arrives in played order). */
  longestRun: number;
}

/**
 * Similarity of a candidate transcript to one played text:
 * multiset containment (exact matches first, then fuzzy, so a
 * fuzzy claim never steals an exact token) plus the longest
 * contiguous in-order run. Genuine-reply protection comes
 * from the proportion thresholds AND the run requirement.
 */
export function echoSimilarity(candidate: string, reference: string): EchoSimilarity {
  const cand = normalizeEchoTokens(candidate);
  const ref = normalizeEchoTokens(reference);
  if (cand.length === 0 || ref.length === 0) {
    return { containment: 0, coverage: 0, matchedTokens: 0, candidateTokens: cand.length, longestRun: 0 };
  }
  // Assign each candidate token a reference position (exact
  // first, then fuzzy), or -1. Positions drive the run.
  const refPool = ref.map((tok, i) => ({ tok, i }));
  const positions: number[] = new Array(cand.length).fill(-1);
  cand.forEach((tok, ci) => {
    const k = refPool.findIndex((r) => r.tok === tok);
    if (k >= 0) positions[ci] = refPool.splice(k, 1)[0].i;
  });
  cand.forEach((tok, ci) => {
    if (positions[ci] >= 0) return;
    const k = refPool.findIndex((r) => echoTokenMatch(tok, r.tok));
    if (k >= 0) positions[ci] = refPool.splice(k, 1)[0].i;
  });
  const matched = positions.filter((p) => p >= 0).length;
  // Longest contiguous run: longest common contiguous span
  // (candidate substring == played substring, token-wise with
  // fuzzy match). DP, not the greedy assignment above — a
  // repeated word ("the ... the") must not break the run by
  // claiming the first occurrence. One unmatched candidate
  // token (ASR insertion) breaks a span; a later span can
  // still be long.
  let longestRun = 0;
  let prevRow = new Array(ref.length + 1).fill(0);
  for (let i = 1; i <= cand.length; i++) {
    const row = new Array(ref.length + 1).fill(0);
    for (let j = 1; j <= ref.length; j++) {
      if (echoTokenMatch(cand[i - 1], ref[j - 1])) {
        row[j] = prevRow[j - 1] + 1;
        if (row[j] > longestRun) longestRun = row[j];
      }
    }
    prevRow = row;
  }
  return {
    containment: matched / cand.length,
    coverage: matched / ref.length,
    matchedTokens: matched,
    candidateTokens: cand.length,
    longestRun,
  };
}

/** Thresholds — see header. Exported so tests + report pin them. */
export const ECHO_FINAL_LONG_MIN_MATCHED = 6;
export const ECHO_FINAL_LONG_CONTAINMENT = 0.8;
/** Long echo with ASR-inserted words (QA D3): more matched
 * tokens buys a little containment slack, contiguity required. */
export const ECHO_FINAL_XLONG_MIN_MATCHED = 7;
export const ECHO_FINAL_XLONG_CONTAINMENT = 0.75;
export const ECHO_FINAL_XLONG_MIN_RUN = 6;
/** 4-5 matched: near-total containment or it is quoting (D2). */
export const ECHO_FINAL_MID_MIN_MATCHED = 4;
export const ECHO_FINAL_MID_CONTAINMENT = 0.9;
/** 3 matched: whole candidate, most of the played text,
 * contiguous, strong window — or it is quoting (D2). */
export const ECHO_FINAL_SHORT_MIN_MATCHED = 3;
export const ECHO_FINAL_SHORT_CONTAINMENT = 1;
export const ECHO_FINAL_SHORT_COVERAGE = 0.75;
export const ECHO_INTERIM_MIN_MATCHED = 5;
export const ECHO_INTERIM_CONTAINMENT = 0.9;

/** Does this similarity clear the suppression bar? */
export function echoShouldSuppress(
  sim: EchoSimilarity,
  opts: { isFinal: boolean; strongWindow: boolean },
): boolean {
  if (sim.candidateTokens === 0) return false;
  if (!opts.isFinal) {
    return (
      opts.strongWindow &&
      sim.matchedTokens >= ECHO_INTERIM_MIN_MATCHED &&
      sim.containment >= ECHO_INTERIM_CONTAINMENT &&
      sim.longestRun >= 4
    );
  }
  // Long: verbatim / near-verbatim / long partial tail.
  if (
    sim.matchedTokens >= ECHO_FINAL_LONG_MIN_MATCHED &&
    sim.containment >= ECHO_FINAL_LONG_CONTAINMENT &&
    sim.longestRun >= 4
  ) {
    return true;
  }
  if (
    sim.matchedTokens >= ECHO_FINAL_XLONG_MIN_MATCHED &&
    sim.containment >= ECHO_FINAL_XLONG_CONTAINMENT &&
    sim.longestRun >= ECHO_FINAL_XLONG_MIN_RUN
  ) {
    return true;
  }
  // Mid (4-5 matched): a verbatim fragment suppresses; the
  // same words plus a new word (4/5, 5/6 quoting) survives.
  if (
    sim.matchedTokens >= ECHO_FINAL_MID_MIN_MATCHED &&
    sim.containment >= ECHO_FINAL_MID_CONTAINMENT &&
    sim.longestRun >= sim.matchedTokens - 1
  ) {
    return true;
  }
  // Short (3 matched): only most-of-a-short-phrase, contiguous,
  // while playback sounds or just ended. A 3-word quote from a
  // 5-word translation (coverage 0.6) is genuine speech.
  if (
    opts.strongWindow &&
    sim.matchedTokens === ECHO_FINAL_SHORT_MIN_MATCHED &&
    sim.containment >= ECHO_FINAL_SHORT_CONTAINMENT &&
    sim.coverage >= ECHO_FINAL_SHORT_COVERAGE &&
    sim.longestRun === 3
  ) {
    return true;
  }
  // A short played phrase ("thank you") echoed whole: only
  // inside the strong window, contiguous, and only when the
  // candidate IS (nearly) the whole played text — a genuine
  // 2-word reply that merely shares words with a longer
  // translation has low coverage and survives.
  if (
    opts.strongWindow &&
    sim.candidateTokens === 2 &&
    sim.matchedTokens === 2 &&
    sim.coverage >= 0.8 &&
    sim.longestRun === 2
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
/** Fingerprint (peer-source/peer-translated) tail after sounding
 * ends — STT lag for a concurrent duplicate, NOT the 12 s
 * played-TTS tail (QA NO SHIP d6faf61: that tail deleted genuine
 * repeats/agreements in normal remote calls). */
export const FINGERPRINT_TAIL_MS = 2_500;
/** Peer-source anchor: the source speech is sounding while its
 * patches arrive; endsAt = last patch + this, never +estimated
 * duration (which pushed the window far past the speech). */
export const FINGERPRINT_SOURCE_ANCHOR_MS = 900;
export const FINGERPRINT_FINAL_MIN_MATCHED = 4;
export const FINGERPRINT_FINAL_CONTAINMENT = 0.9;
export const FINGERPRINT_FINAL_COVERAGE = 0.7;
export const FINGERPRINT_INTERIM_MIN_MATCHED = 5;
export const FINGERPRINT_INTERIM_CONTAINMENT = 0.95;

export function isFingerprintSource(source: EchoPlayedSource): boolean {
  return source === "peer-source" || source === "peer-translated";
}

/** Near-verbatim bar for fingerprints — stricter than played
 * TTS, because the peer's own words are exactly what a genuine
 * reply repeats, agrees with, quotes, or code-mixes. */
export function fingerprintShouldSuppress(
  sim: EchoSimilarity,
  opts: { isFinal: boolean },
): boolean {
  if (!opts.isFinal) {
    return (
      sim.matchedTokens >= FINGERPRINT_INTERIM_MIN_MATCHED &&
      sim.containment >= FINGERPRINT_INTERIM_CONTAINMENT &&
      sim.longestRun >= 4
    );
  }
  return (
    sim.matchedTokens >= FINGERPRINT_FINAL_MIN_MATCHED &&
    sim.containment >= FINGERPRINT_FINAL_CONTAINMENT &&
    sim.coverage >= FINGERPRINT_FINAL_COVERAGE &&
    sim.longestRun >= sim.matchedTokens - 1
  );
}

interface PlayedEntry {
  text: string;
  tokens: number;
  source: EchoPlayedSource;
  startedAt: number;
  endsAt: number;
  /** Dec 20 fingerprint identity: whose speech this is and which
   * turn it belongs to, so the turn itself (growing interims,
   * its final) never suppresses itself while a DIFFERENT turn
   * carrying the same words (cross-talk / TTS pickup attributed
   * to either phone) does. */
  speakerId?: string;
  turnKey?: string;
}

export interface EchoFingerprintIdentity {
  speakerId?: string;
  turnKey?: string;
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

  /**
   * Register played text. Idempotent (QA Dec 13 D1): the same
   * text re-registered (enqueue + play-start + utterance-end,
   * conference drain, Repeat) refreshes the window without
   * stacking entries or inflating the diag count; a growing
   * streamed translation (each registration extends the last)
   * extends its entry in place, keeping the original start —
   * so echo is recognised from first audio, not finishTurn.
   * A genuinely new playback after the window expired counts
   * again (prune runs first).
   */
  recordPlayed(
    text: string,
    source: EchoPlayedSource,
    atMs = Date.now(),
    identity?: EchoFingerprintIdentity,
  ): void {
    const clean = (text ?? "").trim();
    const tokens = normalizeEchoTokens(clean).length;
    if (tokens === 0) return;
    this.prune(atMs);
    const endsAt =
      source === "peer-source"
        ? atMs + FINGERPRINT_SOURCE_ANCHOR_MS
        : atMs + estimatePlayedDurationMs(clean);
    const cleanTokens = normalizeEchoTokens(clean).join(" ");
    for (const e of this.entries) {
      if (e.source !== source) continue;
      // Dec 20: an identified fingerprint merges only with its
      // own turn — a different turn repeating the words is a new
      // entry with its own window/identity, never folded into
      // (and thereby exempted by) the earlier turn.
      if ((e.turnKey ?? null) !== (identity?.turnKey ?? null)) continue;
      if ((e.speakerId ?? null) !== (identity?.speakerId ?? null)) continue;
      const entryTokens = normalizeEchoTokens(e.text).join(" ");
      if (entryTokens === cleanTokens) {
        e.startedAt = Math.min(e.startedAt, atMs);
        e.endsAt = Math.max(e.endsAt, endsAt);
        return;
      }
      // Growing streamed text: new registration extends the
      // entry (token-prefix), or is an earlier/shorter form of
      // it (clause part of a registered full text) — either
      // way one entry, window refreshed, count unchanged.
      if (cleanTokens.startsWith(entryTokens + " ")) {
        e.text = clean;
        e.tokens = tokens;
        e.startedAt = Math.min(e.startedAt, atMs);
        e.endsAt = Math.max(e.endsAt, endsAt);
        return;
      }
      if (entryTokens.startsWith(cleanTokens + " ")) {
        e.startedAt = Math.min(e.startedAt, atMs);
        e.endsAt = Math.max(e.endsAt, endsAt);
        return;
      }
    }
    this.entries.push({
      text: clean, tokens, source, startedAt: atMs, endsAt,
      speakerId: identity?.speakerId, turnKey: identity?.turnKey,
    });
    this.registeredTotal++;
    while (this.entries.length > 40) this.entries.shift();
  }

  private prune(nowMs: number): void {
    this.entries = this.entries.filter(
      (e) =>
        nowMs <=
        e.endsAt +
          (isFingerprintSource(e.source)
            ? FINGERPRINT_TAIL_MS
            : ECHO_WINDOW_TAIL_MS),
    );
    while (this.entries.length > 40) this.entries.shift();
  }

  /** Entries still inside their match window (diag). Prunes
   * first — an expired entry must not inflate the count
   * (QA Dec 13 D5). */
  get activeCount(): number {
    this.prune(Date.now());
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
  check(
    candidate: string,
    opts: { isFinal: boolean; nowMs?: number } & EchoFingerprintIdentity,
  ): EchoVerdict {
    const now = opts.nowMs ?? Date.now();
    this.prune(now);
    if (!candidate?.trim() || this.entries.length === 0) return { ...NO_SUPPRESS };
    let best: EchoVerdict = { ...NO_SUPPRESS };
    for (const entry of this.entries) {
      // Dec 20: a turn never matches its OWN fingerprint (its
      // growing interims / final are the speech itself). Any
      // other turn — attributed to me (same-room cross-talk) or
      // to the peer (their mic picking up TTS) — is judged.
      if (entry.turnKey && opts.turnKey && entry.turnKey === opts.turnKey) continue;
      if (now < entry.startedAt - ECHO_WINDOW_LEAD_MS) continue;
      const fingerprint = isFingerprintSource(entry.source);
      if (
        now >
        entry.endsAt + (fingerprint ? FINGERPRINT_TAIL_MS : ECHO_WINDOW_TAIL_MS)
      )
        continue;
      const strongWindow = now <= entry.endsAt + ECHO_STRONG_TAIL_MS;
      const sim = echoSimilarity(candidate, entry.text);
      const suppress = fingerprint
        ? fingerprintShouldSuppress(sim, { isFinal: opts.isFinal })
        : echoShouldSuppress(sim, { isFinal: opts.isFinal, strongWindow });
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
 * (the mic track is never held for voice-over — QA NO SHIP
 * d6faf61 restored #58). Close-mic
 * genuine speech clears 0.05 RMS;
 * speaker echo at the same phone's mic, post-AEC, sits below
 * it. The instant playback stops the bar is back at 0.02 —
 * computed per call, no timer, no tail.
 */
export const LOCAL_SPEECH_RMS_THRESHOLD = 0.006; // Dec 13 holding: iOS capture scale
export const LOCAL_SPEECH_RMS_THRESHOLD_DURING_PLAYBACK = 0.02;

export function localSpeechRmsThreshold(voiceOverPlaying: boolean): number {
  return voiceOverPlaying
    ? LOCAL_SPEECH_RMS_THRESHOLD_DURING_PLAYBACK
    : LOCAL_SPEECH_RMS_THRESHOLD;
}
