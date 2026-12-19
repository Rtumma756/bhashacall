/**
 * JTCE-002 source-audio anchor. A source turn is anchored to a
 * sample range in its capture stream so source truth can be
 * annotated independently of provider output. NO audio is
 * retained here — only ranges/timing (synthetic/consented
 * annotation material lives outside this module, under its own
 * consent). Where the platform gives no true sample counter,
 * the position is derived from monotonic elapsed × rate and
 * labelled `derived`, never presented as measured.
 *
 * QA fix round:
 *  - H1: a turn boundary detected by the page's RMS threshold +
 *    3 s peak-hold is DERIVED provenance with the peak-hold
 *    stated on the turn, even when an AudioContext position is
 *    available — the boundary is not a measured sample edge.
 *  - H1/M4: contradictory evidence closes `unknown`, never a
 *    fabricated range: monotonic regression, sample position
 *    regression, sample-rate change mid-turn, domain change
 *    between measured positions, and a frozen AudioContext
 *    (zero/near-zero sample advance over real elapsed time).
 *  - M4: a duplicate utteranceId (open or already anchored)
 *    is rejected, never merged or overwritten.
 *  - M6: retained turns are bounded and handed out as copies.
 */
import { msToSamples, type ClockAnchor } from "./clock";

export type SampleProvenance = "measured" | "derived" | "unknown";

export interface SourceTurnAnchor {
  utteranceId: string;
  participantId: string;
  start: ClockAnchor;
  end: ClockAnchor | null;
  sampleRange: { start: number; end: number } | null;
  sampleRate: number | null;
  provenance: SampleProvenance;
  /** How the turn boundary was detected, stated honestly. */
  boundaryMethod: string;
  /** Peak-hold applied to the boundary signal, ms (0 = none). */
  peakHoldMs: number;
  audioRetained: false;
  state: "capturing" | "anchored" | "unknown";
  /** Why a turn closed unknown (contradiction), when it did. */
  unknownReason: string | null;
}

const MAX_RETAINED_TURNS = 500;

function cloneTurn(t: SourceTurnAnchor): SourceTurnAnchor {
  return {
    ...t,
    start: { ...t.start },
    end: t.end ? { ...t.end } : null,
    sampleRange: t.sampleRange ? { ...t.sampleRange } : null,
  };
}

export class SourceAnchorTracker {
  private open = new Map<string, SourceTurnAnchor>();
  private done: SourceTurnAnchor[] = [];
  private seenIds = new Set<string>();
  private counter = 0;
  droppedTurns = 0;

  beginTurn(input: {
    participantId: string;
    clock: ClockAnchor;
    utteranceId?: string;
    /** Boundary detection, e.g. "rms-threshold+peak-hold".
     * Anything other than a true sample edge forces derived. */
    boundaryMethod?: string;
    peakHoldMs?: number;
  }): SourceTurnAnchor {
    if (!input.participantId)
      throw new Error("jtce source: participantId required");
    if (!Number.isFinite(input.clock?.monotonicMs))
      throw new Error("jtce source: clock.monotonicMs must be finite");
    let id = input.utteranceId;
    if (id !== undefined) {
      // QA M4: duplicate utteranceId rejected outright.
      if (this.seenIds.has(id))
        throw new Error(`jtce source: duplicate utteranceId ${id} rejected`);
    } else {
      do { id = `utt-${++this.counter}`; } while (this.seenIds.has(id));
    }
    this.seenIds.add(id);
    if (this.seenIds.size > 10000) {
      // Bounded memory (QA M6); oldest ids age out first.
      const oldest = this.seenIds.values().next().value;
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }
    const measuredPos =
      input.clock.samplePosition !== null && input.clock.sampleRate !== null;
    const boundaryMethod = input.boundaryMethod ?? "sample-counter";
    const peakHoldMs = input.peakHoldMs ?? 0;
    if (!Number.isFinite(peakHoldMs) || peakHoldMs < 0)
      throw new Error("jtce source: peakHoldMs must be finite >= 0");
    // QA H1: peak-hold / threshold boundaries are derived,
    // however good the accompanying sample position looks.
    const boundaryDerived = peakHoldMs > 0 || boundaryMethod !== "sample-counter";
    const turn: SourceTurnAnchor = {
      utteranceId: id,
      participantId: input.participantId,
      start: { ...input.clock },
      end: null,
      sampleRange: measuredPos
        ? { start: input.clock.samplePosition as number, end: input.clock.samplePosition as number }
        : null,
      sampleRate: input.clock.sampleRate,
      provenance: measuredPos && !boundaryDerived
        ? "measured"
        : input.clock.sampleRate ? "derived" : "unknown",
      boundaryMethod,
      peakHoldMs,
      audioRetained: false,
      state: "capturing",
      unknownReason: null,
    };
    this.open.set(id, turn);
    return cloneTurn(turn);
  }

