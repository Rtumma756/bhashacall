/**
 * JTCE-R5.5 — provider-independent acoustic phrase-boundary
 * alignment research (Astra design, founder-approved
 * 2026-12-19). Pure engine: no DOM, no PeerJS, no provider
 * calls, no inference, NO raw audio storage (PCM is consumed
 * frame-by-frame and dropped; only bounded feature history
 * and candidate metadata are retained).
 *
 * Why: R6 prep proved alignment-free C1 (P2+gated P3) gains
 * zero critical segments vs P0 because Live supplies no
 * phrase alignment. R5.5 tests whether a LOCAL acoustic
 * boundary detector can supply resumable phrase starts.
 * C1 stays frozen/historical; P2 is no longer the default
 * fallback — P0 is. P2 remains a comparator only.
 *
 * Candidates: R55-C2 variants
 *   C2-A acoustic only, P0 fallback
 *   C2-B acoustic + prosody (pitch declination/reset)
 *   C2-C transcript-assisted: hazard VETO only. Transcript
 *        never creates a candidate and never invents or
 *        adjusts a timing. No Whisper/LLM/forced alignment.
 *
 * A candidate is a RESUMABLE PHRASE START: speech onset
 * after a quiet gap, evidenced by the preceding decline /
 * quiet / restart. Silence alone is NOT a safe boundary:
 * short-burst sequences (digit-by-digit numbers, spelled
 * items) produce onsets after gaps that must not be treated
 * as phrase starts — they are hazard-penalised and, under
 * C2-C, vetoed when the transcript carries a hazard.
 *
 * Evidence honesty: `acousticConfidence` is DSP confidence
 * only. `semanticConfidence` is always null (unknown) —
 * acoustic evidence is never rounded up to meaning.
 * Synthetic fixtures prove DSP correctness only, not real
 * phrase accuracy. No superiority/Gate/funding claim.
 */
import { fnv1a } from "./recovery";

export type AlignmentVariant = "C2-A" | "C2-B" | "C2-C";
export const ALIGNMENT_VARIANTS: readonly AlignmentVariant[] =
  ["C2-A", "C2-B", "C2-C"];
export function isAlignmentVariant(v: unknown): v is AlignmentVariant {
  return v === "C2-A" || v === "C2-B" || v === "C2-C";
}
export function parseAlignmentSelection(
  v: string | null | undefined,
): AlignmentVariant | null {
  return isAlignmentVariant(v) ? v : null;
}

/** Parse `?jtce-alignment=C2-A&jtce-harness=1`. Malformed or
 * absent = no selection (never a default variant). */
export function parseAlignmentQuery(
  search: string | null | undefined,
): { variant: AlignmentVariant | null; harness: boolean } {
  if (!search) return { variant: null, harness: false };
  try {
    const q = new URLSearchParams(search);
    return {
      variant: parseAlignmentSelection(q.get("jtce-alignment")),
      harness: q.get("jtce-harness") === "1",
    };
  } catch {
    return { variant: null, harness: false };
  }
}

/** Frozen R5.5 defaults (Astra). Changing any value is a new
 * candidate revision, not a tweak. */
export const R55 = Object.freeze({
  windowMs: 20,
  hopMs: 10,
  quietCandidatesMs: Object.freeze([80, 150, 250]),
  minQuietMs: 80,
  maxRewindMs: 800,
  featureHistoryMs: 3000,
  addedBufferingMs: 0,
  minSpeechRunMs: 120,
  shortBurstMs: 280,
  acceptConfidence: 0.9,
  candidateCap: 500,
  queueCap: 64,
  workerLagDisableMs: 250,
  fallbackPolicy: "P0" as const,
  comparatorPolicy: "P2" as const,
});
export const R55_FINGERPRINT = fnv1a(JSON.stringify(R55));

export type AlignmentEvidenceClass =
  | "acoustic" | "acoustic+prosody" | "acoustic+prosody+transcript-veto";

export interface FrameStats {
  /** Frame start, ms from stream start. */
  tMs: number;
  rms: number;
  peak: number;
  zcr: number;
  /** Derivative-RMS / RMS spectral-centroid proxy (0..~2). */
  spectralProxy: number;
  /** Autocorrelation pitch Hz, or null (unvoiced/not run). */
  pitchHz: number | null;
  speech: boolean;
  noiseFloor: number;
}

/** Light per-window stats — also the AudioWorklet-side shape
 * (RMS/ZCR only there; heavy analysis runs in a Worker). */
