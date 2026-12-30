import { NextResponse } from "next/server";
import { translateV4, translateV4Stream } from "@/lib/v4-translate";
import { guardExpensiveRoute } from "@/lib/rate-limit";
import { buildInterpreterPrompt } from "@/lib/v5-latency";
import { coverageValidation, guardTranslation, speakerGender, stripStrayTrailingToken } from "@/lib/translation-quality";
import { buildMeaningPromptSplit, checkMeaning } from "@/lib/jtce-vnext/context-engine";
import type { JtceLang } from "@/lib/jtce-vnext/envelope";
import type { Lang } from "@/lib/peer";

/**
 * POST /api/v4/translate — JusTalk V4 translation (Dec 8, 2026).
 *
 * Chain (lib/v4-translate.ts — B → D ONLY):
 *   1. Arm B: Groq openai/gpt-oss-120b (26/26, 600 ms median,
 *      meaning 1.85/2; free tier, no credit burn).
 *   2. Arm D: OpenRouter google/gemini-3.5-flash (26/26, 2,379 ms
 *      median, meaning 1.92/2 — best; burns OpenRouter credit).
 * Arm A (gemini-3.5-flash DIRECT) is DEAD and is NOT in this
 * chain: 5/26, 21× 429, successes up to 43 s (V4-TRIAL-REPORT
 * §16.5). This route never calls the direct Gemini endpoint.
 *
 * Body (JSON): { text, from, to, context? } — from/to are one of
 * hi/te/gu/en, or from is "auto" (detect the spoken language —
 * the peer may speak a different language than declared, and may
 * mix languages mid-sentence, including Romanized Hinglish — B
 * and D both handle the codeswitch turn; an empty answer on it
 * is a failure, never a translation). context is an optional
 * array of recent turn summaries ("heard => translated") so a
 * fragment translates with the sentence and conversation behind
 * it, not in isolation. Returns { translated, via, ms } — via is
 * "groq-b" or "openrouter-d", so the caller can see which leg
 * served the turn.
 *
 * The prompt is meaning-first (the same bar as the old chain):
 * preserve the meaning and essence, not word-for-word; keep the
 * speaker's tone and intent; output ONLY the translation.
 *
 * No leg has a key -> 503 { error: "not_configured" }. Rate-limited
 * (any layer) -> 429 { error: "rate_limited" }. Any other upstream
 * failure -> 502.
 */
export const dynamic = "force-dynamic";

const LANGS = new Set(["hi", "te", "gu", "en"]);
const LANG_NAME: Record<string, string> = {
  hi: "Hindi",
  te: "Telugu",
  gu: "Gujarati",
  en: "English",
};

