/**
 * JTCE-R4 — clock synchronisation + latency uncertainty
 * (observer only, flag-off default; no audio/translation/
 * playback/recovery behaviour change, no provider calls).
 *
 * Honest model: there is NO perfect sync. A four-timestamp
 * NTP-style exchange over the PeerJS DataConnection yields a
 * FEASIBLE INTERVAL for the peer clock offset, never a point
 * truth: with forward/reverse delays f and r, delta = f + r
 * and the true offset lies within theta ± delta/2. Asymmetry
 * is never averaged away — a 5 ms / 95 ms path reports
 * U ≈ 50 ms, not a confident midpoint. Intervals from
 * successive exchanges are intersected after widening each by
 * the provisional drift bound (100 ppm) for its age; an empty
 * intersection is a contradiction (drift beyond model, freeze,
 * clock step) and invalidates the estimate for reacquisition
 * rather than being smoothed over.
 *
 * All interval arithmetic uses monotonic clocks
 * (performance.now). Date.now is diagnostic only and is never
 * used for an interval, so a wall-clock jump cannot move an
 * estimate. Audio sample positions map to the monotonic clock
 * through mapping epochs: sample-rate change, suspend/resume
 * or backgrounding starts a new epoch and cross-epoch mapping
 * is refused, never extrapolated.
 *
 * Latency is reported as an interval with an eligibility
 * class. Negative latency is preserved and flagged, never
 * clamped to 0. Estimated/ambiguous R3 association stays
 * diagnostic however precise the clock is; a precise
 * association with 150 ms uncertainty is unsuitable however
 * good the link is. Historical decisions are frozen: replay
 * returns them verbatim, never recalculated.
 */

export const R4 = {
  initialExchanges: 10,
  initialSpacingMs: 200,
  minValidInitial: 6,
  resyncIntervalMs: 10_000,
  resyncBurst: 3,
  timeoutMs: 2_000,
  historyCap: 32,
  staleMs: 30_000,
  driftPpm: 100,
  maxParticipants: 3,
  /** Uncertainty budget (conservative linear sum ≤ 80 ms). */
  budget: { captureMs: 20, alignmentMs: 20, renderMs: 30, measureMs: 10 },
} as const;
export const R4_BUDGET_TOTAL_MS =
  R4.budget.captureMs + R4.budget.alignmentMs +
  R4.budget.renderMs + R4.budget.measureMs; // 80

export interface Interval { lo: number; hi: number }
export const intervalWidth = (i: Interval) => i.hi - i.lo;
export const intervalMid = (i: Interval) => (i.lo + i.hi) / 2;

/* ---------------- local clock abstraction ---------------- */

export interface AudioClockLike {
  currentTime: number; // seconds
  sampleRate: number;
  state?: string;
  outputLatency?: number; // seconds, when the browser exposes it
  getOutputTimestamp?: () =>
    { contextTime?: number; performanceTime?: number;
      outputTimestamp?: number } | undefined;
}
export interface LocalClockSources {
  monotonicNowMs: () => number; // performance.now
  wallNowMs: () => number; // Date.now — diagnostic ONLY
  audio?: () => AudioClockLike | null;
  /** Timestamp quantisation/resolution of monotonicNowMs. */
  resolutionMs?: number;
}

export interface ClockReading {
  monotonicMs: number;
  wallMsDiagnostic: number;
  sampleIndex: number | null;
  sampleRate: number | null;
  audioCurrentTimeS: number | null;
  mappingEpoch: number;
  /** ± uncertainty mapping audio samples onto monotonic ms. */
  mappingUncertaintyMs: number | null;
  resolutionMs: number;
}

/**
 * Local clock: performance.now monotonic (never regresses —
 * a regressing/frozen source is clamped + counted), audio
 * sample index + AudioContext.currentTime + getOutputTimestamp
 * when available, Date.now carried as diagnostic only.
 * Mapping epochs: rate change / suspend / resume / background
 * each start a new epoch; samples from an old epoch cannot be
 * mapped through the new one.
 */
export class LocalClock {
  epoch = 1;
  regressions = 0;
  freezes = 0;
  epochChanges = 0;
  private lastMs = -Infinity;
  private lastRate: number | null = null;
  private lastAudioState: string | null = null;
  private anchor: { sample: number; monotonicMs: number; rate: number } | null = null;
  readonly resolutionMs: number;

  constructor(private sources: LocalClockSources) {
    this.resolutionMs = sources.resolutionMs ?? 1;
  }