export function computeFrameStats(
  samples: Float32Array, sampleRate: number, tMs: number,
  noiseFloor: number, withPitch: boolean,
): FrameStats {
  const n = samples.length;
  let sum = 0, peak = 0, crossings = 0, dsum = 0;
  for (let i = 0; i < n; i++) {
    const s = samples[i];
    sum += s * s;
    const a = Math.abs(s);
    if (a > peak) peak = a;
    if (i > 0) {
      if ((s >= 0) !== (samples[i - 1] >= 0)) crossings++;
      const d = s - samples[i - 1];
      dsum += d * d;
    }
  }
  const rms = n ? Math.sqrt(sum / n) : 0;
  const zcr = n > 1 ? crossings / (n - 1) : 0;
  const spectralProxy = rms > 1e-9
    ? Math.sqrt(dsum / Math.max(1, n - 1)) / rms : 0;
  const speech = rms > Math.max(noiseFloor * 3, 0.012);
  return {
    tMs, rms, peak, zcr, spectralProxy,
    pitchHz: withPitch && speech
      ? estimatePitchHz(samples, sampleRate) : null,
    speech, noiseFloor,
  };
}

/** Autocorrelation pitch on a decimated copy (~8 kHz).
 * Returns null when periodicity is weak — never guessed. */
export function estimatePitchHz(
  samples: Float32Array, sampleRate: number,
): number | null {
  const step = Math.max(1, Math.round(sampleRate / 4000));
  const sr = sampleRate / step;
  const m = Math.floor(samples.length / step);
  if (m < 32) return null;
  const x = new Float32Array(m);
  let mean = 0;
  for (let i = 0; i < m; i++) { x[i] = samples[i * step]; mean += x[i]; }
  mean /= m;
  let energy = 0;
  for (let i = 0; i < m; i++) { x[i] -= mean; energy += x[i] * x[i]; }
  if (energy <= 1e-12) return null;
  const minLag = Math.max(2, Math.floor(sr / 400));
  const maxLag = Math.min(m - 2, Math.ceil(sr / 70));
  let bestLag = -1, bestCorr = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let c = 0;
    for (let i = 0; i + lag < m; i++) c += x[i] * x[i + lag];
    const norm = c / energy;
    if (norm > bestCorr) { bestCorr = norm; bestLag = lag; }
  }
  if (bestLag < 0 || bestCorr < 0.55) return null;
  return sr / bestLag;
}

export interface BoundaryCandidate {
  id: string;
  streamId: string;
  revisionId: string;
  /** Resumable phrase-start offset, ms from stream start. */
  offsetMs: number;
  /** Stream epoch: incremented on discontinuity/background/
   * identity change. Prior-epoch candidates are stale even
   * under identical stream/revision ids (QA H2). */
  epoch: number;
  /** When this boundary became available to a decision
   * (onset detection time, stream ms). A boundary cannot be
   * used before it exists. */
  availableAtMs: number;
  variant: AlignmentVariant;
  evidenceClass: AlignmentEvidenceClass;
  /** DSP confidence 0..1. NOT semantic confidence. */
  acousticConfidence: number;
  semanticConfidence: null;
  features: {
    precedingQuietMs: number;
    precedingSpeechRunMs: number;
    energyDeclineRatio: number;
    restart: boolean;
    snrDb: number;
    zcrChange: number;
    spectralChange: number;
    pitchDeclinationHz: number | null;
    pitchResetHz: number | null;
    shortBurstHazard: boolean;
    initialOnset: boolean;
  };
  /** Frozen-eligibility snapshot at emission time. */
  eligibleAtEmission: boolean;
}

export interface AlignmentPushMeta {
  streamId: string;
  revisionId: string;
  sampleRate: number;
  /** Chunk does not continue the previous chunk. */
  discontinuity?: boolean;
  /** App backgrounded: eligibility invalidated (iOS). */
  backgrounded?: boolean;
}

export interface AlignmentSnapshot {
  variant: AlignmentVariant;
  fingerprint: string;
  framesProcessed: number;
  candidatesEmitted: number;
  candidatesRetained: number;
  featureHistoryFrames: number;
  resets: number;
  invalidated: boolean;
  disabled: boolean;
  disableReason: string | null;
  /** Always 0 by construction; asserted in tests. */
  /** Transient pending PCM bytes (tail awaiting frames).
   * Measured, not hardcoded (QA H3). No PCM is stored
   * beyond the pending tail; history is features only. */
  rawAudioRetainedBytes: number;
  epoch: number;
  providerCalls: 0;
}

type AblatableFeature =
  | "quiet" | "decline" | "restart" | "snr" | "zcr"
  | "spectral" | "pitch" | "short-burst-penalty";

