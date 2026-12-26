/**
 * v4-translate.ts — JusTalk V4 translation chain (Dec 8, 2026,
 * branch justalk-v4-trial ONLY). B → D only (V4-ENGINE-DECISION.md
 * §16.7).
 *
 * - Arm B (Groq openai/gpt-oss-120b) PRIMARY: 26/26, 600 ms median,
 *   meaning 1.85/2, free tier, no credit burn. Groq limits verified
 *   Dec 8: 30 req/min, 1,000 req/day, 8,000 tokens/min, 200,000
 *   tokens/day — plenty of headroom for call load. The Dec 14 drop
 *   to 100 req/day is UNCONFIRMED (no banner/notice on Limits,
 *   Billing, docs or Changelog) — the chain is designed against
 *   the current limits.
 * - Arm D (OpenRouter google/gemini-3.5-flash) FALLBACK: 26/26,
 *   2,379 ms median, meaning 1.92/2 (best), codeswitch closed.
 *   NOTE (Dec 8, AI Studio read): the 5 RPM / 20 RPD limit on
 *   gemini-3.5-flash is the DIRECT-API quota for the project key.
 *   Arm D routes the same model name through OpenRouter under the
 *   OpenRouter key — a different quota path, unaffected by that
 *   limit, proven 26/26 twice in the bench. Arm D stays.
 * - Arm A (gemini-3.5-flash DIRECT) stays dead (§16.5). Dec 16:
 *   Gemini Flash-LITE direct is the final-only third leg after
 *   Groq (daily RPD exhausted) + OpenRouter (null content) fail
 *   — a different model/quota path, never speculative.
 *
 * Romanized Hinglish flows: B and D both handle the codeswitch
 * turn (closed §16.5) — the chain must never return empty on it
 * (the old chain's empty-output gap is a failure here, never a
 * translation, on either leg — non-speech is answered empty by
 * the STT step and never reaches translate).
 *
 * Per-leg timeout 4 s (same bound as the old chain): a leg that
 * hasn't answered is abandoned, never stalls the turn.
 *
 * Pure: no Next.js, no env reads, no DOM — callers pass keys + a
 * fetch, so this is unit-testable with stubbed fetch
 * (tests/unit/v4-engine.test.mjs).
 */
import { openRouterTranslateText } from "./openrouter-client";
import { geminiTranslateText } from "./gemini-client";
import { groqTranslateLlama, groqTranslateLlamaStream } from "./v4-trial";
import { parseRetryAfterMs } from "./v5-latency";

export const V4_LEG_TIMEOUT_MS = 4000;

/** Which leg served the turn — the page names the fallback
 * plainly (QUALITY-BAR item 46). */
export type V4TranslateVia = "groq-b" | "openrouter-d" | "gemini-lite";

/** Round 4 structural guard: validate may return a ranked
 * verdict (lib/translation-quality coverageValidation). Soft =
 * coverage-only failure (script/transliteration clean), eligible
 * at exhaustion; hard = transliteration/foreign script, never
 * shown. A plain string reason is a hard rejection (legacy). */
export interface LegValidation { reason: string; score: number; hard: boolean }

export type V4TranslateResult =
  | {
      ok: true;
      translated: string;
      via: V4TranslateVia;
      /** Set when every leg failed only coverage and this
       * least-violating leg was shown at exhaustion. */
      coverageFallback?: { reason: string; score: number };
    }
  | {
      ok: false;
      error: "rate_limited" | "unavailable";
      status: number;
      rateLimitedLeg?: V4TranslateVia;
      /** Dec 13 parity: per-leg upstream status/detail so a
       * rescue 502/429 is diagnosable (quota vs shape). */
      detail?: string;
      /** Astra Dec 20: provider retry-after hint (ms) parsed
       * from the leg detail ("try again in 6s") — the client
       * final-429 retry waits at least this long (capped). */
      retryAfterMs?: number;
    };

