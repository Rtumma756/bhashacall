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
  if (f.rms < VOICED_MIN_RMS) return "ambient";
  if (
    f.harmonicity >= VOICED_MIN_HARMONICITY &&
    f.zcr <= VOICED_MAX_ZCR
  ) {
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

/** Token containment of the shorter text in the longer. */
export function textAgreement(a: string, b: string): number {
  const ta = normalizeEchoTokens(a);
  const tb = normalizeEchoTokens(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  const setB = new Map<string, number>();
  for (const t of tb) setB.set(t, (setB.get(t) ?? 0) + 1);
  let matched = 0;
  for (const t of ta) {
    const left = setB.get(t) ?? 0;
    if (left > 0) {
      matched += 1;
      setB.set(t, left - 1);
    }
  }
  return matched / Math.min(ta.length, tb.length);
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
    Number.isFinite(input.confidence) &&
    input.confidence < LOW_CONFIDENCE_MAX
  ) {
    if (input.secondLegText === undefined) {
      return { action: "hold", reason: `low-confidence ${input.confidence.toFixed(2)}` };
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
  endsAtMs: number;
}

export interface EchoGateVerdict {
  suppress: boolean;
  reason: string;
  matchedUtteranceId?: string;
  containment?: number;
}

export class PlaybackIntentRegistry {
  private intents: RegisteredIntent[] = [];
  counters = { registered: 0, preRegistered: 0, late: 0, suppressed: 0, keptAfterTail: 0 };

  /**
   * Register BEFORE playing. The API shape enforces the order:
   * callers build the intent, register it, broadcast it, and
   * only then start audio. Late registration is counted, never
   * silently treated as pre-registration.
   */
  register(intent: PlaybackIntentEnvelope, registeredAtMs: number): RegisteredIntent {
    const duration =
      intent.estimatedDurationMs > 0
        ? intent.estimatedDurationMs
        : estimatePlayedDurationMs(intent.text);
    const entry: RegisteredIntent = {
      intent: { ...intent, estimatedDurationMs: duration },
      registeredAtMs,
      preRegistered: registeredAtMs <= intent.startsAtMs,
      endsAtMs: intent.startsAtMs + duration,
    };
    this.intents.push(entry);
    if (this.intents.length > 100) this.intents = this.intents.slice(-80);
    this.counters.registered += 1;
    if (entry.preRegistered) this.counters.preRegistered += 1;
    else this.counters.late += 1;
    return entry;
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
    opts: { isFinal: boolean; candidateUtteranceId?: string },
  ): EchoGateVerdict {
    const text = candidateText.trim();
    if (!text) return { suppress: false, reason: "empty" };
    let keptAfterTail = false;
    for (const entry of this.intents) {
      if (opts.candidateUtteranceId && entry.intent.utteranceId === opts.candidateUtteranceId) {
        continue;
      }
      const windowStart = entry.intent.startsAtMs - INTENT_LEAD_MS;
      const windowEnd = entry.endsAtMs + INTENT_TAIL_MS;
      if (atMs < windowStart) continue;
      if (atMs > windowEnd) {
        // Would it have matched inside the window? Then this is
        // a genuine repeat/quote after the tail — keep, count.
        const sim = echoSimilarity(text, entry.intent.text);
        if (sim.matchedTokens >= 3 && sim.containment >= 0.8) keptAfterTail = true;
        continue;
      }
      const strongWindow = atMs <= entry.endsAtMs + INTENT_STRONG_TAIL_MS;
      const sim = echoSimilarity(text, entry.intent.text);
      if (echoShouldSuppress(sim, { isFinal: opts.isFinal, strongWindow })) {
        this.counters.suppressed += 1;
        return {
          suppress: true,
          reason: entry.preRegistered ? "pre-registered-echo" : "late-registered-echo",
          matchedUtteranceId: entry.intent.utteranceId,
          containment: sim.containment,
        };
      }
    }
    if (keptAfterTail) this.counters.keptAfterTail += 1;
    return { suppress: false, reason: keptAfterTail ? "kept-after-tail" : "no-match" };
  }

  activeCount(atMs: number): number {
    return this.intents.filter(
      (e) => atMs >= e.intent.startsAtMs - INTENT_LEAD_MS && atMs <= e.endsAtMs + INTENT_TAIL_MS,
    ).length;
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
    if (input.residualRms >= input.micRms * 0.5) {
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
  private readonly mu: number;
  private readonly leak: number;
  resets = 0;

  constructor(opts?: { taps?: number; mu?: number; leak?: number }) {
    this.taps = opts?.taps ?? 256; // 16 ms at 16 kHz
    this.mu = opts?.mu ?? 0.5;
    this.leak = opts?.leak ?? 0.9999;
    this.weights = new Float32Array(this.taps);
    this.refRing = new Float32Array(this.taps);
  }

  reset(): void {
    this.weights.fill(0);
    this.refRing.fill(0);
    this.head = 0;
    this.resets += 1;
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
        const idx = (this.head - k + this.taps) % this.taps;
        const ref = this.refRing[idx];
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
          const idx = (this.head - k + this.taps) % this.taps;
          this.weights[k] = this.weights[k] * this.leak + step * this.refRing[idx];
        }
      }
      this.head = (this.head + 1) % this.taps;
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
  private lastEndMs = 0;
  counters = { scheduled: 0, droppedStale: 0 };

  schedule(input: {
    utteranceId: string;
    text: string;
    requestedAtMs: number;
    durationMs?: number;
    maxAgeMs?: number;
  }): PlaybackInterval | null {
    const duration =
      input.durationMs && input.durationMs > 0
        ? input.durationMs
        : estimatePlayedDurationMs(input.text);
    const startMs = Math.max(input.requestedAtMs, this.lastEndMs + PLAYBACK_GAP_MS);
    const maxAge = input.maxAgeMs ?? 30_000;
    if (startMs - input.requestedAtMs > maxAge) {
      this.counters.droppedStale += 1;
      return null;
    }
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
}