  nowMs(): number {
    const raw = this.sources.monotonicNowMs();
    if (!Number.isFinite(raw)) { this.freezes += 1; return Number.isFinite(this.lastMs) ? this.lastMs : 0; }
    if (raw < this.lastMs) { this.regressions += 1; return this.lastMs; }
    if (raw === this.lastMs) this.freezes += 1;
    this.lastMs = raw;
    return raw;
  }
  /** Diagnostic only — never used for intervals. */
  wallDiagnosticMs(): number { return this.sources.wallNowMs(); }

  private newEpoch(): void {
    this.epoch += 1; this.epochChanges += 1; this.anchor = null;
  }
  noteBackground(): void { this.newEpoch(); }
  noteSleepWake(): void { this.newEpoch(); }

  read(): ClockReading {
    const monotonicMs = this.nowMs();
    const audio = this.sources.audio?.() ?? null;
    let sampleIndex: number | null = null;
    let mappingUncertaintyMs: number | null = null;
    if (audio && Number.isFinite(audio.currentTime) && audio.sampleRate > 0) {
      if (this.lastRate !== null && audio.sampleRate !== this.lastRate) this.newEpoch();
      const state = audio.state ?? "running";
      if (this.lastAudioState !== null && state !== this.lastAudioState &&
          (state === "suspended" || this.lastAudioState === "suspended"))
        this.newEpoch();
      this.lastRate = audio.sampleRate;
      this.lastAudioState = state;
      sampleIndex = Math.round(audio.currentTime * audio.sampleRate);
      // Prefer getOutputTimestamp (audio time ↔ performance
      // time pairing from the browser); fall back to pairing
      // currentTime with now, which is looser and labelled so
      // via a larger mapping uncertainty. A declared output
      // latency widens, never hides.
      const quantumMs = (128 / audio.sampleRate) * 1000;
      let paired = false;
      try {
        const ts = audio.getOutputTimestamp?.();
        const perfMs = ts?.performanceTime ?? ts?.outputTimestamp;
        if (ts && typeof ts.contextTime === "number" && Number.isFinite(ts.contextTime) &&
            typeof perfMs === "number" && Number.isFinite(perfMs) && perfMs > 0) {
          this.anchor = {
            sample: Math.round(ts.contextTime * audio.sampleRate),
            monotonicMs: perfMs, rate: audio.sampleRate,
          };
          paired = true;
        }
      } catch { /* fall through to loose pairing */ }
      if (!paired)
        this.anchor = { sample: sampleIndex, monotonicMs, rate: audio.sampleRate };
      mappingUncertaintyMs = quantumMs + this.resolutionMs +
        (paired ? 2 : 10) +
        (audio.outputLatency ? audio.outputLatency * 1000 : 0);
    }
    return {
      monotonicMs, wallMsDiagnostic: this.wallDiagnosticMs(),
      sampleIndex, sampleRate: audio?.sampleRate ?? null,
      audioCurrentTimeS: audio?.currentTime ?? null,
      mappingEpoch: this.epoch, mappingUncertaintyMs,
      resolutionMs: this.resolutionMs,
    };
  }

  /** Map a sample index (in `epoch`) to a monotonic interval.
   * Cross-epoch or unanchored ⇒ null (refused, counted by
   * caller), never extrapolated. `extraDelayMs` is a declared
   * pipeline/worklet delay: it shifts AND widens — a 500 ms
   * worklet delay makes the mapping honestly unsuitable. */
  mapSample(sample: number, epoch: number, extraDelayMs = 0): Interval | null {
    if (epoch !== this.epoch || !this.anchor) return null;
    const centre = this.anchor.monotonicMs +
      ((sample - this.anchor.sample) / this.anchor.rate) * 1000 + extraDelayMs;
    const half = (128 / this.anchor.rate) * 1000 + this.resolutionMs + 2 +
      Math.abs(extraDelayMs);
    return { lo: centre - half, hi: centre + half };
  }
}

export function browserLocalClock(audio?: () => AudioClockLike | null): LocalClock {
  const perf = typeof performance !== "undefined" ? performance : null;
  return new LocalClock({
    monotonicNowMs: () => (perf ? perf.now() : Date.now()),
    wallNowMs: () => Date.now(),
    audio,
    // performance.now is coarsened (often 0.1–1 ms); claim 1 ms.
    resolutionMs: 1,
  });
}

/* ---------------- four-timestamp exchange ---------------- */

export interface Exchange {
  seq: number;
  t1: number; t2: number; t3: number; t4: number;
  generation: number;
  epoch: number;
}
export interface ExchangeResult {
  valid: boolean;
  reason?: string;
  thetaMs: number; // offset estimate (remote − local), midpoint
  deltaMs: number; // round-trip network delay f + r
  feasible: Interval; // true offset lies inside (under model)
}

