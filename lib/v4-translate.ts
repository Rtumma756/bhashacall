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
 * - Arm A (gemini-3.5-flash DIRECT) is DEAD and is NOT in this
 *   chain: 5/26, 21× 429 RESOURCE_EXHAUSTED, successes up to 43 s
 *   (§16.5). It must not appear anywhere in the V4 path — this
 *   module never calls the direct Gemini endpoint, and the unit
 *   test proves it by asserting the only hosts fetched are
 *   api.groq.com and openrouter.ai.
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
import { groqTranslateLlama, groqTranslateLlamaStream } from "./v4-trial";

export const V4_LEG_TIMEOUT_MS = 4000;

/** Which leg served the turn — the page names the fallback
 * plainly (QUALITY-BAR item 46). */
export type V4TranslateVia = "groq-b" | "openrouter-d";

export type V4TranslateResult =
  | { ok: true; translated: string; via: V4TranslateVia }
  | {
      ok: false;
      error: "rate_limited" | "unavailable";
      status: number;
      rateLimitedLeg?: V4TranslateVia;
      /** Dec 13 parity: per-leg upstream status/detail so a
       * rescue 502/429 is diagnosable (quota vs shape). */
      detail?: string;
    };

export interface V4TranslateOpts {
  /** The meaning-first, output-only system prompt (built by the route). */
  systemPrompt: string;
  userText: string;
  groqKey: string | null;
  openRouterKey: string | null;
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

/**
 * translateV4 — Arm B first, Arm D second. A leg with no key is
 * skipped, never called with an empty key; the route 503s only
 * when no leg has a key at all. An empty answer from either leg
 * on real input is a failure (reasoning starved), never a silent
 * empty turn. Rate-limited on any leg reports rate_limited.
 */
export async function translateV4(opts: V4TranslateOpts): Promise<V4TranslateResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.legTimeoutMs ?? V4_LEG_TIMEOUT_MS;
  let sawRateLimit = false;
  let rateLimitedLeg: V4TranslateVia | undefined;
  const legDetails: string[] = [];

  if (opts.groqKey) {
    const b = await runWithTimeout(
      (signal) =>
        groqTranslateLlama({
          apiKey: opts.groqKey as string,
          systemPrompt: opts.systemPrompt,
          userText: opts.userText,
          fetchFn,
          signal,
        }),
      timeoutMs,
    );
    if (b !== null && b.ok && b.text.trim()) {
      return { ok: true, translated: b.text, via: "groq-b" };
    }
    if (b !== null && b.ok && !b.text.trim()) {
      // Empty B answer on real input: starvation, not non-speech
      // — fall through to D (do not return it as a translation).
    } else if (b !== null && !b.ok) {
      sawRateLimit = b.rateLimited;
      if (b.rateLimited) rateLimitedLeg = "groq-b";
      legDetails.push(`groq-b:${b.status ?? "thrown"}${b.errorDetail ? ` ${b.errorDetail}` : ""}`);
    }
    // b === null is a timeout: plain failure, fall through to D.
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
      return { ok: true, translated: d.text, via: "openrouter-d" };
    }
    if (d !== null && !d.ok) {
      sawRateLimit = sawRateLimit || d.rateLimited;
      if (d.rateLimited) rateLimitedLeg = "openrouter-d";
      legDetails.push(`openrouter-d:${d.status ?? "thrown"}${d.errorDetail ? ` ${d.errorDetail}` : ""}`);
    }
    // Empty D answer: starvation — a failure, never a translation.
  }

  return {
    ok: false,
    error: sawRateLimit ? "rate_limited" : "unavailable",
    status: sawRateLimit ? 429 : 502,
    ...(rateLimitedLeg ? { rateLimitedLeg } : {}),
    ...(legDetails.length ? { detail: legDetails.join("; ").slice(0, 300) } : {}),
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
  let deltasOut = 0;
  const legDetails: string[] = [];

  if (opts.groqKey) {
    const b = await runWithTimeout(
      (signal) =>
        groqTranslateLlamaStream({
          apiKey: opts.groqKey as string,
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
      return { ok: true, translated: b.text, via: "groq-b" };
    }
    if (b !== null && !b.ok) {
      sawRateLimit = b.rateLimited;
      if (b.rateLimited) rateLimitedLeg = "groq-b";
    }
    // b === null is a leg timeout (the abort may land mid-stream
    // after deltas went out — same reset rule below).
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
      if (deltasOut > 0) opts.onReset();
      opts.onDelta(d.text);
      return { ok: true, translated: d.text, via: "openrouter-d" };
    }
    if (d !== null && !d.ok) {
      sawRateLimit = sawRateLimit || d.rateLimited;
      if (d.rateLimited) rateLimitedLeg = "openrouter-d";
      legDetails.push(`openrouter-d:${d.status ?? "thrown"}${d.errorDetail ? ` ${d.errorDetail}` : ""}`);
    }
  }

  return {
    ok: false,
    error: sawRateLimit ? "rate_limited" : "unavailable",
    status: sawRateLimit ? 429 : 502,
    ...(rateLimitedLeg ? { rateLimitedLeg } : {}),
    ...(legDetails.length ? { detail: legDetails.join("; ").slice(0, 300) } : {}),
  };
}
