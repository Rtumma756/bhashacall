/**
 * JTCE §4 reconciliation / duplicate prevention / uncertainty
 * accounting (exactly-once is withdrawn — this replaces it).
 * Every addressed delivery joins to exactly one accounted
 * outcome per listener; unknown share is printed beside every
 * completeness figure with sensitivity bounds, and unknowns are
 * never allocated to success or failure to make a gate pass.
 * Astra Q1/Q10: Gate A foreground unknown >5% ⇒ design change;
 * ceilings 5% (A) / 2% (C) / 1% (D); critical unknown = 0.
 */
import type { PlaybackDelivery, PlaybackState } from "./playback";

export type AccountedOutcome =
  | "completed" | "partial" | "superseded" | "cancelled"
  | "expired" | "undelivered" | "failed" | "interrupted" | "unknown";

/** Idempotent delivery id: generation + revision + listener. */
export function deliveryIdFor(
  roomGeneration: number,
  revisionId: string,
  listenerId: string,
): string {
  return `g${roomGeneration}:${revisionId}:${listenerId}`;
}

export class DeliveryLedger {
  private deliveries = new Map<string, PlaybackDelivery>();
  blockedDuplicateAttempts = 0;

  /** Register a delivery; a second registration of the same
   * idempotent id (re-queue / reconnect / replay / duplicate
   * tab) is blocked and counted as guard evidence. */
  register(d: PlaybackDelivery): { delivery: PlaybackDelivery; duplicate: boolean } {
    const existing = this.deliveries.get(d.deliveryId);
    if (existing) {
      this.blockedDuplicateAttempts += 1;
      return { delivery: existing, duplicate: true };
    }
    this.deliveries.set(d.deliveryId, d);
    return { delivery: d, duplicate: false };
  }

  get(id: string): PlaybackDelivery | null {
    return this.deliveries.get(id) ?? null;
  }
  all(): PlaybackDelivery[] { return [...this.deliveries.values()]; }

  /** On Leave/End/call close: anything not terminal becomes an
   * accounted outcome — undelivered-at-leave/end for never-
   * started, unknown for started-but-unevidenced. Nothing
   * vanishes; nothing is played to the departed. */
  closeAll(reason: "leave" | "end" | "close"): PlaybackDelivery[] {
    const closed: PlaybackDelivery[] = [];
    for (const d of this.deliveries.values()) {
      if (d.terminal) continue;
      if (d.state === "queued" || d.state === "scheduled") {
        d.state = "undelivered";
        d.interruptReason = `undelivered-at-${reason}`;
      } else {
        d.closeUnknown(`closed-at-${reason}-without-render-evidence`);
      }
      closed.push(d);
    }
    return closed;
  }
}

export function accountedOutcome(d: PlaybackDelivery): AccountedOutcome {
  const s: PlaybackState = d.state;
  if (s === "queued" || s === "scheduled" || s === "playing" || s === "paused")
    return "unknown"; // unreconciled stays visible as unknown
  return s;
}

export interface ReconciliationReport {
  addressed: number;
  outcomes: Record<AccountedOutcome, number>;
  unknownShare: number; // 0..1, printed beside completeness
  criticalUnknown: number;
  blockedDuplicateAttempts: number;
  /** Completeness sensitivity: all-unknown-failed (low) vs
   * all-unknown-succeeded (high). Gate decisions use both. */
  completenessBounds: { low: number; high: number };
  gateAUnknownExceeded: boolean; // foreground >5% ⇒ design change
}

export function reconcile(
  deliveries: PlaybackDelivery[],
  opts?: { blockedDuplicateAttempts?: number },
): ReconciliationReport {
  const outcomes: Record<AccountedOutcome, number> = {
    completed: 0, partial: 0, superseded: 0, cancelled: 0,
    expired: 0, undelivered: 0, failed: 0, interrupted: 0, unknown: 0,
  };
  let criticalUnknown = 0;
  for (const d of deliveries) {
    const o = accountedOutcome(d);
    outcomes[o] += 1;
    if (d.critical && o === "unknown") criticalUnknown += 1;
  }
  const addressed = deliveries.length;
  const unknownShare = addressed ? outcomes.unknown / addressed : 0;
  const evidenced = outcomes.completed + outcomes.partial;
  return {
    addressed,
    outcomes,
    unknownShare,
    criticalUnknown,
    blockedDuplicateAttempts: opts?.blockedDuplicateAttempts ?? 0,
    completenessBounds: {
      low: addressed ? evidenced / addressed : 0,
      high: addressed ? (evidenced + outcomes.unknown) / addressed : 0,
    },
    gateAUnknownExceeded: unknownShare > 0.05,
  };
}