/** Pure NTP math. Resolution of each of the four timestamps
 * widens the feasible interval; drift during the exchange
 * widens it further. Invalid shapes are rejected, not fixed. */
export function evaluateExchange(
  ex: Exchange, resolutionMs = 1, driftPpm: number = R4.driftPpm,
): ExchangeResult {
  const bad = (reason: string): ExchangeResult =>
    ({ valid: false, reason, thetaMs: NaN, deltaMs: NaN, feasible: { lo: NaN, hi: NaN } });
  if (![ex.t1, ex.t2, ex.t3, ex.t4].every(Number.isFinite)) return bad("non-finite");
  if (ex.t3 < ex.t2) return bad("responder-clock-regressed");
  if (ex.t4 < ex.t1) return bad("initiator-clock-regressed");
  const delta = (ex.t4 - ex.t1) - (ex.t3 - ex.t2);
  if (delta < 0) return bad("negative-round-trip");
  const theta = ((ex.t2 - ex.t1) + (ex.t3 - ex.t4)) / 2;
  const expand = resolutionMs * 2 + // 4 stamps × ±res/2, conservative
    (driftPpm / 1e6) * Math.max(0, ex.t4 - ex.t1);
  return {
    valid: true, thetaMs: theta, deltaMs: delta,
    feasible: { lo: theta - delta / 2 - expand, hi: theta + delta / 2 + expand },
  };
}

export type SyncState =
  | "idle" | "acquiring" | "synced" | "reacquiring" | "stale" | "ended";

export interface OffsetEstimate {
  /** Feasible interval for (remote − local) at `atLocalMs`. */
  interval: Interval;
  thetaMs: number;
  uncertaintyMs: number; // half-width
  atLocalMs: number;
  validExchanges: number;
  generation: number;
  epoch: number;
  state: SyncState;
}

/** Deterministic initiator: lexicographically smaller id. */
export const isInitiator = (localId: string, remoteId: string) => localId < remoteId;
export const pairKey = (a: string, b: string) => [a, b].sort().join("↔");

export interface SyncMessage {
  kind: "jtce-clock-probe" | "jtce-clock-reply";
  seq: number;
  generation: number;
  epoch: number;
  t1?: number; t2?: number; t3?: number;
}

/**
 * One pairwise sync relationship (local ↔ remote). The
 * initiator probes; the responder only replies. Scheduling is
 * driven by tick(nowMs) so tests control time exactly; the
 * page drives it from an interval while the flag is on.
 */
export class PairSync {
  state: SyncState = "idle";
  generation: number;
  epoch = 1;
  history: Exchange[] = [];
  counters = {
    probesSent: 0, repliesSent: 0, valid: 0, invalid: 0,
    duplicates: 0, staleGeneration: 0, staleEpoch: 0,
    timeouts: 0, contradictions: 0, invalidations: 0,
    congestionDeferrals: 0, afterEndRejected: 0,
    unknownSeq: 0, terminalProbes: 0, rebursts: 0,
  };
  private seq = 0;
  private pending = new Map<number, number>(); // seq -> t1
  private answeredSeqs = new Set<number>();
  private burstRemaining = 0;
  private nextProbeAt = Infinity;
  private lastBurstAt = -Infinity;
  private lastValidAt = -Infinity;
  private lastDeltaMs: number | null = null;
  private lastDeltaAt = -Infinity;
  private estimateCache: OffsetEstimate | null = null;

  constructor(
    readonly localId: string,
    readonly remoteId: string,
    private send: (msg: SyncMessage) => void,
    private clock: LocalClock,
    generation = 1,
  ) { this.generation = generation; }

  get initiator(): boolean { return isInitiator(this.localId, this.remoteId); }
  get key(): string { return pairKey(this.localId, this.remoteId); }

  start(nowMs: number): void {
    if (this.state === "ended") return;
    this.state = this.history.length ? "reacquiring" : "acquiring";
    if (this.initiator) {
      this.burstRemaining = R4.initialExchanges;
      this.nextProbeAt = nowMs;
      this.lastBurstAt = nowMs;
    }
  }

  /** End is terminal: cancels timers/pending; no probe is
   * ever sent after End (counted if attempted). */
  end(): void {
    this.state = "ended";
    this.pending.clear();
    this.burstRemaining = 0;
    this.nextProbeAt = Infinity;
  }