export interface V4TranslateOpts {
  /** The meaning-first, output-only system prompt (built by the route). */
  systemPrompt: string;
  userText: string;
  groqKey: string | null;
  openRouterKey: string | null;
  /** Dec 16: Gemini Flash-Lite direct, FINAL turns only, after
   * Groq + OpenRouter fail (429/coverage). Never speculative. */
  geminiKey?: string | null;
  speakerLang?: string;
  /** Dec 16 coverage/transliteration guard: rejection reason for
   * a leg output inventing/dropping number/name/negation or
   * transliterating. Rejected leg falls through to the next. */
  validate?: (translated: string) => string | LegValidation | null;
  /** Tests only — per-leg timeout override (default V4_LEG_TIMEOUT_MS). */
  legTimeoutMs?: number;
  /** Tests only — defaults to the global fetch. */
  fetchFn?: typeof fetch;
  /** Dec 11: speculative partial translation — Groq ONLY. A
   * speculative call must never burn OpenRouter credit on a
   * half-spoken sentence; if Groq fails the speculation is
   * silently dropped and the authoritative final translation
   * runs the full B→D chain as today. */
  groqOnly?: boolean;
  /** Dec 20 final-429 retry: skip the Groq leg (its RPM budget
   * just refused) and serve from the alternate legs
   * (OpenRouter -> Gemini Flash-Lite) instead of re-hitting the
   * throttled leg. Ignored when Groq is the only keyed leg. */
  skipGroq?: boolean;
}

async function runWithTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

/** Dec 16: Groq daily RPD exhausted (100/100 both legs) — every
 * final re-hit Groq for a 429 before falling through. A daily-
 * limit 429 cools the Groq leg server-side (warm instance) for
 * 30 min; finals go straight to OpenRouter/Gemini Flash-Lite.
 * Plain per-minute 429s do NOT cool (they recover in seconds). */
export const GROQ_DAILY_COOLDOWN_MS = 30 * 60_000;
let groqDailyCoolUntilMs = 0;
let groqMinuteCoolUntilMs = 0;
export function isDailyRateLimit(detail?: string | null): boolean {
  return !!detail && /per day|\bRPD\b|\bTPD\b|daily/i.test(detail);
}
export function resetV4TranslateCooldownsForTest(): void {
  groqDailyCoolUntilMs = 0;
  groqMinuteCoolUntilMs = 0;
}
function noteGroqResult(b: { ok: boolean; rateLimited?: boolean; errorDetail?: string } | null): void {
  if (b && b.ok === false && b.rateLimited && isDailyRateLimit(b.errorDetail)) {
    groqDailyCoolUntilMs = Date.now() + GROQ_DAILY_COOLDOWN_MS;
  } else if (b && b.ok === false && b.rateLimited) {
    // Dec 26: per-minute 429 (10 RPM shared across every
    // phone/direction) — cool Groq for the retry-after window
    // so following finals go straight to alternate legs
    // instead of serially re-hitting the throttled leg.
    const hint = parseRetryAfterMs(b.errorDetail ?? "") ?? 6000;
    groqMinuteCoolUntilMs = Date.now() + Math.min(Math.max(hint, 2000), 15_000);
  }
}
function groqDailyCooled(): boolean {
  return Date.now() < groqDailyCoolUntilMs;
}

/** Groq key actually usable this call (skipGroq on a final-429
 * retry, unless Groq is the only leg that could serve). */
function effectiveGroqKey(opts: V4TranslateOpts): string | null {
  if (!opts.groqKey) return null;
  if (opts.skipGroq && (opts.openRouterKey || opts.geminiKey)) return null;
  if (!opts.groqOnly && Date.now() < groqMinuteCoolUntilMs && (opts.openRouterKey || opts.geminiKey)) return null;
  return opts.groqKey;
}

interface SoftCandidate { text: string; via: V4TranslateVia; score: number; reason: string }

/** Validate one leg output. "soft" records a coverage-only
 * candidate for the exhaustion ranking; "hard" (transliteration
 * / foreign script / legacy string reason) is never shown. */
function legVerdict(
  opts: V4TranslateOpts,
  via: V4TranslateVia,
  text: string,
  legDetails: string[],
  candidates: SoftCandidate[],
): "ok" | "soft" | "hard" {
  const verdict = opts.validate?.(text) ?? null;
  if (!verdict) return "ok";
  const v: LegValidation = typeof verdict === "string"
    ? { reason: verdict, score: Number.POSITIVE_INFINITY, hard: true }
    : verdict;
  legDetails.push(`${via}:coverage-guard ${v.reason}`.slice(0, 160));
  if (v.hard) return "hard";
  candidates.push({ text, via, score: v.score, reason: v.reason });
  return "soft";
}

/** Least-violating soft candidate (lowest score, earliest leg
 * on a tie), or null when the exhaustion rule does not apply:
 * every attempted leg must have failed ONLY coverage — any
 * upstream failure, empty answer, timeout, hard rejection or
 * daily-cooldown skip blocks it, and speculative groqOnly
 * never shows a coverage-failing partial as the turn. */
