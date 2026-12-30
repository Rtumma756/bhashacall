/**
 * JTCE vNext — silence gate, echo pre-registration, NLMS echo
 * cancellation core (Dec 30, 2026).
 *
 * Pure: no DOM, no env, no provider. Unit-tested in node.
 *
 * Silence (AUDIT-DESIGN §2.4): non-speech mints no segment and
 * reaches no ASR. Three gates cheapest-first — voiced-structure
 * frame classification at capture, no-segment-no-ASR, and
 * second-leg agreement for low-evidence transcripts. One
 * invented meaningful turn in pure silence fails the benchmark
 * gate outright; this module is the mechanism that earns zero.
 *
 * Echo (§2.5): the mic is NEVER held/muted (that deletes
 * overlap). Playback intent is pre-registered BEFORE first
 * audio — locally and broadcast to the room — so the
 * fingerprint exists before the echo does. The NLMS canceller
 * subtracts the known playback reference from mic capture;
 * candidate segments are judged on residual energy. Text
 * fingerprint (existing lib/echo-guard thresholds) is the
 * final net, fed pre-registered intents instead of late ones.
 */

import {
  echoShouldSuppress,
  echoSimilarity,
  estimatePlayedDurationMs,
  normalizeEchoTokens,
} from "../echo-guard";
import {
  AMBIENT_BAND_MAX_RMS,
  classifyHeardRisk,
  isStockPhrase,
  type TurnAudioEvidence,
} from "../hallucination-guard";
import type { PlaybackIntentEnvelope } from "./envelope";

/* ------------------------------------------------------------------ */
/* Voiced-structure frame classification                              */
/* ------------------------------------------------------------------ */

export interface FrameFeatures {
  rms: number;
  /** Zero-crossing rate 0..1. Voiced speech is low; hiss/cough high. */
  zcr: number;
  /** Normalized autocorrelation peak (pitch periodicity) 0..1. */
  harmonicity: number;
}

export function frameFeatures(pcm: ArrayLike<number>): FrameFeatures {
  const n = pcm.length;
  if (n === 0) return { rms: 0, zcr: 0, harmonicity: 0 };
  let sumSq = 0;
  let crossings = 0;
  let prev = pcm[0];
  for (let i = 0; i < n; i++) {
    const s = pcm[i];
    sumSq += s * s;
    if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) crossings += 1;
    prev = s;
  }
  const rms = Math.sqrt(sumSq / n);
  const zcr = crossings / n;
  // Pitch periodicity: autocorrelation over lags for 80–400 Hz
  // at 16 kHz (lag 40–200). Voiced speech peaks; fan/TV murmur,
  // cough and knock do not sustain a pitch period.
  let harmonicity = 0;
  if (rms > 0 && n > 220) {
    const minLag = 40;
    const maxLag = Math.min(200, n - 40);
    let best = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let corr = 0;
      let energy = 0;
      for (let i = 0; i + lag < n; i++) {
        corr += pcm[i] * pcm[i + lag];
        energy += pcm[i] * pcm[i];
      }
      if (energy > 0) best = Math.max(best, corr / energy);
    }
    harmonicity = Math.max(0, Math.min(1, best));
  }
  return { rms, zcr, harmonicity };
}

export type FrameClass = "voiced" | "ambient" | "transient" | "noise";

/** Quiet iOS speech RMS runs 0.002–0.006 (QUALITY-BAR #60), so
 *  the voiced gate sits below that and leans on structure —
 *  harmonicity + ZCR — not raw RMS alone. */
export const VOICED_MIN_RMS = 0.0015;
export const VOICED_MIN_HARMONICITY = 0.35;
export const VOICED_MAX_ZCR = 0.35;