  invalidate(reason: string): void {
    if (this.state === "ended") return;
    this.history = [];
    this.pending.clear();
    this.estimateCache = null;
    this.counters.invalidations += 1;
    this.state = "reacquiring";
    if (this.initiator) {
      this.burstRemaining = R4.initialExchanges;
      this.nextProbeAt = this.clock.nowMs();
      this.lastBurstAt = this.nextProbeAt;
    }
    void reason;
  }
  /** Reconnect / ID reuse: new generation, old estimate dead. */
  setGeneration(generation: number): void {
    if (generation === this.generation) return;
    this.generation = generation;
    this.epoch += 1;
    this.invalidate("generation");
  }
  bumpEpoch(): void { this.epoch += 1; this.invalidate("epoch"); }

  tick(nowMs: number): void {
    if (this.state === "ended" || !this.initiator) return;
    // Timeouts: pending older than 2 s are dropped + counted.
    for (const [seq, t1] of this.pending)
      if (nowMs - t1 > R4.timeoutMs) { this.pending.delete(seq); this.counters.timeouts += 1; }
    if (this.state === "synced" &&
        nowMs - this.lastValidAt > R4.staleMs) this.state = "stale";
    // Resync burst every 10 s once acquired (or stale).
    if (this.burstRemaining === 0 &&
        (this.state === "synced" || this.state === "stale") &&
        nowMs - this.lastBurstAt >= R4.resyncIntervalMs) {
      this.burstRemaining = R4.resyncBurst;
      this.lastBurstAt = nowMs;
      this.nextProbeAt = nowMs;
    }
    // D2: acquiring/reacquiring with an exhausted burst and
    // nothing in flight (every probe lost/timed out/invalid,
    // still < minValid) must re-burst — never stall forever.
    // Pending-empty is the guard: in-flight replies (which
    // would be timeout-rejected past 2 s anyway) finish first.
    if (this.burstRemaining === 0 && this.pending.size === 0 &&
        (this.state === "acquiring" || this.state === "reacquiring")) {
      this.burstRemaining = R4.initialExchanges;
      this.counters.rebursts += 1;
      this.lastBurstAt = nowMs;
      this.nextProbeAt = Math.max(this.nextProbeAt, nowMs);
    }
    // D2: congestion backoff EXPIRES. A single delta>1000 ms
    // defers probing for at most timeoutMs after that
    // exchange; it must not defer forever (lastDeltaMs is
    // otherwise only overwritten by a new valid reply, which
    // deferral itself prevented — a permanent stall).
    if (this.lastDeltaMs !== null && this.lastDeltaMs > 1000 &&
        nowMs - this.lastDeltaAt > R4.timeoutMs)
      this.lastDeltaMs = null;
    if (this.burstRemaining > 0 && nowMs >= this.nextProbeAt) {
      // Congestion defer: too much in flight, or last RTT huge
      // — back off rather than pile probes onto a bad link.
      if (this.pending.size >= 2 ||
          (this.lastDeltaMs !== null && this.lastDeltaMs > 1000)) {
        this.counters.congestionDeferrals += 1;
        this.nextProbeAt = nowMs + R4.initialSpacingMs * 2;
        return;
      }
      this.probe(nowMs);
    }
  }

  private probe(nowMs: number): void {
    if (this.state === "ended") { this.counters.terminalProbes += 1; return; }
    const seq = ++this.seq;
    this.pending.set(seq, nowMs);
    this.counters.probesSent += 1;
    this.burstRemaining -= 1;
    this.nextProbeAt = nowMs + R4.initialSpacingMs;
    this.send({ kind: "jtce-clock-probe", seq, generation: this.generation, epoch: this.epoch, t1: nowMs });
  }

  /** Responder side (also used by initiator if peer probes —
   * deterministic initiator means only one side probes; a
   * probe from the non-initiator is answered anyway so a
   * misconfigured pair still syncs, but we never probe back
   * unless we are the initiator). */
  onProbe(msg: SyncMessage, nowMs: number): void {
    if (this.state === "ended") { this.counters.afterEndRejected += 1; return; }
    // Echo the probe's generation/epoch: they are the
    // initiator's pair identity (each side's local generation
    // and mapping epoch legitimately differ). The initiator
    // validates the echo against its current pair, which is
    // what rejects stale-generation/epoch replies.
    const t2 = nowMs;
    const t3 = this.clock.nowMs() >= t2 ? this.clock.nowMs() : t2;
    this.counters.repliesSent += 1;
    this.send({ kind: "jtce-clock-reply", seq: msg.seq, generation: msg.generation, epoch: msg.epoch, t1: msg.t1, t2, t3 });
  }