export class AlignmentAnalyzer {
  readonly variant: AlignmentVariant;
  private readonly ablate: ReadonlySet<AblatableFeature>;
  private streamId: string | null = null;
  private revisionId: string | null = null;
  private sampleRate = 0;
  private pending = new Float32Array(0);
  private streamSamples = 0; // samples consumed into frames base
  private nextFrameSample = 0;
  private noiseFloor = 0.004;
  private history: FrameStats[] = [];
  private candidates: BoundaryCandidate[] = [];
  private framesProcessed = 0;
  private resets = 0;
  private invalidated = false;
  private disabled = false;
  private disableReason: string | null = null;
  // state machine
  private inSpeech = false;
  private speechRunStartMs = 0;
  private lastSpeechEndMs = 0;
  private quietStartMs: number | null = null;
  private preQuietSpeechRunMs = 0;
  private preQuietRms: number[] = [];
  private preQuietPitch: number[] = [];
  private preQuietZcr = 0;
  private preQuietSpectral = 0;
  private seenSpeech = false;
  private candidateSeq = 0;
  private epoch = 1;
  private frameSeq = 0;
  private issued = new Map<string, BoundaryCandidate>();
  private recentRunMs: number[] = [];

  constructor(
    variant: AlignmentVariant,
    opts?: { ablate?: AblatableFeature[] },
  ) {
    this.variant = variant;
    this.ablate = new Set(opts?.ablate ?? []);
  }

  private get withPitch(): boolean {
    return this.variant !== "C2-A" && !this.ablate.has("pitch");
  }

  /** Reset all stream state. Stale candidates are dropped —
   * never reused across discontinuity/revision/background. */
  reset(_reason: string): void {
    this.resets++;
    this.epoch++;
    this.noiseFloor = 0.004;
    this.frameSeq = 0;
    this.preQuietZcr = 0;
    this.preQuietSpectral = 0;
    this.recentRunMs = [];
    this.issued.clear();
    this.pending = new Float32Array(0);
    this.streamSamples = 0;
    this.nextFrameSample = 0;
    this.history = [];
    this.candidates = [];
    this.inSpeech = false;
    this.quietStartMs = null;
    this.seenSpeech = false;
    this.preQuietRms = [];
    this.preQuietPitch = [];
  }

  invalidate(reason: string): void {
    this.invalidated = true;
    this.reset(reason);
  }

  disable(reason: string): void {
    this.disabled = true;
    this.disableReason = reason;
    this.candidates = [];
  }

  /**
   * Consume a PCM chunk. Chunk boundaries never affect frame
   * alignment (frames are anchored to stream sample index),
   * so metamorphic chunk invariance holds exactly. PCM is
   * dropped as soon as its frames are computed.
   * Returns candidates emitted by this chunk.
   */
  pushPcm(pcm: Float32Array, meta: AlignmentPushMeta): BoundaryCandidate[] {
    if (this.disabled) return [];
    // QA H3: invalid sample rate made hop=0 (infinite loop)
    // or retained unbounded PCM. Validate + cap, disable to
    // P0 fallback on abuse instead of hanging/retaining.
    if (!Number.isFinite(meta.sampleRate) ||
        !Number.isInteger(meta.sampleRate) ||
        meta.sampleRate < 8000 || meta.sampleRate > 96000 ||
        !pcm || pcm.length > (1 << 20)) {
      this.disable("invalid-sample-rate-or-oversize-chunk");
      return [];
    }
    if (meta.backgrounded) { this.invalidate("backgrounded"); return []; }
    if (this.streamId === null) {
      this.streamId = meta.streamId;
      this.revisionId = meta.revisionId;
      this.sampleRate = meta.sampleRate;
    } else if (
      meta.discontinuity ||
      meta.streamId !== this.streamId ||
      meta.revisionId !== this.revisionId ||
      meta.sampleRate !== this.sampleRate
    ) {
      // Wrong stream/revision/rate or a gap: stale state and
      // stale candidates must never carry over.
      this.reset("discontinuity-or-identity-change");
      this.streamId = meta.streamId;
      this.revisionId = meta.revisionId;
      this.sampleRate = meta.sampleRate;
    }
    this.invalidated = false;
    // Large chunks are consumed in slices so pending PCM
    // stays bounded regardless of caller chunking (QA H3).
    if (pcm.length > meta.sampleRate) {
      const out: BoundaryCandidate[] = [];
      const slice = Math.floor(meta.sampleRate / 2);
      for (let off = 0; off < pcm.length; off += slice) {
        out.push(...this.pushPcm(pcm.subarray(off, off + slice),
          off === 0 ? meta : { ...meta, discontinuity: false }));
        if (this.disabled) break;
      }
      return out;
    }
    const merged = new Float32Array(this.pending.length + pcm.length);
    merged.set(this.pending);
    merged.set(pcm, this.pending.length);
    this.pending = merged;

    const sr = this.sampleRate;
    const win = Math.round((R55.windowMs / 1000) * sr);
    const hop = Math.round((R55.hopMs / 1000) * sr);
    const emitted: BoundaryCandidate[] = [];
    // pending[0] corresponds to absolute sample streamSamples.
    while (this.nextFrameSample + win <= this.streamSamples + this.pending.length) {
      const start = this.nextFrameSample - this.streamSamples;
      const frame = this.pending.subarray(start, start + win);
      const tMs = (this.nextFrameSample / sr) * 1000;
      const stats = computeFrameStats(
        frame, sr, tMs, this.noiseFloor,
        this.withPitch && this.frameSeq % 3 === 0);
      this.framesProcessed++; this.frameSeq++;
      this.onFrame(stats, emitted, frame);
      this.nextFrameSample += hop;
    }
    // Drop consumed PCM: keep only from nextFrameSample on.
    const keepFrom = this.nextFrameSample - this.streamSamples;
    if (keepFrom > 0) {
      this.pending = this.pending.slice(keepFrom);
      this.streamSamples = this.nextFrameSample;
    }
    // Copies: mutating a returned candidate must not rewrite
    // retained state (QA H1).
    return emitted.map((c) => ({ ...c, features: { ...c.features } }));
  }

