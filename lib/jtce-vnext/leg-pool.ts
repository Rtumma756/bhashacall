/**
 * JTCE round 2 — leg pool, room quota, cooldowns, stall
 * watchdogs, TTS policy (Dec 30, 2026). Pure, unit-tested.
 *
 * Reconciliation (LATENCY-QUOTA sim vs Boost B): the sim
 * assumed Groq translate 10 RPM shared and proved Groq-only
 * + static per-phone division arithmetically infeasible at
 * conversational clause rates (~14–18 clauses/min room).
 * Boost B reports Groq free at ~100 req/day — if true, Groq
 * cannot be primary at all. Adopted: Gemini primary
 * (Boost B: Gemini 4 Live 0.39 s TTFA claim, 65k TPM free —
 * UNVERIFIED here, labelled assumption), ERNIE rotation,
 * Groq FALLBACK ONLY with a daily-reserve budget. The pool
 * rotates by score (quota wait + median latency + group
 * penalty) within free limits; every RPM figure below is a
 * labelled assumption to measure live, not a fact.
 * Sarvam = paid benchmark only (rejected for build,
 * always-free rule). Qwen/OpenAI/self-host rejected.
 * Live Translate = A/B only (TE/GU unconfirmed), not wired
 * as the committed-voice path.
 *
 * Budgets (Boost A + Track C harness, stricter compatible):
 * caption ≤600 ms, committed/held p50 ≤1.2 s / p95 ≤1.5 s
 * after clause end, voice ≤2.0 s, hold
 * min(15s, max(4s, 2.5+0.35/word, 0.4/word)) s.
 * Speculation = 0 permanently.
 */

export type TranslateLeg = "gemini" | "ernie" | "groq";
export type AsrLeg = "gemini-transcribe" | "groq-whisper";

export interface LegBudget {
  leg: string;
  /** Sustained budget/min (labelled assumption, measure live). */
  perMinute: number;
  burst: number;
  /** Hard provider cap/min if known; rolling 60 s stays ≤ cap. */
  capPerMinute: number;
  medianLatencyMs: number;
  group: "google" | "groq" | "openrouter";
  assumption: string;
}

export const TRANSLATE_LEG_BUDGETS: LegBudget[] = [
  {
    // R14 measured (Dec 30 23:09 EST r12 call + synthetic
    // probes): Gemini translate 1.66-7.68 s and r12 cold
    // timeouts >30 s vs the old 3 s client abort — primary
    // could never land. Groq measured 1.11 s. Groq primary,
    // ERNIE rotation, Gemini fallback; budgets stay inside
    // the named free caps, daily burn remains a named limit.
    leg: "groq", perMinute: 6, burst: 2, capPerMinute: 10,
    medianLatencyMs: 1100, group: "groq",
    assumption: "MEASURED Dec 30 synthetic en->te 1.11 s via groq; Boost B ~100 req/day daily concern remains a named limit, budget 6/min",
  },
  {
    leg: "ernie", perMinute: 6, burst: 2, capPerMinute: 8,
    medianLatencyMs: 1400, group: "openrouter",
    assumption: "ASSUMED ERNIE free ~6 RPM (1,000/day reported in route header)",
  },
  {
    leg: "gemini", perMinute: 4, burst: 1, capPerMinute: 8,
    medianLatencyMs: 1700, group: "google",
    assumption: "MEASURED Dec 30 synthetic 1.66-7.68 s, cold >30 s; fallback only, route header reports ~5 RPM/20 RPD for Flash-Lite",
  },
];

export const ASR_LEG_BUDGETS: LegBudget[] = [
  {
    // R14 measured: r12 call Gemini transcribe threw at its
    // 4 s server timeout on every real clause (client abort
    // was 2.5 s — primary could NEVER succeed); Groq Whisper
    // gate=pass in ~0.2 s in-call, 1.49 s synthetic 5.3 s
    // clip. Groq primary within its 20 RPM cap; Gemini hedge.
    leg: "groq-whisper", perMinute: 12, burst: 4, capPerMinute: 20,
    medianLatencyMs: 550, group: "groq",
    assumption: "MEASURED Dec 30: in-call gate=pass ~0.2 s, synthetic 1.49 s; Whisper 20 RPM cap, daily budget named limit",
  },
  {
    leg: "gemini-transcribe", perMinute: 4, burst: 1, capPerMinute: 10,
    medianLatencyMs: 2400, group: "google",
    assumption: "MEASURED Dec 30: >4 s upstream in-call (thrown), 2.44 s synthetic; hedge/fallback only",
  },
];