  onReply(msg: SyncMessage, nowMs: number): ExchangeResult | null {
    if (this.state === "ended") { this.counters.afterEndRejected += 1; return null; }
    if (msg.generation !== this.generation) { this.counters.staleGeneration += 1; return null; }
    if (msg.epoch !== this.epoch) { this.counters.staleEpoch += 1; return null; }
    if (this.answeredSeqs.has(msg.seq)) { this.counters.duplicates += 1; return null; }
    const t1 = this.pending.get(msg.seq);
    if (t1 === undefined) { this.counters.unknownSeq += 1; return null; }
    this.pending.delete(msg.seq);
    this.answeredSeqs.add(msg.seq);
    if (this.answeredSeqs.size > 512) // bounded memory
      this.answeredSeqs = new Set([...this.answeredSeqs].slice(-256));
    if (nowMs - t1 > R4.timeoutMs) { this.counters.timeouts += 1; return null; }
    const ex: Exchange = {
      seq: msg.seq, t1, t2: msg.t2 ?? NaN, t3: msg.t3 ?? NaN,
      t4: nowMs, generation: this.generation, epoch: this.epoch,
    };
    const result = evaluateExchange(ex, this.clock.resolutionMs);
    if (!result.valid) { this.counters.invalid += 1; return result; }
    this.counters.valid += 1;
    this.lastDeltaMs = result.deltaMs;
    this.lastDeltaAt = nowMs;
    this.lastValidAt = nowMs;
    this.history.push(ex);
    if (this.history.length > R4.historyCap) this.history.shift();
    this.recompute(nowMs);
    return result;
  }

  /** Intersect drift-widened feasible intervals. Empty ⇒
   * contradiction: invalidate + reacquire, never average. */
  private recompute(nowMs: number): void {
    let lo = -Infinity, hi = Infinity;
    for (const ex of this.history) {
      const r = evaluateExchange(ex, this.clock.resolutionMs);
      if (!r.valid) continue;
      const age = Math.max(0, nowMs - ex.t4);
      const widen = (R4.driftPpm / 1e6) * age;
      lo = Math.max(lo, r.feasible.lo - widen);
      hi = Math.min(hi, r.feasible.hi + widen);
    }
    if (!(lo <= hi) || !Number.isFinite(lo) || !Number.isFinite(hi)) {
      this.counters.contradictions += 1;
      this.history = [];
      this.estimateCache = null;
      this.state = "reacquiring";
      if (this.initiator) {
        this.burstRemaining = Math.max(this.burstRemaining, R4.initialExchanges);
        this.nextProbeAt = Math.min(this.nextProbeAt, nowMs);
        this.lastBurstAt = nowMs;
      }
      return;
    }
    this.estimateCache = {
      interval: { lo, hi }, thetaMs: (lo + hi) / 2,
      uncertaintyMs: (hi - lo) / 2, atLocalMs: nowMs,
      validExchanges: this.history.length,
      generation: this.generation, epoch: this.epoch,
      state: this.state,
    };
    if (this.history.length >= R4.minValidInitial &&
        (this.state === "acquiring" || this.state === "reacquiring" || this.state === "stale"))
      this.state = "synced";
    if (this.estimateCache) this.estimateCache.state = this.state;
  }

  /** USABLE estimate: gated on synced (>= minValidInitial
   * valid exchanges). Pre-sync (acquiring/reacquiring) the
   * interval exists only as diagnosticEstimate() and must
   * never feed latency/benchmark decisions (D4). Stale
   * (>30 s without a valid exchange) ⇒ null: unbounded,
   * reported unknown, never extrapolated. */
  estimate(nowMs: number): OffsetEstimate | null {
    if (this.state !== "synced") return null;
    return this.diagnosticEstimate(nowMs);
  }

  /** Diagnostic-only interval, available pre-sync for the
   * panel (labelled diagnostic); NOT usable for latency. */
  diagnosticEstimate(nowMs: number): OffsetEstimate | null {
    if (this.state === "ended" || !this.estimateCache) return null;
    if (nowMs - this.lastValidAt > R4.staleMs) {
      if (this.state === "synced") this.state = "stale";
      return null;
    }
    const widen = (R4.driftPpm / 1e6) * Math.max(0, nowMs - this.estimateCache.atLocalMs);
    const interval = {
      lo: this.estimateCache.interval.lo - widen,
      hi: this.estimateCache.interval.hi + widen,
    };
    return {
      ...this.estimateCache, interval,
      thetaMs: intervalMid(interval),
      uncertaintyMs: intervalWidth(interval) / 2,
      atLocalMs: nowMs, state: this.state,
    };
  }

