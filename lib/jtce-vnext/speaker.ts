/**
 * JTCE round 2 — speaker-owned capture (Dec 30, 2026).
 *
 * Port of prototypes/speaker-owned (35/35) into the repo.
 * Pure: no DOM, no env, no provider — legs and transport are
 * injected by app/page.tsx. The inversion: each phone
 * transcribes ONLY its own mic, mints utterance identity at
 * VAD onset, and publishes clause envelopes over the existing
 * PeerJS datachannel. Listeners render + voice committed text
 * from the single-writer ReceiverLedger. Nobody transcribes
 * anybody else (remote audio is refused by construction).
 * Mixed-version rooms degrade per-speaker: a peer without the
 * "speaker1" capability keeps the legacy receiver engines.
 */

import type { JtceLang } from "./envelope";

export const SPEAKER_LANGS: readonly JtceLang[] = ["en", "te", "hi", "gu"];
export const MAX_ENVELOPE_TEXT = 2000;
export const MAX_WIRE_BYTES = 16384;
export const SPEAKER_CAP = "speaker1";

const ID_PART = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const isFiniteNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const isText = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_ENVELOPE_TEXT;

export function mintSpeakerUtteranceId(
  generation: string,
  participantId: string,
  seq: number,
): string {
  if (!ID_PART.test(String(generation))) throw new Error("bad generation");
  if (!ID_PART.test(String(participantId))) throw new Error("bad participantId");
  if (!Number.isInteger(seq) || seq < 1) throw new Error("bad seq");
  return `${generation}:${participantId}:${seq}`;
}

export function parseSpeakerUtteranceId(
  id: unknown,
): { generation: string; participantId: string; seq: number } | null {
  if (typeof id !== "string") return null;
  const parts = id.split(":");
  if (parts.length !== 3) return null;
  const [generation, participantId, seqRaw] = parts;
  if (!ID_PART.test(generation) || !ID_PART.test(participantId)) return null;
  const seq = Number(seqRaw);
  if (!Number.isInteger(seq) || seq < 1 || String(seq) !== seqRaw) return null;
  return { generation, participantId, seq };
}

export interface ClauseEvidence {
  voicedMs?: number;
  meanRms?: number;
  peakRms?: number;
  confidence?: number | null;
}

export interface ClauseEnvelope {
  v: 1;
  kind: "clause";
  id: string;
  generation: string;
  participantId: string;
  seq: number;
  clauseSeq: number;
  revision: number;
  finalClause: boolean;
  speakerLang: JtceLang;
  heard: string;
  translations: Partial<Record<JtceLang, string>>;
  translationState: "ready" | "partial" | "delayed";
  servedBy: Record<string, string>;
  onsetAtMs: number;
  clauseStartMs: number;
  clauseEndMs: number;
  committedAtMs: number;
  /** Speaker-local onset→commit duration (never cross-phone clocks). */
  onsetToCommitMs?: number;
  evidence: ClauseEvidence;
}

export interface InterimEnvelope {
  v: 1; kind: "interim"; id: string; generation: string;
  participantId: string; seq: number; clauseSeq: number;
  interimSeq: number; speakerLang: JtceLang; heard: string;
  /** R16 provisional translation, replaced by clause final. */
  translations?: Partial<Record<JtceLang, string>>;
}
export interface UtteranceFinalEnvelope {
  v: 1; kind: "utterance-final"; id: string; generation: string;
  participantId: string; seq: number; clauseCount: number;
}
export interface SpeakerIntentEnvelope {
  v: 1; kind: "playback-intent"; generation: string; from: string;
  utteranceId: string; text: string; lang: JtceLang;
  /** Receiver-relative timing ONLY (sender clock skew-proof). */
  startsInMs: number; estimatedDurationMs: number;
}
export interface SpeakerReceiptEnvelope {
  v: 1; kind: "receipt"; generation: string; from: string;
  utteranceId: string; clauseSeq: number; rendered: boolean;
  voiced?: boolean; voiceSkippedReason?: string;
}
export interface SyncRequestEnvelope {
  v: 1; kind: "sync-request"; generation: string; from: string;
  seenClauses: Record<string, number[]>;
  /** R3: revision per seen clause, so corrections replay. */
  seenRevisions?: Record<string, Record<string, number>>;
}
export interface SyncResponseEnvelope {
  v: 1; kind: "sync-response"; generation: string; from: string;
  envelopes: SpeakerEnvelope[];
}
/** Option A PROV-c: provisional ellipsis row is cleared when
 *  its clause is held past expiry / rejected / echo-suppressed
 *  — a permanent "…" in the box is a defect. Additive kind:
 *  old clients reject it and keep the row (named mixed limit). */
export interface InterimClearEnvelope {
  v: 1; kind: "interim-clear"; id: string; generation: string;
  participantId: string; seq: number; clauseSeq: number;
  reason: string;
}
export interface RetractEnvelope {
  v: 1; kind: "retract"; id: string; generation: string;
  participantId: string; seq: number;
}
export type SpeakerEnvelope =
  | ClauseEnvelope | InterimEnvelope | UtteranceFinalEnvelope
  | SpeakerIntentEnvelope | SpeakerReceiptEnvelope
  | SyncRequestEnvelope | SyncResponseEnvelope | RetractEnvelope
  | InterimClearEnvelope;

export function createClauseEnvelope(f: {
  generation: string; participantId: string; seq: number;
  clauseSeq: number; revision?: number; finalClause?: boolean;
  speakerLang: JtceLang; heard: string;
  translations?: Partial<Record<JtceLang, string>>;
  translationState?: ClauseEnvelope["translationState"];
  servedBy?: Record<string, string>;
  onsetAtMs: number; clauseStartMs: number; clauseEndMs: number;
  committedAtMs: number; evidence?: ClauseEvidence;
}): ClauseEnvelope {
  const env: ClauseEnvelope = {
    v: 1, kind: "clause",
    id: mintSpeakerUtteranceId(f.generation, f.participantId, f.seq),
    generation: f.generation, participantId: f.participantId,
    seq: f.seq, clauseSeq: f.clauseSeq, revision: f.revision ?? 1,
    finalClause: f.finalClause === true, speakerLang: f.speakerLang,
    heard: f.heard, translations: f.translations ?? {},
    translationState: f.translationState ?? "ready",
    servedBy: f.servedBy ?? {},
    onsetAtMs: f.onsetAtMs, clauseStartMs: f.clauseStartMs,
    clauseEndMs: f.clauseEndMs, committedAtMs: f.committedAtMs,
    onsetToCommitMs: Math.max(0, f.committedAtMs - f.onsetAtMs),
    evidence: f.evidence ?? {},
  };
  const check = validateSpeakerEnvelope(env);
  if (!check.ok) throw new Error(`invalid clause envelope: ${check.errors.join(",")}`);
  return env;
}

export function validateSpeakerEnvelope(
  raw: unknown,
  opts: { generation?: string; senderId?: string } = {},
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["not-object"] };
  }
  const env = raw as Record<string, unknown>;
  if (env.v !== 1) errors.push("bad-version");
  const kinds = ["clause", "interim", "utterance-final", "playback-intent",
    "receipt", "sync-request", "sync-response", "retract", "interim-clear"];
  if (!kinds.includes(env.kind as string)) errors.push("bad-kind");
  if (opts.generation !== undefined && env.generation !== opts.generation) {
    errors.push("foreign-generation");
  }
  if (["clause", "interim", "utterance-final", "retract", "interim-clear"].includes(env.kind as string)) {
    const parsed = parseSpeakerUtteranceId(env.id);
    if (!parsed) errors.push("bad-id");
    else {
      if (parsed.generation !== env.generation) errors.push("id-generation-mismatch");
      if (parsed.participantId !== env.participantId) errors.push("id-participant-mismatch");
      if (env.seq !== undefined && parsed.seq !== env.seq) errors.push("id-seq-mismatch");
    }
    // Speaker-owned invariant: nobody publishes another's words.
    if (opts.senderId !== undefined && env.participantId !== opts.senderId) {
      errors.push("speaker-mismatch");
    }
  }
  if (env.kind === "clause") {
    if (!Number.isInteger(env.clauseSeq) || (env.clauseSeq as number) < 0 || (env.clauseSeq as number) > 63) errors.push("bad-clauseSeq");
    if (!Number.isInteger(env.revision) || (env.revision as number) < 1) errors.push("bad-revision");
    if (typeof env.finalClause !== "boolean") errors.push("bad-finalClause");
    if (!SPEAKER_LANGS.includes(env.speakerLang as JtceLang)) errors.push("bad-speakerLang");
    if (!isText(env.heard)) errors.push("bad-heard");
    if (!env.translations || typeof env.translations !== "object" || Array.isArray(env.translations)) {
      errors.push("bad-translations");
    } else {
      for (const [lang, text] of Object.entries(env.translations as Record<string, unknown>)) {
        if (!SPEAKER_LANGS.includes(lang as JtceLang)) errors.push(`bad-targetLang:${lang}`);
        if (lang === env.speakerLang) errors.push("translation-equals-speakerLang");
        if (!isText(text)) errors.push(`bad-translation:${lang}`);
      }
    }
    for (const k of ["onsetAtMs", "clauseStartMs", "clauseEndMs", "committedAtMs"]) {
      if (!isFiniteNum(env[k])) errors.push(`bad-${k}`);
    }
    if (isFiniteNum(env.clauseStartMs) && isFiniteNum(env.clauseEndMs) && env.clauseEndMs < env.clauseStartMs) {
      errors.push("clause-time-reversed");
    }
    const ev = (env.evidence ?? {}) as Record<string, unknown>;
    if (ev.confidence !== undefined && ev.confidence !== null &&
        !(isFiniteNum(ev.confidence) && ev.confidence >= 0 && ev.confidence <= 1)) {
      errors.push("bad-confidence");
    }
    if (ev.meanRms !== undefined && !isFiniteNum(ev.meanRms)) errors.push("bad-meanRms");
  }
  if (env.kind === "interim") {
    if (!Number.isInteger(env.clauseSeq) || (env.clauseSeq as number) < 0) errors.push("bad-clauseSeq");
    if (!Number.isInteger(env.interimSeq) || (env.interimSeq as number) < 1) errors.push("bad-interimSeq");
    if (!isText(env.heard)) errors.push("bad-heard");
    if (!SPEAKER_LANGS.includes(env.speakerLang as JtceLang)) errors.push("bad-speakerLang");
  }
  if (env.kind === "interim-clear") {
    if (!Number.isInteger(env.clauseSeq) || (env.clauseSeq as number) < 0) errors.push("bad-clauseSeq");
    if (typeof env.reason !== "string" || !env.reason || env.reason.length > 80) errors.push("bad-reason");
  }
  if (env.kind === "playback-intent") {
    if (opts.senderId !== undefined && env.from !== opts.senderId) errors.push("speaker-mismatch");
    if (!parseSpeakerUtteranceId(env.utteranceId)) errors.push("bad-utteranceId");
    if (!isText(env.text)) errors.push("bad-text");
    if (!SPEAKER_LANGS.includes(env.lang as JtceLang)) errors.push("bad-lang");
    if (!isFiniteNum(env.startsInMs) || env.startsInMs < 0 || env.startsInMs > 5000) errors.push("bad-startsInMs");
    if (!isFiniteNum(env.estimatedDurationMs) || env.estimatedDurationMs <= 0 || env.estimatedDurationMs > 60000) errors.push("bad-estimatedDurationMs");
  }
  if (env.kind === "receipt") {
    if (opts.senderId !== undefined && env.from !== opts.senderId) errors.push("speaker-mismatch");
    if (!parseSpeakerUtteranceId(env.utteranceId)) errors.push("bad-utteranceId");
    if (!Number.isInteger(env.clauseSeq) || (env.clauseSeq as number) < 0) errors.push("bad-clauseSeq");
    if (typeof env.rendered !== "boolean") errors.push("bad-rendered");
    if (!(env.voiced === true || env.voiced === false || typeof env.voiceSkippedReason === "string")) errors.push("bad-voiced");
  }
  if (env.kind === "sync-request") {
    if (opts.senderId !== undefined && env.from !== opts.senderId) errors.push("speaker-mismatch");
    if (!env.seenClauses || typeof env.seenClauses !== "object") errors.push("bad-seenClauses");
  }
  if (env.kind === "sync-response") {
    if (!Array.isArray(env.envelopes) || env.envelopes.length > 200) errors.push("bad-envelopes");
    // R3 TRAN5: sync-response sender must be the connection peer.
    if (opts.senderId !== undefined && env.from !== opts.senderId) errors.push("speaker-mismatch");
  }
  return { ok: errors.length === 0, errors };
}

/** R6 B5-complete: a cap known-CLEARED peer (capture-failure
 *  fallback, legacy receiver engines resumed) must not write
 *  through ANY speaker-owned envelope kind — clause, interim,
 *  interim-clear, retract, utterance-final alike (r5 gated
 *  clause only, so a cleared peer's interim could still show
 *  a provisional row beside legacy engines). Unknown cap
 *  (mixed room, no announcement yet) accepts; own envelopes
 *  always pass; receipt/intent/sync are not writer kinds. */
export function shouldDropClearedCapEnvelope(input: {
  kind: string; participantId?: string; myId?: string;
  peerState: "speaker" | "cleared" | "unknown";
}): boolean {
  if (input.peerState !== "cleared") return false;
  if (!input.participantId || input.participantId === input.myId) return false;
  return ["clause", "interim", "interim-clear", "retract",
    "utterance-final"].includes(input.kind);
}

export function speakerEnvelopeKey(env: SpeakerEnvelope): string {
  switch (env.kind) {
    case "clause": return `clause:${env.id}#${env.clauseSeq}r${env.revision}`;
    case "interim": return `interim:${env.id}#${env.clauseSeq}.${env.interimSeq}`;
    case "utterance-final": return `final:${env.id}`;
    case "interim-clear": return `interim-clear:${env.id}#${env.clauseSeq}:${env.reason}`;
    case "playback-intent": return `intent:${env.from}:${env.utteranceId}:${env.text}`;
    case "receipt": return `receipt:${env.from}:${env.utteranceId}#${env.clauseSeq}:${env.rendered}:${env.voiced ?? ""}:${env.voiceSkippedReason ?? ""}`;
    default: return `${env.kind}:${"id" in env ? env.id : env.from}`;
  }
}

export function tokenizeSpeakerText(s: string): string[] {
  return String(s ?? "").toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
}

/** Ordered token agreement (LCS / longer): scrambled negation
 *  and subsets must NOT corroborate a held clause. */