/** R5 QUOTA-f (named in code): ASR buckets are PER PHONE —
 *  each speaker transcribes only their own mic, so aggregate
 *  room ASR demand = speakers x per-phone rate. The server
 *  translate pool is the room-shared cap (per warm instance,
 *  named limit); client ASR pool division: a 3-phone room at
 *  ~6 clauses/min/speaker needs 18 ASR/min aggregate across
 *  3 phones (6 each, inside the 8/min Gemini budget), never
 *  18 on one phone. Second-leg corroboration spends the Groq
 *  reserve only for stock/low-confidence clauses. */
export const ASR_AGGREGATE_MODEL = {
  perPhone: true,
  aggregatePerMinute: (speakers: number, clausesPerSpeakerPerMin: number) =>
    speakers * clausesPerSpeakerPerMin,
  perPhonePerMinute: (clausesPerSpeakerPerMin: number) =>
    clausesPerSpeakerPerMin,
  note: "own-mic capture: ASR scales per phone; translate is the room-shared server cap",
} as const;

export const JTCE_BUDGETS = {
  captionMs: 600,
  heldP50Ms: 1200,
  heldP95Ms: 1500,
  voiceMs: 2000,
  speculationPerMinute: 0,
} as const;

class Bucket {
  private tokens: number;
  private lastRefillMs: number;
  constructor(private readonly budget: LegBudget, nowMs: number) {
    this.tokens = budget.burst;
    this.lastRefillMs = nowMs;
  }
  private refill(nowMs: number): void {
    const elapsedMin = Math.max(0, nowMs - this.lastRefillMs) / 60000;
    this.tokens = Math.min(
      this.budget.burst,
      this.tokens + elapsedMin * this.budget.perMinute,
    );
    this.lastRefillMs = nowMs;
  }
  available(nowMs: number): number { this.refill(nowMs); return this.tokens; }
  waitMs(nowMs: number): number {
    this.refill(nowMs);
    if (this.tokens >= 1) return 0;
    return ((1 - this.tokens) / this.budget.perMinute) * 60000;
  }
  spend(nowMs: number): boolean {
    this.refill(nowMs);
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
  /** Carry debt across roster changes: never mint a fresh burst. */
  get tokenDebt(): number { return this.budget.burst - this.tokens; }
}

export interface LegOutcome {
  status?: number;
  retryAfterMs?: number;
  timeout?: boolean;
  deterministicShape?: boolean;
  authOrDailyExhausted?: boolean;
}

/** Cooldown registry: 429 ≥60 s (never retry same leg
 *  in-window), 502/503 exponential, timeout, shape refusal,
 *  half-open single real-clause probe, Google-group penalty. */
export class LegPool {
  private buckets = new Map<string, Bucket>();
  private cooledUntil = new Map<string, number>();
  private failStreak = new Map<string, number>();
  private halfOpenInFlight = new Set<string>();
  private budgets: LegBudget[];
  counters = { dispatched: 0, reroutes: 0, cooldowns: 0, probes: 0, capped: 0 };
  /** Room-shared dispatch log for dynamic lending fairness. */
  private roomDispatch: Array<{ speakerId: string; atMs: number }> = [];

  constructor(budgets: LegBudget[], nowMs = 0) {
    this.budgets = budgets;
    for (const b of budgets) this.buckets.set(b.leg, new Bucket(b, nowMs));
  }

  static translate(nowMs = 0): LegPool {
    return new LegPool(TRANSLATE_LEG_BUDGETS, nowMs);
  }
  static asr(nowMs = 0): LegPool {
    return new LegPool(ASR_LEG_BUDGETS, nowMs);
  }

  budgetFor(leg: string): LegBudget | undefined {
    return this.budgets.find((b) => b.leg === leg);
  }

  isCooled(leg: string, nowMs: number): boolean {
    return (this.cooledUntil.get(leg) ?? 0) > nowMs;
  }
  coolUntilMs(leg: string): number { return this.cooledUntil.get(leg) ?? 0; }

  /** Score = quota wait + median latency + 150 ms Google-group
   *  penalty (preserve independence) + cooldown wait. Lower wins.
   *  This is rotation, not serial fallback. */
  score(leg: string, nowMs: number): number {
    const b = this.budgetFor(leg);
    if (!b) return Number.POSITIVE_INFINITY;
    const bucket = this.buckets.get(leg)!;
    const coolWait = Math.max(0, this.coolUntilMs(leg) - nowMs);
    // Fallback-only legs (Groq per Boost B daily cap) carry a
    // reserve penalty so rotation spends them last, not first
    // on raw latency.
    const fallbackPenalty = b.assumption.startsWith("FALLBACK") ? 500 : 0;
    // R14 POOL1 measured order: groq 1100 < ernie 1400 <
    // gemini 1700 (translate); groq-whisper 550 <
    // gemini-transcribe 2400 (ASR). No FALLBACK penalty: the
    // measured-fast leg leads, slow legs rotate/hedge.
    return bucket.waitMs(nowMs) + b.medianLatencyMs +
      fallbackPenalty + coolWait;
  }

