import { NextResponse } from "next/server";
import { openRouterTranslateText } from "@/lib/openrouter-client";
import { guardExpensiveRoute } from "@/lib/rate-limit";
import {
  GEMINI_FLASH_MODEL,
  GROQ_LLAMA_MODEL,
  geminiTranslateWithModel,
  groqTranslateLlama,
} from "@/lib/v4-trial";

/**
 * POST /api/v4-trial/translate-arm — V4 trial, translation arms
 * (Dec 8, 2026). One route, three arms, same prompt contract so
 * the arms are comparable:
 *   A = Gemini 3.5 Flash direct (Google AI Studio free tier;
 *       re-pointed Dec 8 — gemini-2.5-flash retired by Google)
 *   B = Groq openai/gpt-oss-120b (Groq free tier; re-pointed
 *       Dec 8 — llama-3.3-70b-versatile decommissioned by Groq)
 *   D = OpenRouter google/gemini-3.5-flash (existing credit only;
 *       runs ONLY when the caller asks for arm D — never the
 *       default, so the credit is not burned as the default)
 * Arm C (Azure Translator F0) is BLOCKED — no Azure account
 * exists; do not create one. Arm E (Gemini 4 Live Translate)
 * is a separate trial arm, not this route.
 *
 * Body (JSON): { text, from, to, arm, context? } — from/to are
 * hi/te/gu/en (from may be "auto"); context is an optional
 * array of recent turn summaries. Returns { translated, via,
 * arm, ms, usage? }. Upstream failure returns the arm's HTTP
 * status with { error, status, detail } — the detail is the
 * provider's message, truncated, never a key.
 *
 * No key for the requested arm -> 503 { error:
 * "not_configured", arm }. Rate-limited -> 429.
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
  // V5 Phase 3 (F-6): trial routes get the same origin check +
  // per-IP bucket at 30/hr (§7.10.1 layer 1).
  const guard = guardExpensiveRoute(req, "v4-trial-translate-arm", 30);
  if (!guard.ok) {
    return NextResponse.json({ error: guard.error }, { status: guard.status });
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
  const arm =
    body && typeof body === "object" && "arm" in body
      ? (body as { arm?: unknown }).arm
      : undefined;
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
  if (arm !== "A" && arm !== "B" && arm !== "D") {
    return NextResponse.json(
      { error: "bad_request", reason: "arm_required_A_B_D" },
      { status: 400 },
    );
  }
  if (from === to) return NextResponse.json({ translated: text, via: "echo", arm, ms: 0 });

  const context =
    body && typeof body === "object" && "context" in body
      ? (body as { context?: unknown }).context
      : undefined;
  const contextLines = Array.isArray(context)
    ? context
        .filter((c): c is string => typeof c === "string" && !!c.trim())
        .slice(-4)
        .map((c) => c.trim().slice(0, 200))
    : [];
  const contextBlock =
    contextLines.length > 0
      ? `\nConversation so far (for context only — translate ONLY the new input below, never repeat these lines):\n${contextLines.join("\n")}`
      : "";
  const fromName = from === "auto" ? "whatever language was spoken (it may mix languages)" : LANG_NAME[from];
  const toName = LANG_NAME[to];
  const systemPrompt = `You translate spoken ${fromName} into ${toName} for a live phone call. Preserve the meaning and essence of what the speaker is saying — not word-for-word. Keep the speaker's tone and intent. Translate the whole sentence with its meaning — if the input is a fragment, use the conversation context to resolve what it refers to instead of guessing from the fragment alone. Output ONLY the translation: no explanation, no quotes, no preamble. If the input is not speech (noise, a filler sound), output an empty string.${contextBlock}`;

  const started = Date.now();
  if (arm === "A") {
    const key = process.env.GEMINI_API_KEY ?? null;
    if (!key) {
      return NextResponse.json({ error: "not_configured", arm, reason: "gemini_key_missing" }, { status: 503 });
    }
    const r = await geminiTranslateWithModel({
      apiKey: key,
      model: GEMINI_FLASH_MODEL,
      systemPrompt,
      userText: text,
    });
    if (!r.ok) {
      return NextResponse.json(
        {
          error: r.rateLimited ? "rate_limited" : "gemini_unavailable",
          arm,
          ms: Date.now() - started,
          ...(r.status ? { status: r.status } : {}),
          ...(r.errorDetail ? { detail: r.errorDetail } : {}),
        },
        { status: r.rateLimited ? 429 : 502 },
      );
    }
    return NextResponse.json({
      translated: r.text,
      via: GEMINI_FLASH_MODEL,
      arm,
      ms: Date.now() - started,
      ...(r.usage ? { usage: r.usage } : {}),
    });
  }
  if (arm === "B") {
    const key = process.env.GROQ_API_KEY ?? null;
    if (!key) {
      return NextResponse.json({ error: "not_configured", arm, reason: "groq_key_missing" }, { status: 503 });
    }
    const r = await groqTranslateLlama({ apiKey: key, systemPrompt, userText: text });
    if (!r.ok) {
      return NextResponse.json(
        {
          error: r.rateLimited ? "rate_limited" : "groq_unavailable",
          arm,
          ms: Date.now() - started,
          ...(r.status ? { status: r.status } : {}),
          ...(r.errorDetail ? { detail: r.errorDetail } : {}),
        },
        { status: r.rateLimited ? 429 : 502 },
      );
    }
    return NextResponse.json({
      translated: r.text,
      via: GROQ_LLAMA_MODEL,
      arm,
      ms: Date.now() - started,
      ...(r.usage ? { usage: r.usage } : {}),
    });
  }
  // Arm D — OpenRouter credit, only when explicitly asked for.
  const key = process.env.OPENROUTER_API_KEY ?? null;
  if (!key) {
    return NextResponse.json({ error: "not_configured", arm, reason: "openrouter_key_missing" }, { status: 503 });
  }
  const r = await openRouterTranslateText({ apiKey: key, systemPrompt, userText: text });
  if (!r.ok) {
    return NextResponse.json(
      {
        error: r.rateLimited ? "rate_limited" : "openrouter_unavailable",
        arm,
        ms: Date.now() - started,
        ...(r.status ? { status: r.status } : {}),
        ...(r.errorDetail ? { detail: r.errorDetail } : {}),
        // Gate 1 (Dec 8): a null-content failure carries the
        // shape + raw message so the codeswitch question is
        // diagnosable from the bench JSON.
        ...(r.contentShape ? { contentShape: r.contentShape } : {}),
        ...(r.rawMessage ? { rawMessage: r.rawMessage } : {}),
      },
      { status: r.rateLimited ? 429 : 502 },
    );
  }
  return NextResponse.json({
    translated: r.text,
    via: "google/gemini-3.5-flash",
    arm,
    ms: Date.now() - started,
    ...(r.usage ? { usage: r.usage } : {}),
  });
}
