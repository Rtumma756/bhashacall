/**
 * no-speech-audio.ts — server-side silence filter for STT routes
 * (Dec 16, 2026 3-person call). Silence probe evidence: EVERY
 * chunked STT leg hallucinates a fluent sentence on digital
 * silence ("Very cold", "Dinner already done" class) — the
 * client silence gate was the only net, and a quiet/rms~0 Live
 * final's confirmation probe sent that silence to the legs,
 * where a hallucinated "confirmation" could agree with the
 * invented final. The server now measures the WAV itself before
 * any upstream call: no speech energy = empty text, no upstream
 * quota burned, no hallucination to confirm with.
 *
 * Threshold: speech-undiluted RMS (loudest 30% of 100 ms
 * windows, same shape as turnSpeechRms) below 0.001 — digital
 * silence (0) and room floor never pass; measured quiet speech
 * (0.0015-0.006, Dec 13 host Telugu) passes. Non-WAV audio
 * cannot be measured here and passes through unchanged (the
 * client sends WAV; container shapes are refused upstream of
 * this check by the routes' 415 rule).
 */
import { parseWavPcm16 } from "./v4-trial";

export const NO_SPEECH_SPEECH_RMS = 0.001;

export interface WavSpeechStats {
  /** Whole-file RMS (silence-diluted). */
  rms: number;
  /** Speech-undiluted RMS: loudest 30% of 100 ms windows. */
  speechRms: number;
  peak: number;
  durationMs: number;
}

export function wavSpeechStats(buf: Buffer): WavSpeechStats | null {
  const wav = parseWavPcm16(buf);
  if (!wav || wav.samples.length === 0 || wav.sampleRate <= 0) return null;
  const { samples, sampleRate } = wav;
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] / 32768;
    sum += v * v;
    const a = Math.abs(v);
    if (a > peak) peak = a;
  }
  const rms = Math.sqrt(sum / samples.length);
  const window = Math.max(1, Math.floor(sampleRate / 10));
  const windowRms: number[] = [];
  for (let start = 0; start < samples.length; start += window) {
    const end = Math.min(samples.length, start + window);
    let s = 0;
    for (let i = start; i < end; i++) {
      const v = samples[i] / 32768;
      s += v * v;
    }
    windowRms.push(Math.sqrt(s / Math.max(1, end - start)));
  }
  windowRms.sort((a, b) => b - a);
  const take = Math.max(1, Math.ceil(windowRms.length * 0.3));
  const top = windowRms.slice(0, take);
  const speechRms = Math.sqrt(
    top.reduce((acc, v) => acc + v * v, 0) / Math.max(1, top.length),
  );
  return {
    rms,
    speechRms,
    peak,
    durationMs: Math.round((samples.length / sampleRate) * 1000),
  };
}

/** True only when the audio is measurable WAV AND carries no
 * speech energy. Unmeasurable (non-WAV) audio is never filtered
 * here — false means "let the leg decide", not "speech proven". */
export function isNoSpeechWav(buf: Buffer): boolean {
  const stats = wavSpeechStats(buf);
  if (!stats) return false;
  return stats.speechRms < NO_SPEECH_SPEECH_RMS;
}
