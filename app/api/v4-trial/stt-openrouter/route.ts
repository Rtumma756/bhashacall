import { NextResponse } from "next/server";
import { openRouterTranscribeAudio } from "@/lib/openrouter-client";
import { guardExpensiveRoute } from "@/lib/rate-limit";

/**
 * POST /api/v4-trial/stt-openrouter — V4 trial, F5 leg (Dec 8,
 * 2026). OpenRouter google/gemini-3.5-flash via chat-completions
 * `input_audio` — the exact path V3 used, proven only by stubbed
 * unit tests until now. This route proves it with REAL recorded
 * audio (webm/opus from Chrome, mp4 from iOS Safari) and returns
 * the upstream verdict verbatim so the F5 hypothesis can be
 * settled: 200 + transcript, or the exact 4xx/empty response.
 *
 * Body (multipart/form-data): file (audio blob), language (one
 * of hi/te/gu/en, or "auto"). Returns { text, usage?, ms,
 * format } on success. On upstream failure returns the upstream
 * HTTP status with { error, status, upstreamStatus, detail } —
 * the detail is the provider's message, truncated, never a key.
 *
 * No key -> 503 { error: "not_configured" }. OpenRouter 429 ->
 * 429 { error: "rate_limited" }. Any other upstream failure ->
 * 502 with the upstream status + detail preserved.
 */
export const dynamic = "force-dynamic";

const LANGS = new Set(["hi", "te", "gu", "en", "auto"]);

function openRouterApiKey(): string | null {
  return process.env.OPENROUTER_API_KEY ?? null;
}

export async function POST(req: Request): Promise<NextResponse> {
  // V5 Phase 3 (F-6): trial routes get the same origin check +
  // per-IP bucket at 30/hr (§7.10.1 layer 1).
  const guard = guardExpensiveRoute(req, "v4-trial-stt-openrouter", 30);
  if (!guard.ok) {
    return NextResponse.json({ error: guard.error }, { status: guard.status });
  }
  const apiKey = openRouterApiKey();
  if (!apiKey) {
    return NextResponse.json(
      { error: "not_configured", reason: "openrouter_key_missing" },
      { status: 503 },
    );
  }
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "bad_request", reason: "multipart_required" }, { status: 400 });
  }
  const file = form.get("file");
  const language = form.get("language");
  if (!(file instanceof Blob) || file.size === 0) {
    return NextResponse.json({ error: "bad_request", reason: "file_required" }, { status: 400 });
  }
  if (typeof language !== "string" || !LANGS.has(language)) {
    return NextResponse.json({ error: "bad_request", reason: "language_required" }, { status: 400 });
  }
  let audioBase64: string;
  try {
    audioBase64 = Buffer.from(await file.arrayBuffer()).toString("base64");
  } catch {
    return NextResponse.json({ error: "bad_request", reason: "file_unreadable" }, { status: 400 });
  }
  const started = Date.now();
  const result = await openRouterTranscribeAudio({
    apiKey,
    audioBase64,
    mimeType: file.type || "audio/webm",
  });
  const ms = Date.now() - started;
  if (!result.ok) {
    if (result.rateLimited) {
      return NextResponse.json(
        {
          error: "rate_limited",
          reason: "openrouter_free_tier_unavailable",
          ms,
          ...(result.status ? { upstreamStatus: result.status } : {}),
          ...(result.errorDetail ? { detail: result.errorDetail } : {}),
        },
        { status: 429 },
      );
    }
    // The exact upstream verdict — the F5 question — is
    // preserved here (status + provider message), not collapsed.
    return NextResponse.json(
      {
        error: "openrouter_unavailable",
        reason: "upstream_error",
        ms,
        ...(result.status ? { upstreamStatus: result.status } : {}),
        ...(result.errorDetail ? { detail: result.errorDetail } : {}),
      },
      { status: 502 },
    );
  }
  return NextResponse.json({
    text: result.text,
    ...(result.usage ? { usage: result.usage } : {}),
    // Gate 1 (Dec 8): contentShape/rawMessage diagnose an empty
    // on real speech (genuinely-empty vs parser-dropped). The
    // bench stores the whole body, so these land in the JSON.
    ...(result.contentShape ? { contentShape: result.contentShape } : {}),
    ...(result.rawMessage ? { rawMessage: result.rawMessage } : {}),
    ms,
    format: file.type || "audio/webm",
    bytes: file.size,
  });
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ configured: Boolean(openRouterApiKey()) });
}
