/**
 * JTCE-004 lifecycle state machines (DESIGN §2.1/§2.2).
 * Disconnect ≠ Leave ≠ End:
 *  - Disconnect: presence lost, intent unknown; call continues,
 *    deliveries retained, same identity may resume. It NEVER
 *    upgrades itself to Leave/End by timeout.
 *  - Leave: intentional, terminal for that participant in this
 *    generation; call continues for everyone else; rejoin is a
 *    new epoch. Leave wins over disconnect.
 *  - End: authorised, terminal for the generation (tombstoned);
 *    idempotent and wins every race; nothing rejoins the
 *    tombstoned generation — reopen / stale link / duplicate
 *    tab / late provider callback are rejected and logged.
 * Illegal transitions throw; they are never coerced.
 */
export type SessionState = "created" | "active" | "ended";
export type PresenceState = "joining" | "present" | "disconnected" | "left" | "ended";

export interface Participant {
  id: string;
  presence: PresenceState;
  /** Increments on rejoin-after-leave (new epoch). */
  epoch: number;
}

export interface RejectedCallback {
  reason: string;
  roomGeneration: number;
  providerSessionGeneration: number | null;
  detail: string | null;
}

export class SessionLifecycle {
  state: SessionState = "created";
  readonly generation: number;
  private participants = new Map<string, Participant>();
  rejected: RejectedCallback[] = [];
  /** Rejections dropped at the bound — counted (QA M6). */
  droppedRejected = 0;
  private providerGeneration = 0;
  /** QA M7: true only once a real provider session generation
   * has been wired in via nextProviderGeneration(). Until then
   * the provider-generation guard is vacuous and labelled so. */
  providerGenerationWired = false;

  constructor(generation = 1) {
    if (!Number.isInteger(generation) || generation < 1)
      throw new Error("jtce lifecycle: generation must be a positive integer");
    this.generation = generation;
  }

  activate(): void {
    if (this.state !== "created")
      throw new Error(`jtce lifecycle: illegal activate from ${this.state}`);
    this.state = "active";
  }

  /** Provider session generation guard: a new provider session
   * (reconnect/resume) bumps the generation; callbacks carrying
   * an older one are stale. */
  nextProviderGeneration(): number {
    this.providerGenerationWired = true;
    return ++this.providerGeneration;
  }

  /** Bounded rejection log (QA M6). */
  private logRejected(r: RejectedCallback): void {
    this.rejected.push(r);
    if (this.rejected.length > 200) {
      this.rejected.shift();
      this.droppedRejected += 1;
    }
  }

  /** Log a facade-level rejection (QA H2 guard). */
  noteRejected(reason: string, detail: string | null): void {
    this.logRejected({
      reason,
      roomGeneration: this.generation,
      providerSessionGeneration: this.providerGeneration || null,
      detail,
    });
  }
  get currentProviderGeneration(): number { return this.providerGeneration; }

  join(id: string): Participant {
    if (this.state === "ended") {
      this.logRejected({
        reason: "join-after-end-tombstone",
        roomGeneration: this.generation,
        providerSessionGeneration: null,
        detail: id,
      });
      throw new Error("jtce lifecycle: cannot join an ended (tombstoned) generation");
    }
    const existing = this.participants.get(id);
    if (existing) {
      if (existing.presence === "present" || existing.presence === "joining")
        return existing; // duplicate tab/identity → one presence
      if (existing.presence === "disconnected") {
        existing.presence = "present"; // resume same identity/epoch
        return existing;
      }
      // left → rejoin is a new epoch, explicitly.
      existing.epoch += 1;
      existing.presence = "joining";
      return existing;
    }
    const p: Participant = { id, presence: "joining", epoch: 1 };
    this.participants.set(id, p);
    return p;
  }

  markPresent(id: string): Participant {
    const p = this.mustGet(id, "markPresent");
    if (p.presence !== "joining" && p.presence !== "disconnected")
      throw new Error(`jtce lifecycle: illegal markPresent from ${p.presence}`);
    p.presence = "present";
    return p;
  }

  disconnect(id: string): Participant {
    const p = this.mustGet(id, "disconnect");
    if (p.presence === "left" || p.presence === "ended") return p; // leave/end already won
    p.presence = "disconnected";
    return p;
  }

  /** Timeout tick: deliberately does NOT upgrade disconnect to
   * leave/end, however long the absence. Returns who is still
   * merely disconnected. */
  tick(): string[] {
    return [...this.participants.values()]
      .filter((p) => p.presence === "disconnected")
      .map((p) => p.id);
  }

  leave(id: string): Participant {
    const p = this.mustGet(id, "leave");
    if (p.presence === "ended") return p; // End already won
    p.presence = "left"; // wins over disconnected
    return p;
  }

  /** End for all. Idempotent; wins races against leave/
   * disconnect/reconnect/correction/playback. */
  end(): boolean {
    if (this.state === "ended") return false;
    this.state = "ended";
    for (const p of this.participants.values()) {
      if (p.presence === "present" || p.presence === "disconnected" ||
          p.presence === "joining")
        p.presence = "ended";
      // `left` stays left — history is not rewritten.
    }
    return true;
  }

  get tombstoned(): boolean { return this.state === "ended"; }

  /**
   * Guard every provider/engine callback. Returns true if the
   * callback may proceed; stale-generation / post-End callbacks
   * are rejected AND logged, never delivered, never success.
   */
  acceptCallback(input: {
    roomGeneration: number;
    providerSessionGeneration?: number | null;
    detail?: string | null;
  }): boolean {
    const reject = (reason: string): boolean => {
      this.logRejected({
        reason,
        roomGeneration: input.roomGeneration,
        providerSessionGeneration: input.providerSessionGeneration ?? null,
        detail: input.detail ?? null,
      });
      return false;
    };
    if (this.state === "ended") return reject("callback-after-end-tombstone");
    if (input.roomGeneration !== this.generation)
      return reject("stale-room-generation");
    if (input.providerSessionGeneration !== undefined &&
        input.providerSessionGeneration !== null &&
        input.providerSessionGeneration !== this.providerGeneration)
      return reject("stale-provider-generation");
    return true;
  }

  participant(id: string): Participant | null {
    return this.participants.get(id) ?? null;
  }
  roster(): Participant[] {
    return [...this.participants.values()].map((p) => ({ ...p }));
  }
  private mustGet(id: string, op: string): Participant {
    const p = this.participants.get(id);
    if (!p) throw new Error(`jtce lifecycle: ${op} for unknown participant ${id}`);
    return p;
  }
}
