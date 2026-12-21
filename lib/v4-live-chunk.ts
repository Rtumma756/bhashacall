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

/** Dec 12 STT fix: pacing for the chunked replay. The leg used
 * to replay the turn at real-time pace (100 ms sleep per 100 ms
 * frame) AFTER the speaker had already finished — an 8.3 s
 * turn measured 15.4 s end-to-end on the Preview, and any turn
 * near the client's 6 s leg timeout could never land. Frames
 * now go at 4x real time (25 ms per 100 ms frame): the server
 * VAD reads silence from the audio content, and audioStreamEnd
 * still signals the true end. The leg is a fallback behind
 * OpenRouter (te/gu) / in a race with Groq (hi/en), so if a
 * future upstream rejects fast pacing the turn still lands on
 * the other leg — QA must re-measure this leg on Preview. */
export const V4_LIVE_CHUNK_FRAME_MS = 100;
export const V4_LIVE_CHUNK_PACE_MS = 25;

const LANG_CODE: Record<string, string> = {
  hi: "hi-IN",
  te: "te-IN",
  gu: "gu-IN",
  en: "en-IN",
};

/**
 * ASR language codes for the chunked leg (QA D3, Dec 13): the
 * client sends speakerLang (the speaker's SELECTED language)
 * with language="auto", but the route ignored it and this leg
 * ran bare auto-detect (languageCodes: []) — the exact accent
 * failure the Dec 13 round set out to remove. A valid
 * speakerLang now yields the selected-first candidate list
 * (same order as peer.asrLanguageCodes: hi/te/gu/en, selected
 * first — a hint, never a pin, so code-mix still transcribes).
 * An explicit pinned `language` (trial bench) still wins when
 * no speakerLang is sent; neither = auto-detect [].
 */
export function liveChunkLanguageCodes(
  language: string,
  speakerLang?: string | null,
): string[] {
  if (speakerLang && LANG_CODE[speakerLang]) {
    const rest = Object.keys(LANG_CODE).filter((c) => c !== speakerLang);
    return [speakerLang, ...rest].map((c) => LANG_CODE[c]);
  }
  return language === "auto" || !LANG_CODE[language] ? [] : [LANG_CODE[language]];
}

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
 * samples at 4x real-time pace in 100 ms frames (see
 * V4_LIVE_CHUNK_PACE_MS), and return the full
 * event log + final text. `language` is one of hi/te/gu/en/auto.
 * The caller validates the audio (16 kHz mono PCM) before this —
 * the route 400s anything else instead of guessing.
 */
export async function runTranscribeLiveChunk(opts: {
  apiKey: string;
  samples: Int16Array;
  sampleRate: number;
  language: string;
  /** Speaker's selected language (hi/te/gu/en) — accent hint,
   * selected-first candidate codes; see liveChunkLanguageCodes. */
  speakerLang?: string | null;
}): Promise<V4LiveChunkResult | V4LiveChunkFailure> {
  const { apiKey, samples, sampleRate, language, speakerLang } = opts;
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
          prefixPaddingMs: 300, // onset padding retained (QA Dec20: not a latency knob)
          silenceDurationMs: 400, // Dec 20 continuous pickup both directions
        },
      },
    };
    // FIX (Dec 8): inputAudioTranscription is ALWAYS set — the
    // official quickstart sets it even for auto-detect
    // (languageCodes: []). Omitting it leaves transcription off.
    config.inputAudioTranscription = {
      languageCodes: liveChunkLanguageCodes(language, speakerLang),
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
      await sleep(V4_LIVE_CHUNK_PACE_MS);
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
  // Dec 12: the old break compared Date.now() (epoch) against
  // lastAudioAt (elapsed ms) — always true, so the wait exited
  // on the first poll after any final. Same clock now: exit
  // once a final has landed and 400 ms of quiet followed the
  // audio end (finals measured ~70 ms after audio end), hard
  // cap 6 s.
  const waitUntil = Date.now() + 6000;
  while (Date.now() < waitUntil && !turnComplete) {
    await sleep(50);
    if (finalText && audioEndToFinalMs !== null && elapsed() - lastAudioAt > 400) break;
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
