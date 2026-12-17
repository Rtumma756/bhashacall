import { NextResponse } from "next/server";
import { openRouterTranscribeAudio } from "@/lib/openrouter-client";
import { guardExpensiveRoute } from "@/lib/rate-limit";
import { normalizeAudioMime } from "@/lib/stt-capture";
import { isNoSpeechWav } from "@/lib/no-speech-audio";

/**
 * POST /api/v4/stt-openrouter — JusTalk V4 STT leg (Dec 8, 2026):
 * OpenRouter google/gemini-3.5-flash via chat-completions
 * `input_audio` — the te primary and the failover / confirmatory
 * leg for all four languages (V4-ENGINE-DECISION.md §16.7).
 *
 * Same proven path as the trial route
 * (/api/v4-trial/stt-openrouter), which returned real transcripts
 * on 66/66 calls in the §16 bench (te 0.287, gu 0.127). This is
 * the production-named route the V4 engine calls; the trial route
 * stays for the bench.
 *
 * THE SILENCE GATE lives in the ENGINE (lib/call-v4.ts), not here:
 * OpenRouter hallucinates Telugu/Hindi text on pure silence (§16.1),
 * so the engine never sends a silent/low-energy turn to this route
 * at all. A caller that bypasses the gate gets whatever the model
 * returns — this route does not second-guess it.
 *
 * Body (multipart/form-data): file (audio blob), language (one of
 * hi/te/gu/en, or "auto"), context (optional JSON array of recent
 * turn summaries, for disambiguation only). Returns { text, usage?,
 * ms, format } on success. On upstream failure returns the upstream
 * HTTP status with { error, status, upstreamStatus, detail }.
 *
 * No key -> 503 { error: "not_configured" }. OpenRouter 429 ->
 * 429 { error: "rate_limited" }. Any other upstream failure -> 502.
 */
export const dynamic = "force-dynamic";

const LANGS = new Set(["hi", "te", "gu", "en", "auto"]);

function openRouterApiKey(): string | null {
  return process.env.OPENROUTER_API_KEY ?? null;
}

export async function POST(req: Request): Promise<NextResponse> {
  // V5 Phase 3 (F-6, §7.10.1 layers 0–1): origin check + per-IP
  // bucket (60/hr, burst 10/min) before any provider call. An
  // optional `engine` form field (`v4` | `v5`) is accepted and
  // ignored (shared-route discipline §1.3).
  const guard = guardExpensiveRoute(req, "v4-stt-openrouter");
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
  const contextRaw = form.get("context");
  let context: string[] | undefined;
  if (typeof contextRaw === "string" && contextRaw.trim()) {
    try {
      const parsed: unknown = JSON.parse(contextRaw);
      if (Array.isArray(parsed)) {
        context = parsed.filter((c): c is string => typeof c === "string" && !!c.trim());
      }
    } catch {
      /* malformed context is ignored — the turn still transcribes */
    }
  }
  let audioBase64: string;
  try {
    const audioBuf = Buffer.from(await file.arrayBuffer());
    // Dec 16: server no-speech filter — OpenRouter hallucinates
    // on pure silence; the gate now lives server-side too, not
    // only in the engine.
    if (isNoSpeechWav(audioBuf)) {
      return NextResponse.json({ text: "", noSpeech: true, ms: 0, format: file.type || "audio/wav", bytes: file.size });
    }
    audioBase64 = audioBuf.toString("base64");
  } catch {
    return NextResponse.json({ error: "bad_request", reason: "file_unreadable" }, { status: 400 });
  }
  // Dec 13 parity: mp4/m4a turn bytes are headerless recorder
  // slices after turn 1 — input_audio 400s them deterministically
  // (x5/device in the 16:53 log). 415 here; client sends WAV.
  const inMime = normalizeAudioMime(file.type);
  // Dec 13 parity QA D6: webm refused too (stale-client
  // headerless slices burn an upstream 400 otherwise).
  if (
    inMime === "audio/mp4" || inMime === "audio/x-m4a" ||
    inMime === "audio/m4a" || inMime === "audio/webm"
  ) {
    return NextResponse.json(
      { error: "unsupported_audio_format", reason: "container_not_accepted_send_wav", upstreamStatus: 400 },
      { status: 415 },
    );
  }
  const started = Date.now();
  const speakerLangRaw = form.get("speakerLang");
  const result = await openRouterTranscribeAudio({
    apiKey,
    audioBase64,
    mimeType: normalizeAudioMime(file.type),
    context,
    speakerLang: typeof speakerLangRaw === "string" ? speakerLangRaw : undefined,
  });
  const ms = Date.now() - started;
  if (!result.ok) {
    console.log(
      `[stt-openrouter] upstreamStatus=${result.status ?? "thrown"} fileType=${file.type || "?"} bytes=${file.size} detail=${result.errorDetail ?? "-"}`,
    );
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
