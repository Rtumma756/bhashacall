/**
 * translate-chain.ts — Groq -> OpenRouter ERNIE -> Gemini Flash
 * text-translation fallback (Dec 5, 2026; Gemini leg Dec 6).
 * Pure: no Next.js, no env reads, no DOM — the route passes
 * keys + a fetch, so this is unit-testable with stubbed fetch
 * (tests/unit/translate-chain.test.mjs).
 *
 * Chain (JusTalk text translation — the same route serves the
 * Groq-session translate path AND the lag-rescue path, so one
 * fallback here covers both):
 *   1. Groq gpt-oss-120b (the proven path; ~0.5-1 s/turn).
 *   2. OpenRouter ERNIE 5.5 Flash (free, 1,000/day) — the phase-2
 *      verified base: 6/6 clean meaning-based Telugu/Hindi turns
 *      live at max_tokens 1000, 1.2-3.3 s/turn.
 *   3. Gemini 3.5 Flash-Lite (lib/gemini-client.ts) — the Dec 6 leg.
 *      A genuinely separate provider (Google) with its own rate
 *      limits, so one provider going down no longer kills
 *      translation. Free of charge on the Gemini API free tier
 *      (no billing); reported limits ~5 RPM / 20 RPD, so it sits
 *      LAST and only fires when both earlier legs fail.
 *   4. (Client) Web Speech — the route reports rate_limited /
 *      unavailable and the page advances the chain.
 *
 * Each leg is skipped when its key is absent (never called with
 * an empty key): the route 503s only when NO leg has a key, so
 * a missing Groq key no longer kills the ERNIE/Gemini legs.
 *
 * forceGemini (UAT only): TRANSLATE_FORCE_GEMINI=1 on the
 * route skips Groq + ERNIE so a live turn can be proven via
 * Gemini without waiting for the earlier legs to fail. Off by
 * default; never set it in production outside a UAT window —
 * it burns the thin Gemini free quota (20 req/day reported)
 * on every turn.
 *
 * ERNIE is a reasoning model: it needs max_tokens 1000 and the
 * same strict output-only prompt, or the reasoning budget eats the
 * answer (at 300 tokens it returned empty on 2 of 6 turns).
 * An empty ERNIE answer counts as a failure — reasoning starved —
 * never as a translation: ERNIE only runs when Groq already
 * failed, so an empty answer on a real sentence is far more
 * likely starvation than non-speech (non-speech is answered
 * empty by Groq at layer 1 and never reaches ERNIE).
 * Dec 10 (guest-stall fix): the same rule now applies to GROQ
 * itself — an empty Groq answer is starvation, never a
 * successful empty translation (the live probe proved it on a
 * real guest sentence). The old "empty = non-speech success"
 * contract returned the empty answer as a 200 success, which
 * the Groq fallback session silently dropped: no fallback, no
 * failure, turn stuck at "Translating…" forever.
 *
 * Rate-limit rule: if ANY layer was rate-limited, the result
 * is rate_limited — the client advances to Web Speech instead of
 * spinning on a throttled chain. A throttled model is reported
 * inconclusive by the live suite, never red.
 *
 * Per-leg timeout (Dec 6): each leg gets LEG_TIMEOUT_MS (4 s)
 * — a leg that hasn't answered is abandoned and the chain
 * falls through to the next leg, instead of a slow leg
 * stalling the whole turn. The Dec 6 live baseline (parent
 * probes, 00:58–1:00 a.m.) was 6/6 correct but 3.9–10.7 s per
 * turn via Groq, against the proven ~0.5–1 s/turn bar — the
 * two ~10 s turns would trip the 6 s in-call lag watchdog,
 * and the rescue calls the same route, so without a timeout
 * the rescue stalls on the same slow leg. Groq's bar is
 * ~0.5–1 s and ERNIE proved 1.2–3.3 s, so 4 s is generous
 * for every leg and bounds the worst case (3 legs x 4 s).
 * A timeout is a plain failure (never rate_limited): the
 * next leg is tried, and only when all three time out does
 * the chain report unavailable.
 */

import { geminiTranslateText } from "./gemini-client";
import { isReasoningEffortRejection } from "./v5-latency";

export const GROQ_TRANSLATE_URL = "https://api.groq.com/openai/v1/chat/completions";
export const GROQ_TRANSLATE_MODEL = "openai/gpt-oss-120b";
export const OPENROUTER_TRANSLATE_URL = "https://openrouter.ai/api/v1/chat/completions";
export const OPENROUTER_ERNIE_MODEL = "baidu/ernie-5.5-flash-preview:free";
/** ERNIE's total token budget (reasoning + answer share it). */
export const OPENROUTER_ERNIE_MAX_TOKENS = 1000;
/** A leg that hasn't answered in this long is abandoned and
 * the chain falls through to the next leg (see header). */
