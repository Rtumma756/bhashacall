/**
 * JTCE vNext — VAD clause segmenter (Dec 30, 2026).
 *
 * Pure state machine over frame classes/energies: no DOM, no
 * provider. Unit-tested in node.
 *
 * Own mic only, so overlap is not contention: two speakers are
 * two independent segmenters on two phones (AUDIT-DESIGN §2.3).
 * Identity is minted at onset (the caller mints on the
 * `onset` event, before any ASR sees audio). Clauses cut at a
 * ≥350 ms pause, a 4 s cap, or strong interim punctuation, so
 * translation/voice pipeline per clause instead of waiting for
 * sentence-final. A long mid-sentence pause becomes clauses of
 * ONE utterance, never a split turn. Silence mints nothing:
 * ambient/transient/noise frames never open a segment.
 */

import type { FrameClass } from "./gates";

export const ONSET_PREFIX_MS = 300;
export const CLAUSE_PAUSE_MS = 350;
export const CLAUSE_MAX_MS = 4_000;
export const UTTERANCE_CLOSE_MS = 900;
export const BACKCHANNEL_MAX_VOICED_MS = 350;

export interface SegmenterFrame {
  atMs: number;
  frameClass: FrameClass;
  /** Frame duration; default 20 ms (stt-capture framing). */
  durationMs?: number;
}

export type SegmenterEvent =
  | { type: "onset"; atMs: number; prefixFromMs: number }
  | {
      type: "clause-cut";
      clauseSeq: number;
      startMs: number;
      endMs: number;
      reason: "pause" | "max-duration" | "punctuation";
    }
  | {
      type: "utterance-close";
      clauseCount: number;
      voicedMs: number;
      /** Short acknowledgement ("mm", "okay") — classified,
       *  never dropped silently. */
      backchannel: boolean;
      endMs: number;
    };

export class ClauseSegmenter {
  private inUtterance = false;
  private clauseSeq = 0;
  private clauseStartMs = 0;
  private lastVoicedEndMs = 0;
  private silenceSinceMs: number | null = null;
  private voicedMs = 0;
  private clauseHasVoice = false;

  get active(): boolean {
    return this.inUtterance;
  }

  /** Feed one frame; returns events minted by this frame. */
  feed(frame: SegmenterFrame): SegmenterEvent[] {
    const events: SegmenterEvent[] = [];
    const dur = frame.durationMs ?? 20;
    const frameEnd = frame.atMs + dur;
    // Frame gap (tab suspended / analyser stalled): a voiced
    // frame seconds after the last one is a NEW utterance, not
    // a continuation — close the old one first (fix round 1).
    if (
      this.inUtterance &&
      this.lastVoicedEndMs > 0 &&
      frame.atMs - this.lastVoicedEndMs >= UTTERANCE_CLOSE_MS &&
      this.silenceSinceMs === null
    ) {
      if (this.clauseHasVoice) events.push(this.cutClause(this.lastVoicedEndMs, "pause"));
      events.push({
        type: "utterance-close",
        clauseCount: this.clauseSeq,
        voicedMs: this.voicedMs,
        backchannel: this.voicedMs < BACKCHANNEL_MAX_VOICED_MS,
        endMs: this.lastVoicedEndMs,
      });
      this.inUtterance = false;
      this.clauseHasVoice = false;
    }
    if (frame.frameClass === "voiced") {
      if (!this.inUtterance) {
        this.inUtterance = true;
        this.clauseSeq = 0;
        this.clauseStartMs = frame.atMs;
        this.voicedMs = 0;
        this.clauseHasVoice = false;
        events.push({
          type: "onset",
          atMs: frame.atMs,
          prefixFromMs: frame.atMs - ONSET_PREFIX_MS,
        });
      }
      if (!this.clauseHasVoice && this.clauseSeq > 0) {
        // First voiced frame of a fresh clause after a pause
        // cut: the clause starts here, not at the last cut.
        this.clauseStartMs = frame.atMs;
      }
      this.silenceSinceMs = null;
      this.lastVoicedEndMs = frameEnd;
      this.voicedMs += dur;
      this.clauseHasVoice = true;
      if (frameEnd - this.clauseStartMs >= CLAUSE_MAX_MS) {
        events.push(this.cutClause(frameEnd, "max-duration"));
      }
      return events;
    }
    // Non-voiced frame: ambient / transient / noise.
    if (!this.inUtterance) return events;
    if (this.silenceSinceMs === null) this.silenceSinceMs = frame.atMs;
    const silenceMs = frameEnd - this.silenceSinceMs;
    if (
      this.clauseHasVoice &&
      silenceMs >= CLAUSE_PAUSE_MS &&
      silenceMs < UTTERANCE_CLOSE_MS
    ) {
      // Clause boundary; utterance stays open for continuation.
      events.push(this.cutClause(this.lastVoicedEndMs, "pause"));
    }
    if (silenceMs >= UTTERANCE_CLOSE_MS) {
      if (this.clauseHasVoice) {
        events.push(this.cutClause(this.lastVoicedEndMs, "pause"));
      }
      events.push({
        type: "utterance-close",
        clauseCount: this.clauseSeq,
        voicedMs: this.voicedMs,
        backchannel: this.voicedMs < BACKCHANNEL_MAX_VOICED_MS,
        endMs: this.lastVoicedEndMs,
      });
      this.inUtterance = false;
      this.silenceSinceMs = null;
      this.clauseHasVoice = false;
    }
    return events;
  }