const SPEAKER_NEGATIONS = new Set([
  "not", "no", "never", "cannot", "cant", "dont", "wont",
  "nahi", "mat", "kaadu", "ledu", "vaddu", "nathi",
]);
export function orderedTextAgreement(a: string, b: string): number {
  const ta = tokenizeSpeakerText(a), tb = tokenizeSpeakerText(b);
  if (!ta.length || !tb.length) return 0;
  // Negation/number flip never corroborates (tester R1 H3).
  const sig = (t: string[]) =>
    t.filter((x) => SPEAKER_NEGATIONS.has(x) || /\d/.test(x)).sort().join(",");
  const criticalMismatch = sig(ta) !== sig(tb);
  const dp = Array.from({ length: ta.length + 1 }, () => new Uint16Array(tb.length + 1));
  for (let i = 1; i <= ta.length; i++) {
    for (let j = 1; j <= tb.length; j++) {
      dp[i][j] = ta[i - 1] === tb[j - 1]
        ? dp[i - 1][j - 1] + 1
        : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const score = dp[ta.length][tb.length] / Math.max(ta.length, tb.length);
  return criticalMismatch ? Math.min(score, 0.5) : score;
}

/* ---------------- own-mic VAD segmenter ---------------- */

export interface SpeakerFrameFeatures {
  rms: number; zcr: number; harmonicity: number; peak: number;
  residualRms?: number;
}

export function speakerFrameFeatures(pcm: ArrayLike<number>): SpeakerFrameFeatures {
  const n = pcm.length;
  if (!n) return { rms: 0, zcr: 0, harmonicity: 0, peak: 0 };
  let sum = 0, peak = 0, crossings = 0;
  for (let i = 0; i < n; i++) {
    sum += pcm[i] * pcm[i];
    peak = Math.max(peak, Math.abs(pcm[i]));
    if (i > 0 && (pcm[i] >= 0) !== (pcm[i - 1] >= 0)) crossings++;
  }
  const rms = Math.sqrt(sum / n);
  let harmonicity = 0;
  if (rms > 0.0005 && n > 220) {
    for (let lag = 50; lag <= 200 && lag < n; lag++) {
      let corr = 0;
      for (let i = 0; i + lag < n; i++) corr += pcm[i] * pcm[i + lag];
      harmonicity = Math.max(harmonicity, corr / sum);
    }
  }
  return {
    rms, zcr: crossings / n,
    harmonicity: Math.max(0, Math.min(1, harmonicity)), peak,
  };
}

export type SpeakerFrameClass = "speech" | "silence" | "ambient" | "transient" | "noise";

/** Quiet iOS speech lives at RMS 0.002–0.006: key on voiced
 *  STRUCTURE, not loudness. Breathy quiet speech passes;
 *  stationary fan does not. Echo-residual wins when present. */
export function classifySpeakerFrame(
  f: SpeakerFrameFeatures,
  opts: { noiseFloor?: number } = {},
): SpeakerFrameClass {
  const noiseFloor = opts.noiseFloor ?? 0.001;
  const rms = f.residualRms ?? f.rms ?? 0;
  const harm = f.harmonicity ?? 0;
  const zcr = f.zcr ?? 0;
  if (!Number.isFinite(rms) || rms < Math.max(0.0012, noiseFloor * 1.4)) return "silence";
  if (rms >= 0.002 && harm >= 0.42 && zcr <= 0.35) return "speech";
  if (rms >= 0.0025 && harm >= 0.28 && zcr <= 0.4) return "speech";
  if (rms >= 0.01 && harm >= 0.3 && zcr <= 0.45) return "speech";
  if (zcr > 0.45 && harm < 0.3) return rms >= 0.02 ? "transient" : "noise";
  return "ambient";
}

export interface VadFrame extends SpeakerFrameFeatures { tMs: number }
export type VadEvent =
  | { type: "onset"; id: string; seq: number; onsetMs: number; audioStartMs: number; confirmedMs: number }
  | { type: "clause"; id: string; seq: number; clauseSeq: number; clauseStartMs: number; clauseEndMs: number; audioStartMs: number; onsetMs: number; reason: string; evidence: Required<Pick<ClauseEvidence, "voicedMs" | "meanRms" | "peakRms">> }
  | { type: "utterance-final"; id: string; seq: number; clauseCount: number; onsetMs: number; endMs: number; totalVoicedMs: number; backchannel: boolean; reason: string };
export type ClauseVadEvent = Extract<VadEvent, { type: "clause" }>;
export type FinalVadEvent = Extract<VadEvent, { type: "utterance-final" }>;

interface VadUtterance {
  id: string; seq: number; onsetMs: number; audioStartMs: number;
  clauseSeq: number; clauseStartMs: number; clauseVoicedMs: number;
  clauseRmsSum: number; clauseFrames: number; clausePeakRms: number;
  totalVoicedMs: number; lastSpeechEndMs: number; clauseEmittedForPause: boolean;
}

/** Identity minted at confirmed onset, before ASR. Silence /
 *  fan / cough mint nothing, so nothing downstream can invent
 *  a turn. 350 ms clause cut, 4 s cap (extendable under quota
 *  pressure), 900 ms close, 300 ms onset prefix. */
export class VadSegmenter {
  seq = 0;
  state: "idle" | "candidate" | "active" = "idle";
  muted = false;
  stats = { minted: 0, rejectedCandidates: 0, clauses: 0, echoOnlyFrames: 0 };
  private lastT: number | null = null;
  private candidate: { startMs: number; speechFrames: number; frames: VadFrame[] } | null = null;
  private utterance: VadUtterance | null = null;
  private readonly frameMs: number;
  private readonly prefixMs: number;
  private readonly clausePauseMs: number;
  private readonly utterancePauseMs: number;
  private maxClauseMs: number;
  private readonly confirmFrames: number;
  private readonly minVoicedMs: number;
  private readonly noiseFloor: number;

  constructor(private readonly opts: {
    generation: string; participantId: string; frameMs?: number;
    prefixMs?: number; clausePauseMs?: number; utterancePauseMs?: number;
    maxClauseMs?: number; confirmFrames?: number; minVoicedMs?: number;
    noiseFloor?: number;
  }) {
    this.frameMs = opts.frameMs ?? 20;
    this.prefixMs = opts.prefixMs ?? 300;
    this.clausePauseMs = opts.clausePauseMs ?? 350;
    this.utterancePauseMs = opts.utterancePauseMs ?? 900;
    this.maxClauseMs = opts.maxClauseMs ?? 4000;
    this.confirmFrames = opts.confirmFrames ?? 3;
    this.minVoicedMs = opts.minVoicedMs ?? 80;
    this.noiseFloor = opts.noiseFloor ?? 0.001;
  }

  /** Adaptive clause cap under quota pressure (4 s → 6 s). */
  setMaxClauseMs(ms: number): void {
    this.maxClauseMs = Math.max(2000, Math.min(8000, ms));
  }

  setMuted(muted: boolean, tMs?: number): VadEvent[] {
    const events: VadEvent[] = [];
    if (muted && this.state === "active") {
      events.push(...this.closeUtterance(tMs ?? this.lastT ?? 0, "muted"));
    }
    if (muted) { this.state = "idle"; this.candidate = null; }
    this.muted = muted;
    return events;
  }

  pushFrame(frame: VadFrame): VadEvent[] {
    const events: VadEvent[] = [];
    const t = frame.tMs;
    if (this.lastT !== null && t - this.lastT > 1000) {
      if (this.state === "active") {
        events.push(...this.closeUtterance(this.lastT + this.frameMs, "frame-gap"));
      }
      this.state = "idle"; this.candidate = null;
    }
    this.lastT = t;
    if (this.muted) return events;
    if ((frame.residualRms ?? Infinity) < 0.0012 && (frame.rms ?? 0) >= 0.01) {
      this.stats.echoOnlyFrames++;
    }
    const isSpeech = classifySpeakerFrame(frame, { noiseFloor: this.noiseFloor }) === "speech";
    if (this.state === "idle") {
      if (isSpeech) {
        this.state = "candidate";
        this.candidate = { startMs: t, speechFrames: 1, frames: [frame] };
      }
      return events;
    }
    if (this.state === "candidate" && this.candidate) {
      if (isSpeech) {
        this.candidate.speechFrames++;
        this.candidate.frames.push(frame);
        if (this.candidate.speechFrames >= this.confirmFrames) {
          events.push(this.mintOnset(this.candidate.startMs, t));
          for (const f of this.candidate.frames) this.accumulate(f, true);
          this.candidate = null;
        }
      } else {
        this.stats.rejectedCandidates++;
        this.state = "idle"; this.candidate = null;
      }
      return events;
    }
    const u = this.utterance;
    if (!u) return events;
    if (isSpeech) {
      const wasPause = t - u.lastSpeechEndMs;
      if (u.clauseEmittedForPause && wasPause >= this.clausePauseMs) u.clauseStartMs = t;
      u.clauseEmittedForPause = false;
      this.accumulate(frame, true);
      if (t - u.clauseStartMs >= this.maxClauseMs) events.push(this.emitClause(t, "max-clause"));
    } else {
      this.accumulate(frame, false);
      const pause = t - u.lastSpeechEndMs;
      if (!u.clauseEmittedForPause && pause >= this.clausePauseMs && u.clauseVoicedMs >= this.minVoicedMs) {
        events.push(this.emitClause(u.lastSpeechEndMs, "pause"));
        u.clauseEmittedForPause = true;
      }
      if (pause >= this.utterancePauseMs) {
        events.push(...this.closeUtterance(u.lastSpeechEndMs, "pause"));
      }
    }
    return events;
  }

  pushInterimPunctuation(text: string, tMs: number): VadEvent[] {
    if (this.state !== "active" || !this.utterance || this.utterance.clauseEmittedForPause) return [];
    if (!/[.?!।]\s*$/.test(text ?? "")) return [];
    if (tMs - this.utterance.clauseStartMs < 800 || this.utterance.clauseVoicedMs < this.minVoicedMs) return [];
    const ev = this.emitClause(tMs, "punctuation");
    this.utterance.clauseEmittedForPause = true;
    this.utterance.clauseStartMs = tMs;
    return [ev];
  }

  flush(tMs?: number): VadEvent[] {
    if (this.state === "candidate") {
      this.stats.rejectedCandidates++;
      this.state = "idle"; this.candidate = null;
      return [];
    }
    if (this.state === "active" && this.utterance) {
      return this.closeUtterance(tMs ?? this.utterance.lastSpeechEndMs, "flush");
    }
    return [];
  }

  private mintOnset(startMs: number, confirmedMs: number): VadEvent {
    this.seq++;
    this.stats.minted++;
    const id = mintSpeakerUtteranceId(this.opts.generation, this.opts.participantId, this.seq);
    this.state = "active";
    this.utterance = {
      id, seq: this.seq, onsetMs: startMs,
      audioStartMs: Math.max(0, startMs - this.prefixMs),
      clauseSeq: 0, clauseStartMs: startMs, clauseVoicedMs: 0,
      clauseRmsSum: 0, clauseFrames: 0, clausePeakRms: 0,
      totalVoicedMs: 0, lastSpeechEndMs: confirmedMs + this.frameMs,
      clauseEmittedForPause: false,
    };
    return {
      type: "onset", id, seq: this.seq, onsetMs: startMs,
      audioStartMs: this.utterance.audioStartMs, confirmedMs,
    };
  }

  private accumulate(frame: VadFrame, isSpeech: boolean): void {
    const u = this.utterance;
    if (!u || !isSpeech) return;
    u.clauseVoicedMs += this.frameMs;
    u.totalVoicedMs += this.frameMs;
    u.lastSpeechEndMs = frame.tMs + this.frameMs;
    const rms = frame.residualRms ?? frame.rms ?? 0;
    u.clauseRmsSum += rms; u.clauseFrames++;
    u.clausePeakRms = Math.max(u.clausePeakRms, rms);
  }

  private emitClause(endMs: number, reason: string): ClauseVadEvent {
    const u = this.utterance!;
    this.stats.clauses++;
    const ev: ClauseVadEvent = {
      type: "clause", id: u.id, seq: u.seq, clauseSeq: u.clauseSeq,
      clauseStartMs: u.clauseStartMs, clauseEndMs: endMs,
      audioStartMs: u.clauseSeq === 0 ? u.audioStartMs : Math.max(u.onsetMs, u.clauseStartMs - 120),
      onsetMs: u.onsetMs, reason,
      evidence: {
        voicedMs: u.clauseVoicedMs,
        meanRms: u.clauseFrames ? u.clauseRmsSum / u.clauseFrames : 0,
        peakRms: u.clausePeakRms,
      },
    };
    u.clauseSeq++;
    u.clauseVoicedMs = 0; u.clauseRmsSum = 0; u.clauseFrames = 0; u.clausePeakRms = 0;
    u.clauseStartMs = endMs;
    return ev;
  }

  private closeUtterance(endMs: number, reason: string): VadEvent[] {
    const u = this.utterance!;
    const events: VadEvent[] = [];
    if (!u.clauseEmittedForPause && u.clauseVoicedMs >= this.minVoicedMs) {
      events.push(this.emitClause(u.lastSpeechEndMs, reason));
    }
    events.push({
      type: "utterance-final", id: u.id, seq: u.seq,
      clauseCount: u.clauseSeq, onsetMs: u.onsetMs, endMs,
      totalVoicedMs: u.totalVoicedMs,
      backchannel: u.totalVoicedMs < 350 && u.clauseSeq <= 1,
      reason,
    });
    this.state = "idle"; this.utterance = null;
    return events;
  }
}

/* ---------------- display hold + voice scheduler ---------------- */

/** Hold-on-screen: max(4s, 2.5s + 0.35s/word, 0.4s/word).
 *  R3 HOLD2: NO 15 s cap — a 100-word line holds 40 s
 *  (400 ms/word readability), latest line never expires. */
export function speakerReadingHoldMs(text: string): number {
  const words = Math.max(
    String(text ?? "").trim().split(/\s+/).filter(Boolean).length,
    Math.ceil([...String(text ?? "").trim()].length / 6));
  return Math.max(4000, 2500 + words * 350, words * 400);
}

export interface HeldBoxLine {
  key: string; text: string; heard?: string;
  translationMissing?: boolean; shownAtMs?: number; holdMs?: number;
}

export class SpeakerDisplayHold {
  private lines: Array<HeldBoxLine & { shownAtMs: number; holdMs: number }> = [];
  private readonly maxVisible: number;
  constructor(maxVisible: number | { maxVisible?: number } = 4) {
    this.maxVisible = typeof maxVisible === "number"
      ? maxVisible : (maxVisible.maxVisible ?? 4);
  }
  push(line: HeldBoxLine, nowMs: number): HeldBoxLine {
    const existing = this.lines.findIndex((l) => l.key === line.key);
    const entry = {
      ...line,
      shownAtMs: existing >= 0 ? this.lines[existing].shownAtMs : nowMs,
      holdMs: speakerReadingHoldMs(line.text),
    };
    if (existing >= 0) this.lines[existing] = entry;
    else this.lines.push(entry);
    return entry;
  }
  visible(nowMs: number): HeldBoxLine[] {
    const kept = this.lines.filter((l, i) => {
      const isLatest = i === this.lines.length - 1;
      const withinWindow = i >= this.lines.length - this.maxVisible;
      const holdRunning = nowMs - l.shownAtMs < l.holdMs;
      return isLatest || withinWindow || holdRunning;
    });
    // R13 D9: visible lines NEVER exceed maxVisible (was:
    // holdRunning overrode the cap, 6 rapid lines showed 6).
    // Latest always survives; oldest beyond the cap drop.
    this.lines = kept.slice(-this.maxVisible);
    return this.lines;
  }
}

export type VoiceScheduleVerdict =
  | { action: "schedule"; key: string; startMs: number; endMs: number; waitMs: number; rate: number }
  | { action: "duplicate" | "stale"; key: string; voiceSkippedReason?: string };

/** One voice at a time, disjoint intervals, dedupe by claim,
 *  stale skip (text stays held), adaptive rate by backlog. */
export class SpeakerPlaybackScheduler {
  nextFreeMs = 0;
  private claimed = new Set<string>();
  intervals: Array<{ key: string; startMs: number; endMs: number }> = [];
  counters = { scheduled: 0, duplicates: 0, staleSkipped: 0 };
  constructor(
    private readonly gapMs = 120,
    private readonly staleMs = 12_000,
  ) {}
  get backlog(): number {
    return this.intervals.filter((i) => i.endMs > this.nextFreeMs - 1).length;
  }
  schedule(input: {
    utteranceId: string; clauseSeq: number; lang: JtceLang;
    revision?: number; durationMs: number;
    enqueuedAtMs: number; nowMs: number; backlog?: number;
  }): VoiceScheduleVerdict {
    const key = `${input.utteranceId}#${input.clauseSeq}:${input.lang}r${input.revision ?? 1}`;
    if (this.claimed.has(key)) {
      this.counters.duplicates++;
      return { action: "duplicate", key };
    }
    const startMs = Math.max(input.nowMs, this.nextFreeMs);
    if (startMs - input.enqueuedAtMs > this.staleMs) {
      this.counters.staleSkipped++;
      return { action: "stale", key, voiceSkippedReason: "stale" };
    }
    this.claimed.add(key);
    const backlog = input.backlog ??
      this.intervals.filter((i) => i.endMs > input.nowMs).length;
    const rate = backlog >= 3 ? 1.4 : backlog >= 1 ? 1.25 : 1.1;
    const endMs = startMs + Math.max(200, input.durationMs / rate);
    this.intervals.push({ key, startMs, endMs });
    this.nextFreeMs = endMs + this.gapMs;
    this.counters.scheduled++;
    return { action: "schedule", key, startMs, endMs, waitMs: startMs - input.nowMs, rate };
  }
  /** R3: TTS failure releases the claim so the clause can
   *  re-voice; success keeps the claim (no duplicate voice). */
  release(key: string): boolean {
    if (!this.claimed.delete(key)) return false;
    this.intervals = this.intervals.filter((i) => i.key !== key);
    this.nextFreeMs = this.intervals.length
      ? Math.max(...this.intervals.map((i) => i.endMs)) + this.gapMs : 0;
    return true;
  }
  reset(): void {
    this.nextFreeMs = 0; this.claimed.clear(); this.intervals = [];
    this.counters = { scheduled: 0, duplicates: 0, staleSkipped: 0 };
  }
}

/* ---------------- echo intent (receiver-relative) + NLMS ---------------- */

/** R6: same-room voice wait cap. A clause is ~220 chars max
 *  in practice; estimateSpeechMs(220) ~= 14.3 s, so 15 s covers
 *  a full legitimate clause + tail while bounding forged or
 *  runaway intents. */
export const SAME_ROOM_MAX_WAIT_MS = 15_000;

export class SpeakerIntentRegistry {
  private intents: Array<{
    from: string; utteranceId: string; text: string; lang: JtceLang;
    startsAtLocalMs: number; endsAtLocalMs: number;
  }> = [];
  constructor(private readonly tailMs = 1200) {}
  register(intent: SpeakerIntentEnvelope, receivedAtLocalMs: number): void {
    const startsAtLocalMs = receivedAtLocalMs + (intent.startsInMs ?? 0);
    this.intents.push({
      from: intent.from, utteranceId: intent.utteranceId,
      text: intent.text, lang: intent.lang, startsAtLocalMs,
      endsAtLocalMs: startsAtLocalMs + intent.estimatedDurationMs,
    });
    this.intents = this.intents.filter(
      (i) => i.endsAtLocalMs + this.tailMs > receivedAtLocalMs - 60000,
    );
  }
  /** R5 same-room strict + R6 cap: latest PEER playback end
   *  (+tail) still in the future — my TTS waits past it so
   *  two phones in one room never sound together. Own intents
   *  never delay my own voice, and the wait is CAPPED at
   *  SAME_ROOM_MAX_WAIT_MS: a forged/buggy/very-long intent
   *  (validator allows 60 s) must not silence voice for a
   *  minute — past ~15 s the clause is stale anyway and a
   *  possible brief overlap beats a minute of no voice. Text
   *  is never gated. Echo-check window is NOT capped. */
  activeUntilMs(nowMs: number, opts: {
    excludeFrom?: string; maxWaitMs?: number;
  } = {}): number {
    let until = 0;
    for (const i of this.intents) {
      if (opts.excludeFrom && i.from === opts.excludeFrom) continue;
      if (nowMs <= i.endsAtLocalMs + this.tailMs) {
        until = Math.max(until, i.endsAtLocalMs + this.tailMs);
      }
    }
    if (!until) return 0;
    return Math.min(until, nowMs + (opts.maxWaitMs ?? SAME_ROOM_MAX_WAIT_MS));
  }
  check(candidate: {
    text: string; nowMs: number; residualRms?: number | null;
    candidateUtteranceId?: string;
    /** R3 ECHO2: speech that STARTED before playback is
     *  overlap, even if ASR completes inside the window. */
    candidateOnsetMs?: number;
  }): { suppress: boolean; reason: string } {
    const { text, nowMs } = candidate;
    for (const intent of this.intents) {
      const inWindow = nowMs >= intent.startsAtLocalMs - 250 &&
        nowMs <= intent.endsAtLocalMs + this.tailMs;
      if (!inWindow) continue;
      if (candidate.candidateUtteranceId &&
          candidate.candidateUtteranceId === intent.utteranceId) continue;
      if (candidate.candidateOnsetMs !== undefined &&
          candidate.candidateOnsetMs < intent.startsAtLocalMs - 250) {
        return { suppress: false, reason: "overlap-onset-before-playback-kept" };
      }
      // R3 ECHO1: genuine quote/confirmation = intent words
      // PLUS framing words of their own — kept, not echo.
      const candToks = tokenizeSpeakerText(text);
      const intentToks = tokenizeSpeakerText(intent.text);
      if (candToks.length >= intentToks.length + 2 &&
          containmentOf(intentToks, candToks) >= 0.95) {
        return { suppress: false, reason: "genuine-quote-confirmation-kept" };
      }
      const agreement = orderedTextAgreement(text, intent.text);
      const containment = containmentOf(
        tokenizeSpeakerText(text), tokenizeSpeakerText(intent.text));
      // Near-identical but different sentence ("First…" vs
      // "Second overlapping…") is genuine overlap, not echo.
      if (!(agreement > 0.8 || containment >= 0.95)) continue;
      const residual = candidate.residualRms ?? null;
      if (residual !== null && residual >= 0.004) {
        return { suppress: false, reason: "overlap-residual-speech-kept" };
      }
      if (residual !== null && residual < 0.0015) {
        return { suppress: true, reason: "echo-residual-silence" };
      }
      return { suppress: true, reason: "echo-fingerprint-in-window" };
    }
    return { suppress: false, reason: "no-matching-intent" };
  }
}

function containmentOf(a: string[], b: string[]): number {
  if (!a.length) return 0;
  const counts = new Map<string, number>();
  for (const t of b) counts.set(t, (counts.get(t) ?? 0) + 1);
  let hit = 0;
  for (const t of a) if ((counts.get(t) ?? 0) > 0) { hit++; counts.set(t, counts.get(t)! - 1); }
  return hit / a.length;
}

/** Bulk delay (speaker→mic path) by cross-correlation, then
 *  NLMS on the aligned reference. NOTE: device speechSynthesis
 *  exposes no PCM reference, so NLMS cannot run on that voice
 *  path — AEC + intent + fingerprint carry it (named limit). */
export function estimateBulkDelay(
  ref: ArrayLike<number>, mic: ArrayLike<number>, maxDelay = 1600,
): number {
  let best = 0, bestCorr = -Infinity;
  const n = Math.min(ref.length, mic.length);
  for (let d = 0; d <= maxDelay; d += 8) {
    let corr = 0, e = 0;
    for (let i = 0; i + d < n; i += 4) { corr += ref[i] * mic[i + d]; e += ref[i] * ref[i]; }
    const norm = e > 0 ? corr / e : 0;
    if (norm > bestCorr) { bestCorr = norm; best = d; }
  }
  return best;
}

export class SpeakerNlmsCanceller {
  private w: Float32Array;
  private refHistory: Float32Array;
  constructor(private readonly opts: {
    taps?: number; step?: number; bulkDelay?: number; leak?: number;
  } = {}) {
    this.w = new Float32Array(opts.taps ?? 256);
    this.refHistory = new Float32Array((opts.bulkDelay ?? 0) + (opts.taps ?? 256) + 1);
  }
  process(ref: ArrayLike<number>, mic: ArrayLike<number>): Float32Array {
    const taps = this.opts.taps ?? 256;
    const step = this.opts.step ?? 0.6;
    const bulkDelay = this.opts.bulkDelay ?? 0;
    const leak = this.opts.leak ?? 0.9999;
    const out = new Float32Array(mic.length);
    const hist = this.refHistory;
    for (let n = 0; n < mic.length; n++) {
      hist.copyWithin(0, 1);
      hist[hist.length - 1] = ref[n] ?? 0;
      let y = 0, power = 1e-8;
      const base = hist.length - 1 - bulkDelay;
      for (let k = 0; k < taps; k++) {
        const x = hist[base - k] ?? 0;
        y += this.w[k] * x;
        power += x * x;
      }
      const err = mic[n] - y;
      out[n] = err;
      if (Math.abs(err) < 3 * Math.abs(mic[n]) + 0.05) {
        const mu = step / power;
        for (let k = 0; k < taps; k++) {
          const x = hist[base - k] ?? 0;
          this.w[k] = this.w[k] * leak + mu * err * x;
        }
      }
    }
    return out;
  }
}

export function speakerRmsOf(pcm: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < pcm.length; i++) s += pcm[i] * pcm[i];
  return Math.sqrt(s / Math.max(1, pcm.length));
}

/* ---------------- iOS capture plan (pure decisions) ---------------- */

export function capturePlan(input: {
  userAgent?: string; platform?: string; maxTouchPoints?: number;
} = {}): {
  isIOS: boolean; isSafari: boolean; inAppWebView: boolean;
  recognitionMode: "push-to-talk" | "continuous";
  recognitionIsAuthoritative: false;
  capturePath: "pcm-worklet-clause-asr";
  primeMicBeforeRecognition: true;
  audioSession: "play-and-record";
  watchdogMs: 15000;
  recorderMimePreference: string[];
  adviseRealSafari: boolean;
} {
  const ua = input.userAgent ?? "";
  const isIOS = /iPhone|iPad|iPod/.test(ua) ||
    (input.platform === "MacIntel" && (input.maxTouchPoints ?? 0) > 1);
  const isSafari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|Chrome|Chromium/.test(ua);
  const inAppWebView = isIOS && (!isSafari || /FBAN|FBAV|Instagram|Line\/|WhatsApp/.test(ua));
  return {
    isIOS, isSafari, inAppWebView,
    // iOS recognition: gesture-only start, continuous ignored
    // → push-to-talk interim accelerator at most. PCM clause
    // ASR is authoritative and needs no per-utterance gesture.
    recognitionMode: isIOS ? "push-to-talk" : "continuous",
    recognitionIsAuthoritative: false,
    capturePath: "pcm-worklet-clause-asr",
    primeMicBeforeRecognition: true,
    audioSession: "play-and-record",
    watchdogMs: 15000,
    recorderMimePreference: isIOS ? ["audio/mp4"] : ["audio/webm;codecs=opus", "audio/webm"],
    adviseRealSafari: inAppWebView,
  };
}

export function aecConstraintLadder(): Array<{
  audio: Record<string, unknown>; echoRisk: boolean; quietSpeechRisk?: boolean;
}> {
  return [
    { audio: { echoCancellation: { exact: true }, noiseSuppression: false, autoGainControl: true, channelCount: 1 }, echoRisk: false },
    { audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true, channelCount: 1 }, echoRisk: false },
    { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }, echoRisk: false, quietSpeechRisk: true },
    { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }, echoRisk: true },
  ];
}

