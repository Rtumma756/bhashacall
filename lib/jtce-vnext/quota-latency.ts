/**
 * JTCE vNext — quota budget + latency scorecard (Dec 30, 2026).
 *
 * Pure: no DOM, no env, no provider. Unit-tested in node.
 *
 * Free-tier ceilings are the real architecture constraint
 * (Groq translate 10 RPM is the binding one; Dec 20 finals
 * starved behind speculative partials). vNext budgets
 * explicitly: finals/clauses ONLY spend provider quota —
 * speculation bucket = 0, permanently. A 429 goes to the
 * alternate leg immediately, never retries the same leg into
 * the same window, and the cooldown registry can always answer
 * "which leg serves the next final, and when".
 *
 * Latency: per-utterance stage timestamps, p50/p95 per
 * direction, budget verdicts vs AUDIT-DESIGN §2.11. A missing
 * stage is `unknown`, never zero — a fast caption must not
 * hide slow voice.
 */

export type QuotaStage = "asr" | "translate" | "speculation";

export interface BucketConfig {
  /** Sustained tokens per minute. */
  perMinute: number;
  burst: number;
}

export const VNEXT_QUOTA: Record<QuotaStage, BucketConfig> = {
  // Round 2 (Boost B + ChatGPT A/B): Gemini primary, Groq
  // fallback only (~100 req/day claimed). Room pool budget
  // across Gemini+ERNIE+Groq-reserve legs; per-leg caps live
  // in leg-pool.ts with labelled assumptions.
  asr: { perMinute: 12, burst: 4 },
  translate: { perMinute: 8, burst: 3 },
  // Dec 20 lesson, permanent: speculation spends NOTHING.
  speculation: { perMinute: 0, burst: 0 },
};

/** Provider caps are SHARED by the whole room (fix round 1):
 *  three phones each budgeting 8/min authorize 24/min against
 *  a 10 RPM cap. Per-phone buckets divide the shared budget
 *  by participant count, so the room total stays under cap:
 *  translate floor(8/N)/min + burst 1 each (N=3 -> 6/min +
 *  3 burst <= 10 cap in minute one), ASR floor(16/N). */
export function quotaConfigForParticipants(
  participants: number,
): Record<QuotaStage, BucketConfig> {
  const n = Math.max(1, Math.floor(participants) || 1);
  if (n === 1) return VNEXT_QUOTA;
  return {
    asr: { perMinute: Math.max(1, Math.floor(12 / n)), burst: 2 },
    translate: { perMinute: Math.max(1, Math.floor(8 / n)), burst: 1 },
    speculation: { perMinute: 0, burst: 0 },
  };
}

export class TokenBucket {
  private tokens: number;
  private lastRefillMs: number;
  private config: BucketConfig;
  constructor(
    config: BucketConfig,
    nowMs: number,
  ) {
    this.config = config;
    this.tokens = config.burst;
    this.lastRefillMs = nowMs;
  }

  private refill(nowMs: number): void {
    const elapsedMin = Math.max(0, nowMs - this.lastRefillMs) / 60_000;
    this.tokens = Math.min(
      this.config.burst,
      this.tokens + elapsedMin * this.config.perMinute,
    );
    this.lastRefillMs = nowMs;
  }

  /** Spend one token if available. Speculation (0/0) never can. */
  trySpend(nowMs: number): boolean {
    this.refill(nowMs);
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }

  available(nowMs: number): number {
    this.refill(nowMs);
    return this.tokens;
  }

  /** Tester R1 Q1: roster churn must NEVER mint tokens.
   *  Reconfigure keeps the current balance (capped at the new
   *  burst) — oscillating 2<->3 participants cannot refill. */
  reconfigure(config: BucketConfig, nowMs: number): void {
    this.refill(nowMs);
    this.config = config;
    this.tokens = Math.min(this.tokens, config.burst);
    this.lastRefillMs = nowMs;
  }

  /** ms until one token is available (Infinity when bucket is 0). */
  waitMs(nowMs: number): number {
    this.refill(nowMs);
    if (this.tokens >= 1) return 0;
    if (this.config.perMinute <= 0) return Number.POSITIVE_INFINITY;
    return ((1 - this.tokens) / this.config.perMinute) * 60_000;
  }
}