  snapshot(nowMs: number): object {
    const est = this.estimate(nowMs);
    const diag = est ? null : this.diagnosticEstimate(nowMs);
    return {
      pair: this.key, localId: this.localId, remoteId: this.remoteId,
      initiator: this.initiator, state: this.state,
      generation: this.generation, epoch: this.epoch,
      history: this.history.length,
      // Only the initiator side ever holds an estimate; the
      // responder replies and its theta stays unknown by
      // design (it never probes, so it has no exchanges).
      estimate: est ? {
        thetaMs: round2(est.thetaMs),
        uncertaintyMs: round2(est.uncertaintyMs),
        interval: { lo: round2(est.interval.lo), hi: round2(est.interval.hi) },
        validExchanges: est.validExchanges,
        diagnosticOnly: false,
      } : diag ? {
        thetaMs: round2(diag.thetaMs),
        uncertaintyMs: round2(diag.uncertaintyMs),
        interval: { lo: round2(diag.interval.lo), hi: round2(diag.interval.hi) },
        validExchanges: diag.validExchanges,
        diagnosticOnly: true, // pre-sync: shown labelled, never used
      } : null,
      counters: { ...this.counters },
    };
  }
}
const round2 = (n: number) => Math.round(n * 100) / 100;

/* ---------------- mesh (≤3 participants) ---------------- */

export class ClockSyncMesh {
  pairs = new Map<string, PairSync>();
  participants = new Set<string>();
  counters = { overCapRejected: 0, pairsInvalidated: 0, unaffectedInvalidated: 0,
    departedRejected: 0, departures: 0 };
  private departed = new Set<string>();
  ended = false;

  constructor(
    readonly localId: string,
    private clock: LocalClock,
    private sendTo: (remoteId: string, msg: SyncMessage) => void,
  ) { this.participants.add(localId); }

  /** Add a remote participant (pairwise). A 4th participant's
   * pairs are rejected + counted — spec is ≤3. */
  addPeer(remoteId: string, generation = 1, nowMs?: number): PairSync | null {
    if (this.ended) return null;
    // Explicit re-attach = rejoin: clears departed status.
    // (Inbound messages alone never resurrect a departed peer.)
    this.departed.delete(remoteId);
    if (!this.participants.has(remoteId) &&
        this.participants.size >= R4.maxParticipants) {
      this.counters.overCapRejected += 1;
      return null;
    }
    this.participants.add(remoteId);
    const key = pairKey(this.localId, remoteId);
    let pair = this.pairs.get(key);
    if (!pair) {
      pair = new PairSync(this.localId, remoteId,
        (msg) => this.sendTo(remoteId, msg), this.clock, generation);
      this.pairs.set(key, pair);
      pair.start(nowMs ?? this.clock.nowMs());
    } else if (generation !== pair.generation) {
      pair.setGeneration(generation);
      pair.start(nowMs ?? this.clock.nowMs());
    }
    return pair;
  }

  pairFor(remoteId: string): PairSync | null {
    return this.pairs.get(pairKey(this.localId, remoteId)) ?? null;
  }

  onMessage(remoteId: string, msg: SyncMessage, nowMs: number): void {
    if (this.departed.has(remoteId)) {
      // Departed peer: messages rejected, never answered,
      // pair never recreated by inbound traffic (D3).
      this.counters.departedRejected += 1;
      return;
    }
    if (this.ended) {
      const p = this.pairFor(remoteId);
      if (p) p.counters.afterEndRejected += 1;
      return;
    }
    const pair = this.pairFor(remoteId) ?? this.addPeer(remoteId, msg.generation, nowMs);
    if (!pair) return;
    if (msg.kind === "jtce-clock-probe") pair.onProbe(msg, nowMs);
    else pair.onReply(msg, nowMs);
  }

  tick(nowMs: number): void {
    if (this.ended) return;
    for (const p of this.pairs.values()) p.tick(nowMs);
  }

