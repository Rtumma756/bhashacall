/**
 * langs.ts — the four languages the app supports (lib/peer.ts
 * Lang), shared by the OpenRouter routes. (V3: moved out of the
 * deleted lib/groq-server.ts so no Groq module remains.)
 */

import { NextResponse } from "next/server";

/** The four languages the app supports (lib/peer.ts Lang). */
export const LANGS = new Set(["hi", "te", "gu", "en"]);

export const LANG_NAME: Record<string, string> = {
  hi: "Hindi",
  te: "Telugu",
  gu: "Gujarati",
  en: "English",
};

/** Error mapping (same shape as /api/live-token): no key -> 503
 * not_configured; upstream 429 -> 429 rate_limited; any other
 * upstream failure -> 502. No stack traces, no key material. */
export function openRouterNotConfigured(): NextResponse {
  return NextResponse.json(
    { error: "not_configured", reason: "openrouter_key_missing" },
    { status: 503 },
  );
}

export function openRouterUpstreamError(status: number): NextResponse {
  if (status === 429) {
    return NextResponse.json(
      { error: "rate_limited", reason: "openrouter_unavailable" },
      { status: 429 },
    );
  }
  return NextResponse.json(
    { error: "openrouter_unavailable", reason: "upstream_error", upstreamStatus: status },
    { status: 502 },
  );
}

export function openRouterUnreachable(): NextResponse {
  return NextResponse.json(
    { error: "openrouter_unavailable", reason: "upstream_unreachable" },
    { status: 502 },
  );
}
