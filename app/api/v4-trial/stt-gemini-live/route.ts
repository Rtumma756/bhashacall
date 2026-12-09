import { NextResponse } from "next/server";
import { parseWavPcm16 } from "@/lib/v4-trial";
import { V4_TRANSCRIBE_MODEL, runTranscribeLiveChunk } from "@/lib/v4-live-chunk";
import { guardExpensiveRoute } from "@/lib/rate-limit";

/**
 * POST /api/v4-trial/stt-gemini-live — V4 trial, primary STT
 * candidate (Dec 8, 2026): Gemini 3.5 Transcribe Live
 * (`gemini-3.5-transcribe-live`), a true streaming transcriber
 * over the Live API WebSocket — NOT a chat model prompted to
 * transcribe.
 *
 * Body (multipart/form-data): file — a WAV file, 16-bit PCM
 * mono, 16 kHz (the bench harness produces exactly this with
 * ffmpeg on the VM: -ar 16000 -ac 1; the serverless route has
 * no audio decoder, so anything else 400s). language — one of
 * hi/te/gu/en, or "auto" (auto-detect + mid-session
 * code-switching is the model's own claim; a pinned language
 * is passed as inputAudioTranscription languageCodes).
 *
 * The route opens one Live session server-side with the
 * project's GEMINI_API_KEY, streams the PCM in 100 ms frames
 * at real-time pace, and returns the full event log:
 * { events: [{ tMs, kind, text? }], finalText,
 *   setupMs, timeToFirstPartialMs, audioEndToFinalMs, ms }.
 * Every server message's top-level shape is recorded (kind
 * only — no audio, no key) so the bench can see exactly which
 * field carried the transcription; the transcribe model is new
 * and the message shape is verified empirically here, not
 * assumed. A message kind never seen before is logged as
 * "unknown:<keys>" rather than dropped silently.
 *
 * No key -> 503 { error: "not_configured" }. Live setup/connect
 * failure -> 502 { error, detail } with the SDK's message
 * (truncated, never a key). Clips are short (bench audio is
 * 2–6 s) so the session fits a serverless invocation.
 *
 * FIX (Dec 8, 2026) — the first 19 bench calls all returned HTTP 200
 * with EMPTY transcripts (only "open" + "setupComplete" events). Root
 * cause, three compounding defects vs the official Live Transcribe
 * quickstart (aistudio.google.com/docs/live-api/live-transcribe):
 *  (1) `inputAudioTranscription` was OMITTED for language=auto — the
 *      quickstart always sets it (languageCodes: [] for auto-detect);
 *      without it the session never enables input transcription.
 *  (2) `audioStreamEnd` was never sent after the frames — the
 *      quickstart sends it to close the stream; without it, and with
 *      bench clips ending abruptly (no trailing silence for VAD
 *      endpointing), the turn never finalised, so no finalized
 *      `inputTranscription` ever arrived.
 *  (3) `interimInputTranscription` (the partials) was never read —
 *      the handler only read `inputTranscription`, so any partials
 *      the server DID send were silently dropped; and a serverContent
 *      message with no recognised text left no trace at all.
 *      The handler now reads interim (partial) + input (final — a
 *      final is a final whether or not `turnComplete` is set), sends
 *      audioStreamEnd, always sets inputAudioTranscription, and logs
 *      every serverContent message's sub-keys so nothing is silent.
 *
 * Dec 8 (V4 build): the session itself lives in
 * lib/v4-live-chunk.ts now, shared with the V4 engine's chunked
 * fallback (/api/v4/stt-live) — this route is a thin wrapper
 * over the same code, so the bench and the engine can never
 * drift apart. Response shape unchanged.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const TRANSCRIBE_MODEL = V4_TRANSCRIBE_MODEL;
const LANGS = new Set(["hi", "te", "gu", "en", "auto"]);

function geminiApiKey(): string | null {
  return process.env.GEMINI_API_KEY ?? null;
}

export async function POST(req: Request): Promise<NextResponse> {
  // V5 Phase 3 (F-6): trial routes get the same origin check +
  // per-IP bucket at 30/hr (§7.10.1 layer 1).
  const guard = guardExpensiveRoute(req, "v4-trial-stt-gemini-live", 30);
  if (!guard.ok) {
    return NextResponse.json({ error: guard.error }, { status: guard.status });
  }
  const apiKey = geminiApiKey();
  if (!apiKey) {
    return NextResponse.json(
      { error: "not_configured", reason: "gemini_key_missing" },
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
  const wav = parseWavPcm16(Buffer.from(await file.arrayBuffer()));
  if (!wav) {
    return NextResponse.json(
      { error: "bad_request", reason: "wav_16k_mono_pcm_required" },
      { status: 400 },
    );
  }
  const result = await runTranscribeLiveChunk({
    apiKey,
    samples: wav.samples,
    sampleRate: wav.sampleRate,
    language,
  });
  if ("error" in result) {
    return NextResponse.json(
      { error: result.error, reason: result.reason, ms: result.ms, detail: result.detail },
      { status: 502 },
    );
  }
  return NextResponse.json(result);
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ configured: Boolean(geminiApiKey()), model: TRANSCRIBE_MODEL });
}
