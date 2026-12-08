/**
 * v4-deepgram.ts — JusTalk V4 trial: Deepgram Nova-3 Multilingual
 * STT harness (PREPARED, NOT RUN — Dec 8, 2026).
 *
 * Status: BLOCKED. No Deepgram account exists and no
 * DEEPGRAM_API_KEY is set in Vercel env. Parent task: create the
 * free Deepgram account ($200 credit, no card) and put the key in
 * the Vercel project env (Preview + Production). Until then the
 * /api/v4-trial/stt-deepgram route answers 503 not_configured
 * and this function is never called with a real key.
 *
 * Intended call (once the key exists): open a Nova-3 streaming
 * WebSocket, pin the language per speaker (Chariot Oct 2026
 * found auto mode unusable for Telugu/Gujarati until a language
 * code was supplied), feed 16 kHz mono PCM in ~100 ms frames at
 * real-time pace, and collect timestamped interim/final
 * transcripts with the same event-log shape as the Gemini Live
 * trial route so the legs are comparable.
 *
 * Endpoint: wss://api.deepgram.com/v1/listen
 *   ?model=nova-3&language=<hi|te|gu|en-IN>&smart_format=true
 *   &interim_results=true&endpointing=300&utterance_end_ms=1000
 * Auth: Authorization: Token <key> (NOT Bearer).
 * Audio: linear16, 16000 Hz, 1 channel (the bench harness
 * produces exactly this WAV; the route parses it with
 * parseWavPcm16 from lib/v4-trial.ts and sends raw PCM frames).
 * Close: send a CloseStream message, then wait for the final
 * transcript before closing the socket.
 */

export const DEEPGRAM_WS_URL = "wss://api.deepgram.com/v1/listen";
export const DEEPGRAM_MODEL = "nova-3";

/** Language codes for the Nova-3 `language` param (pinned per
 * speaker — see header). en-IN for Indian English. */
export const DEEPGRAM_LANGS = new Set(["hi", "te", "gu", "en-IN"]);

export interface DeepgramTrialEvent {
  /** ms since the session's first audio frame was sent. */
  tMs: number;
  kind: "interim" | "final" | "utterance_end" | "error" | "close";
  text?: string;
  detail?: string;
}

export interface DeepgramTrialResult {
  events: DeepgramTrialEvent[];
  finalText: string;
  /** ms from first audio frame to first interim. */
  timeToFirstPartialMs: number | null;
  /** ms from last audio frame sent to last final received. */
  audioEndToFinalMs: number | null;
}

/**
 * Stream 16 kHz mono PCM to Deepgram Nova-3 and collect the
 * transcript events. NOT called anywhere until DEEPGRAM_API_KEY
 * exists — the route gates on the key first. `apiKey` is never
 * logged or returned.
 */
export async function deepgramTranscribeLive(opts: {
  apiKey: string;
  pcm: Int16Array;
  sampleRate: number;
  language: string;
  /** ms to wait after the last frame for the final transcript. */
  finalWaitMs?: number;
}): Promise<DeepgramTrialResult> {
  const finalWaitMs = opts.finalWaitMs ?? 5000;
  const events: DeepgramTrialEvent[] = [];
  const params = new URLSearchParams({
    model: DEEPGRAM_MODEL,
    language: opts.language,
    smart_format: "true",
    interim_results: "true",
    endpointing: "300",
    utterance_end_ms: "1000",
  });
  const ws = new WebSocket(`${DEEPGRAM_WS_URL}?${params.toString()}`);
  const t0 = Date.now();
  const elapsed = () => Date.now() - t0;
  let firstAudioAt = 0;
  let lastAudioAt = 0;
  let timeToFirstPartialMs: number | null = null;
  let audioEndToFinalMs: number | null = null;
  let finalText = "";
  let openError: string | null = null;

  const frames: Uint8Array[] = [];
  const FRAME_SAMPLES = 1600; // 100 ms at 16 kHz
  for (let i = 0; i < opts.pcm.length; i += FRAME_SAMPLES) {
    const chunk = opts.pcm.subarray(i, i + FRAME_SAMPLES);
    const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    frames.push(bytes);
  }

  const done = new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    ws.onopen = () => {
      firstAudioAt = elapsed();
      // Real-time pace: 100 ms of audio every 100 ms, so
      // partial timing is measured, not simulated.
      let i = 0;
      const timer = setInterval(() => {
        if (i < frames.length) {
          ws.send(frames[i]);
          i++;
        } else {
          clearInterval(timer);
          lastAudioAt = elapsed();
          try {
            ws.send(JSON.stringify({ type: "CloseStream" }));
          } catch {
            /* socket already gone */
          }
          setTimeout(finish, finalWaitMs);
        }
      }, 100);
    };
    ws.onmessage = (ev: MessageEvent) => {
      let data: unknown = null;
      try {
        data = JSON.parse(typeof ev.data === "string" ? ev.data : "{}");
      } catch {
        return;
      }
      if (!data || typeof data !== "object") return;
      const d = data as {
        type?: unknown;
        channel?: { alternatives?: Array<{ transcript?: unknown }> };
        is_final?: unknown;
        speech_final?: unknown;
      };
      if (d.type === "Results") {
        const text =
          typeof d.channel?.alternatives?.[0]?.transcript === "string"
            ? (d.channel.alternatives[0].transcript as string)
            : "";
        if (!text) return;
        const isFinal = d.is_final === true;
        if (isFinal) {
          finalText = finalText ? `${finalText} ${text}` : text;
          if (lastAudioAt > 0 && audioEndToFinalMs === null) {
            audioEndToFinalMs = elapsed() - lastAudioAt;
          }
        } else if (timeToFirstPartialMs === null && firstAudioAt > 0) {
          timeToFirstPartialMs = elapsed() - firstAudioAt;
        }
        events.push({
          tMs: elapsed(),
          kind: isFinal ? "final" : "interim",
          text,
        });
      } else if (d.type === "UtteranceEnd") {
        events.push({ tMs: elapsed(), kind: "utterance_end" });
      } else if (d.type === "Error") {
        events.push({ tMs: elapsed(), kind: "error", detail: JSON.stringify(data).slice(0, 300) });
      }
    };
    ws.onerror = () => {
      openError = "websocket error";
      events.push({ tMs: elapsed(), kind: "error", detail: "websocket error" });
      finish();
    };
    ws.onclose = () => {
      events.push({ tMs: elapsed(), kind: "close" });
      finish();
    };
    // Hard cap: a session that never produces a final must not
    // hold the serverless function past its deadline.
    setTimeout(finish, (frames.length + 1) * 100 + finalWaitMs + 5000);
  });

  await done;
  try {
    ws.close();
  } catch {
    /* already closed */
  }
  if (openError && events.length === 0) {
    throw new Error(openError);
  }
  return { events, finalText, timeToFirstPartialMs, audioEndToFinalMs };
}
