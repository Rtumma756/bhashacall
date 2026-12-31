/**
 * JTCE session coordinator (round 2, ChatGPT/Astra consult
 * adopted, reconciled with speaker-owned capture):
 *
 * JTCE owns the conversation; Gemini (Live / Live Translate
 * A/B) is a replaceable engine. The coordinator is the
 * single-writer authority for canonical utterance state:
 * attempt fencing (a stale engine attempt can never overwrite
 * a newer one), per-recipient delivery queues, playback
 * registry, semantic commit (provisional early speech, only
 * committed meaning is translated/voiced/context), and the
 * floor lease (remote = serialized TTS; same-room = strict
 * single voice + dedup). Speaker phones still capture their
 * own mic — coordinator authority, speaker capture; P2P
 * authority, provider-audio-direct, AEC-alone and
 * transcript-only dedup are rejected.
 *
 * Pure: no DOM/provider. Ledger survives reconnect because
 * state is generation-scoped, not connection-scoped.
 */

export type RoomMode = "remote" | "same-room";

export interface CoordinatorQueueItem {
  utteranceId: string;
  clauseSeq: number;
  revision: number;
  recipientId: string;
  enqueuedAtMs: number;
}

export class SessionCoordinator {
  generation: string;
  private attempts = new Map<string, number>();
  private queues = new Map<string, CoordinatorQueueItem[]>();
  private queuedKeys = new Set<string>();
  private playback = new Map<string, { holder: string; endsAtMs: number }>();
  private floor: { holder: string; untilMs: number } | null = null;
  /** R13 D7: waiter reservations — each waiter reserves the
   *  slot after the current holder AND earlier waiters, so
   *  two waiters never compute the same start and fire
   *  together (overlap). */
  private floorWaiters: Array<{
    holder: string; startMs: number; untilMs: number;
  }> = [];
  counters = {
    fencedStale: 0, enqueued: 0, deduped: 0, queueDropped: 0,
    floorGranted: 0, floorWaited: 0, provisional: 0, committed: 0,
  };

  constructor(generation: string) {
    this.generation = generation;
  }

  reset(generation: string): void {
    this.generation = generation;
    this.attempts.clear();
    this.queues.clear();
    this.queuedKeys.clear();
    this.playback.clear();
    this.floor = null;
    this.floorWaiters = [];
  }

  /** Attempt fencing: only the newest attempt for an
   *  utterance+recipient+CLAUSE may commit/deliver (R3
   *  FENCE1: clause0 rev2 must not fence clause1 rev1). */
  fence(utteranceId: string, recipientId: string, attempt: number, clauseSeq = 0): boolean {
    const key = `${utteranceId}|${recipientId}|${clauseSeq}`;
    const current = this.attempts.get(key) ?? 0;
    if (attempt < current) {
      this.counters.fencedStale += 1;
      return false;
    }
    this.attempts.set(key, attempt);
    return true;
  }

  /** Semantic commit gate: provisional speech may display
   *  labelled; only committed meaning translates/voices/
   *  enters context. Generation is not delivery. */
  semanticCommit(input: {
    heardFinal: boolean;
    translatedFinal?: boolean;
    sameLanguage?: boolean;
    provisional?: boolean;
  }): "committed" | "provisional" | "held" {
    if (input.provisional || !input.heardFinal) {
      this.counters.provisional += 1;
      return "provisional";
    }
    if (!input.translatedFinal && !input.sameLanguage) return "held";
    this.counters.committed += 1;
    return "committed";
  }

  enqueue(item: CoordinatorQueueItem): boolean {
    const key = `${item.recipientId}|${item.utteranceId}#${item.clauseSeq}r${item.revision}`;
    if (this.queuedKeys.has(key)) {
      this.counters.deduped += 1;
      return false;
    }
    const q = this.queues.get(item.recipientId) ?? [];
    // R3 QUEUE1: bounded per-recipient queue (64); overflow
    // is explicit (counter + false), never unbounded growth.
    if (q.length >= 64) { this.counters.queueDropped += 1; return false; }
    this.queuedKeys.add(key);
    q.push(item);
    this.queues.set(item.recipientId, q);
    this.counters.enqueued += 1;
    return true;
  }