export const LEG_TIMEOUT_MS = 4000;
/** R15 server/client deadline alignment (TESTER-R14 HIGH):
 * client translate abort is 8000 ms (TRANSLATE_LEG_TIMEOUT_MS)
 * and client ASR abort 6000 ms, but the server capped every
 * translate leg at 4000 ms with up to 3 sequential reroutes
 * (12 s server vs 8 s client — leg 3 could start after the
 * client gave up, spending quota on a dead request) and both
 * transcribe routes aborted upstream at 4000 ms. Now the
 * WHOLE chain (all reroutes) fits inside the client abort:
 * total budget 7500 ms, each leg's slice reserves time for
 * later legs, fast failures (429) leave the slow leg most of
 * the budget (Gemini measured 1.66-7.68 s), and no leg starts
 * with too little budget to answer. Transcribe upstream
 * 5500 ms < 6000 ms client, leaving response headroom. */
export const TRANSLATE_CHAIN_BUDGET_MS = 7500;
export const TRANSLATE_CLIENT_ABORT_MS = 8000;
export const TRANSCRIBE_UPSTREAM_TIMEOUT_MS = 5500;
export const ASR_CLIENT_ABORT_MS = 6000;
/** Minimum slice worth starting a leg for (production scale). */
export const TRANSLATE_MIN_LEG_SLICE_MS = 400;
export function planLegTimeoutMs(input: {
  remainingMs: number; legsAfter: number;
  totalBudgetMs?: number; legTimeoutMs?: number;
}): number {
  const total = input.totalBudgetMs ?? TRANSLATE_CHAIN_BUDGET_MS;
  const reservePerLeg = Math.min(1500, total / 5);
  const slice = input.remainingMs -
    Math.max(0, input.legsAfter) * reservePerLeg;
  const capped = input.legTimeoutMs !== undefined
    ? Math.min(slice, input.legTimeoutMs) : slice;
  return Math.max(0, Math.min(capped, input.remainingMs));
}

/**
 * Run one leg with the hard timeout: the fetch is aborted at
 * the deadline AND the race resolves even when the fetch
 * ignores the signal (a stubbed fetch in tests never
 * settles) — so a leg can never stall the turn past the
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

export type TranslateVia = "groq" | "ernie" | "gemini";

/** Round 4 structural guard: ranked leg verdict (see
 * lib/v4-translate LegValidation). Soft = coverage-only,
 * eligible at exhaustion; hard = transliteration, never shown.
 * A plain string reason is a hard rejection (legacy). */
export interface LegValidation { reason: string; score: number; hard: boolean }

export type TranslateResult =
  | {
      ok: true;
      translated: string;
      via: TranslateVia;
      coverageFallback?: { reason: string; score: number };
    }
  | {
      ok: false;
      error: "rate_limited" | "unavailable";
      status: number;
      /** Dec 6 UAT: which leg was throttled (if any) — the route
       * cools that leg down instead of re-hitting it on every
       * turn. Absent when nothing was rate-limited. */
      rateLimitedLeg?: TranslateVia;
    };

export interface TranslateChainOpts {
  /** The meaning-first, output-only system prompt (built by the route). */
  systemPrompt: string;
  userText: string;
  groqKey: string | null;
  openRouterKey: string | null;
  /** The Gemini leg's key (the Live session's GEMINI_API_KEY) —
   * null skips the leg, exactly like the other legs. */
  geminiKey?: string | null;
  /** Speaker's selected language (hi/te/gu/en) — anchored into
   * the Gemini leg's prompt (QA D5: was dead code, never passed). */
  speakerLang?: string;
  /** UAT only: skip Groq + ERNIE so a turn proves via Gemini. */
  forceGemini?: boolean;
  /** Per-leg timeout cap override (tests; JTCE reroute slice). */
  legTimeoutMs?: number;
  /** R15: total chain budget across ALL legs/reroutes in this
   * call. Default TRANSLATE_CHAIN_BUDGET_MS (< client abort). */
  totalBudgetMs?: number;
  /** Tests only — defaults to the global fetch. */
  fetchFn?: typeof fetch;
  /** Dec 16 coverage/transliteration guard (see v4-translate). */
  validate?: (translated: string) => string | LegValidation | null;
  /** JTCE round 2 leg-pool rotation: order legs try in.
   *  Default legacy Groq→ERNIE→Gemini unchanged; speaker mode
   *  passes Gemini→ERNIE→Groq (Groq fallback only, Boost B). */
  legOrder?: TranslateVia[];
  /** JTCE round 2: per-leg outcome for cooldown registry. */
  onLegOutcome?: (leg: TranslateVia, outcome: {
    ok: boolean; rateLimited: boolean; status?: number;
  }) => void;
}