  /** Departure ENDS and REMOVES only that participant's
   * pair (D3): no further probes to it, its messages are
   * rejected, the participant slot is genuinely freed (pairs
   * can never exceed the cap via a dead pair still ticking),
   * counters on the removed pair object are kept, and
   * unaffected pairs are untouched. Rejoin is only via an
   * explicit addPeer (new connection), never inbound msgs. */
  noteDeparture(remoteId: string): void {
    if (remoteId === this.localId) return; // never depart self
    // Idempotent (D3-wiring): the page notifies from BOTH the
    // explicit-bye handler and centrally in removePeer, and
    // several prune paths can race for the same peer. A repeat
    // notification for an already-departed peer (not a
    // participant, no pair) counts nothing again. A peer that
    // rejoined via explicit addPeer and departs again is a new
    // departure and counts again.
    const wasParticipant = this.participants.delete(remoteId);
    const pair = this.pairFor(remoteId);
    this.departed.add(remoteId);
    if (!wasParticipant && !pair) return;
    this.counters.departures += 1;
    if (pair) {
      pair.history = [];
      pair.end(); // terminal: pending/burst cleared, no probes
      this.pairs.delete(pair.key);
      this.counters.pairsInvalidated += 1;
    }
  }
  /** Local background/sleep: local mapping epoch moves, every
   * pair involving the local clock is invalidated (that is
   * all pairs in this mesh — they all involve local). */
  noteLocalBackground(): void {
    this.clock.noteBackground();
    for (const p of this.pairs.values()) {
      p.bumpEpoch();
      this.counters.pairsInvalidated += 1;
    }
  }
  end(): void {
    this.ended = true;
    for (const p of this.pairs.values()) p.end();
  }

  snapshot(nowMs: number): object {
    return {
      participants: [...this.participants],
      ended: this.ended,
      budget: { ...R4.budget, totalMs: R4_BUDGET_TOTAL_MS },
      pairs: [...this.pairs.values()].map((p) => p.snapshot(nowMs)),
      counters: { ...this.counters },
      mappingEpoch: this.clock.epoch,
    };
  }
}

/* ---------------- latency engine ---------------- */

export type AssociationClass =
  "explicit" | "derived" | "estimated" | "ambiguous" | "unknown";
export type Eligibility =
  | "high-precision" | "benchmark-eligible" | "diagnostic"
  | "unsuitable" | "unknown";

export function eligibilityFor(uncertaintyMs: number | null): Eligibility {
  // Negative uncertainty is malformed (reversed interval),
  // never high-precision (D5).
  if (uncertaintyMs === null || !Number.isFinite(uncertaintyMs) ||
      uncertaintyMs < 0) return "unknown";
  if (uncertaintyMs <= 40) return "high-precision";
  if (uncertaintyMs <= 80) return "benchmark-eligible";
  if (uncertaintyMs <= 100) return "diagnostic";
  return "unsuitable";
}

export interface LatencyInput {
  id: string;
  /** Source event interval in the SOURCE participant's clock. */
  source: Interval;
  sourceParticipant: string;
  /** Render event interval in the LISTENER participant's clock. */
  render: Interval;
  listenerParticipant: string;
  association: AssociationClass;
  /** Offset estimate (remote − local) for source↔listener, or
   * null when unbounded/stale/unsynced. Same participant ⇒
   * pass null with sameClock true. */
  estimate: OffsetEstimate | null;
  sameClock?: boolean;
  generation: number;
  sourceEpoch: number;
  renderEpoch: number;
  expectedEpoch?: number;
}

export interface LatencyDecision {
  id: string;
  /** Latency interval ms; null when unbounded/unknown. Never
   * clamped: a negative interval stays negative. */
  latency: Interval | null;
  uncertaintyMs: number | null;
  eligibility: Eligibility;
  association: AssociationClass;
  negative: boolean;
  reasons: string[];
  generation: number;
  frozen: true;
}