export class GestureGate {
  private token: { atMs: number; used: boolean } | null = null;
  constructor(private readonly isIOS: boolean) {}
  mintFromGesture(nowMs: number): true {
    this.token = { atMs: nowMs, used: false };
    return true;
  }
  canStartRecognition(input: { fromGestureHandler: boolean }):
    { ok: boolean; reason: string; userMessage?: string } {
    if (!this.isIOS) return { ok: true, reason: "desktop-continuous" };
    if (input.fromGestureHandler && this.token && !this.token.used) {
      this.token.used = true;
      return { ok: true, reason: "ios-gesture-push-to-talk" };
    }
    return { ok: false, reason: "needs-tap", userMessage: "Tap the mic button to talk." };
  }
}

export function mapRecognitionError(
  code: string,
  opts: { startedFromGesture?: boolean } = {},
): { kind: string; userMessage: string; fallback: string; watchdog?: boolean } {
  switch (code) {
    case "not-allowed":
      return opts.startedFromGesture
        ? { kind: "mic-blocked", userMessage: "Microphone is blocked for this site. Allow it in Safari site settings, then tap again.", fallback: "clause-asr" }
        : { kind: "needs-tap", userMessage: "Tap the mic button to talk.", fallback: "clause-asr" };
    case "service-not-allowed":
      return { kind: "recognition-unavailable", userMessage: "Live captions are unavailable here; translation continues.", fallback: "clause-asr" };
    case "no-speech":
      return { kind: "no-speech", userMessage: "Didn't hear that — tap and try again.", fallback: "none" };
    case "network":
      return { kind: "network", userMessage: "Connection problem — check Wi-Fi or mobile data.", fallback: "clause-asr" };
    case "aborted":
      return { kind: "aborted", userMessage: "", fallback: "clause-asr", watchdog: true };
    default:
      return { kind: "unknown", userMessage: "Voice input hit a problem; translation continues.", fallback: "clause-asr" };
  }
}

