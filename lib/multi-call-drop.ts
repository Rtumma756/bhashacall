/**
 * Multi-call drop resilience (user, Dec 17 2026): "If one drops
 * in multi call, it should still keep the session active for the
 * other 2."
 *
 * Pure decision helpers so every departure path in app/page.tsx
 * (explicit bye on data/media, pagehide "leaving" grace expiry,
 * track end, roster prune, silence watchdog) answers the same
 * way:
 *  - 3+ people: a guest leaving just leaves ("remove"); the host
 *    leaving triggers an election among the survivors ("elect")
 *    — the call NEVER ends for the remaining people.
 *  - 2 people (1:1): a DROP ends the call, but an explicit
 *    Leave never ends it for the survivor — they stay in the
 *    room (host waits / guest is elected host) and the leaver
 *    can rejoin with the same link. Only host End-for-everyone
 *    ends it for all.
 */

export type DepartureAction = "end" | "remove" | "elect";

export function departureAction(input: {
  /** People in the call BEFORE the departure, including me. */
  participantCount: number;
  departingIsHost: boolean;
  /** Explicit Leave tap (bye carries leave:true), not a drop. */
  explicitLeave?: boolean;
}): DepartureAction {
  if (input.participantCount >= 3 || input.explicitLeave) {
    return input.departingIsHost ? "elect" : "remove";
  }
  return "end";
}

/**
 * Deterministic host election: every survivor computes the same
 * winner from the same survivor set — the original host if it is
 * somehow still a survivor, otherwise the lowest peer id. No
 * vote, no split-brain.
 */
export function electHost(
  survivors: string[],
  originalHostId: string | null,
): string | null {
  const ids = survivors.filter((id) => typeof id === "string" && id.length > 0);
  if (ids.length === 0) return null;
  if (originalHostId && ids.includes(originalHostId)) return originalHostId;
  return [...ids].sort()[0];
}

/** Plain-words presence notice shown to the people who remain. */
export function presenceNotice(input: {
  name: string | null | undefined;
  kind: "left" | "joined" | "rejoined";
  /** People in the call after the change, including me. */
  remainingCount: number;
}): string {
  const who = (input.name ?? "").trim() || "A participant";
  if (input.kind === "left") {
    return input.remainingCount >= 2
      ? `${who} left — the call continues with ${input.remainingCount} people.`
      : `${who} left.`;
  }
  if (input.kind === "rejoined") {
    return `${who} rejoined — ${input.remainingCount} people in the call.`;
  }
  return `${who} joined — ${input.remainingCount} people in the call.`;
}

/**
 * After a host drop the elected survivor takes over the room's
 * host peer id (the address the join link/code dials), so a
 * dropped participant — or the original host — can rejoin the
 * SAME session with the same link. Only when the dead host held
 * that address and I am the elected winner and it is not already
 * my own id.
 */
export function shouldTakeRoomAlias(input: {
  deadHostId: string;
  myPeerId: string | null;
  winnerId: string | null;
  originalHostId: string | null;
  survivors?: string[];
}): boolean {
  if (!input.myPeerId || input.winnerId !== input.myPeerId) return false;
  if (!input.originalHostId || input.originalHostId === input.myPeerId) return false;
  // Original host back among survivors reclaims its own address.
  if (input.survivors?.includes(input.originalHostId)) return false;
  // First host drop (dead = original) or a later drop of the
  // alias holder in a 4-person call: the room address must move
  // to the new winner either way.
  return input.deadHostId.length > 0 && input.deadHostId !== input.myPeerId;
}

/**
 * Head count for a departure decision. The roster is
 * authoritative when it lists 2+ people — the peer-record map
 * can hold a stale record (replaced tab, un-replaced rejoin id)
 * which must never inflate a 1:1 call into a "group" and keep
 * it alive after the last real peer left.
 */
export function participantCount(rosterSize: number, peerRecordCount: number): number {
  return rosterSize >= 2 ? rosterSize : peerRecordCount + 1;
}

/**
 * A bye/leaving from someone already removed (the duplicate
 * data+media bye every leaver sends, or a late grace expiry
 * after a bye) must be ignored — otherwise the second copy
 * recounts the shrunken room as 1:1 and ends the survivors'
 * session. The current host is never a duplicate.
 */
export function isDuplicateDeparture(input: {
  id: string;
  rosterIds: string[];
  peerIds: string[];
  hostId: string | null;
}): boolean {
  if (input.id === input.hostId) return false;
  return !input.rosterIds.includes(input.id) && !input.peerIds.includes(input.id);
}
