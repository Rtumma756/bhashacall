import { NextResponse } from "next/server";
import { isAllowedOrigin, checkRateLimit } from "@/lib/rate-limit";
import { GEMINI4_MODEL } from "@/lib/gemini4-live-translate";

/**
 * POST /api/gemini4-live-token — mint a short-lived ephemeral
 * token for Gemini 4 Live Translate (`gemini-4-live-translate`),
 * the PRIMARY speech-to-speech engine (Dec 12, 2026).
 *
 * Same discipline as /api/live-token and /api/v4-live-token:
 *  - the long-lived GEMINI_API_KEY lives ONLY in server env; it is
 *    never sent to the browser, never logged, never echoed;
 *  - single-use token, expires 30 min after minting, new session
 *    must start within 1 min;
 *  - fieldMask locks ONLY model + response modality (the proven
 *    wire shape — `bidiGenerateContentSetup`, never the SDK name
 *    `liveConnectConstraints`); translationConfig, transcriptions
 *    and session resumption come from the Live connection itself;
 *  - origin check + per-IP bucket before any upstream call, so a
 *    rejected request burns no quota. Bucket is 60 mints/IP/hour
 *    (vs 20 on the older routes): a conference phone can hold up
 *    to 3 designated sessions, each resuming ~every 9–10 min
 *    (GoAway), plus fallback retries — 20/hr would throttle a
 *    legitimate long conference. The scarce budget is tokens/min
 *    on the model, not mints; the bucket only guards this route.
 *
 * No key -> 503 { error: "not_configured" } (client falls back to
 * the speculative pipeline, honestly labelled). Upstream 429 ->
 * 429 { error: "rate_limited" }. Other upstream failure -> 502
 * with upstreamStatus only (no body, no key material) so a
 * model-unavailable-on-this-tier answer is diagnosable from the
 * client diag without leaking anything.
 *
 * GET — { configured, model } check, mints nothing.
 *
 * Test hook: GEMINI_AUTH_TOKENS_URL overrides the Google endpoint
 * (same hook as the other token routes) so unit/Playwright tests
 * can stub upstream and prove the key never leaves the server.
 */
export const dynamic = "force-dynamic";

const AUTH_TOKENS_URL =
  process.env.GEMINI_AUTH_TOKENS_URL ??
  "https://generativelanguage.googleapis.com/v1beta/auth_tokens";

function isoIn(minutes: number): string {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

/** Mint accounting: one line per POST, status + reason only.
 * NEVER the token value. */
function logMint(status: number, reason?: string): void {
  try {
    console.log(
      JSON.stringify({
        route: "gemini4-live-token",
        event: "mint",
        status,
        ...(reason ? { reason } : {}),
        at: new Date().toISOString(),
      }),
    );
  } catch {
    /* logging must never break minting */
  }
}

export async function POST(req: Request): Promise<NextResponse> {
  if (!isAllowedOrigin(req)) {
    logMint(403, "origin_not_allowed");
    return NextResponse.json(
      { error: "forbidden", reason: "origin_not_allowed" },
      { status: 403 },
    );
  }
  if (!checkRateLimit(req, "gemini4-live-token", 60).ok) {
    logMint(429, "too_many_requests");
    return NextResponse.json(
      { error: "rate_limited", reason: "too_many_requests" },
      { status: 429 },
    );
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    logMint(503, "voice_key_missing");
    return NextResponse.json(
      { error: "not_configured", reason: "voice_key_missing" },
      { status: 503 },
    );
  }
  // AUDIO only: Live Translate is speech-to-speech; text rides
  // the input/output transcriptions. Any request body is ignored.
  let upstream: Response;
  try {
    upstream = await fetch(AUTH_TOKENS_URL, {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        uses: 1,
        expireTime: isoIn(30),
        newSessionExpireTime: isoIn(1),
        fieldMask: "model,generationConfig.responseModalities",
        bidiGenerateContentSetup: {
          model: `models/${GEMINI4_MODEL}`,
          generationConfig: {
            responseModalities: ["AUDIO"],
          },
        },
      }),
    });
  } catch {
    logMint(502, "upstream_unreachable");
    return NextResponse.json(
      { error: "token_unavailable", reason: "upstream_unreachable" },
      { status: 502 },
    );
  }
  if (!upstream.ok) {
    if (upstream.status === 429) {
      logMint(429, "free_tier_unavailable");
      return NextResponse.json(
        { error: "rate_limited", reason: "free_tier_unavailable" },
        { status: 429 },
      );
    }
    logMint(502, `upstream_error_${upstream.status}`);
    return NextResponse.json(
      {
        error: "token_unavailable",
        reason: "upstream_error",
        upstreamStatus: upstream.status,
      },
      { status: 502 },
    );
  }
  let data: unknown;
  try {
    data = await upstream.json();
  } catch {
    logMint(502, "bad_upstream_response");
    return NextResponse.json(
      { error: "token_unavailable", reason: "bad_upstream_response" },
      { status: 502 },
    );
  }
  const name =
    data && typeof data === "object" && "name" in data
      ? (data as { name?: unknown }).name
      : undefined;
  if (typeof name !== "string" || !name) {
    logMint(502, "bad_upstream_response");
    return NextResponse.json(
      { error: "token_unavailable", reason: "bad_upstream_response" },
      { status: 502 },
    );
  }
  logMint(200);
  return NextResponse.json({ token: name, model: GEMINI4_MODEL });
}

export async function GET(req: Request): Promise<NextResponse> {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json(
      { error: "forbidden", reason: "origin_not_allowed" },
      { status: 403 },
    );
  }
  return NextResponse.json({
    configured: Boolean(process.env.GEMINI_API_KEY),
    model: GEMINI4_MODEL,
  });
}