/* ---------------- speaker capture pipeline ---------------- */

const STOCK = new Set(["thank you", "thanks for watching",
  "thank you for watching", "please subscribe", "bye", "okay",
  "thank you very much", "hello", "hello hello",
  "subtitles by", "subtitles by community"]);
export function isSpeakerStockPhrase(text: string): boolean {
  const norm = String(text).toLowerCase().replace(/[.!]+$/, "").trim();
  return STOCK.has(norm) || [...STOCK].some((s) => norm.startsWith(s + " "));
}

const SCRIPT_RE: Record<JtceLang, RegExp> = {
  te: /[ఀ-౿]/, hi: /[ऀ-ॿ]/, gu: /[઀-૿]/, en: /[A-Za-z]/,
};
export function scriptOk(lang: JtceLang, text: string): boolean {
  // R3 LANG2: script DOMINANCE (>=60% of letters), not one
  // stray character in mostly-English transliteration.
  const letters = String(text).match(/\p{L}/gu) ?? [];
  if (!letters.length) return false;
  const inScript = letters.filter((c) => SCRIPT_RE[lang].test(c)).length;
  return inScript / letters.length >= 0.6;
}

export function speakerContextLine(speakerLang: string, text: string): string {
  const clean = String(text).replace(/[\r\n]+/g, " ").slice(0, 280);
  return `[${speakerLang}] ${clean}`;
}

export interface AsrResult {
  text: string; lang?: string; confidence?: number | null; servedBy?: string;
}
export type SpeakerAsrLeg = (input: {
  audio: unknown; speakerLang: JtceLang; clause: ClauseVadEvent;
  signal?: AbortSignal;
  /** R15 second-leg only: provider that served the primary
   * transcription, so corroboration picks the other one. */
  primaryServedBy?: string;
}) => Promise<AsrResult>;
export type SpeakerTranslateLeg = (input: {
  text: string; from: JtceLang; to: JtceLang; context: string[];
  signal?: AbortSignal;
}) => Promise<{ text: string; servedBy?: string }>;
export type SpeakerTranslateMultiLeg = (input: {
  text: string; from: JtceLang; tos: JtceLang[]; context: string[];
  signal?: AbortSignal;
}) => Promise<{ translations: Partial<Record<JtceLang, string>>; servedBy?: string; retryAfterMs?: number }>;

/** R14 voice root cause (Dec 30 23:09 EST r12 call): leg
 *  deadlines were BELOW measured provider latency — ASR
 *  2.5 s vs Gemini transcribe >4 s upstream, translate 3 s
 *  vs Gemini 1.66-7.68 s / cold >30 s — so clauses held,
 *  retried into quota 429s, and never voiced. Deadlines now
 *  sit above measured p95-ish latency; the hedged race and
 *  stall pill still name slowness instead of hiding it. */
export const ASR_LEG_TIMEOUT_MS = 6000;
export const TRANSLATE_LEG_TIMEOUT_MS = 8000;

/** R15 same-language pill (TESTER-R14 HIGH, dead code): page
 * targetLangs() returned peer langs UNFILTERED (["en"] when
 * both phones en), so `targetLangs().length === 0` was false
 * exactly when both phones shared a language and the pill
 * never fired. One pure helper now owns both decisions:
 * targets = peer langs minus my own; same-language = at
 * least one peer present, every known peer lang == mine. */
export function filterTargetLangs(
  peerLangs: Array<JtceLang | null | undefined>, myLang: JtceLang,
): JtceLang[] {
  return [...new Set(peerLangs.filter(
    (l): l is JtceLang => !!l && l !== myLang &&
      (SPEAKER_LANGS as readonly string[]).includes(l)))];
}
export function isSameLanguageRoom(
  peerLangs: Array<JtceLang | null | undefined>, myLang: JtceLang,
): boolean {
  const known = peerLangs.filter((l): l is JtceLang => !!l);
  return known.length > 0 && known.every((l) => l === myLang);
}
/** R15 second-leg corroboration must not double-spend the
 * primary provider (TESTER-R14: Groq primary + Groq second
 * leg = same bucket twice, same-model agreement). The second
 * leg is always the OTHER ASR provider. */
export function chooseSecondLeg(
  primaryServedBy: string | undefined,
): "groq-whisper" | "gemini-transcribe" {
  return primaryServedBy === "groq-whisper"
    ? "gemini-transcribe" : "groq-whisper";
}
/** R15: deterministic ASR shape rejection (400/415) — same
 * audio will 400 again on every held retry. Terminal for the
 * clause: no held retry burn, no capture-failure budget. */
export function isDeterministicAsrShapeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\basr-(400|415)\b/.test(msg);
}

/** R14: minimum usable clause audio (100 ms at 16 kHz). A
 *  shorter slice is an audio gap, never an ASR upload: the
 *  r12 call sent 44-byte header-only WAVs repeatedly, each
 *  400 burned quota/cooldown and the 3-failure budget, and
 *  capture fell back to legacy en->en call mode. */
export const MIN_CLAUSE_SAMPLES = 1600;

/** R14 PCM ring slice anchored to the ring END (wall time of
 *  the latest frame), not its start. The old start-anchored
 *  clock desynced permanently after any frame stall
 *  (backgrounding, audio interruption, worklet restart):
 *  startMs advanced only by dropped-sample duration while
 *  wall time jumped, so clause windows mapped past the ring
 *  end and sliced to zero samples (44-byte WAV) forever.
 *  End-anchoring self-heals on the next frame; a window
 *  entirely before the ring returns empty and the caller
 *  treats it as an audio gap, not an ASR failure. */
export function slicePcmRing(input: {
  chunks: Float32Array[]; ringEndMs: number;
  fromMs: number; toMs: number; rate?: number;
}): Float32Array {
  const rate = input.rate ?? 16000;
  const total = input.chunks.reduce((n, c) => n + c.length, 0);
  if (!total || input.toMs <= input.fromMs) return new Float32Array(0);
  const ringStartMs = input.ringEndMs - (total / rate) * 1000;
  const startSample = Math.max(0,
    Math.floor(((input.fromMs - ringStartMs) / 1000) * rate));
  const endSample = Math.min(total, Math.max(startSample,
    Math.ceil(((input.toMs - ringStartMs) / 1000) * rate)));
  if (endSample <= startSample) return new Float32Array(0);
  const out = new Float32Array(endSample - startSample);
  let offset = 0;
  for (const chunk of input.chunks) {
    const chunkEnd = offset + chunk.length;
    if (chunkEnd > startSample && offset < endSample) {
      const s = Math.max(0, startSample - offset);
      const e = Math.min(chunk.length, endSample - offset);
      out.set(chunk.subarray(s, e), offset + s - startSample);
    }
    offset = chunkEnd;
    if (offset >= endSample) break;
  }
  return out;
}

/** R3: hard leg deadline — AbortController + race, so a hung
 *  provider can never hang the clause (SRC4/LEG3). */
export async function withLegTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>, timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`leg-timeout:${timeoutMs}`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** R6 latency tail: hedged leg race. Leg 0 starts now; the
 *  next leg starts immediately on failure OR after hedgeMs
 *  if leg 0 is still pending (slow-tail hedge, not parallel
 *  burn on the normal path). First success wins; losers are
 *  aborted and their late results ignored, so the winner is
 *  the ONLY text that can commit (no duplicate/hallucination
 *  surface). Quota spend stays inside each starter, so a
 *  leg that never starts never spends. */
export async function hedgedRace<T>(
  starters: Array<(signal: AbortSignal) => Promise<T>>,
  opts: { hedgeMs: number },
): Promise<{ value: T; legIndex: number }> {
  if (!starters.length) throw new Error("hedgedRace: no legs");
  return new Promise((resolve, reject) => {
    const controllers = starters.map(() => new AbortController());
    let started = 0, failed = 0, settled = false;
    let lastError: unknown = new Error("hedgedRace: all legs failed");
    let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
    const armHedge = () => {
      if (hedgeTimer) clearTimeout(hedgeTimer);
      if (started < starters.length && !settled) {
        hedgeTimer = setTimeout(() => startNext(), opts.hedgeMs);
      }
    };
    const startNext = () => {
      if (settled || started >= starters.length) return;
      const idx = started++;
      armHedge();
      let run: Promise<T>;
      try { run = starters[idx](controllers[idx].signal); }
      catch (err) { run = Promise.reject(err); }
      run.then((value) => {
        if (settled) return;
        settled = true;
        if (hedgeTimer) clearTimeout(hedgeTimer);
        controllers.forEach((c, i) => { if (i !== idx) c.abort(); });
        resolve({ value, legIndex: idx });
      }, (err) => {
        if (settled) return;
        lastError = err; failed++;
        if (started < starters.length) startNext();
        else if (failed >= starters.length) {
          settled = true;
          if (hedgeTimer) clearTimeout(hedgeTimer);
          reject(lastError);
        }
      });
    };
    startNext();
  });
}

/** Option A LEG-b: combine the module leg-deadline signal
 *  with a per-fetch timeout so the page ASR leg honours BOTH.
 *  Manual combine (AbortSignal.any is not on older iOS Safari).
 *  Returns the signal plus a cleanup for listeners/timer. */
export function combineAbortSignals(
  signals: Array<AbortSignal | undefined>,
  timeoutMs?: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  for (const sig of signals) {
    if (!sig) continue;
    if (sig.aborted) { controller.abort(); continue; }
    const onAbort = () => controller.abort();
    sig.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => sig.removeEventListener("abort", onAbort));
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      for (const c of cleanups) c();
    },
  };
}

export interface SpeakerTransportLike {
  broadcast: (env: SpeakerEnvelope) => unknown;
}

export type ClauseRunResult = {
  action: "commit" | "hold" | "reject";
  reason?: string; agreement?: number; envelope?: ClauseEnvelope;
};

/** Own-mic-only pipeline: clause ASR → language lock →
 *  silence/stock hold + second-leg corroboration → translate
 *  once per distinct listener language (or ONE multi-target
 *  call = 1 quota unit) → publish envelope. Context lines are
 *  supplied by the session's ContextEngine (committed-only);
 *  the internal fallback context is capped/escaped. */
/** Option A LEG-d/e: held clauses are bounded — at most this
 *  many retry attempts, expiring after this long, then the
 *  interim row clears and the page pill says so. Never an
 *  unbounded 4 s quota burn, never a silent vanish. */
export const HELD_MAX_ATTEMPTS = 4;
export const HELD_EXPIRY_MS = 90_000;
export const PENDING_RETRY_MAX_ATTEMPTS = 6;

/** R6 latency tail: held-clause retry delay by reason.
 *  Transient leg failure (timeout/network) retries fast
 *  (1.2/2.4/4.8/9.6 s) — the provider blip is usually over;
 *  quota/429 and corroboration-disagreement keep the slow
 *  ladder (4/8/16/32 s) so attempts are not burned inside a
 *  cooldown window or re-asking a deterministic second leg. */
export function heldRetryDelayMs(reason: string, attempts: number): number {
  const slow = /429|quota|rate|disagrees|awaiting-corroboration/i.test(reason);
  return slow
    ? Math.min(32_000, 4_000 * 2 ** attempts)
    : Math.min(9_600, 1_200 * 2 ** attempts);
}
/** R6: pending-translation retry delay (page timer). First
 *  retry at 2 s (was 4 s), then 4/8/16/16/16 — cumulative
 *  window ~62 s, close to the old ~72 s, so a provider that
 *  recovers late still finds attempts left. Server
 *  retryAfterMs floors this per clause. */
export function pendingRetryDelayMs(attempt: number): number {
  return Math.min(16_000, 2_000 * 2 ** Math.max(0, attempt - 1));
}

export interface HeldClauseSnapshot {
  clauseKey: string; reason: string; attempts: number;
  heldAtMs: number; expiresAtMs: number; nextRetryAtMs: number;
  hasAudio: boolean;
}

interface HeldEntry {
  clause: ClauseVadEvent; heard: string; reason: string;
  audio?: unknown; attempts: number; heldAtMs: number;
  expiresAtMs: number; nextRetryAtMs: number;
}

export class SpeakerCapture {
  targetLangs: JtceLang[];
  /** Mutable leg seam (fallback swap / tests). */
  translate: SpeakerTranslateLeg;
  stats = { published: 0, held: 0, rejected: 0, remoteRejected: 0, quotaDelayed: 0, heldExpired: 0 };
  private context: string[] = [];
  private held = new Map<string, HeldEntry>();
  /** R3 CAPT/SRC13: delayed/partial envelopes awaiting retry
   *  (target language learned later / quota window moves). */
  private pendingRetry = new Map<string, ClauseEnvelope>();
  private pendingAttempts = new Map<string, number>();
  /** R6: server retryAfterMs hint PER CLAUSE (was one global
   *  page ref — clause A's hint floored clause B's retry and
   *  was consumed by whichever timer fired first). */
  private pendingRetryAfter = new Map<string, number>();
  /** Option A PROV-b: interimSeq is assigned HERE, monotonic
   *  per clause — onset (seq 1) then clause-cut can never
   *  reuse seq 1 and be dropped as stale by the receiver. */
  private interimSeqs = new Map<string, number>();
  private participants = 3;
  private publishChains = new Map<string, Promise<unknown>>();
  /** R5 C1/C2: retry loops are single-flight — the 4 s page
   *  tick overlapping an ~8 s retry must not run it 3x
   *  concurrently (duplicate quota spend, attempts burn). */
  private retryHeldInFlight = false;
  private retryPendingInFlight = false;
  private translateTimestamps: number[] = [];

