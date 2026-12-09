import { NextResponse } from "next/server";
import { isAllowedOrigin, checkRateLimit } from "@/lib/rate-limit";

/**
 * POST /api/v4-live-token — mint a short-lived ephemeral token for
 * the JusTalk V4 STT leg: Gemini 3.5 Transcribe Live
 * (`gemini-3.5-transcribe-live`), a transcription-only Live model.
 *
 * Mirrors /api/live-token (gemini-3.8-live, AUDIO) but locks the
 * token to the transcribe model with response modality TEXT: the
 * transcribe model produces text only — it never generates audio,
 * so a TEXT setup is the correct one here (the 3.8-live route's
 * AUDIO-only rule does not apply; that model refuses TEXT).
 *
 * The long-lived key lives ONLY in the server env var GEMINI_API_KEY —
 * it is never sent to the browser, never logged, never echoed in any
 * response. The browser gets a single-use token that expires 30 minutes
 * after minting and can only start a new session within 1 minute.
 *
 * Guards (same as /api/live-token, Dec 3 SEC-1): origin check +
 * per-IP bucket (20 mints / IP / hour). The transcribe model is
 * RPM/RPD UNLIMITED on the free tier (AI Studio read Dec 8, 2026;
 * 20,000 TPM input-token limit) — the cap here guards the token
 * endpoint itself, not a scarce model quota.
 *
 * No key configured -> clean 503 { error: "not_configured" }.
 * Upstream 429 -> 429 { error: "rate_limited" }. Any other upstream
 * failure -> 502. No stack traces, no key material, ever.
 *
 * PROOF STATUS (Dec 8, V4 build): STUB-PROVEN only. The route's
 * shape follows /api/live-token exactly (same auth_tokens wire
 * shape, same fieldMask discipline), and the Playwright V4 spec
 * proves it against a stubbed auth-tokens endpoint
 * (GEMINI_AUTH_TOKENS_URL) — but no real token for
 * gemini-3.5-transcribe-live has ever been minted from this VM
 * (the key lives only in Vercel env, write-only, and POST from
 * this VM to the Preview host is egress-blocked). A real browser
 * UAT must prove a token minted here actually opens a Transcribe
 * Live session before this is called real-proven.
 *
 * GET /api/v4-live-token — lightweight configured check, no token
 * minted: { configured: boolean }.
 *
 * Test hook (no production effect): GEMINI_AUTH_TOKENS_URL overrides
 * the Google endpoint, so the suite can point the route at a local
 * stub and prove the token is returned and the key is not.
 */
export const dynamic = "force-dynamic";

const TRANSCRIBE_MODEL = "gemini-3.5-transcribe-live";
const AUTH_TOKENS_URL =
  process.env.GEMINI_AUTH_TOKENS_URL ??
  "https://generativelanguage.googleapis.com/v1beta/auth_tokens";

function isoIn(minutes: number): string {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

/**
 * Dec 9 (V5 seamless fix): server-side mint accounting — every
 * POST to this route logs ONE line with the HTTP status and the
 * reason, so the next phone test's mint count is countable from
 * the Vercel runtime logs (the Dec 9 test burned ≥11 mints vs 2
 * planned and the count was unknowable — the route logged
 * nothing). NEVER log the token value: success logs the status
 * only.
 */
function logMint(status: number, reason?: string): void {
  try {
    console.log(
      JSON.stringify({
        route: "v4-live-token",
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
  if (!checkRateLimit(req, "v4-live-token", 20).ok) {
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
  // TEXT only: the transcribe model produces transcription text,
  // never audio. Any request body is ignored — the modality is
  // not caller-controlled.
  const modality = "TEXT" as const;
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
          model: `models/${TRANSCRIBE_MODEL}`,
          generationConfig: {
            responseModalities: [modality],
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
    logMint(502, "upstream_error");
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
  // Success: status only — the token value is NEVER logged.
  logMint(200);
  return NextResponse.json({ token: name });
}

export async function GET(req: Request): Promise<NextResponse> {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json(
      { error: "forbidden", reason: "origin_not_allowed" },
      { status: 403 },
    );
  }
  return NextResponse.json({ configured: Boolean(process.env.GEMINI_API_KEY) });
}
