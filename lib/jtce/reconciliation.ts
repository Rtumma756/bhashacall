/**
 * JTCE §4 reconciliation / duplicate prevention / uncertainty
 * accounting (exactly-once is withdrawn — this replaces it).
 * Every addressed delivery joins to exactly one accounted
 * outcome per listener; unknown share is printed beside every
 * completeness figure with sensitivity bounds, and unknowns are
 * never allocated to success or failure to make a gate pass.
 * Astra Q1/Q10: Gate A foreground unknown >5% ⇒ design change;
 * ceilings 5% (A) / 2% (C) / 1% (D); critical unknown = 0.
 *
 * QA fix round:
 *  - H3: the unknown-share / completeness denominator is
 *    ADDRESSED deliveries only — completed, partial, unknown,
 *    interrupted, failed, and superseded-after-render. A
 *    delivery superseded/cancelled/expired/undelivered before
 *    it was ever due to be heard is registered and accounted,
 *    but does not dilute (or inflate) the denominator.
 *  - H3: foreground and background are separated; Gate A is
 *    judged on the FOREGROUND unknown share.
 *  - H3: evidenced completeness counts only deliveries meeting
 *    the minimum-coverage bar (deliveredEvidenced), so a
 *    one-sample partial is not completeness.
 *  - M7: an empty addressed set reports unknownShare null and
 *    Gate A "not-evaluable" — never a vacuous pass.
 *  - M6: the ledger is bounded; overflow is counted.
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

const MAX_DELIVERIES = 2000;

export class DeliveryLedger {
  private deliveries = new Map<string, PlaybackDelivery>();
  blockedDuplicateAttempts = 0;
  /** Registrations refused at the bound — counted (QA M6). */
  droppedDeliveries = 0;

  /** Register a delivery; a second registration of the same
   * idempotent id (re-queue / reconnect / replay / duplicate
   * tab) is blocked and counted as guard evidence. */
  register(d: PlaybackDelivery): { delivery: PlaybackDelivery; duplicate: boolean } {
    const existing = this.deliveries.get(d.deliveryId);
    if (existing) {
      this.blockedDuplicateAttempts += 1;
      return { delivery: existing, duplicate: true };
    }
    if (this.deliveries.size >= MAX_DELIVERIES) {
      this.droppedDeliveries += 1;
      return { delivery: d, duplicate: true };
    }
    this.deliveries.set(d.deliveryId, d);
    return { delivery: d, duplicate: false };
  }

  /** Count a duplicate start blocked before registration (QA
   * H3: duplicate starts are never merged silently). */
  noteBlockedDuplicate(): void {
    this.blockedDuplicateAttempts += 1;
  }

  get(id: string): PlaybackDelivery | null {
    return this.deliveries.get(id) ?? null;
  }
  all(): PlaybackDelivery[] { return [...this.deliveries.values()]; }
  get size(): number { return this.deliveries.size; }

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

/** QA H3: was this delivery actually addressed (due to be
 * heard)? Pre-playback withdrawals are not in the denominator;
 * superseded-after-render was addressed and stays in. */
export function isAddressed(d: PlaybackDelivery): boolean {
  const o = accountedOutcome(d);
  if (o === "superseded") return d.supersededAfterRender;
  return o === "completed" || o === "partial" || o === "unknown" ||
    o === "interrupted" || o === "failed";
}

export interface ShareSlice {
  addressed: number;
  unknown: number;
  /** null when nothing was addressed (QA M7: not 0, not pass). */
  unknownShare: number | null;
}

export interface ReconciliationReport {
  /** All registered deliveries (accounted, incl. withdrawals). */
  registered: number;
  /** Denominator for unknown share / completeness (QA H3). */
  addressed: number;
  notAddressed: number;
  outcomes: Record<AccountedOutcome, number>;
  /** null when addressed = 0 (QA M7). */
  unknownShare: number | null;
  foreground: ShareSlice;
  background: ShareSlice;
  criticalUnknown: number;
  blockedDuplicateAttempts: number;
  droppedDeliveries: number;
  /** Completeness sensitivity: all-unknown-failed (low) vs
   * all-unknown-succeeded (high). Nulls when addressed = 0.
   * Evidenced = deliveredEvidenced (minimum coverage, H3). */
  completenessBounds: { low: number | null; high: number | null };
  gateAUnknownExceeded: boolean; // foreground >5% ⇒ design change
  /** "not-evaluable" on an empty foreground set — never pass. */
  gateAStatus: "pass" | "exceeded" | "not-evaluable";
}

function slice(deliveries: PlaybackDelivery[]): ShareSlice {
  const addressed = deliveries.filter(isAddressed);
  const unknown = addressed.filter((d) => accountedOutcome(d) === "unknown").length;
  return {
    addressed: addressed.length,
    unknown,
    unknownShare: addressed.length ? unknown / addressed.length : null,
  };
}

export function reconcile(
  deliveries: PlaybackDelivery[],
  opts?: { blockedDuplicateAttempts?: number; droppedDeliveries?: number },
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
  const addressedList = deliveries.filter(isAddressed);
  const addressed = addressedList.length;
  const unknownAddressed = addressedList
    .filter((d) => accountedOutcome(d) === "unknown").length;
  const evidenced = addressedList.filter((d) => d.deliveredEvidenced).length;
  const foreground = slice(deliveries.filter((d) => d.foreground));
  const background = slice(deliveries.filter((d) => !d.foreground));
  const gateAUnknownExceeded =
    foreground.unknownShare !== null && foreground.unknownShare > 0.05;
  return {
    registered: deliveries.length,
    addressed,
    notAddressed: deliveries.length - addressed,
    outcomes,
    unknownShare: addressed ? unknownAddressed / addressed : null,
    foreground,
    background,
    criticalUnknown,
    blockedDuplicateAttempts: opts?.blockedDuplicateAttempts ?? 0,
    droppedDeliveries: opts?.droppedDeliveries ?? 0,
    completenessBounds: {
      low: addressed ? evidenced / addressed : null,
      high: addressed ? (evidenced + unknownAddressed) / addressed : null,
    },
    gateAUnknownExceeded,
    gateAStatus: foreground.unknownShare === null
      ? "not-evaluable"
      : gateAUnknownExceeded ? "exceeded" : "pass",
  };
}
