import { NextResponse } from "next/server";
import { isAllowedOrigin, checkRateLimit } from "@/lib/rate-limit";

/**
 * POST /api/live-token — mint a short-lived ephemeral token for
 * Gemini Live call translation, locked to gemini-3.8-live.
 *
 * The long-lived key lives ONLY in the server env var GEMINI_API_KEY —
 * it is never sent to the browser, never logged, never echoed in any
 * response. The browser gets a single-use token that expires 30 minutes
 * after minting and can only start a new session within 1 minute.
 *
 * Response modality is ALWAYS AUDIO (Dec 2 round 3, confirmed Dec 3):
 * gemini-3.8-live accepts ONLY the AUDIO response modality — a TEXT
 * setup is refused by the server at setup with code 1007. The client
 * no longer asks for TEXT (every fetchToken call passes AUDIO), and
 * the route no longer honours a TEXT body either: any modality in
 * the body is ignored, so a stale or hostile caller cannot mint a
 * token the model will refuse. Text only mode runs the same AUDIO
 * session and suppresses the voice-over client-side.
 *
 * Guards (Dec 3, SEC-1): origin check + per-IP bucket (20 mints /
 * IP / hour). Each mint burns one of the ~20/day free-tier
 * requests, so an unguarded route could exhaust the quota by
 * itself. A legit call mints a handful (1 prefetch + 1 per peer
 * session + retries / mode-flip restarts); the cap leaves
 * headroom for that. Exceeding it answers 429 with the same
 * { error: "rate_limited" } the client already maps to its
 * "free tier is busy" UI.
 *
 * No key configured -> clean 503 { error: "not_configured" } and the
 * call continues untranslated (the peer's original voice is NOT played
 * either — the call stays a translated call; the UI says translation
 * is unavailable and offers a retry).
 * Upstream 429 -> 429 { error: "rate_limited" } (free tier temporarily
 * unavailable). Any other upstream failure -> 502.
 * No stack traces, no key material, ever.
 *
 * Wire shape (verified on IndiaInvest Nov 29, 2026): the REST field
 * for the constraints is `bidiGenerateContentSetup` — the SDK name
 * `liveConnectConstraints` is NOT a valid REST field and Google
 * rejects the request. `fieldMask` locks ONLY the model and the
 * response modality: everything else in the setup (system
 * instruction, transcriptions, session resumption) still comes from
 * the Live connection itself.
 *
 * GET /api/live-token — lightweight configured check, no token minted:
 * { configured: boolean }.
 *
 * Test hook (no production effect): GEMINI_AUTH_TOKENS_URL overrides
 * the Google endpoint, so the Playwright suite can point the route at
 * a local stub and prove the token is returned and the key is not.
 */
export const dynamic = "force-dynamic";

const LIVE_MODEL = "gemini-3.8-live";
const AUTH_TOKENS_URL =
  process.env.GEMINI_AUTH_TOKENS_URL ??
  "https://generativelanguage.googleapis.com/v1beta/auth_tokens";

type TokenResult =
  | { ok: true; token: string }
  | { ok: false; status: number; error: string; reason: string };

function isoIn(minutes: number): string {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

export async function POST(req: Request): Promise<NextResponse> {
  // SEC-1: reject cross-origin browser calls, then bound mints
  // per IP. Both guards run before any upstream call, so a
  // rejected request burns no quota at all.
  if (!isAllowedOrigin(req)) {
    return NextResponse.json(
      { error: "forbidden", reason: "origin_not_allowed" },
      { status: 403 },
    );
  }
  if (!checkRateLimit(req, "live-token", 20).ok) {
    return NextResponse.json(
      { error: "rate_limited", reason: "too_many_requests" },
      { status: 429 },
    );
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: "not_configured", reason: "voice_key_missing" },
      { status: 503 },
    );
  }
  // AUDIO only (Dec 2 round 3): the model refuses TEXT setups.
  // Any request body is ignored — the modality is not
  // caller-controlled.
  const modality = "AUDIO" as const;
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
        // See the header comment: the wire field is
        // bidiGenerateContentSetup, and fieldMask locks only the model
        // + the requested modality so the connection's own system
        // instruction still applies.
        fieldMask: "model,generationConfig.responseModalities",
        bidiGenerateContentSetup: {
          model: `models/${LIVE_MODEL}`,
          generationConfig: {
            responseModalities: [modality],
          },
        },
      }),
    });
  } catch {
    return NextResponse.json(
      { error: "token_unavailable", reason: "upstream_unreachable" },
      { status: 502 },
    );
  }
  if (!upstream.ok) {
    if (upstream.status === 429) {
      return NextResponse.json(
        { error: "rate_limited", reason: "free_tier_unavailable" },
        { status: 429 },
      );
    }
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
    return NextResponse.json(
      { error: "token_unavailable", reason: "bad_upstream_response" },
      { status: 502 },
    );
  }
  const result: TokenResult = { ok: true, token: name };
  return NextResponse.json({ token: result.token });
}

/** Lightweight configured check — mints no token, calls no upstream.
 * Origin-checked like POST (it costs nothing to check), but not
 * rate-limited: it mints nothing. */
export async function GET(req: Request): Promise<NextResponse> {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json(
      { error: "forbidden", reason: "origin_not_allowed" },
      { status: 403 },
    );
  }
  return NextResponse.json({ configured: Boolean(process.env.GEMINI_API_KEY) });
}