  private onFrame(
    f: FrameStats, emitted: BoundaryCandidate[], frame?: Float32Array,
  ): void {
    // Onset pitch must not depend on the every-3rd-frame
    // sampling phase: compute it on demand for onset frames.
    if (f.speech && !this.inSpeech && this.withPitch &&
        f.pitchHz === null && frame) {
      f = { ...f, pitchHz: estimatePitchHz(frame, this.sampleRate) };
    }
    this.history.push(f);
    const cap = Math.round(R55.featureHistoryMs / R55.hopMs);
    if (this.history.length > cap) this.history.splice(0, this.history.length - cap);
    // Adaptive noise floor: track quiet frames only, slowly.
    if (!f.speech && f.rms > 0) {
      this.noiseFloor = Math.min(0.05,
        Math.max(0.0005, this.noiseFloor * 0.98 + f.rms * 0.02));
    }
    if (f.speech && !this.inSpeech) {
      // Onset.
      this.inSpeech = true;
      this.speechRunStartMs = f.tMs;
      if (!this.seenSpeech) {
        this.seenSpeech = true;
        emitted.push(this.emit(f, {
          precedingQuietMs: 0, precedingSpeechRunMs: 0,
          energyDeclineRatio: 0, restart: false,
          pitchDeclinationHz: null, pitchResetHz: null,
          shortBurstHazard: false, initialOnset: true,
          zcrChange: 0, spectralChange: 0,
        }));
      } else if (this.quietStartMs !== null) {
        const quietMs = f.tMs - this.quietStartMs;
        // Short-burst sequences (digits/items) with a short
        // gap do not even emit: silence != safe boundary.
        // A long pause after a short phrase still emits,
        // hazard-flagged and confidence-penalised.
        if (quietMs >= R55.minQuietMs &&
            this.preQuietSpeechRunMs >= R55.minSpeechRunMs &&
            (this.preQuietSpeechRunMs >= R55.shortBurstMs ||
             quietMs >= 250)) {
          emitted.push(this.emit(f, {
            precedingQuietMs: quietMs,
            precedingSpeechRunMs: this.preQuietSpeechRunMs,
            energyDeclineRatio: declineRatio(this.preQuietRms),
            restart: true,
            pitchDeclinationHz: pitchDeclination(this.preQuietPitch),
            pitchResetHz: pitchReset(this.preQuietPitch, f.pitchHz),
            // Acoustic alone cannot distinguish a short phrase
            // from a spoken digit/item (280-600 ms bursts):
            // any boundary after a <600 ms run is hazard-
            // flagged from the FIRST burst, not the fourth.
            // Transcript confirmation (C2-C) can lift it.
            shortBurstHazard: this.preQuietSpeechRunMs < 600,
            initialOnset: false,
            zcrChange: Math.abs(f.zcr - this.preQuietZcr),
            spectralChange: Math.abs(f.spectralProxy - this.preQuietSpectral),
          }));
        }
      }
      this.quietStartMs = null;
    } else if (!f.speech && this.inSpeech) {
      this.inSpeech = false;
      this.lastSpeechEndMs = f.tMs;
      this.quietStartMs = f.tMs;
      this.preQuietSpeechRunMs = f.tMs - this.speechRunStartMs;
      this.recentRunMs.push(this.preQuietSpeechRunMs);
      if (this.recentRunMs.length > 6) this.recentRunMs.shift();
      const recent = this.history.filter(
        (h) => h.speech && h.tMs >= f.tMs - 300);
      const pitchWindow = this.history.filter(
        (h) => h.speech && h.tMs >= f.tMs - 600);
      this.preQuietRms = recent.map((h) => h.rms);
      this.preQuietPitch = pitchWindow
        .map((h) => h.pitchHz).filter((p): p is number => p !== null);
      const last = recent[recent.length - 1];
      this.preQuietZcr = last?.zcr ?? 0;
      this.preQuietSpectral = last?.spectralProxy ?? 0;
    }
  }

