import { NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { parseWavPcm16 } from "@/lib/v4-trial";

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
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const TRANSCRIBE_MODEL = "gemini-3.5-transcribe-live";
const LANGS = new Set(["hi", "te", "gu", "en", "auto"]);
const LANG_CODE: Record<string, string> = {
  hi: "hi-IN",
  te: "te-IN",
  gu: "gu-IN",
  en: "en-IN",
};

interface TrialEvent {
  tMs: number;
  kind: string;
  text?: string;
}

function geminiApiKey(): string | null {
  return process.env.GEMINI_API_KEY ?? null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function POST(req: Request): Promise<NextResponse> {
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
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  const events: TrialEvent[] = [];
  let setupMs: number | null = null;
  let firstAudioAt = 0;
  let lastAudioAt = 0;
  let timeToFirstPartialMs: number | null = null;
  let audioEndToFinalMs: number | null = null;
  let finalText = "";
  let turnComplete = false;
  let connectError: string | null = null;

  // 100 ms frames at 16 kHz.
  const FRAME = 1600;
  const frames: string[] = [];
  for (let i = 0; i < wav.samples.length; i += FRAME) {
    const chunk = wav.samples.subarray(i, i + FRAME);
    frames.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("base64"));
  }

  const pushText = (kind: string, text: string) => {
    if (!text) return;
    if (kind === "partial" && timeToFirstPartialMs === null && firstAudioAt > 0) {
      timeToFirstPartialMs = elapsed() - firstAudioAt;
    }
    if (kind === "final") {
      finalText = finalText ? `${finalText} ${text}` : text;
      if (lastAudioAt > 0 && audioEndToFinalMs === null) {
        audioEndToFinalMs = elapsed() - lastAudioAt;
      }
    }
    events.push({ tMs: elapsed(), kind, text });
  };

  let session: { close: () => void; sendRealtimeInput: (p: unknown) => void } | null = null;
  try {
    const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: "v1beta" } });
    const config: Record<string, unknown> = {
      responseModalities: ["TEXT"],
      realtimeInputConfig: {
        automaticActivityDetection: {
          startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
          endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
          prefixPaddingMs: 100,
          silenceDurationMs: 500,
        },
      },
    };
    // FIX (Dec 8): inputAudioTranscription is ALWAYS set — the official
    // quickstart sets it even for auto-detect (languageCodes: []).
    // Omitting the whole object for "auto" left transcription disabled.
    config.inputAudioTranscription = {
      languageCodes: language === "auto" ? [] : [LANG_CODE[language]],
    };
    const connected = await ai.live.connect({
      model: TRANSCRIBE_MODEL,
      config: config as never,
      callbacks: {
        onopen: () => {
          setupMs = elapsed();
          events.push({ tMs: elapsed(), kind: "open" });
        },
        onmessage: (msg: unknown) => {
          const m = msg as {
            setupComplete?: unknown;
            serverContent?: {
              interimInputTranscription?: { text?: unknown };
              inputTranscription?: { text?: unknown };
              outputTranscription?: { text?: unknown };
              modelTurn?: { parts?: Array<{ text?: unknown }> };
              turnComplete?: unknown;
            };
            [k: string]: unknown;
          };
          if (!m || typeof m !== "object") return;
          if ("setupComplete" in m) {
            events.push({ tMs: elapsed(), kind: "setupComplete" });
            return;
          }
          const sc = m.serverContent;
          if (!sc || typeof sc !== "object") {
            const keys = Object.keys(m).join(",");
            events.push({ tMs: elapsed(), kind: `unknown:${keys}` });
            return;
          }
          // FIX (Dec 8): the transcribe model emits partials as
          // interimInputTranscription and finals as inputTranscription
          // (per the official docs). The old handler read neither the
          // interim field nor treated inputTranscription as a final on
          // its own — an inputTranscription arriving without
          // turnComplete was recorded as a "partial" and never reached
          // finalText. outputTranscription / modelTurn text stay as
          // fallbacks so the bench sees whichever field carried it.
          const interimText =
            sc.interimInputTranscription && typeof sc.interimInputTranscription.text === "string"
              ? sc.interimInputTranscription.text
              : "";
          const inText =
            sc.inputTranscription && typeof sc.inputTranscription.text === "string"
              ? sc.inputTranscription.text
              : "";
          const outText =
            sc.outputTranscription && typeof sc.outputTranscription.text === "string"
              ? sc.outputTranscription.text
              : "";
          const turnText = Array.isArray(sc.modelTurn?.parts)
            ? sc.modelTurn.parts
                .map((p) => (typeof p.text === "string" ? p.text : ""))
                .join("")
                .trim()
            : "";
          if (interimText) pushText("partial", interimText);
          if (inText) pushText("final", inText);
          if (!interimText && !inText) {
            const fallback = outText || turnText;
            if (fallback) {
              pushText(sc.turnComplete === true ? "final" : "partial", fallback);
            } else {
              // FIX (Dec 8): never silently drop a serverContent
              // message — record its sub-keys so the bench can see
              // exactly what the server sent.
              events.push({
                tMs: elapsed(),
                kind: `content:${Object.keys(sc).join(",") || "(empty)"}`,
              });
            }
          }
          if (sc.turnComplete === true) {
            turnComplete = true;
            events.push({ tMs: elapsed(), kind: "turnComplete" });
          }
        },
        onclose: (e: unknown) => {
          const code =
            e && typeof e === "object" && "code" in e ? (e as { code?: unknown }).code : "?";
          events.push({ tMs: elapsed(), kind: `close:${String(code)}` });
        },
        onerror: (e: unknown) => {
          const message =
            e instanceof Error ? e.message : typeof e === "string" ? e : "live error";
          events.push({ tMs: elapsed(), kind: "error", text: String(message).slice(0, 200) });
        },
      } as never,
    });
    session = connected as unknown as {
      close: () => void;
      sendRealtimeInput: (p: unknown) => void;
    };
  } catch (e) {
    connectError = (e instanceof Error ? e.message : String(e)).slice(0, 300);
  }

  if (!session) {
    return NextResponse.json(
      { error: "gemini_live_unavailable", reason: "connect_failed", ms: elapsed(), detail: connectError },
      { status: 502 },
    );
  }

  // Stream the audio at real-time pace so partial timing is
  // measured, not simulated. setupComplete is awaited by the
  // SDK's connect() — by the time we are here the session is
  // live.
  if (setupMs === null) setupMs = elapsed();
  firstAudioAt = elapsed();
  try {
    for (const frame of frames) {
      session.sendRealtimeInput({
        audio: { data: frame, mimeType: "audio/pcm;rate=16000" },
      });
      await sleep(100);
    }
    // FIX (Dec 8): signal end of stream, exactly as the official
    // quickstart does. Without it the turn never finalised for
    // clips ending abruptly (no trailing silence for VAD).
    session.sendRealtimeInput({ audioStreamEnd: true });
  } catch (e) {
    events.push({
      tMs: elapsed(),
      kind: "error",
      text: `send failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 150)}`,
    });
  }
  lastAudioAt = elapsed();
  // Wait for the turn to complete (or a final) after the audio
  // ends; the model endpointing + final usually lands in ~1 s.
  const waitUntil = Date.now() + 6000;
  while (Date.now() < waitUntil && !turnComplete) {
    await sleep(100);
    // A final arriving without an explicit turnComplete still
    // counts once the stream has been quiet for 1.5 s.
    if (finalText && Date.now() - lastAudioAt > 2500 && audioEndToFinalMs !== null) break;
  }
  try {
    session.close();
  } catch {
    /* already closed */
  }
  return NextResponse.json({
    events,
    finalText,
    setupMs,
    timeToFirstPartialMs,
    audioEndToFinalMs,
    turnComplete,
    ms: elapsed(),
    frames: frames.length,
    audioSec: wav.samples.length / wav.sampleRate,
  });
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ configured: Boolean(geminiApiKey()), model: TRANSCRIBE_MODEL });
}
