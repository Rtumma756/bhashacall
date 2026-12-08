/**
 * v4-live-chunk.ts — JusTalk V4 (Dec 8, 2026, branch
 * justalk-v4-trial ONLY). Server-side Gemini 3.5 Transcribe Live
 * over ONE turn's audio: the PROVEN trial route's session logic
 * (app/api/v4-trial/stt-gemini-live/route.ts), extracted so the V4
 * engine's chunked fallback (/api/v4/stt-live) and the trial route
 * run the same code.
 *
 * The three defects that caused empty transcripts in the first
 * bench run (V4-TRIAL-REPORT §12.3) are all handled here, exactly
 * as the trial route fixed them:
 *  (1) `inputAudioTranscription` is ALWAYS set (languageCodes: []
 *      for auto-detect) — omitting it leaves transcription
 *      disabled.
 *  (2) `audioStreamEnd` is sent after the frames — without it a
 *      clip ending abruptly never finalises.
 *  (3) interim (`interimInputTranscription`) AND final
 *      (`inputTranscription`) are both read — a final counts
 *      whether or not `turnComplete` is set — and every
 *      serverContent message's sub-keys are logged, so nothing
 *      is silently dropped.
 *
 * Server-only (uses @google/genai with the project key from env —
 * the key is passed in by the route, never read here). No DOM.
 */
import { GoogleGenAI } from "@google/genai";

export const V4_TRANSCRIBE_MODEL = "gemini-3.5-transcribe-live";

const LANG_CODE: Record<string, string> = {
  hi: "hi-IN",
  te: "te-IN",
  gu: "gu-IN",
  en: "en-IN",
};

export interface V4LiveChunkEvent {
  tMs: number;
  kind: string;
  text?: string;
}

export interface V4LiveChunkResult {
  events: V4LiveChunkEvent[];
  finalText: string;
  setupMs: number | null;
  timeToFirstPartialMs: number | null;
  audioEndToFinalMs: number | null;
  turnComplete: boolean;
  ms: number;
  frames: number;
  audioSec: number;
}

export type V4LiveChunkFailure = {
  error: "gemini_live_unavailable";
  reason: "connect_failed";
  ms: number;
  detail: string | null;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Open one Transcribe Live session, stream 16-bit PCM mono
 * samples at real-time pace in 100 ms frames, and return the full
 * event log + final text. `language` is one of hi/te/gu/en/auto.
 * The caller validates the audio (16 kHz mono PCM) before this —
 * the route 400s anything else instead of guessing.
 */
export async function runTranscribeLiveChunk(opts: {
  apiKey: string;
  samples: Int16Array;
  sampleRate: number;
  language: string;
}): Promise<V4LiveChunkResult | V4LiveChunkFailure> {
  const { apiKey, samples, sampleRate, language } = opts;
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  const events: V4LiveChunkEvent[] = [];
  let setupMs: number | null = null;
  let firstAudioAt = 0;
  let lastAudioAt = 0;
  let timeToFirstPartialMs: number | null = null;
  let audioEndToFinalMs: number | null = null;
  let finalText = "";
  let turnComplete = false;
  let connectError: string | null = null;

  const frameSamples = Math.max(1, Math.round(sampleRate / 10));
  const frames: string[] = [];
  for (let i = 0; i < samples.length; i += frameSamples) {
    const chunk = samples.subarray(i, i + frameSamples);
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
    // FIX (Dec 8): inputAudioTranscription is ALWAYS set — the
    // official quickstart sets it even for auto-detect
    // (languageCodes: []). Omitting it leaves transcription off.
    config.inputAudioTranscription = {
      languageCodes: language === "auto" ? [] : [LANG_CODE[language]],
    };
    const connected = await ai.live.connect({
      model: V4_TRANSCRIBE_MODEL,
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
    return {
      error: "gemini_live_unavailable",
      reason: "connect_failed",
      ms: elapsed(),
      detail: connectError,
    };
  }

  if (setupMs === null) setupMs = elapsed();
  firstAudioAt = elapsed();
  try {
    for (const frame of frames) {
      session.sendRealtimeInput({
        audio: { data: frame, mimeType: `audio/pcm;rate=${sampleRate}` },
      });
      await sleep(100);
    }
    // FIX (Dec 8): signal end of stream, exactly as the official
    // quickstart does. Without it the turn never finalises for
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
  const waitUntil = Date.now() + 6000;
  while (Date.now() < waitUntil && !turnComplete) {
    await sleep(100);
    if (finalText && Date.now() - lastAudioAt > 2500 && audioEndToFinalMs !== null) break;
  }
  try {
    session.close();
  } catch {
    /* already closed */
  }
  return {
    events,
    finalText,
    setupMs,
    timeToFirstPartialMs,
    audioEndToFinalMs,
    turnComplete,
    ms: elapsed(),
    frames: frames.length,
    audioSec: samples.length / sampleRate,
  };
}