  private emit(
    f: FrameStats,
    feat: Omit<BoundaryCandidate["features"], "snrDb">,
  ): BoundaryCandidate {
    const snrDb = f.noiseFloor > 0
      ? 20 * Math.log10(Math.max(f.rms, 1e-9) / f.noiseFloor) : 0;
    const features = { ...feat, snrDb };
    const confidence = this.confidence(features);
    const cand: BoundaryCandidate = {
      id: `r55-${++this.candidateSeq}`,
      streamId: this.streamId ?? "",
      revisionId: this.revisionId ?? "",
      offsetMs: Math.round(f.tMs),
      epoch: this.epoch,
      availableAtMs: Math.round(f.tMs),
      variant: this.variant,
      evidenceClass: this.variant === "C2-A" ? "acoustic"
        : this.variant === "C2-B" ? "acoustic+prosody"
        : "acoustic+prosody+transcript-veto",
      acousticConfidence: confidence,
      semanticConfidence: null,
      features,
      eligibleAtEmission: !this.invalidated && !this.disabled,
    };
    this.candidates.push(cand);
    this.issued.set(cand.id, cand);
    if (this.candidates.length > R55.candidateCap) {
      const evicted = this.candidates.splice(
        0, this.candidates.length - R55.candidateCap);
      for (const e of evicted) this.issued.delete(e.id);
    }
    return cand;
  }

  private confidence(feat: BoundaryCandidate["features"]): number {
    if (feat.initialOnset) return 0.6;
    let c = 0.45;
    if (!this.ablate.has("quiet")) {
      c += feat.precedingQuietMs >= 250 ? 0.3
        : feat.precedingQuietMs >= 150 ? 0.24 : 0.14;
    }
    if (!this.ablate.has("decline")) {
      c += feat.energyDeclineRatio >= 0.5 ? 0.1
        : feat.energyDeclineRatio >= 0.25 ? 0.06 : 0;
    }
    if (!this.ablate.has("restart") && feat.restart) c += 0.05;
    if (!this.ablate.has("snr")) {
      c += feat.snrDb >= 20 ? 0.05 : feat.snrDb >= 12 ? 0.02 : -0.08;
    }
    if (!this.ablate.has("zcr") && feat.zcrChange >= 0.05) c += 0.02;
    if (!this.ablate.has("spectral") && feat.spectralChange >= 0.15) c += 0.02;
    if (this.variant !== "C2-A" && !this.ablate.has("pitch")) {
      if (feat.pitchDeclinationHz !== null && feat.pitchDeclinationHz >= 10) c += 0.06;
      if (feat.pitchResetHz !== null && feat.pitchResetHz >= 10) c += 0.06;
      if (feat.pitchDeclinationHz === null && feat.pitchResetHz === null) c -= 0.03;
    }
    if (feat.precedingSpeechRunMs >= 600) c += 0.05;
    if (!this.ablate.has("short-burst-penalty") && feat.shortBurstHazard) {
      // Silence != safe boundary: digit/item sequences.
      c -= 0.35;
    }
    return Math.max(0, Math.min(0.99, c));
  }

  /** Provenance: was this candidate emitted by this analyzer
   * in the current epoch? (QA H1 forged-candidate check.) */
  hasIssued(candidateId: string, epoch: number): boolean {
    return epoch === this.epoch && this.issued.has(candidateId);
  }
  /** Canonical stored candidate (copy) or null. Facade
   * evaluation uses THIS, never caller-supplied content. */
  issuedCandidate(candidateId: string, epoch: number):
      BoundaryCandidate | null {
    if (epoch !== this.epoch) return null;
    const c = this.issued.get(candidateId);
    return c ? { ...c, features: { ...c.features } } : null;
  }
  get currentEpoch(): number { return this.epoch; }

  candidatesList(): BoundaryCandidate[] {
    return this.candidates.map((c) => ({ ...c, features: { ...c.features } }));
  }

  snapshot(): AlignmentSnapshot {
    return {
      variant: this.variant,
      fingerprint: R55_FINGERPRINT,
      framesProcessed: this.framesProcessed,
      candidatesEmitted: this.candidateSeq,
      candidatesRetained: this.candidates.length,
      featureHistoryFrames: this.history.length,
      resets: this.resets,
      invalidated: this.invalidated,
      disabled: this.disabled,
      disableReason: this.disableReason,
      rawAudioRetainedBytes: this.pending.length * 4,
      epoch: this.epoch,
      providerCalls: 0,
    };
  }
}

function declineRatio(rms: number[]): number {
  if (rms.length < 4) return 0;
  const peak = Math.max(...rms);
  if (peak <= 0) return 0;
  const tail = rms.slice(-3);
  const tailMean = tail.reduce((a, b) => a + b, 0) / tail.length;
  return Math.max(0, Math.min(1, 1 - tailMean / peak));
}
function pitchDeclination(pitch: number[]): number | null {
  if (pitch.length < 4) return null;
  const head = pitch.slice(0, Math.ceil(pitch.length / 2));
  const tail = pitch.slice(-Math.ceil(pitch.length / 2));
  const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
  return mean(head) - mean(tail);
}
function pitchReset(pre: number[], onsetPitch: number | null): number | null {
  if (!pre.length || onsetPitch === null) return null;
  return onsetPitch - pre[pre.length - 1];
}

