/**
 * JTCE-002 source-audio anchor. A source turn is anchored to a
 * sample range in its capture stream so source truth can be
 * annotated independently of provider output. NO audio is
 * retained here — only ranges/timing (synthetic/consented
 * annotation material lives outside this module, under its own
 * consent). Where the platform gives no true sample counter,
 * the position is derived from monotonic elapsed × rate and
 * labelled `derived`, never presented as measured.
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
  audioRetained: false;
  state: "capturing" | "anchored" | "unknown";
}

export class SourceAnchorTracker {
  private open = new Map<string, SourceTurnAnchor>();
  private done: SourceTurnAnchor[] = [];
  private counter = 0;

  beginTurn(input: {
    participantId: string;
    clock: ClockAnchor;
    utteranceId?: string;
  }): SourceTurnAnchor {
    const id = input.utteranceId ?? `utt-${++this.counter}`;
    if (this.open.has(id)) throw new Error(`jtce source: turn ${id} already capturing`);
    const measured = input.clock.samplePosition !== null && input.clock.sampleRate !== null;
    const turn: SourceTurnAnchor = {
      utteranceId: id,
      participantId: input.participantId,
      start: input.clock,
      end: null,
      sampleRange: measured
        ? { start: input.clock.samplePosition as number, end: input.clock.samplePosition as number }
        : null,
      sampleRate: input.clock.sampleRate,
      provenance: measured ? "measured" : input.clock.sampleRate ? "derived" : "unknown",
      audioRetained: false,
      state: "capturing",
    };
    this.open.set(id, turn);
    return turn;
  }

  endTurn(utteranceId: string, clock: ClockAnchor): SourceTurnAnchor {
    const turn = this.open.get(utteranceId);
    if (!turn) throw new Error(`jtce source: endTurn for unknown turn ${utteranceId}`);
    this.open.delete(utteranceId);
    turn.end = clock;
    const rate = clock.sampleRate ?? turn.sampleRate;
    turn.sampleRate = rate;
    if (clock.monotonicMs < turn.start.monotonicMs) {
      // Contradictory evidence → unknown, never a fabricated range.
      turn.state = "unknown";
      turn.sampleRange = null;
      turn.provenance = "unknown";
    } else if (
      turn.sampleRange && clock.samplePosition !== null &&
      clock.samplePosition >= turn.sampleRange.start
    ) {
      turn.sampleRange = { start: turn.sampleRange.start, end: clock.samplePosition };
      turn.provenance = "measured";
      turn.state = "anchored";
    } else if (rate) {
      // Derived from monotonic elapsed; start offset unknown, so
      // the range is relative (start 0) and labelled derived.
      const len = msToSamples(clock.monotonicMs - turn.start.monotonicMs, rate);
      turn.sampleRange = { start: 0, end: len };
      turn.provenance = "derived";
      turn.state = "anchored";
    } else {
      turn.state = "unknown";
      turn.sampleRange = null;
      turn.provenance = "unknown";
    }
    this.done.push(turn);
    return turn;
  }

  /** Turns still capturing at Leave/End close as unknown —
   * accounted, never vanished, never rounded to anchored. */
  closeAllUnknown(clock: ClockAnchor): SourceTurnAnchor[] {
    const closed: SourceTurnAnchor[] = [];
    for (const turn of this.open.values()) {
      turn.end = clock;
      turn.state = "unknown";
      turn.sampleRange = null;
      turn.provenance = "unknown";
      this.done.push(turn);
      closed.push(turn);
    }
    this.open.clear();
    return closed;
  }

  turns(): SourceTurnAnchor[] {
    return [...this.done, ...this.open.values()];
  }
}
