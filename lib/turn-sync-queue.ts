/**
 * turn-sync-queue.ts — pending FINAL turn-sync delivery tracking
 * (Dec 13 QA D1).
 *
 * A final turn-sync must reach EVERY peer in the room (1:1: the
 * speaker; conference fan-out: the whole room). The Dec 13 queue
 * tracked only "sent to at least one open connection" — in a
 * group call a final delivered to 1 of 3 peers was never queued
 * for the other two, and their phones kept an orphaned
 * half-turn forever. This module tracks delivery PER PEER:
 * each queued final carries the peer ids it still owes, replay
 * (channel open / hello) sends only to peers still owed, and a
 * peer is struck off only when its own connection accepted the
 * message.
 *
 * Pure module (no DOM) — unit-testable in plain node. The page
 * owns the actual connections; this owns the bookkeeping.
 * Teardown clears the queue outright (see page teardown): a
 * final from a dead call must never replay into the next
 * call/room to a new peer.
 */
import type { TurnSyncMessage } from "./peer";

export interface PendingFinalSync {
  msg: TurnSyncMessage;
  /** Peer ids this final still has to reach. Never empty in a
   * live queue entry — an entry owed to nobody is dropped. */
  pendingTargets: string[];
}

export const PENDING_FINAL_SYNC_CAP = 50;

const sameTurn = (a: TurnSyncMessage, b: TurnSyncMessage): boolean =>
  a.speaker === b.speaker && a.turnId === b.turnId;

/**
 * Queue a final for the peers it did not reach. Latest final
 * per (speaker, turn) wins: a newer final supersedes any older
 * queued copy of the same turn (it carries both sides enriched
 * from the store), so the old entry is replaced, not merged —
 * a peer that received the newer final is owed nothing, and a
 * peer no longer in the room is not chased. When the final
 * reached everybody, nothing queues and any superseded entry
 * is cleared. Capped, oldest dropped first.
 */
export function queuePendingFinalSync(
  queue: PendingFinalSync[],
  msg: TurnSyncMessage,
  undeliveredTargets: string[],
  cap: number = PENDING_FINAL_SYNC_CAP,
): PendingFinalSync[] {
  const rest = queue.filter((entry) => !sameTurn(entry.msg, msg));
  const targets = [...new Set(undeliveredTargets)];
  if (targets.length === 0) return rest;
  return [...rest, { msg, pendingTargets: targets }].slice(-cap);
}

/** Entries still owed to one peer (replay on its channel open /
 * hello), or every entry when no peer is named. */
export function pendingFinalSyncsForPeer(
  queue: PendingFinalSync[],
  peerId?: string,
): PendingFinalSync[] {
  if (!peerId) return [...queue];
  return queue.filter((entry) => entry.pendingTargets.includes(peerId));
}

/**
 * Strike one peer off one queued final after its connection
 * accepted the message. Entries owed to nobody drop out.
 * Identity is (speaker, turnId) — the same key queueing uses.
 */
export function markFinalSyncDelivered(
  queue: PendingFinalSync[],
  msg: TurnSyncMessage,
  peerId: string,
): PendingFinalSync[] {
  const out: PendingFinalSync[] = [];
  for (const entry of queue) {
    if (!sameTurn(entry.msg, msg)) {
      out.push(entry);
      continue;
    }
    const pendingTargets = entry.pendingTargets.filter((id) => id !== peerId);
    if (pendingTargets.length > 0) out.push({ msg: entry.msg, pendingTargets });
  }
  return out;
}

/**
 * A peer rejoined under a new peer id (same device, fresh
 * PeerJS id): finals owed to the old id are owed to the new
 * one — retarget instead of stranding them on a dead id.
 */
export function retargetPendingFinalSyncs(
  queue: PendingFinalSync[],
  oldPeerId: string,
  newPeerId: string,
): PendingFinalSync[] {
  if (oldPeerId === newPeerId) return queue;
  return queue.map((entry) => ({
    msg: entry.msg,
    pendingTargets: [
      ...new Set(
        entry.pendingTargets.map((id) => (id === oldPeerId ? newPeerId : id)),
      ),
    ],
  }));
}