type LayerOutcome =
  | { ok: true; translated: string }
  | { ok: false; rateLimited: boolean };

function parseContent(data: unknown): string | null {
  const content =
    data && typeof data === "object" && "choices" in data
      ? (data as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message
          ?.content
      : undefined;
  return typeof content === "string" ? content.trim() : null;
}

async function callChatCompletions(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<{ status: number; data: unknown } | { thrown: true }> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch {
    return { thrown: true };
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* a non-JSON upstream body is a failure, not a translation */
  }
  return { status: res.status, data };
}

async function tryGroq(
  systemPrompt: string,
  userText: string,
  groqKey: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<LayerOutcome> {
  // Dec 11 latency-first: reasoning_effort "low" on gpt-oss
  // (same as lib/v4-trial.ts) — the default medium reasoning
  // spends wall time thinking before translating a call
  // sentence. A 400 on the parameter retries once without it,
  // so a parameter rejection never costs the Groq leg.
  const r = await runWithTimeout(async (signal) => {
    for (const withEffort of [true, false]) {
      const attempt = await callChatCompletions(
        GROQ_TRANSLATE_URL,
        groqKey,
        {
          model: GROQ_TRANSLATE_MODEL,
          temperature: 0.2,
          max_completion_tokens: 512,
          ...(withEffort ? { reasoning_effort: "low" } : {}),
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userText },
          ],
        },
        fetchFn,
        signal,
      );
      // D7: retry sans param only when the 400 names it.
      if (
        !("thrown" in attempt) &&
        withEffort &&
        isReasoningEffortRejection(attempt.status, attempt.data)
      ) {
        continue;
      }
      return attempt;
    }
    return { thrown: true as const };
  }, timeoutMs);
  if (r === null) return { ok: false, rateLimited: false };
  if ("thrown" in r) return { ok: false, rateLimited: false };
  if (r.status !== 200) return { ok: false, rateLimited: r.status === 429 };
  // Dec 10 (guest-stall fix): a 200 with empty content is
  // reasoning starvation on REAL speech — the live probe proved
  // Groq gpt-oss-120b returns empty for the exact guest sentence
  // "One sentence I translated was there." (1 of 2 samples), and
  // the old code returned it as a 200 success, which the Groq
  // fallback session silently dropped: no fallback, no failure,
  // turn stuck. Empty now falls through to ERNIE/Gemini, like
  // tryErnie/tryGemini and groqTranslateLlama already do.
  // The old "empty = non-speech success" contract is wrong for
  // real speech: non-speech never reaches translate (the STT
  // no-speech guards drop it first — and the filler guard drops
  // filler-only turns in the engines before any leg runs).
  const translated = parseContent(r.data);
  if (!translated) return { ok: false, rateLimited: false };
  return { ok: true, translated };
}

async function tryErnie(
  systemPrompt: string,
  userText: string,
  openRouterKey: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<LayerOutcome> {
  const r = await runWithTimeout(
    (signal) =>
      callChatCompletions(
        OPENROUTER_TRANSLATE_URL,
        openRouterKey,
        {
          model: OPENROUTER_ERNIE_MODEL,
          temperature: 0.2,
          max_tokens: OPENROUTER_ERNIE_MAX_TOKENS,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userText },
          ],
        },
        fetchFn,
        signal,
      ),
    timeoutMs,
  );
  if (r === null) return { ok: false, rateLimited: false };
  if ("thrown" in r) return { ok: false, rateLimited: false };
  if (r.status !== 200) return { ok: false, rateLimited: r.status === 429 };
  const translated = parseContent(r.data);
  // Empty answer from ERNIE on a real sentence is reasoning
  // starved (phase-2 signature: reasoning tokens consumed the
  // whole budget, nothing left to answer with) — a failure,
  // never a silent empty turn.
  if (!translated) return { ok: false, rateLimited: false };
  return { ok: true, translated };
}

/**
 * translateWithFallback — Groq first, ERNIE second, Gemini
 * third. A leg with no key is skipped, never called with an
 * empty key; the route 503s only when no leg has a key at all.
 */