  constructor(private readonly opts: {
    generation: string; participantId: string; speakerLang: JtceLang;
    targetLangs?: JtceLang[];
    transport?: SpeakerTransportLike | null;
    onLocalEnvelope?: (env: SpeakerEnvelope, senderId: string, nowMs: number) => void;
    asr: SpeakerAsrLeg;
    secondLegAsr?: SpeakerAsrLeg | null;
    translate: SpeakerTranslateLeg;
    translateMulti?: SpeakerTranslateMultiLeg | null;
    contextLines?: () => string[];
    /** 3-layer echo: playback-intent fingerprint judged on
     *  heard text before publish (own-mic TTS pickup). */
    echoCheck?: (heard: string, clause?: ClauseVadEvent) => { suppress: boolean; reason: string };
    now?: () => number;
    publishOrderTimeoutMs?: number;
    maxTranslatePerMinute?: number;
    asrTimeoutMs?: number;
    translateTimeoutMs?: number;
    secondLegTimeoutMs?: number;
    /** Option A LEG-d/e pill path: held / expired events. */
    onHeldEvent?: (ev: {
      type: "held" | "expired" | "pending-expired";
      clauseKey: string; reason: string; attempts: number;
    }) => void;
    heldMaxAttempts?: number;
    heldExpiryMs?: number;
  }) {
    this.targetLangs = this.filterTargets(opts.targetLangs ?? []);
    this.translate = opts.translate;
  }

  private filterTargets(langs: JtceLang[]): JtceLang[] {
    return filterTargetLangs(langs, this.opts.speakerLang);
  }
  setTargetLangs(langs: JtceLang[]): void {
    const before = this.targetLangs.join(",");
    this.targetLangs = this.filterTargets(langs);
    // R3 CAPT2: a newly learned listener language retries
    // every delayed/partial clause that was missing it.
    if (this.targetLangs.join(",") !== before && this.pendingRetry.size) {
      void this.retryPending().catch(() => {});
    }
  }
  /** R3 QUOTA1: room aggregate cap 12 translate/min shared
   *  across speakers (3 speakers = 4/min each, never 24). */
  setParticipants(n: number): void {
    this.participants = Math.max(1, Math.min(8, Math.floor(n) || 1));
  }
  get translateCapPerMinute(): number {
    if (this.opts.maxTranslatePerMinute) return this.opts.maxTranslatePerMinute;
    return Math.max(4, Math.min(16, Math.floor(32 / this.participants))); // R16 clause-rate
  }
  get pendingRetryCount(): number { return this.pendingRetry.size; }
  /** Server retryAfterMs floor for THIS clause only. */
  retryAfterFor(clauseKey: string): number {
    return this.pendingRetryAfter.get(clauseKey) ?? 0;
  }
  async retryPending(): Promise<number> {
    if (this.retryPendingInFlight) return 0;
    this.retryPendingInFlight = true;
    try { return await this.retryPendingInner(); }
    finally { this.retryPendingInFlight = false; }
  }
  private async retryPendingInner(): Promise<number> {
    let retried = 0;
    for (const env of [...this.pendingRetry.values()]) {
      // R13 D6: quota window closed -> wait, attempt unburned.
      if (!this.quotaAvailable()) break;
      const key = `${env.id}#${env.clauseSeq}`;
      const missing = this.targetLangs.filter((l) => !env.translations[l]);
      if (!missing.length) {
        this.pendingRetry.delete(key); this.pendingAttempts.delete(key);
        continue;
      }
      const attempts = (this.pendingAttempts.get(key) ?? 0) + 1;
      if (attempts > PENDING_RETRY_MAX_ATTEMPTS) {
        // Bounded: shown text stays (monotonic), retry stops,
        // pill names it — no unbounded quota burn.
        this.pendingRetry.delete(key); this.pendingAttempts.delete(key);
        this.opts.onHeldEvent?.({
          type: "pending-expired", clauseKey: key,
          reason: "translation-retry-exhausted", attempts: attempts - 1,
        });
        continue;
      }
      this.pendingAttempts.set(key, attempts);
      retried++;
      await this.reviseClause(env, env.heard).catch(() => null);
    }
    return retried;
  }
  get speakerLang(): JtceLang { return this.opts.speakerLang; }
  get generation(): string { return this.opts.generation; }
  reset(generation: string): void {
    (this.opts as { generation: string }).generation = generation;
    this.context = []; this.held.clear(); this.pendingRetry.clear();
    this.pendingAttempts.clear(); this.pendingRetryAfter.clear();
    this.interimSeqs.clear();
    this.publishChains.clear(); this.translateTimestamps = [];
  }
  observeRemote(env: SpeakerEnvelope): void {
    if (env.kind === "clause") this.pushContext(env.speakerLang, env.heard);
  }
  private pushContext(lang: string, text: string): void {
    this.context.push(speakerContextLine(lang, text));
    this.context = this.context.slice(-6);
    while (this.context.join("\n").length > 1200 && this.context.length > 1) {
      this.context.shift();
    }
  }
  private contextNow(): string[] {
    const supplied = this.opts.contextLines?.();
    return supplied && supplied.length > 0 ? supplied : [...this.context];
  }
  private now(): number { return this.opts.now?.() ?? Date.now(); }

  /** The inversion, enforced: remote audio never enters. */
  assertOwnMic(source: { kind: string; participantId: string } | null): true {
    if (!source || source.kind !== "own-mic" ||
        source.participantId !== this.opts.participantId) {
      this.stats.remoteRejected++;
      throw new Error("speaker-owned: refusing non-own-mic audio");
    }
    return true;
  }

  async handleClause(
    clauseEvent: ClauseVadEvent,
    audio: unknown,
    source: { kind: string; participantId: string },
  ): Promise<ClauseRunResult> {
    this.assertOwnMic(source);
    // R3 SRC5: provisional caption LIVE at clause cut, before
    // ASR — labelled interim (ellipsis, no invented words),
    // replaced in place by the committed clause. Caption-first
    // from clause 0; iOS interim recognition stays unwired and
    // is NOT claimed (PCM clause ASR is authoritative).
    try {
      this.publishInterim({
        id: clauseEvent.id, seq: clauseEvent.seq,
        clauseSeq: clauseEvent.clauseSeq, interimSeq: 1, heard: "…",
      });
    } catch { /* provisional never blocks the clause */ }
    const job = this.runClause(clauseEvent, audio);
    const prev = this.publishChains.get(clauseEvent.id) ?? Promise.resolve();
    const published = (async (): Promise<ClauseRunResult> => {
      const result = await job;
      if (result.envelope) {
        await Promise.race([
          prev,
          new Promise((r) => setTimeout(r, this.opts.publishOrderTimeoutMs ?? 1200)),
        ]);
        this.publish(result.envelope);
      }
      return result;
    })();
    this.publishChains.set(clauseEvent.id, published.catch(() => {}));
    return published;
  }

  async handleUtteranceFinal(finalEvent: FinalVadEvent): Promise<UtteranceFinalEnvelope> {
    const env: UtteranceFinalEnvelope = {
      v: 1, kind: "utterance-final", id: finalEvent.id,
      generation: this.opts.generation,
      participantId: this.opts.participantId,
      seq: finalEvent.seq, clauseCount: finalEvent.clauseCount,
    };
    this.opts.onLocalEnvelope?.(env, this.opts.participantId, this.now());
    this.opts.transport?.broadcast(env);
    return env;
  }

  publishInterim(input: {
    id: string; seq: number; clauseSeq: number;
    interimSeq: number; heard: string;
    translations?: Partial<Record<JtceLang, string>>;
  }): unknown {
    // PROV-b: never reuse a seq for this clause (onset 1 then
    // clause-cut 1 was dropped stale; only the onset ellipsis
    // ever showed). Assigned seq is strictly increasing.
    const key = `${input.id}#${input.clauseSeq}`;
    const interimSeq = Math.max(
      input.interimSeq, (this.interimSeqs.get(key) ?? 0) + 1);
    this.interimSeqs.set(key, interimSeq);
    const env: InterimEnvelope = {
      v: 1, kind: "interim", id: input.id,
      generation: this.opts.generation,
      participantId: this.opts.participantId,
      seq: input.seq, clauseSeq: input.clauseSeq,
      interimSeq,
      speakerLang: this.opts.speakerLang, heard: input.heard,
      ...(input.translations ? { translations: input.translations } : {}),
    };
    this.opts.onLocalEnvelope?.(env, this.opts.participantId, this.now());
    return this.opts.transport?.broadcast(env);
  }

  private speculativeTimestamps: number[] = [];
  /** R16 speculative provisional translation: separate budget
   *  (8/min) so it can never starve committed finals. */
  async speculativeTranslate(text: string): Promise<Partial<Record<JtceLang,string>>> {
    const tos=this.targetLangs; if(!tos.length||!text.trim()) return {};
    const now=this.now(); this.speculativeTimestamps=this.speculativeTimestamps.filter(t=>now-t<60000);
    if(this.speculativeTimestamps.length>=8) return {};
    this.speculativeTimestamps.push(now);
    try{
      if(this.opts.translateMulti){
        const r=await this.opts.translateMulti({text,from:this.opts.speakerLang,tos,context:[]});
        return r.translations??{};
      }
      const out:Partial<Record<JtceLang,string>>={};
      for(const to of tos){ const r=await this.opts.translate({text,from:this.opts.speakerLang,to,context:[]}); if(r.text) out[to]=r.text; }
      return out;
    }catch{ return {}; }
  }
  async speculativeFromAudio(audio: unknown, clause: ClauseVadEvent): Promise<{heard:string;translations:Partial<Record<JtceLang,string>>}|null> {
    try{
      const asr=await this.opts.asr({audio,speakerLang:this.opts.speakerLang,clause});
      const heard=(asr.text??"").trim(); if(!heard) return null;
      return {heard, translations: await this.speculativeTranslate(heard)};
    }catch{ return null; }
  }
  /** PROV-c: clear the provisional row for a clause that will
   *  not commit (reject/echo/held-expired). */
  publishInterimClear(clause: ClauseVadEvent, reason: string): void {
    const env: InterimClearEnvelope = {
      v: 1, kind: "interim-clear", id: clause.id,
      generation: this.opts.generation,
      participantId: this.opts.participantId,
      seq: clause.seq, clauseSeq: clause.clauseSeq, reason,
    };
    // R5 C6: seq entry KEPT — deleting it let a re-published
    // interim for the same clause reuse seq 1 and shake.
    try {
      this.opts.onLocalEnvelope?.(env, this.opts.participantId, this.now());
      this.opts.transport?.broadcast(env);
    } catch { /* provisional never blocks the pipeline */ }
  }

  /** LEG-d/e: hold with retained audio + bounded retry state.
   *  Re-holding the same clause (retry that holds again)
   *  preserves attempts/expiry — the bound cannot reset. */
  private holdClause(
    clause: ClauseVadEvent, heard: string, reason: string, audio?: unknown,
  ): void {
    const key = `${clause.id}#${clause.clauseSeq}`;
    const nowMs = this.now();
    const prev = this.held.get(key);
    const attempts = prev?.attempts ?? 0;
    this.stats.held++;
    this.held.set(key, {
      clause, heard, reason,
      audio: audio !== undefined ? audio : prev?.audio,
      attempts,
      heldAtMs: prev?.heldAtMs ?? nowMs,
      expiresAtMs: prev?.expiresAtMs ??
        nowMs + (this.opts.heldExpiryMs ?? HELD_EXPIRY_MS),
      nextRetryAtMs: nowMs + heldRetryDelayMs(reason, attempts),
    });
    this.opts.onHeldEvent?.({ type: "held", clauseKey: key, reason, attempts });
  }

  heldSnapshot(): HeldClauseSnapshot[] {
    return [...this.held.entries()].map(([clauseKey, h]) => ({
      clauseKey, reason: h.reason, attempts: h.attempts,
      heldAtMs: h.heldAtMs, expiresAtMs: h.expiresAtMs,
      nextRetryAtMs: h.nextRetryAtMs, hasAudio: h.audio !== undefined,
    }));
  }

  private async runClause(
    clause: ClauseVadEvent, audio: unknown,
  ): Promise<ClauseRunResult> {
    const ev = clause.evidence ?? { voicedMs: 0, meanRms: 0, peakRms: 0 };
    if ((ev.voicedMs ?? 0) < 80) {
      this.stats.rejected++;
      this.publishInterimClear(clause, "too-short");
      return { action: "reject", reason: "too-short" };
    }
    let heard: AsrResult;
    try {
      heard = await withLegTimeout(
        (signal) => this.opts.asr({
          audio, speakerLang: this.opts.speakerLang, clause, signal,
        }),
        this.opts.asrTimeoutMs ?? ASR_LEG_TIMEOUT_MS,
      );
    } catch (err) {
      // R15: deterministic shape 400/415 — retrying the same
      // audio burns ASR quota 4x for the same answer. Reject
      // terminally (interim cleared, pill via expired event),
      // never held, never capture-budget (page side).
      if (isDeterministicAsrShapeError(err)) {
        this.stats.rejected++;
        this.publishInterimClear(clause, "audio-shape");
        this.opts.onHeldEvent?.({
          type: "expired",
          clauseKey: `${clause.id}#${clause.clauseSeq}`,
          reason: "asr-shape-400", attempts: 0,
        });
        return { action: "reject", reason: "asr-shape-400" };
      }
      // R3 LEG2: ASR throw/timeout HOLDS the clause (audio
      // retained for retry), never silently loses it.
      this.holdClause(clause, "",
        `asr-failed:${err instanceof Error ? err.message : "error"}`, audio);
      return { action: "hold", reason: "asr-failed-held" };
    }
    const text = String(heard?.text ?? "").trim();
    if (!text) {
      this.stats.rejected++;
      this.publishInterimClear(clause, "empty-asr");
      return { action: "reject", reason: "empty-asr" };
    }
    const detected = heard.lang ?? this.opts.speakerLang;
    // R3 LANG1: code-switch among the four room languages is
    // genuine speech (detected hi for a Telugu speaker kept);
    // only a non-core detection trips the language lock.
    if (!(SPEAKER_LANGS as readonly string[]).includes(detected)) {
      this.stats.rejected++;
      this.publishInterimClear(clause, "language-lock");
      return { action: "reject", reason: `language-lock:${detected}` };
    }
    const confidence = heard.confidence ?? null;
    if (confidence !== null &&
        !(Number.isFinite(confidence) && confidence >= 0 && confidence <= 1)) {
      this.stats.rejected++;
      this.publishInterimClear(clause, "bad-confidence");
      return { action: "reject", reason: "bad-confidence" };
    }
    const echo = this.opts.echoCheck?.(text, clause);
    if (echo?.suppress) {
      this.stats.rejected++;
      this.publishInterimClear(clause, "echo");
      return { action: "reject", reason: `echo:${echo.reason}` };
    }
    const ambient = (ev.meanRms ?? 1) < 0.0045;
    void ambient;
    const stock = isSpeakerStockPhrase(text);
    const lowConf = confidence !== null && confidence < 0.45;
    // R3 HALL1/2: stock phrase or low confidence needs the
    // second leg at ANY RMS (clear-RMS stock hallucination
    // included); clear non-stock ambient speech (TV) remains
    // a named limit — no leg can tell it from the speaker.
    if (stock || lowConf) {
      if (this.opts.secondLegAsr) {
        let second: AsrResult;
        try {
          second = await withLegTimeout(
            (signal) => this.opts.secondLegAsr!({
              audio, speakerLang: this.opts.speakerLang, clause, signal,
              primaryServedBy: heard.servedBy,
            }),
            this.opts.secondLegTimeoutMs ?? ASR_LEG_TIMEOUT_MS,
          );
        } catch {
          // R3 LEG2: second-leg throw (Groq 429/timeout)
          // retains the held clause, never loses it.
          this.holdClause(clause, text, "second-leg-failed", audio);
          return { action: "hold", reason: "second-leg-failed-held" };
        }
        const agree = orderedTextAgreement(text, second?.text ?? "");
        if (agree < 0.6) {
          // LEG-d: audio retained — retry re-runs ASR+second
          // leg bounded; expiry clears interim + pills.
          this.holdClause(clause, text, "second-leg-disagrees", audio);
          return { action: "hold", reason: "second-leg-disagrees", agreement: agree };
        }
      } else {
        this.holdClause(clause, text, "awaiting-corroboration", audio);
        return { action: "hold", reason: "awaiting-corroboration" };
      }
    }
    return this.translateAndBuild(clause, text, heard);
  }