export class QuotaBudget {
  private buckets: Record<QuotaStage, TokenBucket>;
  counters = { finalsServed: 0, finalsDeferred: 0, speculationDenied: 0, coalesced: 0 };
  participants = 1;

  constructor(
    nowMs: number,
    config: Record<QuotaStage, BucketConfig> = VNEXT_QUOTA,
    participants = 1,
  ) {
    this.participants = Math.max(1, participants);
    const effective = participants > 1 ? quotaConfigForParticipants(participants) : config;
    this.buckets = {
      asr: new TokenBucket(effective.asr, nowMs),
      translate: new TokenBucket(effective.translate, nowMs),
      speculation: new TokenBucket(effective.speculation, nowMs),
    };
  }

  /** Roster grew/shrank: re-divide the shared cap WITHOUT
   *  minting (tester R1 Q1) — balances carry over, capped. */
  setParticipants(participants: number, nowMs: number): void {
    const n = Math.max(1, Math.floor(participants) || 1);
    if (n === this.participants) return;
    this.participants = n;
    const config = quotaConfigForParticipants(n);
    this.buckets.asr.reconfigure(config.asr, nowMs);
    this.buckets.translate.reconfigure(config.translate, nowMs);
    this.buckets.speculation.reconfigure(config.speculation, nowMs);
  }

  clear(nowMs: number): void {
    this.counters = { finalsServed: 0, finalsDeferred: 0, speculationDenied: 0, coalesced: 0 };
    const config = quotaConfigForParticipants(this.participants);
    this.buckets = {
      asr: new TokenBucket(config.asr, nowMs),
      translate: new TokenBucket(config.translate, nowMs),
      speculation: new TokenBucket(config.speculation, nowMs),
    };
  }

  /**
   * May this work spend provider quota? Finals/clauses draw on
   * their stage bucket; speculation is always denied in vNext
   * mode, so it can never starve a finished turn.
   */
  authorize(stage: QuotaStage, nowMs: number): { allowed: boolean; waitMs: number } {
    if (stage === "speculation") {
      this.counters.speculationDenied += 1;
      return { allowed: false, waitMs: Number.POSITIVE_INFINITY };
    }
    const allowed = this.buckets[stage].trySpend(nowMs);
    if (allowed) this.counters.finalsServed += 1;
    else this.counters.finalsDeferred += 1;
    return { allowed, waitMs: allowed ? 0 : this.buckets[stage].waitMs(nowMs) };
  }

  /**
   * Under quota pressure, short clauses coalesce into one
   * translate call instead of queueing behind the bucket.
   */
  shouldCoalesce(pendingClauses: number, nowMs: number): boolean {
    const coalesce =
      pendingClauses >= 2 && this.buckets.translate.available(nowMs) < 1;
    if (coalesce) this.counters.coalesced += 1;
    return coalesce;
  }
}

/**
 * Budget math check: worst-case sustained translate demand at
 * N speakers × clause rate must stay under the provider cap.
 * Returns demand RPM and whether it fits.
 */
export function quotaDemandCheck(input: {
  speakers: number;
  clausesPerSpeakerPerMinute: number;
  providerCapRpm: number;
}): { demandRpm: number; fits: boolean } {
  const demandRpm = input.speakers * input.clausesPerSpeakerPerMinute;
  return { demandRpm, fits: demandRpm <= input.providerCapRpm };
}

/* ------------------------------------------------------------------ */
/* Leg cooldowns: one place that answers "next leg, and when"         */
/* ------------------------------------------------------------------ */

export class LegCooldowns {
  private cooledUntil = new Map<string, number>();

  /** Record a leg failure. 429 cools for retry-after (capped);
   *  deterministic shape refusals cool briefly (fail fast to
   *  the next leg, never burn the retry budget in silence). */
  cool(leg: string, nowMs: number, opts: { status?: number; retryAfterMs?: number }): void {
    let coolMs = 5_000;
    // Round 2: 429 cooldown at least 60 s (never retry into
    // the same window); retry-after honoured above that.
    if (opts.status === 429) {
      coolMs = Math.min(Math.max(opts.retryAfterMs ?? 60_000, 60_000), 300_000);
    }
    else if (opts.status === 502) coolMs = 60_000;
    else if (opts.status !== undefined && opts.status >= 400 && opts.status < 500) {
      coolMs = 2_000;
    }
    this.cooledUntil.set(leg, nowMs + coolMs);
  }