function exhaustionPick(
  opts: V4TranslateOpts,
  candidates: SoftCandidate[],
  hardFailure: boolean,
): SoftCandidate | null {
  // Dec 26 live call: Groq 429 / alternate-leg skip / leg
  // timeout blocked the pick, so script-clean soft-coverage
  // translations from OpenRouter/Gemini were discarded as
  // 502 and turns sat Delayed through rescue parks. A soft
  // candidate (never hard/transliteration) delivered now
  // beats no translation; score cap keeps gross violations out.
  if (opts.groqOnly || hardFailure || candidates.length === 0) return null;
  candidates = candidates.filter((c) => c.score <= 8);
  if (candidates.length === 0) return null;
  return candidates.reduce((best, c) => (c.score < best.score ? c : best));
}

type GeminiLegOutcome =
  | { kind: "ok"; text: string }
  | { kind: "soft" }
  | { kind: "hard" }
  | { kind: "fail"; rateLimited: boolean }
  | { kind: "skipped" };

async function geminiLeg(
  opts: V4TranslateOpts,
  fetchFn: typeof fetch,
  timeoutMs: number,
  legDetails: string[],
  candidates: SoftCandidate[],
): Promise<GeminiLegOutcome> {
  if (!opts.geminiKey || opts.groqOnly) return { kind: "skipped" };
  const g = await runWithTimeout(
    (signal) =>
      geminiTranslateText({
        apiKey: opts.geminiKey as string,
        systemPrompt: opts.systemPrompt,
        userText: opts.userText,
        fetchFn,
        signal,
        speakerLang: opts.speakerLang,
      }),
    timeoutMs,
  );
  if (g !== null && g.ok && g.text.trim()) {
    const verdict = legVerdict(opts, "gemini-lite", g.text, legDetails, candidates);
    if (verdict === "ok") return { kind: "ok", text: g.text };
    return verdict === "soft" ? { kind: "soft" } : { kind: "hard" };
  }
  if (g !== null && g.ok === false) {
    legDetails.push(`gemini-lite:${g.status ?? "thrown"}${g.errorDetail ? ` ${g.errorDetail}` : ""}`);
    return { kind: "fail", rateLimited: g.rateLimited };
  }
  // Timeout or empty answer: a non-coverage failure.
  return { kind: "fail", rateLimited: false };
}

/**
 * translateV4 — Arm B first, Arm D second. A leg with no key is
 * skipped, never called with an empty key; the route 503s only
 * when no leg has a key at all. An empty answer from either leg
 * on real input is a failure (reasoning starved), never a silent
 * empty turn. Rate-limited on any leg reports rate_limited.
 * Round 4: when every attempted leg fails ONLY coverage
 * (script/transliteration clean), the least-violating leg is
 * shown at exhaustion (coverageFallback) instead of leaving
 * the turn untranslated.
 */