  /**
   * Option A LEG-d/e: bounded held retry. Only due entries
   * (reason-shaped backoff, heldRetryDelayMs) re-run, at most HELD_MAX_ATTEMPTS
   * times and never past expiry; exhausted/expired clauses
   * clear their interim row and fire the pill event instead
   * of vanishing or burning quota every tick forever.
   * Returns clauses actually retried this call.
   */
  async retryHeld(nowMs?: number): Promise<number> {
    if (this.retryHeldInFlight) return 0;
    this.retryHeldInFlight = true;
    try { return await this.retryHeldInner(nowMs); }
    finally { this.retryHeldInFlight = false; }
  }
  private async retryHeldInner(nowMs?: number): Promise<number> {
    const now = nowMs ?? this.now();
    const maxAttempts = this.opts.heldMaxAttempts ?? HELD_MAX_ATTEMPTS;
    let retried = 0;
    for (const [key, held] of [...this.held]) {
      if (now >= held.expiresAtMs || held.attempts >= maxAttempts) {
        this.held.delete(key);
        this.stats.heldExpired++;
        this.publishInterimClear(held.clause, "held-expired");
        this.opts.onHeldEvent?.({
          type: "expired", clauseKey: key,
          reason: held.reason, attempts: held.attempts,
        });
        continue;
      }
      if (held.audio === undefined || now < held.nextRetryAtMs) continue;
      held.attempts++;
      retried++;
      const result = await this.runClause(held.clause, held.audio)
        .catch(() => null);
      if (!result) {
        // R5 C9: a throwing retry pushes nextRetryAtMs out by
        // the backoff ladder — never an immediate re-burn on
        // the next 4 s tick (attempts still bound the total).
        const cur = this.held.get(key);
        if (cur) cur.nextRetryAtMs = now +
          heldRetryDelayMs(cur.reason, cur.attempts);
      } else if (result.envelope) {
        this.held.delete(key);
        this.publish(result.envelope);
      } else if (result?.action === "reject") {
        this.held.delete(key);
      }
      // hold again: holdClause preserved attempts/expiry and
      // pushed nextRetryAtMs out by the backoff ladder.
    }
    return retried;
  }
  get heldCount(): number { return this.held.size; }

  async corroborate(clauseKey: string, secondText: string): Promise<ClauseRunResult> {
    const held = this.held.get(clauseKey);
    if (!held) return { action: "reject", reason: "not-held" };
    if (orderedTextAgreement(held.heard, secondText) < 0.6) {
      return { action: "hold", reason: "still-disagrees" };
    }
    this.held.delete(clauseKey);
    const result = await this.translateAndBuild(
      held.clause, held.heard, { text: held.heard, servedBy: "corroborated" });
    if (result.envelope) this.publish(result.envelope);
    return result;
  }

  private async translateAndBuild(
    clause: ClauseVadEvent & { revision?: number; finalClause?: boolean },
    text: string,
    heard: AsrResult,
    prior?: ClauseEnvelope,
  ): Promise<ClauseRunResult> {
    // Option A LEG-f: a retry revision SEEDS from the shown
    // translations — a failed/partial retry can add langs but
    // can never publish an empty/shorter map that erases what
    // the listener already read. Only a fresh valid translation
    // for a lang overwrites that lang.
    // R5 C3: seed ONLY on same-heard retry. A correction
    // (heard changed) whose re-translate fails must publish
    // delayed/partial with the NEW heard and NO translation —
    // never the OLD translation under the NEW heard text
    // (meaning violation: listener reads stale words as new).
    const correction = Boolean(prior && prior.heard !== text);
    const translations: Partial<Record<JtceLang, string>> = correction
      ? {} : { ...(prior?.translations ?? {}) };
    const servedBy: Record<string, string> = {
      ...(prior?.servedBy ?? {}), asr: heard.servedBy ?? "asr",
    };
    let state: ClauseEnvelope["translationState"] = "ready";
    const context = this.contextNow();
    // Same-heard retry fills only missing langs; shown langs
    // are never re-worded by a retry (no shake). A correction
    // (heard changed) re-translates every lang.
    const fillOnlyMissing = Boolean(prior && prior.heard === text);
    const wantedLangs = fillOnlyMissing
      ? this.targetLangs.filter((l) => !translations[l])
      : this.targetLangs;
    if (this.opts.translateMulti && wantedLangs.length) {
      if (!this.quotaAllows()) {
        state = "delayed"; this.stats.quotaDelayed++;
      } else {
        try {
          const out = await withLegTimeout(
            (signal) => this.opts.translateMulti!({
              text, from: this.opts.speakerLang,
              tos: [...wantedLangs], context, signal,
            }),
            this.opts.translateTimeoutMs ?? TRANSLATE_LEG_TIMEOUT_MS,
          );
          for (const to of wantedLangs) {
            const translated = String(out?.translations?.[to] ?? "").trim();
            if (translated && scriptOk(to, translated)) {
              translations[to] = translated;
              servedBy[`translate:${to}`] = out.servedBy ?? "translate-multi";
            }
          }
          if (out?.retryAfterMs && out.retryAfterMs > 0) {
            this.pendingRetryAfter.set(
              `${clause.id}#${clause.clauseSeq}`,
              Math.min(out.retryAfterMs, 300_000));
          }
          if (!Object.keys(translations).length) state = "delayed";
          else if (Object.keys(translations).length < this.targetLangs.length) state = "partial";
        } catch (err) {
          state = "delayed";
          const hint = (err as { retryAfterMs?: unknown })?.retryAfterMs;
          if (typeof hint === "number" && hint > 0) {
            this.pendingRetryAfter.set(
              `${clause.id}#${clause.clauseSeq}`,
              Math.min(hint, 300_000));
          }
        }
      }
    }
    for (const to of this.opts.translateMulti ? [] : wantedLangs) {
      if (!this.quotaAllows()) {
        state = Object.keys(translations).length ? "partial" : "delayed";
        this.stats.quotaDelayed++;
        continue;
      }
      try {
        const out = await withLegTimeout(
          (signal) => this.translate({
            text, from: this.opts.speakerLang, to, context, signal,
          }),
          this.opts.translateTimeoutMs ?? TRANSLATE_LEG_TIMEOUT_MS,
        );
        const translated = String(out?.text ?? "").trim();
        if (!translated || !scriptOk(to, translated)) {
          state = Object.keys(translations).length ? "partial" : "delayed";
          continue;
        }
        translations[to] = translated;
        servedBy[`translate:${to}`] = out.servedBy ?? "translate";
      } catch {
        state = Object.keys(translations).length ? "partial" : "delayed";
      }
    }
    // R3 CAPT1: no/unknown target language is DELAYED, never
    // "ready" with zero translations.
    if (!this.targetLangs.length) state = "delayed";
    // LEG-f state from the MERGED map: prior partial + failed
    // retry stays partial (shown text intact), never delayed-
    // empty; full merged map is ready.
    if (this.targetLangs.length) {
      const have = this.targetLangs.filter((l) => translations[l]).length;
      state = have === 0 ? "delayed"
        : have < this.targetLangs.length ? "partial" : "ready";
    }
    const envelope = createClauseEnvelope({
      generation: this.opts.generation,
      participantId: this.opts.participantId, seq: clause.seq,
      clauseSeq: clause.clauseSeq, revision: clause.revision ?? 1,
      finalClause: clause.finalClause === true,
      speakerLang: this.opts.speakerLang,
      heard: text, translations, translationState: state, servedBy,
      onsetAtMs: clause.onsetMs, clauseStartMs: clause.clauseStartMs,
      clauseEndMs: clause.clauseEndMs, committedAtMs: this.now(),
      evidence: { ...(clause.evidence ?? {}), confidence: heard.confidence ?? null },
    });
    // R3 CTX4: delayed/untranslated clauses never enter
    // context as committed; partial/ready do.
    if (state !== "delayed") this.pushContext(this.opts.speakerLang, text);
    if (state === "delayed" || state === "partial") {
      this.pendingRetry.set(`${envelope.id}#${envelope.clauseSeq}`, envelope);
    } else {
      this.pendingRetry.delete(`${envelope.id}#${envelope.clauseSeq}`);
      this.pendingAttempts.delete(`${envelope.id}#${envelope.clauseSeq}`);
      this.pendingRetryAfter.delete(`${envelope.id}#${envelope.clauseSeq}`);
    }
    return { action: "commit", envelope };
  }

  /** R13 D6: peek without consuming — a pending retry must
   *  not burn its bounded attempts against a closed quota
   *  window (it would expire untranslated). */
  private quotaAvailable(): boolean {
    const nowMs = this.now();
    this.translateTimestamps = this.translateTimestamps.filter(
      (t) => nowMs - t < 60000);
    return this.translateTimestamps.length < this.translateCapPerMinute;
  }
  private quotaAllows(): boolean {
    const nowMs = this.now();
    this.translateTimestamps = this.translateTimestamps.filter(
      (t) => nowMs - t < 60000);
    if (this.translateTimestamps.length >= this.translateCapPerMinute) {
      return false;
    }
    this.translateTimestamps.push(nowMs);
    return true;
  }

  private publish(envelope: ClauseEnvelope): unknown {
    this.stats.published++;
    // R5 C6: interim seq kept (bounded prune, oldest first).
    if (this.interimSeqs.size > 500) {
      for (const k of [...this.interimSeqs.keys()].slice(0, 250)) {
        this.interimSeqs.delete(k);
      }
    }
    // Own box through the SAME receiver ledger path: no
    // special case, no sync-back copy, no duplicate identity.
    this.opts.onLocalEnvelope?.(envelope, this.opts.participantId, this.now());
    return this.opts.transport?.broadcast(envelope);
  }

  /** Correction under the same identity: revision+1. */
  async reviseClause(
    original: ClauseEnvelope, newHeardText: string,
  ): Promise<ClauseRunResult> {
    const clause = {
      type: "clause" as const, id: original.id, seq: original.seq,
      clauseSeq: original.clauseSeq, revision: original.revision + 1,
      finalClause: original.finalClause, onsetMs: original.onsetAtMs,
      clauseStartMs: original.clauseStartMs,
      clauseEndMs: original.clauseEndMs,
      audioStartMs: original.clauseStartMs, reason: "correction",
      evidence: {
        voicedMs: original.evidence.voicedMs ?? 1000,
        meanRms: original.evidence.meanRms ?? 0.01,
        peakRms: original.evidence.peakRms ?? 0.01,
      },
    };
    const result = await this.translateAndBuild(
      clause, newHeardText, { text: newHeardText, servedBy: "correction" },
      original);
    if (result.envelope) this.publish(result.envelope);
    return result;
  }
}

/* ---------------- receiver ledger (single writer) ---------------- */

const NEGATION_TOKENS = new Set(["no", "not", "never", "don't", "dont",
  "can't", "cannot", "won't", "isn't", "aren't"]);

export interface ReceiverVerdict {
  action: "commit" | "correction" | "duplicate" | "reject";
  reason?: string;
  /** R5 C5: interim-clear arrived AFTER the clause committed
   *  (reorder/replay) — page must NOT remove the row. */
  interimClearedCommitted?: boolean;
  voice?: VoiceScheduleVerdict | null;
  needsRevoice?: boolean;
  displayText?: string;
  envelope?: ClauseEnvelope;
}

interface ReceiverUtterance {
  id: string; participantId: string; seq: number;
  speakerLang?: JtceLang;
  clauses: Map<number, ClauseEnvelope & { voiced: boolean }>;
  finalClauseCount: number | null; retracted: boolean;
}

export class ReceiverLedger {
  generation: string;
  myLang: JtceLang;
  scheduler = new SpeakerPlaybackScheduler();
  stats = { committed: 0, duplicates: 0, rejected: 0, corrections: 0 };
  private utterances = new Map<string, ReceiverUtterance>();
  private interims = new Map<string, { displayed: string; interimSeq: number; participantId: string }>();
  private receipts = new Map<string, Set<string>>();
  private voicedReceipts = new Map<string, Set<string>>();
  participantId: string;
  private holds = new Map<string, SpeakerDisplayHold>();
  /** R5 End fencing: after End-for-all, clause/interim
   *  envelopes are rejected (a delayed retry must not
   *  resurrect a row in an ended room). Retract/receipt
   *  still land so tombstones converge. */
  ended = false;
  markEnded(): void { this.ended = true; }

  constructor(opts: { generation: string; participantId: string; myLang: JtceLang }) {
    this.generation = opts.generation;
    this.myLang = opts.myLang;
    this.participantId = opts.participantId;
  }

  /** Per-call reset: cross-call identity poisoning impossible. */
  reset(generation: string): void {
    this.generation = generation;
    this.utterances.clear(); this.interims.clear();
    this.receipts.clear(); this.voicedReceipts.clear(); this.holds.clear();
    this.scheduler = new SpeakerPlaybackScheduler();
    this.stats = { committed: 0, duplicates: 0, rejected: 0, corrections: 0 };
    this.ended = false;
  }
  setMyLang(lang: JtceLang): void { this.myLang = lang; }