/* ---------- transcript hazard veto (C2-C) ---------- */

const NUMBER_WORDS = new Set([
  "zero","one","two","three","four","five","six","seven","eight","nine",
  "ten","eleven","twelve","thirteen","fourteen","fifteen","sixteen",
  "seventeen","eighteen","nineteen","twenty","thirty","forty","fifty",
  "sixty","seventy","eighty","ninety","hundred","thousand","lakh","crore",
  "ek","do","teen","char","paanch","chhe","saat","aath","nau","das",
  "okati","rendu","moodu","nalugu","aidu","aaru","edu","enimidi",
  "tommidi","padi",
]);
const NEGATION_WORDS = new Set([
  "not","no","never","none","without","dont","don't","cannot","can't",
  "nahi","nahin","mat","kadu","kaadu","ledu","vaddu","cant",
]);
const CORRECTION_WORDS = new Set([
  "sorry","instead","actually","correction","rather","meant",
]);

export interface TranscriptHazard {
  hasNumber: boolean;
  hasNegation: boolean;
  hasCorrection: boolean;
  /** Terminal punctuation present (clause-complete hint). */
  terminalPunctuation: boolean;
  hazard: boolean;
}

export function analyzeTranscriptHazard(text: string): TranscriptHazard {
  const tokens = text.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);
  const hasNumber = tokens.some(
    (t) => /^\p{Nd}+$/u.test(t) || /^\d+(st|nd|rd|th)$/.test(t) ||
      NUMBER_WORDS.has(t)) || /[\p{Nd}\p{No}]/u.test(text);
  const hasNegation = tokens.some((t) => NEGATION_WORDS.has(t));
  const hasCorrection = tokens.some((t) => CORRECTION_WORDS.has(t));
  return {
    hasNumber, hasNegation, hasCorrection,
    terminalPunctuation: /[.!?।]\s*$/.test(text.trim()),
    hazard: hasNumber || hasNegation || hasCorrection,
  };
}

/* ---------- confidence gating / eligibility ---------- */

export interface AlignmentGateContext {
  streamId: string;
  revisionId: string;
  /** Buffered audio range available for replay, ms. */
  audioAvailableFromMs: number | null;
  audioAvailableToMs: number | null;
  /** Verified rendering position, ms; null = not established. */
  renderingPositionMs: number | null;
  /** Interruption point the rewind is measured from, ms. */
  interruptionMs: number;
  hazardTags?: readonly string[];
  /** C2-C only: current utterance transcript, if any. */
  transcript?: string | null;
  terminal?: boolean;
  backgrounded?: boolean;
  workerLagging?: boolean;
  /** Expected stream epoch; mismatch = stale candidate. */
  epoch?: number;
}

export interface AlignmentDecision {
  accepted: boolean;
  /** Policy executed when not accepted. Always P0. */
  fallbackPolicy: "P0";
  reasons: string[];
  rewindMs: number | null;
  evidenceClass: AlignmentEvidenceClass;
  acousticConfidence: number;
  semanticConfidence: null;
  transcriptVetoed: boolean;
  transcriptConfirmed: boolean;
}

/**
 * Frozen eligibility gate. Every check must pass; any doubt
 * falls back to P0 (never P2 by default). Transcript can
 * veto or confirm an EXISTING candidate; it can never create
 * one or move its offset (offset is read, never written).
 */