  /** Ordered legs for the next clause (best first). Cooled
   *  legs go last; a half-open probe leg may lead once. */
  order(nowMs: number): string[] {
    return [...this.budgets]
      .map((b) => b.leg)
      .sort((a, b) => this.score(a, nowMs) - this.score(b, nowMs));
  }

  /** Pick + spend for one clause. Dynamic lending: the bucket
   *  is room-shared, so idle speakers' shares lend to whoever
   *  is speaking; fairness floor = a speaker under 2/min in
   *  the last minute is never deprioritised (score unchanged,
   *  dispatch always allowed to the best leg — lending is by
   *  construction, starvation by static division is gone).
   *  Returns null only when every leg is cooled AND empty:
   *  caller publishes heard + delayed, never drops. */
  dispatch(input: { speakerId: string; nowMs: number }):
    { leg: string; order: string[]; probe: boolean } | null {
    const order = this.order(input.nowMs);
    for (const leg of order) {
      if (this.isCooled(leg, input.nowMs)) continue;
      const bucket = this.buckets.get(leg)!;
      const probe = this.halfOpenInFlight.has(leg);
      if (bucket.spend(input.nowMs)) {
        this.counters.dispatched++;
        if (probe) this.counters.probes++;
        this.roomDispatch.push({ speakerId: input.speakerId, atMs: input.nowMs });
        this.roomDispatch = this.roomDispatch.filter(
          (d) => input.nowMs - d.atMs < 60000);
        return { leg, order, probe };
      }
    }
    // R3 POOL2/QUOTA1: buckets are a REAL cap. Empty/cooled
    // everywhere = null; caller queues/coalesces/degrades
    // explicitly (heard+delayed, retry), NEVER dispatch-anyway.
    this.counters.capped++;
    return null;
  }

  /** Spend a specific leg's bucket (actual serving leg /
   *  Groq reserve). False when empty or cooled — reserve is
   *  spent correctly, never bypassed (R3 SRC10). */
  spendLeg(leg: string, nowMs: number): boolean {
    if (this.isCooled(leg, nowMs)) return false;
    const bucket = this.buckets.get(leg);
    if (!bucket || !bucket.spend(nowMs)) return false;
    this.counters.dispatched++;
    return true;
  }
  /** Earliest ms until any uncooled leg has a token. */
  earliestWaitMs(nowMs: number): number {
    let best = Number.POSITIVE_INFINITY;
    for (const b of this.budgets) {
      if (this.isCooled(b.leg, nowMs)) {
        best = Math.min(best, this.coolUntilMs(b.leg) - nowMs);
      } else {
        best = Math.min(best, this.buckets.get(b.leg)!.waitMs(nowMs));
      }
    }
    return Number.isFinite(best) ? Math.max(0, Math.ceil(best)) : 60000;
  }
  /** Speaker's dispatches in the last minute (fairness floor check). */
  roomRateFor(speakerId: string, nowMs: number): number {
    return this.roomDispatch.filter(
      (d) => d.speakerId === speakerId && nowMs - d.atMs < 60000).length;
  }
  roomRate(nowMs: number): number {
    return this.roomDispatch.filter((d) => nowMs - d.atMs < 60000).length;
  }

  recordSuccess(leg: string): void {
    this.failStreak.set(leg, 0);
    this.halfOpenInFlight.delete(leg);
    this.cooledUntil.delete(leg);
  }

  recordFailure(leg: string, nowMs: number, outcome: LegOutcome): number {
    const streak = (this.failStreak.get(leg) ?? 0) + 1;
    this.failStreak.set(leg, streak);
    this.halfOpenInFlight.delete(leg);
    let coolMs: number;
    if (outcome.authOrDailyExhausted) {
      coolMs = 30 * 60000;
    } else if (outcome.deterministicShape) {
      coolMs = 10 * 60000;
    } else if (outcome.status === 429) {
      coolMs = Math.max(outcome.retryAfterMs ?? 0, 60000);
    } else if (outcome.timeout) {
      coolMs = streak >= 2 ? 60000 : 15000;
    } else if (outcome.status === 502 || outcome.status === 503) {
      coolMs = Math.min(30000 * 2 ** (streak - 1), 240000);
    } else {
      coolMs = 15000;
    }
    const until = nowMs + coolMs;
    this.cooledUntil.set(leg, until);
    this.counters.cooldowns++;
    // Google-group correlation: cooling one Google leg adds a
    // penalty cooldown to siblings when both fail in-window.
    const budget = this.budgetFor(leg);
    if (budget?.group === "google") {
      for (const sib of this.budgets) {
        if (sib.leg === leg || sib.group !== "google") continue;
        if (this.isCooled(sib.leg, nowMs)) {
          this.cooledUntil.set(sib.leg, Math.max(this.coolUntilMs(sib.leg), nowMs + 60000));
          this.cooledUntil.set(leg, Math.max(until, nowMs + 60000));
        }
      }
    }
    // Half-open: after cooldown exactly one real clause probes.
    this.halfOpenInFlight.add(leg);
    return this.coolUntilMs(leg);
  }