  apply(env: SpeakerEnvelope, senderId: string, nowMs = 0): ReceiverVerdict {
    const check = validateSpeakerEnvelope(env, {
      generation: this.generation, senderId,
    });
    if (!check.ok) {
      this.stats.rejected++;
      return { action: "reject", reason: check.errors.join(",") };
    }
    if (this.ended && (env.kind === "clause" || env.kind === "interim")) {
      this.stats.rejected++;
      return { action: "reject", reason: "room-ended" };
    }
    if (env.kind === "clause") return this.applyClause(env, nowMs);
    if (env.kind === "interim") return this.applyInterim(env);
    if (env.kind === "interim-clear") {
      // PROV-c + R5 C5: provisional row dies with its clause's
      // fate; if the clause already committed (clear reordered
      // after it), the committed row is untouched AND the page
      // is told not to remove it (same turnId shape).
      const committed = Boolean(
        this.utterances.get(env.id)?.clauses.has(env.clauseSeq));
      this.interims.delete(`${env.id}#${env.clauseSeq}`);
      return {
        action: "commit", reason: `interim-cleared:${env.reason}`,
        interimClearedCommitted: committed,
      };
    }
    if (env.kind === "utterance-final") {
      const u = this.utterance(env);
      u.finalClauseCount = env.clauseCount;
      return { action: "commit", reason: "utterance-final" };
    }
    if (env.kind === "retract") {
      // Tombstone even if unknown: a later clause copy for
      // this identity is refused (no resurrection).
      const u = this.utterance(env);
      u.retracted = true;
      for (const key of [...this.interims.keys()]) {
        if (key.startsWith(`${env.id}#`)) this.interims.delete(key);
      }
      return { action: "commit", reason: "retracted" };
    }
    if (env.kind === "receipt") return this.recordReceipt(env);
    return { action: "reject", reason: `unhandled:${env.kind}` };
  }

  private utterance(env: {
    id: string; participantId: string; seq: number; speakerLang?: JtceLang;
  }): ReceiverUtterance {
    let u = this.utterances.get(env.id);
    if (!u) {
      u = {
        id: env.id, participantId: env.participantId, seq: env.seq,
        speakerLang: env.speakerLang, clauses: new Map(),
        finalClauseCount: null, retracted: false,
      };
      this.utterances.set(env.id, u);
    }
    if (env.speakerLang) u.speakerLang = env.speakerLang;
    return u;
  }

  private applyClause(env: ClauseEnvelope, nowMs: number): ReceiverVerdict {
    const u = this.utterance(env);
    if (u.retracted) return { action: "reject", reason: "retracted" };
    const existing = u.clauses.get(env.clauseSeq);
    if (existing && env.revision <= existing.revision) {
      this.stats.duplicates++;
      return { action: "duplicate", reason: "same-id-clause-revision" };
    }
    const isCorrection = Boolean(existing);
    // Option A LEG-f/HOLD-c monotonic shown text: a partial/
    // delayed revision (retry that failed or came back short)
    // NEVER shrinks or erases shown heard/translation — empty,
    // missing-lang and non-prefix-shorter all keep the shown
    // text. A ready revision may still correct (shorter ready
    // text replaces, except the R3 prefix-truncation shape).
    const retryShaped = env.translationState !== "ready";
    let shownHeard = env.heard;
    if (existing && env.heard.length < existing.heard.length &&
        (retryShaped || existing.heard.startsWith(env.heard))) {
      shownHeard = existing.heard;
    }
    const shownTranslations = { ...env.translations };
    if (existing) {
      for (const [lang, prevText] of Object.entries(existing.translations)) {
        if (!prevText) continue;
        const nextText = shownTranslations[lang as JtceLang];
        if (!nextText || !nextText.trim()) {
          shownTranslations[lang as JtceLang] = prevText;
        } else if (nextText.length < prevText.length &&
            (retryShaped || prevText.startsWith(nextText))) {
          shownTranslations[lang as JtceLang] = prevText;
        }
      }
    }
    const stored = {
      ...env, heard: shownHeard, translations: shownTranslations,
      voiced: existing?.voiced ?? false,
    };
    u.clauses.set(env.clauseSeq, stored);
    this.interims.delete(`${env.id}#${env.clauseSeq}`);
    if (env.finalClause) {
      u.finalClauseCount = Math.max(u.finalClauseCount ?? 0, env.clauseSeq + 1);
    }
    this.stats.committed++;
    if (isCorrection) this.stats.corrections++;
    const displayText = shownTranslations[this.myLang] ?? shownHeard;
    this.hold(env.participantId).push({
      key: `${env.id}#${env.clauseSeq}`, text: displayText,
      heard: shownHeard,
      translationMissing: !shownTranslations[this.myLang] &&
        env.speakerLang !== this.myLang,
    }, nowMs);
    let voice: VoiceScheduleVerdict | null = null;
    if (env.speakerLang !== this.myLang && shownTranslations[this.myLang]) {
      voice = this.scheduler.schedule({
        utteranceId: env.id, clauseSeq: env.clauseSeq, lang: this.myLang,
        revision: env.revision,
        durationMs: estimateSpeechMs(shownTranslations[this.myLang]!),
        enqueuedAtMs: nowMs, nowMs,
      });
      if (voice.action === "schedule") stored.voiced = true;
    }
    const criticalChange = isCorrection && existing
      ? criticalTokensChanged(existing.heard, env.heard) : false;
    return {
      action: isCorrection ? "correction" : "commit",
      reason: isCorrection
        ? (criticalChange ? "critical-correction" : "correction") : "clause",
      voice, needsRevoice: Boolean(criticalChange && existing?.voiced),
      displayText, envelope: stored,
    };
  }

  get interimCount(): number { return this.interims.size; }

  private applyInterim(env: InterimEnvelope): ReceiverVerdict {
    const u = this.utterances.get(env.id);
    if (u?.clauses.has(env.clauseSeq)) {
      return { action: "duplicate", reason: "interim-after-final" };
    }
    const key = `${env.id}#${env.clauseSeq}`;
    const prev = this.interims.get(key);
    if (prev && env.interimSeq <= prev.interimSeq) {
      return { action: "duplicate", reason: "stale-interim" };
    }
    // R3 PROV1: a newer provisional revision REPLACES the
    // shown interim ("gate fifteen" -> "gate fifty" live);
    // provisional is labelled, committed text stays monotonic.
    const displayed = env.heard;
    this.interims.set(key, {
      displayed, interimSeq: env.interimSeq, participantId: env.participantId,
    });
    return { action: "commit", reason: "interim", displayText: displayed };
  }

  private hold(participantId: string): SpeakerDisplayHold {
    let h = this.holds.get(participantId);
    if (!h) { h = new SpeakerDisplayHold(); this.holds.set(participantId, h); }
    return h;
  }
  visibleLines(participantId: string, nowMs: number): HeldBoxLine[] {
    return this.hold(participantId).visible(nowMs);
  }

  boxLines(participantId: string): Array<{
    key: string; utteranceId: string; seq: number; clauseSeq: number;
    heard: string; speakerLang: JtceLang; text: string;
    translationMissing: boolean; servedBy: Record<string, string>;
    translationState: ClauseEnvelope["translationState"];
  }> {
    const lines = [];
    const mine = [...this.utterances.values()]
      .filter((u) => u.participantId === participantId && !u.retracted)
      .sort((a, b) => a.seq - b.seq);
    for (const u of mine) {
      for (const clauseSeq of [...u.clauses.keys()].sort((a, b) => a - b)) {
        const c = u.clauses.get(clauseSeq)!;
        lines.push({
          key: `${u.id}#${clauseSeq}`, utteranceId: u.id, seq: u.seq,
          clauseSeq, heard: c.heard, speakerLang: c.speakerLang,
          text: c.translations[this.myLang] ?? c.heard,
          translationMissing: c.speakerLang !== this.myLang &&
            !c.translations[this.myLang],
          servedBy: c.servedBy, translationState: c.translationState,
        });
      }
    }
    return lines;
  }

  /** Never join across a missing clause. */
  assemble(utteranceId: string): { text: string; complete: boolean; missing: number[] } {
    const u = this.utterances.get(utteranceId);
    if (!u) return { text: "", complete: false, missing: [] };
    const maxKnown = Math.max(-1, ...u.clauses.keys(), (u.finalClauseCount ?? 1) - 1);
    const missing: number[] = [];
    const parts: string[] = [];
    for (let i = 0; i <= maxKnown; i++) {
      const c = u.clauses.get(i);
      if (!c) { missing.push(i); break; }
      parts.push(c.heard);
    }
    return {
      text: parts.join(" "),
      complete: missing.length === 0 && u.finalClauseCount !== null &&
        u.clauses.size >= u.finalClauseCount,
      missing,
    };
  }

  seenClauses(): Record<string, number[]> {
    const seen: Record<string, number[]> = {};
    for (const u of this.utterances.values()) {
      seen[u.id] = [...u.clauses.keys()].sort((a, b) => a - b);
    }
    return seen;
  }
  seenRevisions(): Record<string, Record<string, number>> {
    const seen: Record<string, Record<string, number>> = {};
    for (const u of this.utterances.values()) {
      seen[u.id] = {};
      for (const [clauseSeq, env] of u.clauses) {
        seen[u.id][String(clauseSeq)] = env.revision;
      }
    }
    return seen;
  }
  /** Committed clauses for context rebuild after replay. */
  committedClauses(): ClauseEnvelope[] {
    const out: ClauseEnvelope[] = [];
    for (const u of this.utterances.values()) {
      if (u.retracted) continue;
      for (const env of u.clauses.values()) {
        if (env.translationState !== "delayed") out.push(env);
      }
    }
    return out.sort((a, b) =>
      a.committedAtMs - b.committedAtMs || a.seq - b.seq || a.clauseSeq - b.clauseSeq);
  }

  missingFor(
    seenClauses: Record<string, number[]>,
    seenRevisions?: Record<string, Record<string, number>>,
  ): SpeakerEnvelope[] {
    const out: SpeakerEnvelope[] = [];
    for (const u of this.utterances.values()) {
      // R3 TRAN4: only MY OWN envelopes replay from me —
      // relayed third-party clauses are unauthenticated.
      if (this.participantId && u.participantId !== this.participantId) continue;
      if (u.retracted) {
        // R3 RECV2: retracted clauses never replay; the
        // tombstone itself does, so fresh receivers refuse
        // any later copy.
        out.push({
          v: 1, kind: "retract", id: u.id, generation: this.generation,
          participantId: u.participantId, seq: u.seq,
        });
        continue;
      }
      const seen = new Set(seenClauses?.[u.id] ?? []);
      for (const [clauseSeq, env] of u.clauses) {
        const seenRev = seenRevisions?.[u.id]?.[String(clauseSeq)];
        // R3 RECV3: correction rev2 replays to a rev1 holder.
        if (!seen.has(clauseSeq) ||
            (seenRev !== undefined && env.revision > seenRev)) {
          out.push(env);
        }
      }
      if (u.finalClauseCount !== null && !seenClauses?.[u.id]) {
        out.push({
          v: 1, kind: "utterance-final", id: u.id,
          generation: this.generation, participantId: u.participantId,
          seq: u.seq, clauseCount: u.finalClauseCount,
        });
      }
    }
    // R3 RECV4: newest 200 first; the next sync round pages
    // to the older remainder (seen-set now covers newest).
    const seqOf = (e: SpeakerEnvelope) => ("seq" in e ? e.seq : 0);
    out.sort((a, b) => seqOf(a) - seqOf(b) ||
      (("clauseSeq" in a ? a.clauseSeq : 0) - ("clauseSeq" in b ? b.clauseSeq : 0)));
    return out.slice(-200);
  }

  recordReceipt(env: SpeakerReceiptEnvelope): ReceiverVerdict {
    const u = this.utterances.get(env.utteranceId);
    if (!u || !u.clauses.has(env.clauseSeq)) {
      return { action: "reject", reason: "receipt-unknown-utterance" };
    }
    let set = this.receipts.get(env.from);
    if (!set) { set = new Set(); this.receipts.set(env.from, set); }
    set.add(`${env.utteranceId}#${env.clauseSeq}`);
    // R3 TRAN3: voiced update lands in the hearing matrix.
    if (env.voiced) {
      let vset = this.voicedReceipts.get(env.from);
      if (!vset) { vset = new Set(); this.voicedReceipts.set(env.from, vset); }
      vset.add(`${env.utteranceId}#${env.clauseSeq}`);
    }
    return { action: "commit", reason: "receipt" };
  }

  hearingMatrix(listenerIds: string[]): Array<{
    speaker: string; listener: string; utteranceId: string;
    clauseSeq: number; delivered: boolean; voiced: boolean;
  }> {
    const cells = [];
    for (const u of this.utterances.values()) {
      for (const clauseSeq of u.clauses.keys()) {
        for (const listener of listenerIds) {
          if (listener === u.participantId) continue;
          cells.push({
            speaker: u.participantId, listener, utteranceId: u.id, clauseSeq,
            delivered: this.receipts.get(listener)?.has(`${u.id}#${clauseSeq}`) ?? false,
            voiced: this.voicedReceipts.get(listener)?.has(`${u.id}#${clauseSeq}`) ?? false,
          });
        }
      }
    }
    return cells;
  }

  snapshot(): Record<string, unknown> {
    return {
      generation: this.generation,
      utterances: this.utterances.size,
      stats: { ...this.stats },
      scheduler: { ...this.scheduler.counters },
    };
  }
}

export function estimateSpeechMs(text: string): number {
  return Math.max(600, String(text).length * 65);
}
function criticalTokensChanged(a: string, b: string): boolean {
  const crit = (s: string) => tokenizeSpeakerText(s)
    .filter((t) => /\d/.test(t) || NEGATION_TOKENS.has(t)).join(" ");
  return crit(a) !== crit(b);
}

/* ---------------- envelope transport over PeerJS conns ---------------- */

export interface EnvelopeConn {
  open: boolean;
  bufferedAmount?: number;
  send: (obj: unknown) => void;
}

export class EnvelopeTransport {
  stats = { sent: 0, queued: 0, droppedInterims: 0, received: 0, rejected: 0, duplicates: 0 };
  private conns = new Map<string, { conn: EnvelopeConn; queue: SpeakerEnvelope[] }>();
  private seenKeys = new Set<string>();
  /** R5 drop/rejoin: a dropped conn's queued envelopes are
   *  kept (bounded) and restored when the same peer rejoins —
   *  drop is not End. Anti-entropy sync covers the rest. */
  private orphanQueues = new Map<string, SpeakerEnvelope[]>();
  ended = false;
  markEnded(): void {
    this.ended = true;
    this.orphanQueues.clear();
    for (const rec of this.conns.values()) rec.queue = [];
  }