export function measureLatency(input: LatencyInput): LatencyDecision {
  const reasons: string[] = [];
  const base = {
    id: input.id, association: input.association,
    generation: input.generation, frozen: true as const,
  };
  // D5: malformed intervals (reversed lo>hi, non-finite) are
  // unknown — a reversed interval would otherwise yield
  // negative uncertainty and false high-precision.
  const wellFormed = (i: Interval | undefined | null) =>
    !!i && Number.isFinite(i.lo) && Number.isFinite(i.hi) && i.lo <= i.hi;
  if (!wellFormed(input.source) || !wellFormed(input.render) ||
      (input.estimate && !wellFormed(input.estimate.interval))) {
    return { ...base, latency: null, uncertaintyMs: null,
      eligibility: "unknown", negative: false,
      reasons: ["malformed-interval"] };
  }
  // Estimate scalar fields must be sane too: uncertaintyMs
  // finite and non-negative, thetaMs finite (theta itself may
  // legitimately be negative — a peer clock behind ours, e.g.
  // -30 s — so only finiteness is required of it). A malformed
  // estimate is unknown, never silently trusted.
  // validExchanges too: NaN/undefined/non-number must not slip
  // the D4 gate below (NaN < minValidInitial is false, so a
  // synced-state estimate with NaN validExchanges would pass).
  if (input.estimate &&
      (!Number.isFinite(input.estimate.thetaMs) ||
       !Number.isFinite(input.estimate.uncertaintyMs) ||
       input.estimate.uncertaintyMs < 0 ||
       typeof input.estimate.validExchanges !== "number" ||
       !Number.isFinite(input.estimate.validExchanges))) {
    return { ...base, latency: null, uncertaintyMs: null,
      eligibility: "unknown", negative: false,
      reasons: ["malformed-estimate"] };
  }
  // D4: a pre-sync estimate (< minValidInitial valid, or not
  // in synced state) can never produce a latency decision —
  // benchmark/high eligibility requires a synced pair.
  if (input.estimate &&
      !(input.sameClock || input.sourceParticipant === input.listenerParticipant) &&
      (input.estimate.state !== "synced" ||
       input.estimate.validExchanges < R4.minValidInitial)) {
    return { ...base, latency: null, uncertaintyMs: null,
      eligibility: "unknown", negative: false,
      reasons: ["pre-sync-estimate-diagnostic-only"] };
  }
  if (input.expectedEpoch !== undefined &&
      (input.sourceEpoch !== input.expectedEpoch ||
       input.renderEpoch !== input.expectedEpoch)) {
    return { ...base, latency: null, uncertaintyMs: null,
      eligibility: "unknown", negative: false,
      reasons: ["cross-epoch"] };
  }
  let sourceInListener: Interval;
  if (input.sameClock || input.sourceParticipant === input.listenerParticipant) {
    sourceInListener = input.source;
  } else if (!input.estimate) {
    return { ...base, latency: null, uncertaintyMs: null,
      eligibility: "unknown", negative: false,
      reasons: ["offset-unbounded-or-stale"] };
  } else {
    // theta = sourceClock − listenerClock ⇒ listener = source − theta.
    const th = input.estimate.interval;
    sourceInListener = { lo: input.source.lo - th.hi, hi: input.source.hi - th.lo };
  }
  const latency: Interval = {
    lo: input.render.lo - sourceInListener.hi,
    hi: input.render.hi - sourceInListener.lo,
  };
  const uncertaintyMs = intervalWidth(latency) / 2;
  let eligibility = eligibilityFor(uncertaintyMs);
  const negative = latency.hi < 0;
  if (negative) { reasons.push("negative-latency-preserved"); eligibility = "unsuitable"; }
  else if (latency.lo < 0) {
    reasons.push("interval-straddles-zero");
    if (eligibility === "high-precision" || eligibility === "benchmark-eligible")
      eligibility = "diagnostic";
  }
  // Association gate: estimated/ambiguous/unknown association
  // stays diagnostic however precise the clock (never verified).
  if (input.association !== "explicit" && input.association !== "derived") {
    reasons.push(`association-${input.association}-diagnostic-only`);
    if (eligibility === "high-precision" || eligibility === "benchmark-eligible")
      eligibility = "diagnostic";
  }
  return { ...base, latency, uncertaintyMs, eligibility, negative, reasons };
}

/** Frozen historical decisions. Replay returns them verbatim;
 * a later, better estimate never recalculates history. */
export class LatencyLedger {
  private decisions: LatencyDecision[] = [];
  private byId = new Map<string, LatencyDecision>();
  duplicates = 0;
  constructor(private cap = 10_000) {}

  record(decision: LatencyDecision): LatencyDecision {
    const existing = this.byId.get(decision.id);
    if (existing) { this.duplicates += 1; return existing; }
    const frozen = Object.freeze({
      ...decision,
      latency: decision.latency ? Object.freeze({ ...decision.latency }) : null,
      reasons: Object.freeze([...decision.reasons]) as unknown as string[],
    });
    if (this.decisions.length < this.cap) {
      this.decisions.push(frozen);
      this.byId.set(decision.id, frozen);
    }
    return frozen;
  }
  all(): LatencyDecision[] { return [...this.decisions]; }
  /** Replay = verbatim copy of frozen decisions (diff 0). */
  replay(): LatencyDecision[] {
    return this.decisions.map((d) => ({
      ...d, latency: d.latency ? { ...d.latency } : null,
      reasons: [...d.reasons],
    }));
  }
  summary(): object {
    const byEligibility: Record<string, number> = {};
    for (const d of this.decisions)
      byEligibility[d.eligibility] = (byEligibility[d.eligibility] ?? 0) + 1;
    return { total: this.decisions.length, byEligibility, duplicates: this.duplicates };
  }
}