  /** Interim text ended a clause (strong punctuation) and the
   *  clause is long enough to pipeline. Caller feeds interim
   *  transcripts; returns a cut event or null. */
  punctuationCut(interimText: string, atMs: number): SegmenterEvent | null {
    if (!this.inUtterance || !this.clauseHasVoice) return null;
    if (atMs - this.clauseStartMs < 800) return null;
    if (!/[.!?।॥]\s*$/.test(interimText.trim())) return null;
    return this.cutClause(atMs, "punctuation");
  }

  private cutClause(endMs: number, reason: "pause" | "max-duration" | "punctuation"): SegmenterEvent {
    const event: SegmenterEvent = {
      type: "clause-cut",
      clauseSeq: this.clauseSeq,
      startMs: this.clauseStartMs,
      endMs,
      reason,
    };
    this.clauseSeq += 1;
    this.clauseStartMs = endMs;
    this.clauseHasVoice = false;
    return event;
  }
}

/**
 * Assemble clause texts into the utterance text for the
 * assembled coverage check (numbers/negation orphaned by a
 * clause split are re-checked whole — AUDIT-DESIGN §2.3).
 * Out-of-order clause arrival assembles by clauseSeq.
 */
export function assembleClausesChecked(
  clauses: Array<{ clauseSeq: number; text: string }>,
): { text: string; complete: boolean; missing: number[]; duplicatesDropped: number } {
  const bySeq = new Map<number, string>();
  let duplicatesDropped = 0;
  for (const c of clauses) {
    if (bySeq.has(c.clauseSeq)) {
      duplicatesDropped += 1; // same clause twice never doubles
      continue;
    }
    bySeq.set(c.clauseSeq, c.text.trim());
  }
  const seqs = [...bySeq.keys()].sort((a, b) => a - b);
  const missing: number[] = [];
  const parts: string[] = [];
  if (seqs.length > 0) {
    for (let seq = seqs[0]; seq <= seqs[seqs.length - 1]; seq++) {
      const text = bySeq.get(seq);
      if (text === undefined) {
        missing.push(seq);
        // A missing clause (it may carry the negation) is
        // marked, never silently joined across.
        parts.push("[…]");
      } else if (text) {
        parts.push(text);
      }
    }
  }
  return {
    text: parts.join(" ").replace(/\s+/g, " ").trim(),
    complete: missing.length === 0,
    missing,
    duplicatesDropped,
  };
}

export function assembleClauses(
  clauses: Array<{ clauseSeq: number; text: string }>,
): string {
  return assembleClausesChecked(clauses).text;
}