  dequeue(recipientId: string): CoordinatorQueueItem | null {
    const q = this.queues.get(recipientId);
    if (!q || q.length === 0) return null;
    const item = q.shift()!;
    this.queuedKeys.delete(
      `${item.recipientId}|${item.utteranceId}#${item.clauseSeq}r${item.revision}`);
    return item;
  }

  queueDepth(recipientId: string): number {
    return this.queues.get(recipientId)?.length ?? 0;
  }

  /** Floor lease. Remote: serialized TTS lease. Same-room:
   *  strict — a second voice waits the full lease + tail so
   *  two phones never sound together in one room. Capture is
   *  never gated by the floor (overlap speech is kept). */
  acquireFloor(input: {
    holder: string;
    nowMs: number;
    durationMs: number;
    roomMode: RoomMode;
  }): { granted: boolean; waitMs: number } {
    const tail = input.roomMode === "same-room" ? 400 : 120;
    // Prune reservations fully in the past.
    this.floorWaiters = this.floorWaiters.filter(
      (w) => w.untilMs > input.nowMs);
    const mine = this.floorWaiters.find(
      (w) => w.holder === input.holder);
    const floorFree = !this.floor ||
      this.floor.holder === input.holder ||
      input.nowMs >= this.floor.untilMs;
    const earlierWaiter = this.floorWaiters.some(
      (w) => w.holder !== input.holder);
    if (floorFree && !earlierWaiter &&
        (!mine || mine.startMs <= input.nowMs ||
         !this.floor || input.nowMs >= (this.floor?.untilMs ?? 0))) {
      this.floorWaiters = this.floorWaiters.filter(
        (w) => w.holder !== input.holder);
      this.floor = {
        holder: input.holder,
        untilMs: input.nowMs + input.durationMs + tail,
      };
      this.counters.floorGranted += 1;
      return { granted: true, waitMs: 0 };
    }
    if (mine) {
      this.counters.floorWaited += 1;
      return { granted: false,
        waitMs: Math.max(0, mine.startMs - input.nowMs) };
    }
    const startMs = Math.max(
      this.floor?.untilMs ?? input.nowMs,
      ...this.floorWaiters.map((w) => w.untilMs),
      input.nowMs);
    this.floorWaiters.push({
      holder: input.holder, startMs,
      untilMs: startMs + input.durationMs + tail,
    });
    this.counters.floorWaited += 1;
    return { granted: false, waitMs: startMs - input.nowMs };
  }

  releaseFloor(holder: string): void {
    if (this.floor?.holder === holder) this.floor = null;
    this.floorWaiters = this.floorWaiters.filter(
      (w) => w.holder !== holder);
  }

  registerPlayback(utteranceId: string, holder: string, endsAtMs: number): void {
    this.playback.set(utteranceId, { holder, endsAtMs });
  }
  /** R3 PLAY1: playback registry releases on end/failure. */
  releasePlayback(utteranceId: string): boolean {
    return this.playback.delete(utteranceId);
  }
  playbackActive(nowMs: number): boolean {
    let active = false;
    for (const [id, p] of [...this.playback]) {
      if (nowMs < p.endsAtMs) active = true;
      else this.playback.delete(id); // prune expired
    }
    return active;
  }

  snapshot(): Record<string, unknown> {
    return {
      generation: this.generation,
      attempts: this.attempts.size,
      queues: Object.fromEntries(
        [...this.queues].map(([k, v]) => [k, v.length])),
      floorHolder: this.floor?.holder ?? null,
      counters: { ...this.counters },
    };
  }
}