  isCooled(leg: string, nowMs: number): boolean {
    return (this.cooledUntil.get(leg) ?? 0) > nowMs;
  }

  /**
   * Pick the next leg for a final: first uncooled leg in the
   * fixed order. On 429 the failed leg is never retried into
   * the same window — the alternate serves THIS clause.
   * Returns null only when every leg is cooled, with the
   * earliest recovery time.
   */
  nextLeg(
    order: string[],
    nowMs: number,
  ): { leg: string } | { leg: null; retryAtMs: number } {
    for (const leg of order) {
      if (!this.isCooled(leg, nowMs)) return { leg };
    }
    const retryAtMs = Math.min(...order.map((l) => this.cooledUntil.get(l) ?? nowMs));
    return { leg: null, retryAtMs };
  }
}

/** Fixed fallback orders (AUDIT-DESIGN §2.8). Every engagement
 *  is named on screen + in the envelope (`servedBy`). */
/** Gemini primary, Groq fallback only (Boost B). Live
 *  Translate is A/B only until TE/GU verified (ChatGPT). */
export const ASR_LEG_ORDER = ["gemini-transcribe", "groq-whisper", "web-speech"] as const;
export const TRANSLATE_LEG_ORDER = ["gemini-flash-lite", "openrouter-ernie", "groq"] as const;

/* ------------------------------------------------------------------ */
/* Latency scorecard                                                  */
/* ------------------------------------------------------------------ */

export type LatencyStageName =
  | "onset"
  | "firstCaption"
  | "clauseFinal"
  | "translationHeld"
  | "voiceStart"
  | "receipt";

export interface UtteranceLatency {
  utteranceId: string;
  /** e.g. "te->en" — each direction is its own result. */
  direction: string;
  servedBy?: string;
  stages: Partial<Record<LatencyStageName, number>>;
}

/** Chosen budgets (stricter compatible: Track C + Boost):
 *  caption <=600, held/committed p50<=1200 p95<=1500,
 *  voice <=2000. */
export const LATENCY_BUDGETS_MS = {
  firstCaption: { p50: 600, p95: 600 },
  translationHeldFromClauseEnd: { p50: 1_200, p95: 1_500 },
  voiceStartFromClauseEnd: { p50: 1_600, p95: 2_000 },
} as const;

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export interface DirectionScorecard {
  direction: string;
  utterances: number;
  firstCaptionMs: { p50: number | null; p95: number | null; unknown: number; pass: boolean | null };
  translationHeldMs: { p50: number | null; p95: number | null; unknown: number; pass: boolean | null };
  voiceStartMs: { p50: number | null; p95: number | null; unknown: number; pass: boolean | null };
  servedBy: Record<string, number>;
}

function stageDeltas(
  rows: UtteranceLatency[],
  from: LatencyStageName,
  to: LatencyStageName,
): { values: number[]; unknown: number } {
  const values: number[] = [];
  let unknown = 0;
  for (const row of rows) {
    const a = row.stages[from];
    const b = row.stages[to];
    if (a === undefined || b === undefined) {
      unknown += 1;
      continue;
    }
    // Stage order enforced: a negative delta is a clock/order
    // bug, counted unknown rather than averaged in as speed.
    if (b < a) {
      unknown += 1;
      continue;
    }
    values.push(b - a);
  }
  return { values, unknown };
}

function score(
  rows: UtteranceLatency[],
  from: LatencyStageName,
  to: LatencyStageName,
  budget: { p50: number; p95: number },
): DirectionScorecard["firstCaptionMs"] {
  const { values, unknown } = stageDeltas(rows, from, to);
  const p50 = percentile(values, 50);
  const p95 = percentile(values, 95);
  // Unknowns dominate -> verdict UNKNOWN, never pass (fix
  // round 1: 19/20 stages unknown previously "passed").
  const unknownDominates = unknown > values.length;
  return {
    p50,
    p95,
    unknown,
    pass:
      p50 === null || p95 === null || unknownDominates
        ? null
        : p50 <= budget.p50 && p95 <= budget.p95,
  };
}

/** Per-direction scorecard vs §2.11 budgets. Unknowns counted,
 *  never zero-filled. */