  constructor(private readonly opts: {
    generation: string; participantId: string;
    onEnvelope?: (env: SpeakerEnvelope, senderId: string, nowMs: number) => ReceiverVerdict;
    onIntent?: (env: SpeakerIntentEnvelope, nowMs: number) => void;
    ledger?: ReceiverLedger | null;
    wrap?: (env: SpeakerEnvelope) => unknown;
    maxQueue?: number;
  }) {}

  reset(generation: string): void {
    (this.opts as { generation: string }).generation = generation;
    this.seenKeys.clear();
    this.orphanQueues.clear();
    this.ended = false;
    for (const rec of this.conns.values()) rec.queue = [];
  }
  addConn(peerId: string, conn: EnvelopeConn): void {
    // R3 TRAN1: re-adding a conn PRESERVES its queue.
    const existing = this.conns.get(peerId);
    const isNewConn = !existing || existing.conn !== conn;
    this.conns.set(peerId, {
      conn,
      queue: existing?.queue ?? this.orphanQueues.get(peerId) ?? [],
    });
    this.orphanQueues.delete(peerId);
    if (conn.open) {
      this.flush(peerId);
      // R3 SRC9: every new/rejoined conn re-requests sync.
      if (isNewConn) this.requestSyncFrom(peerId);
    }
  }
  private requestSyncFrom(peerId: string): void {
    const rec = this.conns.get(peerId);
    if (!rec?.conn.open) return;
    try {
      rec.conn.send(this.wrap({
        v: 1, kind: "sync-request", generation: this.opts.generation,
        from: this.opts.participantId,
        seenClauses: this.opts.ledger ? this.opts.ledger.seenClauses() : {},
        seenRevisions: this.opts.ledger ? this.opts.ledger.seenRevisions() : {},
      }));
    } catch { /* closing */ }
  }
  removeConn(peerId: string): void {
    const rec = this.conns.get(peerId);
    if (rec && rec.queue.length && !this.ended) {
      this.orphanQueues.set(peerId, rec.queue.slice(-200));
    }
    this.conns.delete(peerId);
  }
  connOpened(peerId: string): void { this.flush(peerId); }

  broadcast(env: SpeakerEnvelope): { sent: number; queued: number; error?: string } {
    if (this.ended && (env.kind === "clause" || env.kind === "interim")) {
      this.stats.rejected++;
      return { sent: 0, queued: 0, error: "room-ended" };
    }
    const check = validateSpeakerEnvelope(env, { generation: this.opts.generation });
    if (!check.ok) {
      this.stats.rejected++;
      return { sent: 0, queued: 0, error: check.errors.join(",") };
    }
    this.seenKeys.add(speakerEnvelopeKey(env));
    let sent = 0, queued = 0;
    let queueFullError: string | undefined;
    for (const [peerId, rec] of this.conns) {
      if (rec.conn.open && (rec.conn.bufferedAmount ?? 0) < 262144) {
        rec.conn.send(this.wrap(env)); sent++; this.stats.sent++;
      } else if (env.kind === "interim" && rec.queue.length > 20) {
        this.stats.droppedInterims++;
      } else if (rec.queue.length < (this.opts.maxQueue ?? 200)) {
        rec.queue.push(env); queued++; this.stats.queued++;
      } else {
        // R3 TRAN2: one full queue never starves later peers.
        queueFullError = `queue-full:${peerId}`;
        continue;
      }
    }
    return { sent, queued, ...(queueFullError ? { error: queueFullError } : {}) };
  }

  private wrap(env: SpeakerEnvelope): unknown {
    return this.opts.wrap ? this.opts.wrap(env) : env;
  }
  private flush(peerId: string): void {
    const rec = this.conns.get(peerId);
    if (!rec) return;
    while (rec.queue.length && rec.conn.open) {
      rec.conn.send(this.wrap(rec.queue.shift()!));
      this.stats.sent++;
    }
  }

  receive(raw: unknown, senderId: string, nowMs = 0):
    ReceiverVerdict & { replayed?: number; applied?: number } {
    let env: unknown = raw;
    if (typeof raw === "string") {
      if (raw.length > MAX_WIRE_BYTES) {
        this.stats.rejected++;
        return { action: "reject", reason: "oversize" };
      }
      try { env = JSON.parse(raw); } catch {
        this.stats.rejected++;
        return { action: "reject", reason: "bad-json" };
      }
    } else if (JSON.stringify(raw ?? "").length > MAX_WIRE_BYTES) {
      this.stats.rejected++;
      return { action: "reject", reason: "oversize" };
    }
    const check = validateSpeakerEnvelope(env, {
      generation: this.opts.generation, senderId,
    });
    if (!check.ok) {
      this.stats.rejected++;
      return { action: "reject", reason: check.errors.join(",") };
    }
    const typed = env as SpeakerEnvelope;
    const key = speakerEnvelopeKey(typed);
    if (this.seenKeys.has(key) && typed.kind !== "sync-request") {
      this.stats.duplicates++;
      return { action: "duplicate", reason: "gossip-duplicate" };
    }
    this.seenKeys.add(key);
    this.stats.received++;
    if (typed.kind === "playback-intent") {
      this.opts.onIntent?.(typed, nowMs);
      return { action: "commit", reason: "intent" };
    }
    if (typed.kind === "sync-request") {
      const envelopes = this.opts.ledger
        ? this.opts.ledger.missingFor(typed.seenClauses, typed.seenRevisions) : [];
      const rec = this.conns.get(senderId);
      if (rec?.conn.open) {
        rec.conn.send(this.wrap({
          v: 1, kind: "sync-response", generation: this.opts.generation,
          from: this.opts.participantId, envelopes,
        }));
      }
      return { action: "commit", reason: "sync-request", replayed: envelopes.length };
    }
    if (typed.kind === "sync-response") {
      // R3 TRAN4/5: from must be the connection peer (validate
      // above) and every inner envelope must be authored by
      // that same peer — no forging another speaker's clause.
      let applied = 0;
      for (const inner of typed.envelopes) {
        const author = "participantId" in inner ? inner.participantId : senderId;
        if (author !== senderId) { this.stats.rejected++; continue; }
        const innerKey = speakerEnvelopeKey(inner);
        if (this.seenKeys.has(innerKey) && inner.kind !== "retract") continue;
        this.seenKeys.add(innerKey);
        const verdict = this.opts.onEnvelope?.(inner, author, nowMs);
        if (verdict?.action === "commit" || verdict?.action === "correction") applied++;
      }
      return { action: "commit", reason: "sync-response", applied };
    }
    return this.opts.onEnvelope?.(typed, senderId, nowMs) ??
      { action: "commit", reason: "no-handler" };
  }

  requestSync(): { sent: number; queued: number; error?: string } {
    return this.broadcast({
      v: 1, kind: "sync-request", generation: this.opts.generation,
      from: this.opts.participantId,
      seenClauses: this.opts.ledger ? this.opts.ledger.seenClauses() : {},
      seenRevisions: this.opts.ledger ? this.opts.ledger.seenRevisions() : {},
    });
  }
}

/* ---------------- R5 iOS first-words accelerator ----------------
 * PROV-e: iOS recognition interim was unwired, so first words
 * waited clause-cut + ASR + translate serially (ellipsis only).
 * This pure state machine drives the page wiring: recognition
 * is a PROVISIONAL accelerator only — interim text publishes
 * as a labelled interim row, the PCM clause ASR remains
 * authoritative and replaces it in place. iOS rules (AGENTS):
 * start ONLY from a user gesture (push-to-talk, one tap = one
 * utterance; continuous ignored), prime mic first, 15 s
 * watchdog for the silent hang, not-allowed from a timer is
 * "needs tap", never "mic blocked". Desktop: continuous +
 * auto-restart. Recognition final is NEVER committed here. */
export class InterimAccelerator {
  state: "idle" | "listening" | "watchdog" = "idle";
  private startedAtMs = 0;
  private lastInterim = "";
  /** R6: after a final, interim is stale shake — rejected
   *  until the next start (iOS) / next utterance (desktop
   *  continuous clears it in onFinal). */
  private finalSeen = false;
  counters = { starts: 0, interims: 0, finalsIgnored: 0, errors: 0, watchdogStops: 0,
    interimsRejected: 0 };
  constructor(private readonly opts: { isIOS: boolean; watchdogMs?: number }) {}
  get mode(): "push-to-talk" | "continuous" {
    return this.opts.isIOS ? "push-to-talk" : "continuous";
  }
  /** Returns start decision; page calls recognition.start()
   *  only on ok, inside the gesture handler on iOS. */
  requestStart(input: { fromGesture: boolean; nowMs: number }):
    { ok: boolean; reason: string; userMessage?: string } {
    if (this.state === "listening") return { ok: false, reason: "already-listening" };
    if (this.opts.isIOS && !input.fromGesture) {
      return { ok: false, reason: "needs-tap", userMessage: "Tap your box, then speak — live first words." };
    }
    this.state = "listening";
    this.startedAtMs = input.nowMs;
    this.lastInterim = "";
    this.finalSeen = false;
    this.counters.starts++;
    return { ok: true, reason: this.opts.isIOS ? "ios-gesture-push-to-talk" : "desktop-continuous" };
  }
  /** Interim result: publish only growing/changed text, and
   *  ONLY while listening before any final (R6: interim after
   *  final / after error / after watchdog / never started is
   *  stale provisional shake, rejected — PCM stays authority). */
  onInterim(text: string): { publish: boolean; heard: string; reason?: string } {
    const heard = String(text ?? "").trim().slice(0, 280);
    if (this.state !== "listening" || this.finalSeen) {
      this.counters.interimsRejected++;
      return { publish: false, heard,
        reason: this.finalSeen ? "interim-after-final" : "not-listening" };
    }
    if (!heard || heard === this.lastInterim) return { publish: false, heard };
    this.lastInterim = heard;
    this.counters.interims++;
    return { publish: true, heard };
  }
  /** Final is ignored by design (PCM clause ASR commits). */
  onFinal(): { publish: false; reason: string } {
    this.counters.finalsIgnored++;
    if (this.opts.isIOS) {
      // One tap = one utterance: interim after this final is
      // rejected until the next gesture start.
      this.finalSeen = true;
      this.state = "idle";
    } else {
      // Desktop continuous: final ends THIS utterance; the
      // next interim is a new utterance, dedupe reset.
      this.lastInterim = "";
    }
    return { publish: false, reason: "pcm-authoritative" };
  }
  onError(code: string, startedFromGesture: boolean):
    { kind: string; userMessage: string; fallback: string } {
    this.counters.errors++;
    this.state = "idle";
    return mapRecognitionError(code, { startedFromGesture });
  }
  onEnd(nowMs: number): { restart: boolean; reason: string } {
    void nowMs;
    if (this.opts.isIOS) {
      this.state = "idle";
      return { restart: false, reason: "ios-one-utterance-per-tap" };
    }
    // Desktop continuous: auto-restart (not from a gesture —
    // allowed there; iOS timer restart is refused, see above).
    this.state = "idle";
    return { restart: true, reason: "desktop-continuous-restart" };
  }
  /** 15 s silent-hang watchdog (WebKit bug shape). */
  tick(nowMs: number): { stop: boolean; reason: string } {
    if (this.state === "listening" &&
        nowMs - this.startedAtMs > (this.opts.watchdogMs ?? 15_000)) {
      this.state = "idle";
      this.counters.watchdogStops++;
      return { stop: true, reason: "recognition-watchdog" };
    }
    return { stop: false, reason: "ok" };
  }
  stop(): void { this.state = "idle"; this.finalSeen = true; }
}

/** R6 provisional binding: which onset/clause recognition
 *  interim may attach to, with expiry — the r5 page kept
 *  lastOnset forever (stale attach / shake) and buffered
 *  pre-onset interim with no expiry (stale first words).
 *  Binding lives for ONE utterance: onset binds clauseSeq 0,
 *  each clause cut advances clauseSeq (interim then targets
 *  the NEXT clause row, never the committed one — closes the
 *  hardcoded clauseSeq:0), utterance-final / recognition
 *  final / expiry clears it. Buffered interim (heard before
 *  VAD onset) expires in BUFFERED_INTERIM_TTL_MS. */
export const ONSET_BINDING_TTL_MS = 15_000;
export const BUFFERED_INTERIM_TTL_MS = 2_500;
export class InterimOnsetBinding {
  private bound: { id: string; seq: number; clauseSeq: number;
    expiresAtMs: number } | null = null;
  private buffered: { heard: string; expiresAtMs: number } | null = null;
  bindOnset(id: string, seq: number, nowMs: number): string {
    this.bound = { id, seq, clauseSeq: 0,
      expiresAtMs: nowMs + ONSET_BINDING_TTL_MS };
    const heard = this.buffered && nowMs <= this.buffered.expiresAtMs
      ? this.buffered.heard : "";
    this.buffered = null;
    return heard;
  }
  /** Clause cut: interim now belongs to the next clause row. */
  advanceClause(id: string, clauseSeq: number, nowMs: number): void {
    if (this.bound?.id !== id) return;
    this.bound.clauseSeq = clauseSeq;
    this.bound.expiresAtMs = nowMs + ONSET_BINDING_TTL_MS;
  }
  current(nowMs: number):
    { id: string; seq: number; clauseSeq: number } | null {
    if (!this.bound) return null;
    if (nowMs > this.bound.expiresAtMs) { this.bound = null; return null; }
    const { id, seq, clauseSeq } = this.bound;
    return { id, seq, clauseSeq };
  }
  buffer(heard: string, nowMs: number): void {
    this.buffered = { heard,
      expiresAtMs: nowMs + BUFFERED_INTERIM_TTL_MS };
  }
  clear(id?: string): void {
    if (!id || this.bound?.id === id) this.bound = null;
    this.buffered = null;
  }
}

/** R6: iOS push-to-talk tap must land on the talk surface
 *  (person boxes / transcript / marker pill), never on a
 *  control — taps on mute / End / same-room toggle / any
 *  button, link or input must not start recognition. */
export function isTalkSurfaceTap(target: {
  closest?: (selector: string) => unknown;
} | null | undefined): boolean {
  if (!target || typeof target.closest !== "function") return false;
  if (target.closest(
    'button, a, input, select, textarea, [role="button"], [data-jtce-no-talk]')) {
    return false;
  }
  return Boolean(target.closest(
    '[data-jtce-talk-surface], [data-testid="transcript-panel"], ' +
    '.jt-person-box, .jtce-marker-pill'));
}