export async function translateV4(opts: V4TranslateOpts): Promise<V4TranslateResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.legTimeoutMs ?? V4_LEG_TIMEOUT_MS;
  let sawRateLimit = false;
  let rateLimitedLeg: V4TranslateVia | undefined;
  let nonCoverageFailure = false;
  let hardFailure = false;
  const legDetails: string[] = [];
  const candidates: SoftCandidate[] = [];

  const groqKey = effectiveGroqKey(opts);
  if (opts.skipGroq && opts.groqKey && !groqKey) {
    legDetails.push(Date.now() < groqMinuteCoolUntilMs && !opts.skipGroq ? "groq-b:minute-cooldown" : "groq-b:skipped-alternate-leg");
    nonCoverageFailure = true;
  } else if (groqKey && groqDailyCooled()) {
    legDetails.push("groq-b:daily-cooldown");
    sawRateLimit = true;
    rateLimitedLeg = "groq-b";
    nonCoverageFailure = true;
  } else if (groqKey) {
    const b = await runWithTimeout(
      (signal) =>
        groqTranslateLlama({
          apiKey: groqKey,
          systemPrompt: opts.systemPrompt,
          userText: opts.userText,
          fetchFn,
          signal,
        }),
      timeoutMs,
    );
    if (b !== null && b.ok && b.text.trim()) {
      const verdict = legVerdict(opts, "groq-b", b.text, legDetails, candidates);
      if (verdict === "ok") return { ok: true, translated: b.text, via: "groq-b" };
      if (verdict === "hard") { nonCoverageFailure = true; hardFailure = true; }
    } else if (b !== null && b.ok && !b.text.trim()) {
      // Empty B answer on real input: starvation, not non-speech
      // — fall through to D (do not return it as a translation).
      nonCoverageFailure = true;
    } else if (b !== null && b.ok === false) {
      noteGroqResult(b);
      sawRateLimit = b.rateLimited;
      if (b.rateLimited) rateLimitedLeg = "groq-b";
      legDetails.push(`groq-b:${b.status ?? "thrown"}${b.errorDetail ? ` ${b.errorDetail}` : ""}`);
      nonCoverageFailure = true;
    } else {
      nonCoverageFailure = true; // timeout
    }
  }

  if (opts.openRouterKey && !opts.groqOnly) {
    const d = await runWithTimeout(
      (signal) =>
        openRouterTranslateText({
          apiKey: opts.openRouterKey as string,
          systemPrompt: opts.systemPrompt,
          userText: opts.userText,
          fetchFn,
          signal,
        }),
      timeoutMs,
    );
    if (d !== null && d.ok && d.text.trim()) {
      const verdict = legVerdict(opts, "openrouter-d", d.text, legDetails, candidates);
      if (verdict === "ok") return { ok: true, translated: d.text, via: "openrouter-d" };
      if (verdict === "hard") { nonCoverageFailure = true; hardFailure = true; }
    } else {
      if (d !== null && d.ok === false) {
        sawRateLimit = sawRateLimit || d.rateLimited;
        if (d.rateLimited) rateLimitedLeg = "openrouter-d";
        legDetails.push(`openrouter-d:${d.status ?? "thrown"}${d.errorDetail ? ` ${d.errorDetail}` : ""}`);
      }
      // Empty/timeout D answer: starvation — a failure, never a translation.
      nonCoverageFailure = true;
    }
  }

  const g = await geminiLeg(opts, fetchFn, timeoutMs, legDetails, candidates);
  if (g.kind === "ok") return { ok: true, translated: g.text, via: "gemini-lite" };
  if (g.kind === "hard") { nonCoverageFailure = true; hardFailure = true; }
  if (g.kind === "fail") {
    nonCoverageFailure = true;
    if (g.rateLimited) { sawRateLimit = true; rateLimitedLeg = "gemini-lite"; }
  }

  const pick = exhaustionPick(opts, candidates, hardFailure);
  if (pick) {
    return {
      ok: true, translated: pick.text, via: pick.via,
      coverageFallback: { reason: pick.reason, score: pick.score },
    };
  }
  return {
    ok: false,
    error: sawRateLimit ? "rate_limited" : "unavailable",
    status: sawRateLimit ? 429 : 502,
    ...(rateLimitedLeg ? { rateLimitedLeg } : {}),
    ...(legDetails.length ? { detail: legDetails.join("; ").slice(0, 300) } : {}),
    ...(sawRateLimit && parseRetryAfterMs(legDetails.join("; ")) !== null
      ? { retryAfterMs: parseRetryAfterMs(legDetails.join("; ")) as number }
      : {}),
  };
}

/**
 * translateV4Stream — Dec 11 latency-first streaming variant.
 * Groq streams deltas via onDelta as they generate; if Groq
 * fails BEFORE the first token, OpenRouter (non-streaming, as
 * today) serves the whole text as one delta. If Groq fails
 * MID-stream, onReset fires (the client keeps the partial on
 * screen) and the OpenRouter text replaces it whole. With
 * groqOnly (speculative) there is no OpenRouter leg at all.
 * Per-leg timeout bounds each leg exactly as translateV4.
 * Fix round 2 (QA NO-SHIP D5): when EVERY leg is rejected
 * (coverage guard) or fails after deltas went out, onReset
 * fires before the error return — the invented streamed text
 * is abandoned, never left standing as the turn's translation.
 * Round 4: the one exception is exhaustion ranking — when
 * every attempted leg failed ONLY coverage (script clean),
 * reset + the least-violating leg whole replaces the stream.
 */