export function classifyFrame(f: FrameFeatures): FrameClass {
  if (!Number.isFinite(f.rms) || f.rms < VOICED_MIN_RMS) return "ambient";
  if (
    f.harmonicity >= VOICED_MIN_HARMONICITY &&
    f.zcr <= VOICED_MAX_ZCR
  ) {
    return "voiced";
  }
  // Breathy quiet speech (fix round 1): lower harmonicity but
  // very low ZCR at quiet-speech energy is voice, not noise.
  if (f.harmonicity >= 0.28 && f.zcr <= 0.22 && f.rms >= 0.002) {
    return "voiced";
  }
  // Loud, aperiodic, high-ZCR: cough / knock / door slam.
  if (f.zcr > 0.3 && f.harmonicity < 0.25) return "transient";
  return "noise";
}

/* ------------------------------------------------------------------ */
/* Silence / stock-phrase gate with second-leg agreement              */
/* ------------------------------------------------------------------ */

export type SilenceVerdict =
  | { action: "deliver"; reason: string }
  | { action: "hold"; reason: string }
  | { action: "drop"; reason: string };

/**
 * Order-aware agreement (fix round 1): Dice coefficient over
 * the longest common token subsequence. A 2-word second leg
 * cannot corroborate a long invention (recall counts), and a
 * scrambled negation does not agree with the original (order
 * counts) — bag-of-words containment failed both.
 */
const NEGATION_TOKENS = new Set([
  "not", "no", "never", "cannot", "cant", "dont", "wont", "isnt",
  "arent", "didnt", "doesnt", "without", "none", "nobody",
  "nahi", "mat", "kaadu", "ledu", "vaddu", "nathi",
]);
function criticalSignature(tokens: string[]): string {
  const negs = tokens.filter((t) => NEGATION_TOKENS.has(t)).sort().join(",");
  const nums = tokens.filter((t) => /\d/.test(t)).sort().join(",");
  return `${negs}|${nums}`;
}