export async function translateWithFallback(opts: TranslateChainOpts): Promise<TranslateResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const totalBudgetMs = opts.totalBudgetMs ?? TRANSLATE_CHAIN_BUDGET_MS;
  const deadlineMs = Date.now() + totalBudgetMs;
  let sawRateLimit = false;
  let rateLimitedLeg: TranslateVia | undefined;
  // Round 4 exhaustion ranking: soft coverage candidates are
  // kept; any upstream failure / hard rejection blocks the pick
  // (every attempted leg must fail ONLY coverage).
  let nonCoverageFailure = false;
  const candidates: Array<{ text: string; via: TranslateVia; score: number; reason: string }> = [];
  const accept = (outcome: LayerOutcome, via: TranslateVia): TranslateResult | null => {
    if (outcome.ok === true) {
      const verdict = opts.validate?.(outcome.translated) ?? null;
      if (!verdict) return { ok: true, translated: outcome.translated, via };
      const v: LegValidation = typeof verdict === "string"
        ? { reason: verdict, score: Number.POSITIVE_INFINITY, hard: true }
        : verdict;
      if (v.hard) nonCoverageFailure = true;
      else candidates.push({ text: outcome.translated, via, score: v.score, reason: v.reason });
      return null;
    }
    nonCoverageFailure = true;
    if (outcome.rateLimited) {
      sawRateLimit = true;
      rateLimitedLeg = via;
    }
    return null;
  };
  const runners: Record<TranslateVia, (timeoutMs: number) =>
    Promise<LayerOutcome> | null> = {
    groq: (timeoutMs) => (!opts.forceGemini && opts.groqKey)
      ? tryGroq(opts.systemPrompt, opts.userText, opts.groqKey, fetchFn, timeoutMs)
      : null,
    ernie: (timeoutMs) => (!opts.forceGemini && opts.openRouterKey)
      ? tryErnie(opts.systemPrompt, opts.userText, opts.openRouterKey, fetchFn, timeoutMs)
      : null,
    gemini: (timeoutMs) => opts.geminiKey
      ? tryGemini(opts.systemPrompt, opts.userText, opts.geminiKey, fetchFn, timeoutMs, opts.speakerLang)
      : null,
  };
  const order: TranslateVia[] = opts.legOrder && opts.legOrder.length > 0
    ? [...new Set(opts.legOrder)]
    : ["groq", "ernie", "gemini"];
  // Legs that can actually run (key present) count for reserve.
  const runnable = order.filter((leg) =>
    leg === "groq" ? (!opts.forceGemini && !!opts.groqKey)
    : leg === "ernie" ? (!opts.forceGemini && !!opts.openRouterKey)
    : !!opts.geminiKey);
  for (let idx = 0; idx < order.length; idx++) {
    const leg = order[idx];
    const remainingMs = deadlineMs - Date.now();
    const legsAfter = runnable.filter(
      (l) => order.indexOf(l) > idx).length;
    const sliceMs = planLegTimeoutMs({
      remainingMs, legsAfter, totalBudgetMs,
      legTimeoutMs: opts.legTimeoutMs,
    });
    // R15 reroute budget: never start (or spend) a leg that
    // cannot answer inside the client abort.
    const minSlice = Math.min(TRANSLATE_MIN_LEG_SLICE_MS,
      totalBudgetMs / 10,
      opts.legTimeoutMs ?? TRANSLATE_MIN_LEG_SLICE_MS);
    if (sliceMs < minSlice) break;
    const run = runners[leg](sliceMs);
    if (!run) continue;
    const outcome = await run;
    opts.onLegOutcome?.(leg, {
      ok: outcome.ok === true,
      rateLimited: outcome.ok === false && outcome.rateLimited,
      status: outcome.ok === false && outcome.rateLimited ? 429 : undefined,
    });
    const done = accept(outcome, leg);
    if (done) return done;
  }
  if (!nonCoverageFailure && candidates.length > 0) {
    const pick = candidates.reduce((best, c) => (c.score < best.score ? c : best));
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
  };
}

async function tryGemini(
  systemPrompt: string,
  userText: string,
  geminiKey: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  speakerLang?: string,
): Promise<LayerOutcome> {
  const r = await runWithTimeout(
    (signal) =>
      geminiTranslateText({ apiKey: geminiKey, systemPrompt, userText, fetchFn, signal, speakerLang }),
    timeoutMs,
  );
  if (r === null) return { ok: false, rateLimited: false };
  if (r.ok === false) return { ok: false, rateLimited: r.rateLimited };
  // An empty Gemini answer on real input is a failure (same
  // reasoning as ERNIE): Gemini only runs when Groq + ERNIE
  // already failed, so empty here is starvation, not
  // non-speech (non-speech is answered empty by Groq at
  // layer 1 and never reaches Gemini).
  if (!r.text.trim()) return { ok: false, rateLimited: false };
  return { ok: true, translated: r.text };
}