export async function POST(req: Request): Promise<NextResponse> {
  // V5 Phase 3 (F-6, §7.10.1 layers 0–1): origin check + per-IP
  // bucket (60/hr, burst 10/min) before any provider call. The
  // `engine` body field (`v4` | `v5`) is accepted and ignored —
  // shared-route discipline (§1.3): V5 callers send it, V4
  // callers omit it, behaviour is identical for both today.
  const guard = guardExpensiveRoute(req, "v4-translate");
  if (!guard.ok) {
    return NextResponse.json({ error: guard.error }, { status: guard.status });
  }
  const groqKey = process.env.GROQ_API_KEY ?? null;
  const openRouterKey = process.env.OPENROUTER_API_KEY ?? null;
  const geminiKey = process.env.GEMINI_API_KEY ?? null;
  if (!groqKey && !openRouterKey && !geminiKey) {
    return NextResponse.json(
      { error: "not_configured", reason: "no_translate_key" },
      { status: 503 },
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad_request", reason: "json_required" }, { status: 400 });
  }
  const text =
    body && typeof body === "object" && "text" in body
      ? (body as { text?: unknown }).text
      : undefined;
  const from =
    body && typeof body === "object" && "from" in body
      ? (body as { from?: unknown }).from
      : undefined;
  const to =
    body && typeof body === "object" && "to" in body ? (body as { to?: unknown }).to : undefined;
  if (typeof text !== "string" || !text.trim() || text.length > 2000) {
    return NextResponse.json({ error: "bad_request", reason: "text_required" }, { status: 400 });
  }
  if (
    typeof from !== "string" ||
    (from !== "auto" && !LANGS.has(from)) ||
    typeof to !== "string" ||
    !LANGS.has(to)
  ) {
    return NextResponse.json({ error: "bad_request", reason: "lang_required" }, { status: 400 });
  }
  const context =
    body && typeof body === "object" && "context" in body
      ? (body as { context?: unknown }).context
      : undefined;
  const jtceMode =
    body && typeof body === "object" && "jtce" in body
      ? (body as { jtce?: unknown }).jtce
      : undefined;
  const jtce = jtceMode === "speaker" || jtceMode === "vnext";
  const contextLines = Array.isArray(context)
    ? context
        .filter((c): c is string => typeof c === "string" && !!c.trim())
        .slice(jtce ? -9 : -7)
        .map((c) => c.trim().slice(0, jtce && c.startsWith("[Names/numbers:") ? 500 : 220))
    : [];
  const contextBlock =
    contextLines.length > 0
      ? `\nConversation so far (for context only — translate ONLY the new input below, never repeat these lines):\n${contextLines.join("\n")}`
      : "";
  if (from === to) return NextResponse.json({ translated: text, via: "echo", ms: 0 });

  // Dec 13 translation-quality: the speaker's SELECTED language
  // anchors the prompt even when detection runs "auto" for
  // code-mixed speech (guest selected Gujarati, opened in
  // Hindi — the pair is still Gujarati -> Hindi). The stray
  // trailing-token guard cleans the STT input before any leg
  // sees it; guardTranslation cleans every leg's output.
  const speakerLang =
    body && typeof body === "object" && "speakerLang" in body
      ? (body as { speakerLang?: unknown }).speakerLang
      : undefined;
  const speakerName =
    typeof speakerLang === "string" && LANGS.has(speakerLang)
      ? LANG_NAME[speakerLang]
      : null;
  const cleanText = stripStrayTrailingToken(text);
  const fromName =
    from === "auto"
      ? (speakerName ?? "whatever language was spoken (it may mix languages)")
      : LANG_NAME[from];
  const toName = LANG_NAME[to];
  // Dec 11 latency-first: compact interpreter prompt. Meaning +
  // tone, pronouns/names/code-mix resolved from the both-sides
  // context, ONLY the new input translated, ONLY the translation
  // out. Shorter than the previous prompt (measured in the fix
  // report) — every prompt token is prefill latency on a live
  // call, and the context is precomputed by the page, so this
  // adds zero roundtrips.
  // JTCE round 2 opt-in: system/user split, context as data.
  const jtceSource = (from !== "auto" ? from : speakerName ? speakerLang : undefined) as JtceLang | undefined;
  const jtcePrompt = jtce && jtceSource
    ? buildMeaningPromptSplit({
        heard: cleanText, sourceLang: jtceSource, targetLang: to as JtceLang,
        contextLines, speakerGender: speakerGender(cleanText),
      })
    : null;
  const systemPrompt = jtcePrompt
    ? jtcePrompt.system
    : buildInterpreterPrompt(fromName, toName, contextBlock);
  const jtceUserText = jtcePrompt ? jtcePrompt.user : cleanText;

  // Dec 16: coverage/transliteration guard per leg — invented
  // number/name/negation or romanised pass-through rejects the
  // leg and the next leg serves the final.
  const sourceLang = (from !== "auto" ? from : speakerName ? speakerLang : undefined) as Lang | undefined;
  // Ranked verdict (round 4): soft coverage failures are
  // eligible for the least-violating-leg exhaustion pick;
  // transliteration/foreign script stays a hard rejection.
  // Speculative partials never get the pick (groqOnly in chain).
  const validate = (translated: string) => {
    const guarded = guardTranslation(translated, cleanText, to as Lang);
    if (jtce && jtceSource) {
      const meaning = checkMeaning({
        heard: cleanText, sourceLang: jtceSource,
        targetLang: to as JtceLang, candidate: guarded,
      });
      if (!meaning.ok) {
        return { reason: `meaning:${meaning.violations.join(",")}`,
          score: Number.POSITIVE_INFINITY, hard: true };
      }
    }
    return coverageValidation(guarded, cleanText, to as Lang, sourceLang);
  };
  const started = Date.now();
  const wantStream =
    !!body && typeof body === "object" && (body as { stream?: unknown }).stream === true;
  const speculative =
    !!body && typeof body === "object" && (body as { speculative?: unknown }).speculative === true;
  // Dec 20 final-429 retry: the client asks for the alternate
  // legs (skip the throttled Groq RPM budget). Finals only —
  // a speculative call never gets alternate legs.
  const alternateLeg =
    !speculative &&
    !!body && typeof body === "object" && (body as { alternateLeg?: unknown }).alternateLeg === true;
  // Astra Dec 20: provider speculative translation is 0 RPM —
  // enforced server-side too, so a stale cached client cannot
  // burn the finals budget. Interim text stays local.
  if (speculative) {
    return NextResponse.json(
      { error: "rate_limited", reason: "speculative_disabled", retryAfterMs: 60_000 },
      { status: 429, headers: { "Retry-After": "60" } },
    );
  }
  if (wantStream) {
    // Dec 11 latency-first stream mode: NDJSON events, one per
    // line — {"t":"delta","text":…} as Groq generates,
    // {"t":"reset"} if the stream dies mid-flight and the
    // OpenRouter fallback replaces it whole, then
    // {"t":"done","via":…} or {"t":"error",…}. JSON mode below
    // stays backward-compatible for rescue/other callers.
    // Speculative calls are Groq-only (never burn OpenRouter
    // credit on a half-spoken sentence).
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: Record<string, unknown>) => {
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          } catch {
            /* client went away — the leg timeout bounds the work */
          }
        };
        try {
          const result = await translateV4Stream({
            systemPrompt,
            userText: jtceUserText,
            groqKey,
            openRouterKey,
            geminiKey: speculative ? null : geminiKey,
            speakerLang: typeof speakerLang === "string" ? speakerLang : undefined,
            validate,
            fetchFn: fetch,
            groqOnly: speculative,
            skipGroq: alternateLeg,
            onDelta: (delta) => send({ t: "delta", text: delta }),
            onReset: () => send({ t: "reset" }),
          });
          if (result.ok) {
            send({
              t: "done",
              via: result.via,
              ms: Date.now() - started,
              // Dec 13: guarded final (pure target script,
              // gender, no stray token) — the client replaces
              // the streamed interim assembly with this.
              translated: guardTranslation(result.translated, cleanText, to as Lang),
              ...(result.coverageFallback
                ? { coverageFallback: result.coverageFallback.reason }
                : {}),
            });
          } else {
            send({
              t: "error",
              error: result.error,
              status: result.status,
              ms: Date.now() - started,
              ...(result.rateLimitedLeg ? { rateLimitedLeg: result.rateLimitedLeg } : {}),
              ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
            });
          }
        } catch {
          send({ t: "error", error: "unavailable", status: 502, ms: Date.now() - started });
        } finally {
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      },
    });
    return new NextResponse(stream, {
      headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" },
    });
  }
  let result;
  try {
    result = await translateV4({
      systemPrompt,
      userText: jtceUserText,
      groqKey,
      openRouterKey,
      geminiKey: speculative ? null : geminiKey,
      speakerLang: typeof speakerLang === "string" ? speakerLang : undefined,
      validate,
      fetchFn: fetch,
      groqOnly: speculative,
      skipGroq: alternateLeg,
    });
  } catch {
    return NextResponse.json(
      { error: "unavailable", reason: "upstream_unreachable", ms: Date.now() - started },
      { status: 502 },
    );
  }
  if (!result.ok) {
    console.log(
      `[v4-translate] status=${result.status} speculative=${speculative} detail=${result.detail ?? "-"}`,
    );
    return NextResponse.json(
      {
        error: result.error,
        ms: Date.now() - started,
        ...(result.rateLimitedLeg ? { rateLimitedLeg: result.rateLimitedLeg } : {}),
        ...(result.detail ? { detail: result.detail } : {}),
        ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
      },
      {
        status: result.status,
        ...(result.retryAfterMs !== undefined
          ? { headers: { "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)) } }
          : {}),
      },
    );
  }
  if (result.coverageFallback) {
    console.log(
      `[v4-translate] coverage-fallback via=${result.via} score=${result.coverageFallback.score} reason=${result.coverageFallback.reason.slice(0, 160)}`,
    );
  }
  return NextResponse.json({
    translated: guardTranslation(result.translated, cleanText, to as Lang),
    via: result.via,
    ms: Date.now() - started,
    ...(result.coverageFallback
      ? { coverageFallback: result.coverageFallback.reason }
      : {}),
  });
}

/** Lightweight configured check — mints nothing, calls no upstream. */
export async function GET(): Promise<NextResponse> {
  const groqKey = process.env.GROQ_API_KEY ?? null;
  const openRouterKey = process.env.OPENROUTER_API_KEY ?? null;
  return NextResponse.json({
    configured: Boolean(groqKey || openRouterKey),
    groq: Boolean(groqKey),
    openrouter: Boolean(openRouterKey),
  });
}