export async function translateV4Stream(
  opts: V4TranslateOpts & {
    onDelta: (text: string) => void;
    onReset: () => void;
  },
): Promise<V4TranslateResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.legTimeoutMs ?? V4_LEG_TIMEOUT_MS;
  let sawRateLimit = false;
  let rateLimitedLeg: V4TranslateVia | undefined;
  let nonCoverageFailure = false;
  let hardFailure = false;
  let deltasOut = 0;
  const legDetails: string[] = [];
  const candidates: SoftCandidate[] = [];

  const groqKey = effectiveGroqKey(opts);
  if (opts.skipGroq && opts.groqKey && !groqKey) {
    legDetails.push(Date.now() < groqMinuteCoolUntilMs && !opts.skipGroq ? "groq-b:minute-cooldown" : "groq-b:skipped-alternate-leg");
    nonCoverageFailure = true;
  } else if (groqKey && groqDailyCooled()) {
    legDetails.push("groq-b:daily-cooldown");
    sawRateLimit = true;
    rateLimitedLeg = "groq-b";
    nonCoverageFailure = true;
  } else if (groqKey) {
    const b = await runWithTimeout(
      (signal) =>
        groqTranslateLlamaStream({
          apiKey: groqKey,
          systemPrompt: opts.systemPrompt,
          userText: opts.userText,
          fetchFn,
          signal,
          onDelta: (text) => {
            deltasOut += 1;
            opts.onDelta(text);
          },
        }),
      timeoutMs,
    );
    if (b !== null && b.ok && b.text.trim()) {
      const verdict = legVerdict(opts, "groq-b", b.text, legDetails, candidates);
      if (verdict === "ok") return { ok: true, translated: b.text, via: "groq-b" };
      if (verdict === "hard") { nonCoverageFailure = true; hardFailure = true; }
    } else {
      if (b !== null && b.ok === false) {
        noteGroqResult(b);
        sawRateLimit = b.rateLimited;
        if (b.rateLimited) rateLimitedLeg = "groq-b";
        legDetails.push(`groq-b:${b.status ?? "thrown"}${b.errorDetail ? ` ${b.errorDetail}` : ""}`);
      }
      // Empty answer or leg timeout (the abort may land
      // mid-stream after deltas went out — same reset rule).
      nonCoverageFailure = true;
    }
  }

  if (opts.openRouterKey && !opts.groqOnly) {
    const d = await runWithTimeout(
      (signal) =>
        openRouterTranslateText({
          apiKey: opts.openRouterKey as string,
          systemPrompt: opts.systemPrompt,
          userText: opts.userText,
          fetchFn,
          signal,
        }),
      timeoutMs,
    );
    if (d !== null && d.ok && d.text.trim()) {
      const verdict = legVerdict(opts, "openrouter-d", d.text, legDetails, candidates);
      if (verdict === "ok") {
        if (deltasOut > 0) opts.onReset();
        opts.onDelta(d.text);
        return { ok: true, translated: d.text, via: "openrouter-d" };
      }
      if (verdict === "hard") { nonCoverageFailure = true; hardFailure = true; }
    } else {
      if (d !== null && d.ok === false) {
        sawRateLimit = sawRateLimit || d.rateLimited;
        if (d.rateLimited) rateLimitedLeg = "openrouter-d";
        legDetails.push(`openrouter-d:${d.status ?? "thrown"}${d.errorDetail ? ` ${d.errorDetail}` : ""}`);
      }
      nonCoverageFailure = true;
    }
  }

  const g = await geminiLeg(opts, fetchFn, timeoutMs, legDetails, candidates);
  if (g.kind === "ok") {
    if (deltasOut > 0) opts.onReset();
    opts.onDelta(g.text);
    return { ok: true, translated: g.text, via: "gemini-lite" };
  }
  if (g.kind === "hard") { nonCoverageFailure = true; hardFailure = true; }
  if (g.kind === "fail") {
    nonCoverageFailure = true;
    if (g.rateLimited) { sawRateLimit = true; rateLimitedLeg = "gemini-lite"; }
  }

  const pick = exhaustionPick(opts, candidates, hardFailure);
  if (pick) {
    if (deltasOut > 0) opts.onReset();
    opts.onDelta(pick.text);
    return {
      ok: true, translated: pick.text, via: pick.via,
      coverageFallback: { reason: pick.reason, score: pick.score },
    };
  }
  // D5: all legs rejected/failed after deltas streamed — reset
  // so the abandoned (possibly invented) partial is cleared
  // client-side instead of remaining as the shown translation.
  if (deltasOut > 0) opts.onReset();
  return {
    ok: false,
    error: sawRateLimit ? "rate_limited" : "unavailable",
    status: sawRateLimit ? 429 : 502,
    ...(rateLimitedLeg ? { rateLimitedLeg } : {}),
    ...(legDetails.length ? { detail: legDetails.join("; ").slice(0, 300) } : {}),
    ...(sawRateLimit && parseRetryAfterMs(legDetails.join("; ")) !== null
      ? { retryAfterMs: parseRetryAfterMs(legDetails.join("; ")) as number }
      : {}),
  };
}
