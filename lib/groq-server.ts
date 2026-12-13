/**
 * Shared server helpers for the Groq fallback routes
 * (/api/groq-transcribe, /api/groq-translate, /api/groq-tts).
 *
 * The Groq key lives ONLY in the server env var GROQ_API_KEY —
 * it is never sent to the browser, never logged, never echoed
 * in any response. The same key as FusionAI (GROQ_API_KEY in
 * that project's Vercel env); it is NOT set on this project yet
 * (Dec 3, 2026) — until the user adds it, every Groq route
 * answers 503 { error: "not_configured" } and the client chain
 * falls through to the Web Speech fallback.
 *
 * Error mapping (same shape as /api/live-token): no key -> 503
 * not_configured; Groq 429 -> 429 rate_limited; any other
 * upstream failure -> 502. No stack traces, no key material.
 */

import { NextResponse } from "next/server";

export const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
export const GROQ_WHISPER_MODEL = "whisper-large-v3-turbo";
export const GROQ_TRANSLATE_MODEL = "openai/gpt-oss-120b";
export const GROQ_TTS_MODEL = "canopylabs/orpheus-v1-english";
// Groq's Orpheus English voices are autumn / diana / hannah /
// austin / daniel / troy (Groq docs, Dec 3, 2026). "tara" is NOT
// one of them — it 400s upstream, which took the whole Groq TTS
// fallback down (live suite test 7, Dec 3). Autumn is Groq's
// documented default.
export const GROQ_TTS_VOICE = "autumn";

export function groqApiKey(): string | null {
  return process.env.GROQ_API_KEY ?? null;
}

export function groqNotConfigured(): NextResponse {
  return NextResponse.json(
    { error: "not_configured", reason: "groq_key_missing" },
    { status: 503 },
  );
}

export function groqUpstreamError(status: number, detail?: string): NextResponse {
  if (status === 429) {
    return NextResponse.json(
      { error: "rate_limited", reason: "groq_free_tier_unavailable", upstreamStatus: status },
      { status: 429 },
    );
  }
  return NextResponse.json(
    {
      error: "groq_unavailable",
      reason: "upstream_error",
      upstreamStatus: status,
      ...(detail ? { detail } : {}),
    },
    { status: 502 },
  );
}

export function groqUnreachable(): NextResponse {
  return NextResponse.json(
    { error: "groq_unavailable", reason: "upstream_unreachable" },
    { status: 502 },
  );
}

/** The four languages the app supports (lib/peer.ts Lang). */
export const GROQ_LANGS = new Set(["hi", "te", "gu", "en"]);

export const GROQ_LANG_NAME: Record<string, string> = {
  hi: "Hindi",
  te: "Telugu",
  gu: "Gujarati",
  en: "English",
};