export function textAgreement(a: string, b: string): number {
  const ta = normalizeEchoTokens(a);
  const tb = normalizeEchoTokens(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  // Tester R1 H3: a negation flip or number change can NEVER
  // corroborate, however high the word overlap (0.80 before).
  const criticalMismatch = criticalSignature(ta) !== criticalSignature(tb);
  // LCS DP, capped token counts keep this trivially cheap.
  const A = ta.slice(0, 120);
  const B = tb.slice(0, 120);
  let prev = new Array<number>(B.length + 1).fill(0);
  for (let i = 1; i <= A.length; i++) {
    const cur = new Array<number>(B.length + 1).fill(0);
    for (let j = 1; j <= B.length; j++) {
      cur[j] = A[i - 1] === B[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    prev = cur;
  }
  const dice = (2 * prev[B.length]) / (A.length + B.length);
  return criticalMismatch ? Math.min(dice, 0.5) : dice;
}

export const SECOND_LEG_AGREEMENT_MIN = 0.6;

/**
 * Decide a candidate transcript's fate. Clear-energy speech is
 * never taxed with a second leg. Low-evidence / stock-phrase
 * candidates are HELD uncommitted until a second independent
 * leg agrees it was speech with substantially the same words;
 * disagreement retracts silently — show nothing.
 */
export const LOW_CONFIDENCE_MAX = 0.45;

export function silenceGateDecision(input: {
  text: string;
  evidence: TurnAudioEvidence;
  /** Second leg's transcript of the same audio, when run. */
  secondLegText?: string | null;
  /** ASR confidence 0..1 when the leg reports it. Uncertain =
   *  hold or corroborate, never invent (no hallucinations). */
  confidence?: number;
}): SilenceVerdict {
  const text = input.text.trim();
  if (!text) return { action: "drop", reason: "empty" };
  if (
    input.confidence !== undefined &&
    (!Number.isFinite(input.confidence) ||
      input.confidence < 0 ||
      input.confidence > 1 ||
      input.confidence < LOW_CONFIDENCE_MAX)
  ) {
    // Invalid confidence (NaN/out-of-range) fails CLOSED: hold
    // pending a second leg, never deliver on a broken number.
    if (input.secondLegText === undefined) {
      return {
        action: "hold",
        reason: Number.isFinite(input.confidence)
          ? `low-confidence ${input.confidence.toFixed(2)}`
          : "invalid-confidence",
      };
    }
    if (!input.secondLegText?.trim()) {
      return { action: "drop", reason: "low-confidence-second-leg-silent" };
    }
    return textAgreement(text, input.secondLegText) >= SECOND_LEG_AGREEMENT_MIN
      ? { action: "deliver", reason: "low-confidence-second-leg-agreed" }
      : { action: "drop", reason: "low-confidence-second-leg-disagreed" };
  }
  const risk = classifyHeardRisk(text, input.evidence);
  if (risk.risk === "reject") return { action: "drop", reason: risk.reason };
  if (risk.risk === "none") return { action: "deliver", reason: "clear-evidence" };
  // risk === "confirm": low evidence — second leg decides.
  if (input.secondLegText === undefined) {
    return { action: "hold", reason: risk.reason };
  }
  if (input.secondLegText === null || !input.secondLegText.trim()) {
    return { action: "drop", reason: `second-leg-silent:${risk.reason}` };
  }
  const agreement = textAgreement(text, input.secondLegText);
  if (agreement >= SECOND_LEG_AGREEMENT_MIN) {
    return { action: "deliver", reason: `second-leg-agreed:${risk.reason}` };
  }
  return { action: "drop", reason: `second-leg-disagreed:${risk.reason}` };
}

export { AMBIENT_BAND_MAX_RMS, isStockPhrase };

/* ------------------------------------------------------------------ */
/* Playback-intent pre-registration (echo fingerprint, early)         */
/* ------------------------------------------------------------------ */

/** Candidate may precede playback start slightly (sync races). */
export const INTENT_LEAD_MS = 900;
/** Strong window tail after estimated playback end. */
export const INTENT_STRONG_TAIL_MS = 3_000;
/** After this tail, genuine repeat/quote is ALWAYS kept. */
export const INTENT_TAIL_MS = 2_500;

export interface RegisteredIntent {
  intent: PlaybackIntentEnvelope;
  registeredAtMs: number;
  /** True when registered before first audio (the design). */
  preRegistered: boolean;
  /** Effective window on THIS phone's clock (fix round 1):
   *  sender wall-clock startsAtMs is never compared against
   *  the receiver's Date.now() — clock skew leaked echo at
   *  -60 s and suppressed genuine speech at +60 s. The lead
   *  (startsAt - sentAt) is rebased onto receipt time. */
  startsAtMs: number;
  endsAtMs: number;
}

export interface EchoCandidate {
  candidateId: string;
  speakerId: string;
  text: string;
  atMs: number;
  isFinal: boolean;
  /** Speech onset (tester R1 E3): a quote that STARTED before
   *  playback is genuine overlap, never retro-retracted. */
  onsetAtMs?: number;
}

export interface EchoGateVerdict {
  suppress: boolean;
  reason: string;
  matchedUtteranceId?: string;
  containment?: number;
}

export class PlaybackIntentRegistry {
  private intents: RegisteredIntent[] = [];
  private candidates: EchoCandidate[] = [];
  counters = {
    registered: 0, preRegistered: 0, late: 0, suppressed: 0,
    keptAfterTail: 0, retroactiveRetracts: 0,
  };

  /**
   * Register BEFORE playing. The API shape enforces the order:
   * callers build the intent, register it, broadcast it, and
   * only then start audio. Late registration is counted, never
   * silently treated as pre-registration.
   *
   * Receiver-clock rebase (fix round 1): the effective start
   * is registeredAtMs + max(0, startsAtMs - atMs) — the lead
   * the sender announced, on this phone's clock. For own
   * intents registeredAtMs ~= atMs so this is identity; for
   * peer intents any sender/receiver skew cancels.
   */
  register(intent: PlaybackIntentEnvelope, registeredAtMs: number): RegisteredIntent {
    const duration =
      intent.estimatedDurationMs > 0
        ? intent.estimatedDurationMs
        : estimatePlayedDurationMs(intent.text);
    const leadMs = Math.max(0, intent.startsAtMs - intent.atMs);
    // Receiver-relative startsInMs (round 2) cancels both skew
    // and transit. Without it: negative transit = sender clock
    // ahead (skew, rebase lead); positive transit is delay OR
    // receiver clock ahead — indistinguishable, so the window
    // stays in the past (tester R1 E1: rebasing a 6 s transit
    // into the future suppressed genuine quotes). A late intent
    // still retro-retracts candidates inside its real window.
    const transitMs = registeredAtMs - intent.atMs;
    const skewed = transitMs < 0;
    const startsAtMs =
      intent.startsInMs !== undefined
        ? registeredAtMs + Math.max(0, intent.startsInMs)
        : skewed
          ? registeredAtMs + leadMs
          : intent.startsAtMs;
    const entry: RegisteredIntent = {
      intent: { ...intent, estimatedDurationMs: duration },
      registeredAtMs,
      preRegistered: registeredAtMs <= startsAtMs,
      startsAtMs,
      endsAtMs: startsAtMs + duration,
    };
    this.intents.push(entry);
    if (this.intents.length > 100) this.intents = this.intents.slice(-80);
    this.counters.registered += 1;
    if (entry.preRegistered) this.counters.preRegistered += 1;
    else this.counters.late += 1;
    return entry;
  }

  /** Note a delivered candidate so an intent arriving AFTER
   *  the candidate (arrival race) can retract it. Bounded. */
  noteCandidate(candidate: EchoCandidate): void {
    this.candidates.push(candidate);
    if (this.candidates.length > 60) this.candidates = this.candidates.slice(-40);
  }

  /**
   * Arrival-race repair: candidates already delivered that
   * this (late-arriving) intent proves were echo. The caller
   * force-removes those rows; genuine candidates outside the
   * window or below threshold are untouched.
   */
  retractCandidatesFor(entry: RegisteredIntent): EchoCandidate[] {
    const out: EchoCandidate[] = [];
    this.candidates = this.candidates.filter((c) => {
      const verdict = this.checkAgainst(entry, c.text, c.atMs, {
        isFinal: c.isFinal,
        candidateUtteranceId: c.candidateId,
        candidateOnsetAtMs: c.onsetAtMs,
      });
      if (verdict.suppress) {
        out.push(c);
        this.counters.retroactiveRetracts += 1;
        return false;
      }
      return true;
    });
    return out;
  }

  private checkAgainst(
    entry: RegisteredIntent,
    text: string,
    atMs: number,
    opts: { isFinal: boolean; candidateUtteranceId?: string; candidateOnsetAtMs?: number },
  ): EchoGateVerdict & { afterTailMatch?: boolean } {
    if (opts.candidateUtteranceId && entry.intent.utteranceId === opts.candidateUtteranceId) {
      return { suppress: false, reason: "identity-exempt" };
    }
    // Speech that STARTED before playback cannot be its echo:
    // a genuine overlap quote beginning first is kept whole.
    if (
      opts.candidateOnsetAtMs !== undefined &&
      opts.candidateOnsetAtMs < entry.startsAtMs - INTENT_LEAD_MS
    ) {
      return { suppress: false, reason: "onset-before-playback" };
    }
    const windowStart = entry.startsAtMs - INTENT_LEAD_MS;
    const windowEnd = entry.endsAtMs + INTENT_TAIL_MS;
    if (atMs < windowStart) return { suppress: false, reason: "before-window" };
    if (atMs > windowEnd) {
      const sim = echoSimilarity(text, entry.intent.text);
      return {
        suppress: false,
        reason: "after-tail",
        afterTailMatch: sim.matchedTokens >= 3 && sim.containment >= 0.8,
      };
    }
    const strongWindow = atMs <= entry.endsAtMs + INTENT_STRONG_TAIL_MS;
    const sim = echoSimilarity(text, entry.intent.text);
    if (echoShouldSuppress(sim, { isFinal: opts.isFinal, strongWindow })) {
      return {
        suppress: true,
        reason: entry.preRegistered ? "pre-registered-echo" : "late-registered-echo",
        matchedUtteranceId: entry.intent.utteranceId,
        containment: sim.containment,
      };
    }
    return { suppress: false, reason: "no-match" };
  }

  /**
   * Judge a candidate transcript against pre-registered
   * intents (own phone's + room-broadcast peer intents).
   * `candidateUtteranceId` exempts the utterance being played
   * itself. Genuine repeat/quote after the tail is kept.
   */
  check(
    candidateText: string,
    atMs: number,
    opts: { isFinal: boolean; candidateUtteranceId?: string; candidateOnsetAtMs?: number },
  ): EchoGateVerdict {
    const text = candidateText.trim();
    if (!text) return { suppress: false, reason: "empty" };
    let keptAfterTail = false;
    let exemptReason: string | null = null;
    for (const entry of this.intents) {
      const verdict = this.checkAgainst(entry, text, atMs, opts);
      if (verdict.suppress) {
        this.counters.suppressed += 1;
        return verdict;
      }
      if (verdict.afterTailMatch) keptAfterTail = true;
      if (verdict.reason === "onset-before-playback" || verdict.reason === "identity-exempt") {
        exemptReason = verdict.reason;
      }
    }
    if (keptAfterTail) this.counters.keptAfterTail += 1;
    return {
      suppress: false,
      reason: keptAfterTail ? "kept-after-tail" : exemptReason ?? "no-match",
    };
  }

  activeCount(atMs: number): number {
    return this.intents.filter(
      (e) => atMs >= e.startsAtMs - INTENT_LEAD_MS && atMs <= e.endsAtMs + INTENT_TAIL_MS,
    ).length;
  }

  /** Call-session reset (fix round 1): intents/candidates from
   *  a previous call must never suppress the next call. */
  clear(): void {
    this.intents = [];
    this.candidates = [];
    this.counters = {
      registered: 0, preRegistered: 0, late: 0, suppressed: 0,
      keptAfterTail: 0, retroactiveRetracts: 0,
    };
  }
}

/**
 * Residual-energy verdict combining NLMS residual with the
 * fingerprint. Echo-only: mic loud, residual ≈ silence → mint
 * no segment. Genuine overlap: residual carries the new voice
 * → keep the segment even when words partly match the played
 * text (quote/confirmation over playback). Mic capture itself
 * is never held — this judges segments, not the microphone.
 */
export function residualVerdict(input: {
  micRms: number;
  residualRms: number;
  fingerprintSuppress: boolean;
}): { mintSegment: boolean; reason: string } {
  const residualSpeech = input.residualRms >= VOICED_MIN_RMS;
  if (!residualSpeech && input.micRms >= VOICED_MIN_RMS) {
    return { mintSegment: false, reason: "echo-only-residual-silence" };
  }
  if (residualSpeech && input.fingerprintSuppress) {
    // Residual proves a live voice beyond the echo; only a
    // verbatim fingerprint with weak residual is echo. Strong
    // residual = genuine overlap/quote — keep whole.
    if (
      input.residualRms >= input.micRms * 0.5 ||
      // Quiet genuine overlap (fix round 1): residual at/above
      // quiet-speech level is a live voice beyond the echo,
      // even when the played voice dominates the mic.
      input.residualRms >= 0.0025
    ) {
      return { mintSegment: true, reason: "overlap-residual-speech" };
    }
    return { mintSegment: false, reason: "fingerprint-echo-weak-residual" };
  }
  if (residualSpeech) return { mintSegment: true, reason: "residual-speech" };
  return { mintSegment: false, reason: "silence" };
}

/* ------------------------------------------------------------------ */
/* NLMS adaptive echo canceller (known-reference subtraction)          */
/* ------------------------------------------------------------------ */

/**
 * Normalized LMS adaptive filter: reference = exact PCM this
 * phone is playing, mic = capture, output = residual with the
 * echo path (delay + gain + reverb taps) subtracted. Partial
 * cancellation on nonlinear iOS paths is expected — layers
 * above (pre-registration + fingerprint) catch the rest.
 * Divergence guard: residual energy exploding past mic energy
 * resets the weights instead of amplifying the room.
 */
export class NlmsCanceller {
  private weights: Float32Array;
  private refRing: Float32Array;
  private head = 0;
  readonly taps: number;
  /** Bulk delay (samples) skipped before the adaptive span —
   *  speaker->mic paths run 20-80 ms; the span must START
   *  before the echo arrives and END after its reverb tail. */
  readonly delaySamples: number;
  private readonly mu: number;
  private readonly leak: number;
  resets = 0;

  constructor(opts?: { taps?: number; mu?: number; leak?: number; delaySamples?: number }) {
    // Fix round 1: 256 taps = 16 ms could not cancel a 50 ms
    // delay echo (measured -0.6 dB). Default span is now
    // 1536 taps = 96 ms at 16 kHz, covering bulk delay +
    // reverb. NOTE: not wired into the live audio path (no
    // AudioWorklet reference feed yet) — module-proven only,
    // and no live claim is made for it.
    this.taps = opts?.taps ?? 1536;
    this.delaySamples = Math.max(0, Math.floor(opts?.delaySamples ?? 0));
    this.mu = opts?.mu ?? 1.0; // faster convergence over long span
    this.leak = opts?.leak ?? 0.9999;
    this.weights = new Float32Array(this.taps);
    this.refRing = new Float32Array(this.taps + this.delaySamples + 1);
  }

  reset(): void {
    this.weights.fill(0);
    this.refRing.fill(0);
    this.head = 0;
    this.resets += 1;
  }

  private ringIndex(back: number): number {
    const n = this.refRing.length;
    return (((this.head - back) % n) + n) % n;
  }

  /** Process one block; reference and mic must be same length. */
  process(reference: ArrayLike<number>, mic: ArrayLike<number>): Float32Array {
    const n = Math.min(reference.length, mic.length);
    const residual = new Float32Array(n);
    let micEnergy = 0;
    let residualEnergy = 0;
    for (let i = 0; i < n; i++) {
      this.refRing[this.head] = reference[i];
      let estimate = 0;
      let refEnergy = 1e-8;
      for (let k = 0; k < this.taps; k++) {
        const ref = this.refRing[this.ringIndex(this.delaySamples + k)];
        estimate += this.weights[k] * ref;
        refEnergy += ref * ref;
      }
      const error = mic[i] - estimate;
      residual[i] = error;
      micEnergy += mic[i] * mic[i];
      residualEnergy += error * error;
      // Double-talk protection: residual far beyond the echo
      // estimate means a live second voice — freeze adaptation
      // so the canceller never learns to eat genuine overlap.
      const doubleTalk = Math.abs(error) > 2 * Math.abs(estimate) + 0.02;
      if (!doubleTalk) {
        const step = (this.mu * error) / refEnergy;
        for (let k = 0; k < this.taps; k++) {
          this.weights[k] =
            this.weights[k] * this.leak +
            step * this.refRing[this.ringIndex(this.delaySamples + k)];
        }
      }
      this.head = (this.head + 1) % this.refRing.length;
    }
    if (n > 0 && residualEnergy > micEnergy * 4 + 1e-6) {
      // Diverged (silence step blow-up / path change): reset
      // rather than feed amplified echo to the segmenter.
      this.reset();
      return Float32Array.from(mic as ArrayLike<number>).slice(0, n);
    }
    return residual;
  }
}

export function rmsOf(pcm: ArrayLike<number>): number {
  if (pcm.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
  return Math.sqrt(sum / pcm.length);
}

/** Echo suppression in dB: 20·log10(micRms / residualRms). */
export function suppressionDb(micRms: number, residualRms: number): number {
  if (micRms <= 0) return 0;
  if (residualRms <= 0) return 60;
  return 20 * Math.log10(micRms / residualRms);
}

/* ------------------------------------------------------------------ */
/* TTS serialization: one voice at a time, never overlapping          */
/* (Rakesh Dec 30: "no overlap")                                      */
/* ------------------------------------------------------------------ */

export interface PlaybackInterval {
  utteranceId: string;
  text: string;
  startMs: number;
  endMs: number;
  /** Raw peer audio ducks under this interval, never mutes. */
  duckRawAudio: true;
}

export const PLAYBACK_GAP_MS = 120;

/**
 * Serializes translated-voice playback: intervals never
 * intersect, queued clauses play in arrival order with a clean
 * gap, and a stale queued item (older than maxAge) is dropped
 * rather than spoken minutes late over fresh turns.
 */
export class PlaybackScheduler {
  private intervals: PlaybackInterval[] = [];
  private scheduledIds = new Set<string>();
  private soundedIds = new Set<string>();
  private lastEndMs = 0;
  counters = { scheduled: 0, droppedStale: 0, deduped: 0, released: 0 };

  schedule(input: {
    utteranceId: string;
    text: string;
    requestedAtMs: number;
    /** When the schedule decision is being made (stale-age
     *  check measures total age, not only queue wait). */
    nowMs?: number;
    durationMs?: number;
    maxAgeMs?: number;
  }): PlaybackInterval | null {
    // One voice per utterance (fix round 1): scheduling the
    // same utterance twice voices it twice — dedupe by id.
    if (this.scheduledIds.has(input.utteranceId)) {
      this.counters.deduped += 1;
      return null;
    }
    const duration =
      input.durationMs && input.durationMs > 0
        ? input.durationMs
        : estimatePlayedDurationMs(input.text);
    const nowMs = input.nowMs ?? input.requestedAtMs;
    const startMs = Math.max(nowMs, this.lastEndMs + PLAYBACK_GAP_MS);
    const maxAge = input.maxAgeMs ?? 30_000;
    if (startMs - input.requestedAtMs > maxAge || nowMs - input.requestedAtMs > maxAge) {
      this.counters.droppedStale += 1;
      return null;
    }
    this.scheduledIds.add(input.utteranceId);
    const interval: PlaybackInterval = {
      utteranceId: input.utteranceId,
      text: input.text,
      startMs,
      endMs: startMs + duration,
      duckRawAudio: true,
    };
    this.intervals.push(interval);
    this.lastEndMs = interval.endMs;
    this.counters.scheduled += 1;
    return interval;
  }

  /** TTS actually sounded: claim can never be released. */
  markSounded(utteranceId: string): void {
    this.soundedIds.add(utteranceId);
  }

  /** Tester R1 T4: TTS failed before sounding — release the
   *  schedule so a retry/copy may voice. Interval removed and
   *  the queue tail recomputed so no phantom gap remains. */
  release(utteranceId: string): boolean {
    if (this.soundedIds.has(utteranceId)) return false;
    if (!this.scheduledIds.delete(utteranceId)) return false;
    this.intervals = this.intervals.filter((i) => i.utteranceId !== utteranceId);
    this.lastEndMs = this.intervals.reduce((m, i) => Math.max(m, i.endMs), 0);
    this.counters.released += 1;
    return true;
  }

  /** Proof helper: true iff no two intervals intersect. */
  static intervalsNeverOverlap(intervals: PlaybackInterval[]): boolean {
    const sorted = [...intervals].sort((a, b) => a.startMs - b.startMs);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].startMs < sorted[i - 1].endMs) return false;
    }
    return true;
  }

  get scheduled(): PlaybackInterval[] {
    return [...this.intervals];
  }

  clear(): void {
    this.intervals = [];
    this.scheduledIds.clear();
    this.soundedIds.clear();
    this.lastEndMs = 0;
    this.counters = { scheduled: 0, droppedStale: 0, deduped: 0, released: 0 };
  }
}