export function latencyScorecard(rows: UtteranceLatency[]): DirectionScorecard[] {
  const byDirection = new Map<string, UtteranceLatency[]>();
  for (const row of rows) {
    const list = byDirection.get(row.direction) ?? [];
    list.push(row);
    byDirection.set(row.direction, list);
  }
  return [...byDirection.entries()].map(([direction, dirRows]) => {
    const servedBy: Record<string, number> = {};
    for (const row of dirRows) {
      const leg = row.servedBy ?? "unknown";
      servedBy[leg] = (servedBy[leg] ?? 0) + 1;
    }
    return {
      direction,
      utterances: dirRows.length,
      firstCaptionMs: score(dirRows, "onset", "firstCaption", LATENCY_BUDGETS_MS.firstCaption),
      translationHeldMs: score(
        dirRows,
        "clauseFinal",
        "translationHeld",
        LATENCY_BUDGETS_MS.translationHeldFromClauseEnd,
      ),
      voiceStartMs: score(
        dirRows,
        "clauseFinal",
        "voiceStart",
        LATENCY_BUDGETS_MS.voiceStartFromClauseEnd,
      ),
      servedBy,
    };
  });
}

/** One-line diagnostics naming serving engine + direction +
 *  stage timings for the on-screen diag pill. */
export function latencyDiagLine(row: UtteranceLatency): string {
  const delta = (from: LatencyStageName, to: LatencyStageName): string => {
    const a = row.stages[from];
    const b = row.stages[to];
    return a === undefined || b === undefined || b < a ? "?" : `${b - a}ms`;
  };
  return (
    `JTCE vNext · ${row.servedBy ?? "engine?"} · ${row.direction} · ` +
    `caption ${delta("onset", "firstCaption")} · ` +
    `translation ${delta("clauseFinal", "translationHeld")} · ` +
    `voice ${delta("clauseFinal", "voiceStart")}`
  );
}

/* ------------------------------------------------------------------ */
/* On-screen reading hold (Rakesh Dec 30: "holding the translation   */
/* for person to read and understand on screen")                      */
/* ------------------------------------------------------------------ */

export const HOLD_FLOOR_MS = 4_000;
/** R3 HOLD2: no fixed cap — cap scales at 400 ms/word so a
 *  100-word line holds 40 s, never 150 ms/word. */
export const HOLD_CAP_MS = Number.POSITIVE_INFINITY;

/** Hold: max(4s, 2.5s + 0.35s/word, 0.4s/word), uncapped
 *  for long lines. A 10-word line holds 6 s. */
export function readingHoldMs(text: string): number {
  const words = Math.max(
    text.trim().split(/\s+/).filter(Boolean).length,
    Math.ceil([...text.trim()].length / 6));
  const scaled = Math.max(2_500 + 350 * words, 400 * words);
  return Math.round(Math.max(HOLD_FLOOR_MS, scaled));
}

export interface HeldLine {
  text: string;
  shownAtMs: number;
  holdUntilMs: number;
}

/**
 * Display hold state model: the latest line stays; the
 * previous line is retained visible until its reading hold
 * expires — no blink, disappear or shrink when a new turn
 * lands. Box geometry is fixed by participant count (room.ts),
 * so retention never resizes anything.
 */
export class DisplayHold {
  private lines: Array<HeldLine & { id: number }> = [];
  private nextId = 1;

  show(text: string, atMs: number): HeldLine {
    // Every show is its own line instance (fix round 1): a
    // genuine repeat of identical text is a second held line,
    // and rapid A,B,C keeps A until ITS hold expires instead
    // of evicting it when C lands.
    const line = {
      id: this.nextId++,
      text,
      shownAtMs: atMs,
      holdUntilMs: atMs + readingHoldMs(text),
    };
    this.lines.push(line);
    // Bound memory only by expiry + a generous cap; expiry is
    // judged at read time against the caller's clock.
    if (this.lines.length > 12) this.lines = this.lines.slice(-12);
    return line;
  }

  /** Lines visible at `atMs`: every unexpired held line in
   *  arrival order; the latest never expires on its own. */
  visibleLines(atMs: number): string[] {
    return this.lines
      .filter((line, i) => i === this.lines.length - 1 || atMs < line.holdUntilMs)
      .map((line) => line.text);
  }

  get current(): HeldLine | null {
    return this.lines[this.lines.length - 1] ?? null;
  }
  get previous(): HeldLine | null {
    return this.lines[this.lines.length - 2] ?? null;
  }

  clear(): void {
    this.lines = [];
  }
}