export function evaluateAlignmentCandidate(
  cand: BoundaryCandidate, ctx: AlignmentGateContext,
): AlignmentDecision {
  if (!cand || typeof cand !== "object" || !cand.features ||
      typeof cand.features !== "object" || !ctx) {
    return { accepted: false, fallbackPolicy: "P0",
      reasons: ["malformed-candidate"], rewindMs: null,
      evidenceClass: "acoustic", acousticConfidence: 0,
      semanticConfidence: null, transcriptVetoed: false,
      transcriptConfirmed: false };
  }
  const reasons: string[] = [];
  let transcriptVetoed = false;
  let transcriptConfirmed = false;
  const rewindMs = ctx.interruptionMs - cand.offsetMs;

  // QA H1: malformed/forged numerics must never accept.
  if (!Number.isFinite(cand.acousticConfidence) ||
      cand.acousticConfidence < 0 || cand.acousticConfidence > 1) {
    reasons.push("confidence-invalid");
  }
  if (!Number.isFinite(cand.offsetMs) || cand.offsetMs < 0) {
    reasons.push("offset-invalid");
  }
  if (!Number.isInteger(cand.epoch) || cand.epoch < 1) {
    reasons.push("epoch-invalid");
  }
  if (!["acoustic", "acoustic+prosody",
        "acoustic+prosody+transcript-veto"].includes(cand.evidenceClass)) {
    reasons.push("evidence-class-invalid");
  }
  if (ctx.epoch !== undefined && cand.epoch !== ctx.epoch) {
    reasons.push("stale-epoch");
  }
  if (!Number.isFinite(cand.availableAtMs) || cand.availableAtMs < 0) {
    reasons.push("available-at-invalid");
  } else if (cand.availableAtMs > ctx.interruptionMs) {
    reasons.push("boundary-not-yet-available");
  }
  if (cand.streamId !== ctx.streamId) reasons.push("wrong-stream");
  if (cand.revisionId !== ctx.revisionId) reasons.push("wrong-revision");
  if (!cand.eligibleAtEmission) reasons.push("ineligible-at-emission");
  if (ctx.terminal) reasons.push("terminal");
  if (ctx.backgrounded) reasons.push("backgrounded");
  if (ctx.workerLagging) reasons.push("worker-lagging");
  if (ctx.audioAvailableFromMs === null ||
      ctx.audioAvailableToMs === null ||
      !Number.isFinite(ctx.audioAvailableFromMs) ||
      !Number.isFinite(ctx.audioAvailableToMs) ||
      cand.offsetMs < ctx.audioAvailableFromMs ||
      ctx.interruptionMs > ctx.audioAvailableToMs) {
    reasons.push("audio-unavailable");
  }
  if (ctx.renderingPositionMs === null ||
      !Number.isFinite(ctx.renderingPositionMs)) {
    reasons.push("rendering-position-not-established");
  } else if (ctx.renderingPositionMs < cand.offsetMs) {
    reasons.push("rendering-position-before-boundary");
  }
  if (!Number.isFinite(rewindMs) || rewindMs < 0) {
    reasons.push("rewind-negative-or-invalid");
  } else if (rewindMs > R55.maxRewindMs) {
    reasons.push("rewind-over-800ms");
  }
  if (cand.features.shortBurstHazard) reasons.push("short-burst-hazard");
  if (ctx.hazardTags?.length) reasons.push("critical-hazard-tag");
  if (cand.acousticConfidence < R55.acceptConfidence) {
    reasons.push("below-accept-confidence");
  }
  if (cand.variant === "C2-C" && !ctx.transcript &&
      cand.features.shortBurstHazard) {
    reasons.push("transcript-missing-hazard-unresolved");
  }
  if (cand.variant === "C2-C" && ctx.transcript) {
    const hz = analyzeTranscriptHazard(ctx.transcript);
    if (hz.hazard && !cand.features.initialOnset) {
      transcriptVetoed = true;
      reasons.push("transcript-hazard-veto");
    } else if (hz.terminalPunctuation && !hz.hazard) {
      transcriptConfirmed = true;
      const hzIdx = reasons.indexOf("short-burst-hazard");
      if (hzIdx >= 0) reasons.splice(hzIdx, 1);
      // Confirmation can lift a marginal candidate over the
      // frozen threshold — eligibility gain without inventing
      // any timing. It cannot override any hard reason above.
      const idx = reasons.indexOf("below-accept-confidence");
      if (idx >= 0 && cand.acousticConfidence >= R55.acceptConfidence - 0.08 - 1e-9) {
        reasons.splice(idx, 1);
      }
    }
  }
  return {
    accepted: reasons.length === 0,
    fallbackPolicy: "P0",
    reasons,
    rewindMs: Number.isFinite(rewindMs) ? rewindMs : null,
    evidenceClass: cand.evidenceClass,
    acousticConfidence: cand.acousticConfidence,
    semanticConfidence: null,
    transcriptVetoed,
    transcriptConfirmed,
  };
}

/* ---------- deployment gate (mirrors R5 recovery gate) ---------- */

export interface AlignmentGateInput {
  deployment: "production" | "preview" | "local" | "unknown";
  jtceFlag: boolean;
  harness: boolean;
  selection: string | null;
}
export interface AlignmentGateResult extends AlignmentGateInput {
  active: boolean;
  variant: AlignmentVariant | null;
  reason: string;
}

export function alignmentGate(input: AlignmentGateInput): AlignmentGateResult {
  const variant = parseAlignmentSelection(input.selection);
  const base = { ...input, variant };
  if (input.deployment === "production") {
    return { ...base, active: false, reason: "production-ignores-overrides" };
  }
  if (input.deployment !== "preview") {
    return { ...base, active: false, reason: "not-preview" };
  }
  if (input.jtceFlag !== true) {
    return { ...base, active: false, reason: "flag-off" };
  }
  if (input.harness !== true) {
    return { ...base, active: false, reason: "no-harness" };
  }
  if (input.selection === null) {
    return { ...base, active: false, reason: "no-explicit-selection" };
  }
  if (!variant) {
    return { ...base, active: false, reason: "invalid-variant-selection" };
  }
  return { ...base, active: true, reason: "active-preview-harness" };
}

