/**
 * translate-chain.ts — Gemini-only text translation (V1, Dec 6, 2026).
 * Pure: no Next.js, no env reads, no DOM — the route passes the
 * key + a fetch, so this is unit-testable with stubbed fetch
 * (tests/unit/translate-chain.test.mjs).
 *
 * V1 has ONE leg: Gemini 3.5 Flash-Lite (lib/gemini-client.ts)
 * on the Live session's GEMINI_API_KEY. NO Groq gpt-oss-120b,
 * NO OpenRouter ERNIE, NO Web Speech after it. If Gemini fails,
 * the result is rate_limited (429) or unavailable (502) and the
 * caller shows it plainly — the turn is never silently served
 * by another engine.
 *
 * Per-leg timeout: LEG_TIMEOUT_MS (4 s) — a Gemini call that
 * hasn't answered is abandoned. A timeout is a plain failure
 * (never rate_limited). An empty Gemini answer on real input
 * is a failure (never a silent empty turn): non-speech input
 * is answered empty by the transcribe step and never reaches
 * translation.
 *
 * Free-tier note: Flash-Lite REST is reported ~5 RPM / ~20 RPD,
 * so every turn burns the thin quota — failures surface instead
 * of retrying in a loop.
 */

import { geminiTranslateText } from "./gemini-client";

/** A Gemini call that hasn't answered in this long is abandoned. */
export const LEG_TIMEOUT_MS = 4000;

/**
 * Run one call with the hard timeout: the fetch is aborted at
 * the deadline AND the race resolves even when the fetch
 * ignores the signal (a stubbed fetch in tests never
 * settles) — so a call can never stall the turn past the
 * timeout. Returns null on timeout.
 */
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

export type TranslateVia = "gemini";

export type TranslateResult =
  | { ok: true; translated: string; via: TranslateVia }
  | {
      ok: false;
      error: "rate_limited" | "unavailable";
      status: number;
      /** Which leg was throttled (if any) — only "gemini"
       * exists in V1. Absent when nothing was rate-limited. */
      rateLimitedLeg?: TranslateVia;
    };

export interface TranslateChainOpts {
  /** The meaning-first, output-only system prompt (built by the route). */
  systemPrompt: string;
  userText: string;
  /** The Gemini leg's key (the Live session's GEMINI_API_KEY) —
   * null means no leg at all (the route 503s before calling). */
  geminiKey?: string | null;
  /** Tests only — per-leg timeout override (default LEG_TIMEOUT_MS). */
  legTimeoutMs?: number;
  /** Tests only — defaults to the global fetch. */
  fetchFn?: typeof fetch;
}

/**
 * translateViaGemini — the single Gemini leg. A missing key
 * returns unavailable (the route guards this first); a 429
 * returns rate_limited so the route can cool the leg down.
 */
export async function translateViaGemini(opts: TranslateChainOpts): Promise<TranslateResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.legTimeoutMs ?? LEG_TIMEOUT_MS;
  if (!opts.geminiKey) {
    return { ok: false, error: "unavailable", status: 502 };
  }
  const r = await runWithTimeout(
    (signal) =>
      geminiTranslateText({
        apiKey: opts.geminiKey as string,
        systemPrompt: opts.systemPrompt,
        userText: opts.userText,
        fetchFn,
        signal,
      }),
    timeoutMs,
  );
  if (r === null) return { ok: false, error: "unavailable", status: 502 };
  if (!r.ok) {
    return r.rateLimited
      ? { ok: false, error: "rate_limited", status: 429, rateLimitedLeg: "gemini" }
      : { ok: false, error: "unavailable", status: 502 };
  }
  if (!r.text.trim()) return { ok: false, error: "unavailable", status: 502 };
  return { ok: true, translated: r.text, via: "gemini" };
}

/** Back-compat alias — V1's only translation path. */
export const translateWithFallback = translateViaGemini;