  endTurn(utteranceId: string, clock: ClockAnchor): SourceTurnAnchor {
    const turn = this.open.get(utteranceId);
    if (!turn) throw new Error(`jtce source: endTurn for unknown turn ${utteranceId}`);
    this.open.delete(utteranceId);
    turn.end = { ...clock };
    const startPos = turn.start.samplePosition;
    const endPos = clock.samplePosition;
    const elapsedMs = clock.monotonicMs - turn.start.monotonicMs;
    const contradiction = (reason: string): SourceTurnAnchor => {
      turn.state = "unknown";
      turn.sampleRange = null;
      turn.provenance = "unknown";
      turn.unknownReason = reason;
      this.retain(turn);
      return cloneTurn(turn);
    };
    if (!Number.isFinite(clock.monotonicMs) || !Number.isFinite(elapsedMs))
      return contradiction("non-finite-clock");
    if (elapsedMs < 0) return contradiction("monotonic-regression");
    // QA M4: sample-rate change mid-turn ⇒ unknown.
    if (turn.start.sampleRate !== null && clock.sampleRate !== null &&
        turn.start.sampleRate !== clock.sampleRate)
      return contradiction("sample-rate-change");
    const rate = clock.sampleRate ?? turn.sampleRate;
    turn.sampleRate = rate;
    if (startPos !== null && endPos !== null) {
      if (turn.start.domain !== clock.domain)
        return contradiction("clock-domain-change");
      if (!Number.isInteger(startPos) || !Number.isInteger(endPos))
        return contradiction("non-integer-sample-position");
      // QA M4: position regression ⇒ unknown (no derived rescue).
      if (endPos < startPos) return contradiction("sample-position-regression");
      if (rate) {
        const advance = endPos - startPos;
        const expected = (elapsedMs / 1000) * rate;
        // QA H1: frozen AudioContext / zero-length range — the
        // sample counter did not advance at all, or advanced far
        // less than real elapsed time. Unknown, never anchored.
        if (advance === 0)
          return contradiction("frozen-audio-context-zero-length");
        if (expected >= rate / 2 && advance < expected / 2)
          return contradiction("frozen-audio-context-zero-length");
        if (expected > 0 && advance > expected * 2 + rate)
          return contradiction("sample-advance-exceeds-elapsed");
      }
      turn.sampleRange = { start: startPos, end: endPos };
      turn.state = "anchored";
      // Provenance was decided at begin (peak-hold ⇒ derived).
      if (turn.provenance === "unknown") turn.provenance = "derived";
    } else if (rate) {
      // Derived from monotonic elapsed; start offset unknown, so
      // the range is relative (start 0) and labelled derived.
      const len = msToSamples(elapsedMs, rate);
      if (len === 0) return contradiction("zero-length-derived-range");
      turn.sampleRange = { start: 0, end: len };
      turn.provenance = "derived";
      turn.state = "anchored";
    } else {
      return contradiction("no-sample-rate");
    }
    this.retain(turn);
    return cloneTurn(turn);
  }

  /** Turns still capturing at Leave/End close as unknown —
   * accounted, never vanished, never rounded to anchored. */
  closeAllUnknown(clock: ClockAnchor, reason = "closed-while-capturing"): SourceTurnAnchor[] {
    const closed: SourceTurnAnchor[] = [];
    for (const turn of this.open.values()) {
      turn.end = { ...clock };
      turn.state = "unknown";
      turn.sampleRange = null;
      turn.provenance = "unknown";
      turn.unknownReason = reason;
      this.retain(turn);
      closed.push(cloneTurn(turn));
    }
    this.open.clear();
    return closed;
  }

  private retain(turn: SourceTurnAnchor): void {
    this.done.push(turn);
    if (this.done.length > MAX_RETAINED_TURNS) {
      this.done.shift();
      this.droppedTurns += 1;
    }
  }

  /** Deep copies (QA M6), bounded retention. */
  turns(): SourceTurnAnchor[] {
    return [...this.done, ...this.open.values()].map(cloneTurn);
  }
}