/** Recompute from echoed inputs — a forged {active:true}
 * gate is refused, same as R5. */
export function revalidateAlignmentGate(
  gate: AlignmentGateResult | null,
): AlignmentGateResult | null {
  if (!gate) return null;
  const recomputed = alignmentGate({
    deployment: gate.deployment, jtceFlag: gate.jtceFlag,
    harness: gate.harness, selection: gate.selection,
  });
  return recomputed.active === gate.active &&
    recomputed.variant === gate.variant ? recomputed : null;
}

/* ---------- iOS execution model: bounded worker queue ---------- */

/**
 * Bounded queue between AudioWorklet tap (light stats) and
 * Worker analysis. No SharedArrayBuffer dependency. If the
 * worker lags beyond the frozen threshold the feature
 * disables itself (P0 fallback) rather than adding latency;
 * discontinuity/backgrounding resets eligibility.
 */
export class BoundedAlignmentQueue<T> {
  private items: { item: T; enqueuedAtMs: number }[] = [];
  dropped = 0;
  disabled = false;
  disableReason: string | null = null;
  constructor(private readonly cap: number = R55.queueCap) {}

  enqueue(item: T, nowMs: number): boolean {
    if (this.disabled) return false;
    if (this.items.length >= this.cap) {
      this.dropped++;
      this.disable("queue-overflow");
      return false;
    }
    this.items.push({ item, enqueuedAtMs: nowMs });
    return true;
  }

  /** Drain up to `max` items; lag over threshold disables. */
  drain(max: number, nowMs: number): T[] {
    if (this.disabled) return [];
    const out: T[] = [];
    while (this.items.length && out.length < max) {
      const head = this.items[0];
      if (nowMs - head.enqueuedAtMs > R55.workerLagDisableMs) {
        this.disable("worker-lag");
        return [];
      }
      out.push(this.items.shift()!.item);
    }
    return out;
  }

  reset(_reason: string): void {
    this.items = [];
  }
  disable(reason: string): void {
    this.disabled = true;
    this.disableReason = reason;
    this.items = [];
  }
  get size(): number { return this.items.length; }
}

/** AudioWorklet processor source: light RMS/ZCR stats per
 * render quantum, posted to the main thread. No buffering of
 * raw audio beyond the current quantum, no SAB. Flag-on
 * harness only — never installed flag-off. */
export const ALIGNMENT_TAP_PROCESSOR = "jtce-alignment-tap";
export const ALIGNMENT_TAP_WORKLET = `
class JtceAlignmentTap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) {
      let sum = 0, crossings = 0;
      for (let i = 0; i < ch.length; i++) {
        sum += ch[i] * ch[i];
        if (i > 0 && (ch[i] >= 0) !== (ch[i-1] >= 0)) crossings++;
      }
      this.port.postMessage({
        type: "jtce-alignment-stats",
        rms: Math.sqrt(sum / ch.length),
        zcr: crossings / Math.max(1, ch.length - 1),
        frames: ch.length,
      });
    }
    return true;
  }
}
registerProcessor("${ALIGNMENT_TAP_PROCESSOR}", JtceAlignmentTap);
`;

/* ---------- scoring helpers (evaluator-side) ---------- */

export interface BoundaryScore {
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  precision: number;
  recall: number;
}

/** Match candidates to evaluator labels within tolerance.
 * Labels live only in tests/evaluation — the analyzer never
 * receives them (label leakage asserted in suite). */
export function scoreBoundaries(
  candidateOffsetsMs: readonly number[],
  labelOffsetsMs: readonly number[],
  toleranceMs = 60,
): BoundaryScore {
  const used = new Set<number>();
  let tp = 0;
  for (const c of candidateOffsetsMs) {
    let best = -1, bestDist = Infinity;
    labelOffsetsMs.forEach((l, i) => {
      if (used.has(i)) return;
      const d = Math.abs(c - l);
      if (d <= toleranceMs && d < bestDist) { best = i; bestDist = d; }
    });
    if (best >= 0) { used.add(best); tp++; }
  }
  const fp = candidateOffsetsMs.length - tp;
  const fn = labelOffsetsMs.length - tp;
  return {
    truePositives: tp, falsePositives: fp, falseNegatives: fn,
    precision: tp + fp ? tp / (tp + fp) : 1,
    recall: tp + fn ? tp / (tp + fn) : 1,
  };
}

export function alignmentSnapshot(
  gate: AlignmentGateResult | null,
  analyzer: AlignmentAnalyzer | null,
  refused: number,
): object {
  return {
    gate: gate ? {
      active: gate.active, variant: gate.variant, reason: gate.reason,
    } : null,
    analyzer: analyzer ? analyzer.snapshot() : null,
    refused,
    fallbackPolicy: R55.fallbackPolicy,
    comparatorPolicy: R55.comparatorPolicy,
    claim: "acoustic-boundary-research-only-no-semantic-claim",
  };
}
