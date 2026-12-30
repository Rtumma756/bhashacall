/**
 * JTCE vNext — room generation, presence lifecycle, box
 * assignment (Dec 30, 2026).
 *
 * Pure: no DOM, no env. Unit-tested in node.
 *
 * Drop ≠ Leave ≠ End (AUDIT-DESIGN §2.7): drop (tab death,
 * network, background) keeps the ledger and rejoins the same
 * generation with anti-entropy sync; leave keeps the call
 * going without you; End (host, for everyone) tombstones the
 * generation — reopening the link shows "previous call ended",
 * never auto-rejoins, transcript never resurrects. A stale
 * generation link is rejected plainly instead of landing the
 * joiner alone in a lookalike room.
 *
 * Boxes: one big assigned box per participant, geometry a
 * function of participant COUNT only, departed speaker keeps
 * their box — never folded into another's.
 */

import type { PresenceState } from "./envelope";

/** Short generation nonce minted by the host at room creation,
 *  carried in roster + every envelope + invite link (`&gen=`). */
export function mintRoomGeneration(rand: () => number = Math.random): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += alphabet[Math.floor(rand() * alphabet.length) % alphabet.length];
  }
  return out;
}

/** Short hash shown beside the room code for verbal comparison. */
export function generationShortHash(generation: string): string {
  let hash = 0;
  for (let i = 0; i < generation.length; i++) {
    hash = (hash * 31 + generation.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36).slice(0, 4).toUpperCase().padStart(4, "0");
}

export type JoinVerdict =
  | { action: "join"; reason: string }
  | { action: "rejoin"; reason: string }
  | { action: "reject-stale-generation"; message: string }
  | { action: "reject-ended"; message: string };

export interface RoomParticipant {
  participantId: string;
  joinedAtMs: number;
  presence: PresenceState;
  isHost: boolean;
}

export class RoomLifecycle {
  readonly roomGeneration: string;
  private participants = new Map<string, RoomParticipant>();
  private ended = false;

  constructor(roomGeneration: string) {
    this.roomGeneration = roomGeneration;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  /**
   * Admit a joiner. Generation mismatch = link from an earlier
   * call (named plainly, with code+gen for comparison). Ended
   * room = tombstone. Known participant returning = rejoin
   * (drop recovery), distinct from a fresh join.
   */
  admit(input: {
    participantId: string;
    generation: string;
    roomCode: string;
    atMs: number;
    isHost?: boolean;
  }): JoinVerdict {
    if (this.ended) {
      return {
        action: "reject-ended",
        message: `That call (room ${input.roomCode.toUpperCase()}) has ended. Ask for a fresh link to start a new call.`,
      };
    }
    if (input.generation !== this.roomGeneration) {
      return {
        action: "reject-stale-generation",
        message:
          `That link is from an earlier call (room ${input.roomCode.toUpperCase()}, ` +
          `check ${generationShortHash(input.generation)} ≠ ${generationShortHash(this.roomGeneration)}). ` +
          `Ask for a fresh link.`,
      };
    }
    const existing = this.participants.get(input.participantId);
    if (existing && existing.presence !== "left") {
      existing.presence = "joined";
      return { action: "rejoin", reason: "same-generation-return" };
    }
    this.participants.set(input.participantId, {
      participantId: input.participantId,
      joinedAtMs: input.atMs,
      presence: "joined",
      isHost: input.isHost === true,
    });
    return { action: "join", reason: existing ? "returned-after-leave" : "fresh" };
  }

  /** Unintentional drop: presence away, ledger + box retained,
   *  call continues, rejoin resumes the same generation. */
  drop(participantId: string): void {
    if (this.ended) return; // ended is terminal, never overwritten
    const p = this.participants.get(participantId);
    if (p && p.presence === "joined") p.presence = "away";
  }

  /** Deliberate leave: box retained, call continues. */
  leave(participantId: string): void {
    if (this.ended) return; // leave-after-End keeps "ended"
    const p = this.participants.get(participantId);
    if (p && p.presence !== "ended") p.presence = "left";
  }

  /** Host ends for everyone: tombstone the generation. */
  endForAll(hostId: string): boolean {
    if (this.ended) return false;
    const host = this.participants.get(hostId);
    // A host who created the room but was never admit()ed (the
    // page knows its own role) may still end it; a known
    // non-host may not.
    if (host && !host.isHost) return false;
    if (!host && [...this.participants.values()].some((p) => p.isHost)) return false;
    this.ended = true;
    for (const p of this.participants.values()) p.presence = "ended";
    return true;
  }

  /**
   * Survivor promotion: host dropped (not Ended) → the
   * longest-present joined participant re-registers the room
   * code and becomes registrar. Generation unchanged, so
   * nobody changes rooms.
   */
  survivorRegistrar(): string | null {
    const host = [...this.participants.values()].find((p) => p.isHost);
    if (host && host.presence === "joined") return host.participantId;
    if (this.ended) return null;
    const candidates = [...this.participants.values()]
      .filter((p) => p.presence === "joined")
      .sort((a, b) => a.joinedAtMs - b.joinedAtMs);
    return candidates[0]?.participantId ?? null;
  }

  roster(): RoomParticipant[] {
    return [...this.participants.values()].sort((a, b) => a.joinedAtMs - b.joinedAtMs);
  }

  presenceOf(participantId: string): PresenceState | undefined {
    return this.participants.get(participantId)?.presence;
  }
}

/* ------------------------------------------------------------------ */
/* Box assignment                                                     */
/* ------------------------------------------------------------------ */

export interface BoxAssignment {
  participantId: string;
  /** Stable slot index; never changes across roster churn. */
  slot: number;
  presence: PresenceState;
  /** Departed speakers keep their box, labelled, never folded. */
  departed: boolean;
}

/**
 * Assign one fixed box per participant. Slots are allocated in
 * join order and NEVER reassigned: a departed speaker's box
 * stays theirs, a late joiner appends. Geometry depends only
 * on how many boxes exist, so turns arriving cannot resize or
 * move a box.
 */
export class BoxAssigner {
  private slots = new Map<string, number>();
  private presence = new Map<string, PresenceState>();

  assign(participantId: string, presence: PresenceState = "joined"): BoxAssignment {
    if (!this.slots.has(participantId)) {
      this.slots.set(participantId, this.slots.size);
    }
    this.presence.set(participantId, presence);
    return this.boxFor(participantId)!;
  }

  setPresence(participantId: string, presence: PresenceState): void {
    if (!this.slots.has(participantId)) this.assign(participantId, presence);
    else this.presence.set(participantId, presence);
  }

  boxFor(participantId: string): BoxAssignment | undefined {
    const slot = this.slots.get(participantId);
    if (slot === undefined) return undefined;
    const presence = this.presence.get(participantId) ?? "joined";
    return {
      participantId,
      slot,
      presence,
      departed: presence === "left" || presence === "ended",
    };
  }

  /** All boxes in slot order (render order). */
  boxes(): BoxAssignment[] {
    return [...this.slots.keys()]
      .map((id) => this.boxFor(id)!)
      .sort((a, b) => a.slot - b.slot);
  }

  get count(): number {
    return this.slots.size;
  }
}

/** Grid geometry by box count only: 1 = full, 2 = split,
 *  3–4 = 2×2. Matches the person-box CSS contract. */
export function boxGrid(count: number): { columns: number; rows: number } {
  if (count <= 1) return { columns: 1, rows: 1 };
  if (count === 2) return { columns: 2, rows: 1 };
  if (count <= 4) return { columns: 2, rows: 2 };
  const columns = Math.ceil(Math.sqrt(count));
  return { columns, rows: Math.ceil(count / columns) };
}