  /** Coalescing arms when best-leg quota wait > 1.5 s.
   *  Never across speakers/targets; numbers/negation dispatch
   *  singly from reserve (caller enforces content rule). */
  shouldCoalesce(nowMs: number, pendingSameSpeakerClauses: number): boolean {
    if (pendingSameSpeakerClauses < 2) return false;
    const bestWait = Math.min(
      ...this.budgets.map((b) => this.buckets.get(b.leg)!.waitMs(nowMs)));
    return bestWait > 1500;
  }

  snapshot(nowMs: number): Record<string, unknown> {
    return {
      legs: this.budgets.map((b) => ({
        leg: b.leg, perMinute: b.perMinute, capPerMinute: b.capPerMinute,
        available: Math.round(this.buckets.get(b.leg)!.available(nowMs) * 100) / 100,
        cooledUntilMs: this.coolUntilMs(b.leg),
        assumption: b.assumption,
      })),
      roomRatePerMin: this.roomRate(nowMs),
      counters: { ...this.counters },
      speculationPerMinute: 0,
    };
  }
}

/* ---------------- stall watchdogs: pill + reroute, never drop ---------------- */

export type StallStage = "caption" | "asr" | "held" | "voice" | "receipt";
// R13 D5: deadlines AT the budgets (caption 600, held
// 1500, voice 2000) — watchdogs previously fired only
// after budgets were already blown. This does not make
// the serial chain meet budget (medians still sum past
// held); it makes the pill/reroute honest and timely.
export const STALL_DEADLINES_MS: Record<StallStage, number> = {
  caption: 600,
  asr: 1000,
  held: 1500,
  voice: 2000,
  receipt: 5000,
};

export function stallVerdict(input: {
  stage: StallStage; elapsedMs: number;
}): { stalled: boolean; action: string; pill: string | null } {
  const deadline = STALL_DEADLINES_MS[input.stage];
  if (input.elapsedMs <= deadline) {
    return { stalled: false, action: "none", pill: null };
  }
  switch (input.stage) {
    case "caption":
      return { stalled: true, action: "caption-from-clause-original", pill: null };
    case "asr":
      return { stalled: true, action: "alternate-asr-leg", pill: "listening — alternate leg" };
    case "held":
      return { stalled: true, action: "dispatch-earliest-leg", pill: "translation delayed" };
    case "voice":
      return { stalled: true, action: "tts-rate-step-up", pill: null };
    case "receipt":
      return { stalled: true, action: "anti-entropy-replay", pill: null };
  }
}

/* ---------------- TTS policy: adaptive rate, ducking, stale ---------------- */

/** Half-duplex for PLAYBACK only (Boost B): TTS serializes
 *  and ducks peer original; mic capture is NEVER muted, so
 *  overlapping speech is always captured (Rakesh criterion). */
export const TTS_POLICY = {
  baselineRate: 1.1,
  backlogRate: 1.25,
  deepBacklogRate: 1.4,
  gapMs: 80,
  staleSkipMs: 12000,
  duckGain: 0.15,
  duckRampDownMs: 80,
  duckRestoreMs: 200,
  bargeInDuckGain: 0.35,
  micNeverMuted: true,
  captionFirst: true,
} as const;

export function ttsRateForBacklog(backlog: number): number {
  if (backlog >= 3) return TTS_POLICY.deepBacklogRate;
  if (backlog >= 1) return TTS_POLICY.backlogRate;
  return TTS_POLICY.baselineRate;
}

/** Fairness burst cap: at backlog ≥4, at most 2 consecutive
 *  clauses from one speaker if another speaker waits. */
export function fairnessOrder<T extends { speakerId: string }>(
  queue: T[],
): T[] {
  if (queue.length < 4) return [...queue];
  const out: T[] = [];
  const rest = [...queue];
  while (rest.length > 0) {
    const lastTwo = out.slice(-2);
    const sameSpeakerRun = lastTwo.length === 2 &&
      lastTwo[0].speakerId === lastTwo[1].speakerId;
    let idx = 0;
    if (sameSpeakerRun && rest[0].speakerId === lastTwo[0].speakerId) {
      const other = rest.findIndex((q) => q.speakerId !== lastTwo[0].speakerId);
      if (other > 0) idx = other;
    }
    out.push(rest.splice(idx, 1)[0]);
  }
  return out;
}
