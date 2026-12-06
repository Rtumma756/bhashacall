/**
 * speech-synth.ts — speak text with the phone's own voices
 * (V1, Dec 6, 2026). Extracted from the deleted
 * lib/call-webspeech.ts: the Web Speech *recognition* fallback
 * is gone in V1, but speechSynthesis voice-over is still how
 * translated turns are spoken aloud (all languages — the
 * Gemini engine has no server TTS leg).
 *
 * Cancels any utterance in progress first — a live call always
 * speaks the latest turn, never a stale queue. Picks a voice
 * matching the language from the warmed-up cache
 * (lib/voice-warmup — the list is loaded at app start, so the
 * pick is instant instead of racing iOS's async voice load);
 * otherwise the browser's default for the utterance language.
 *
 * Returns a promise that resolves when the utterance ends (or
 * immediately when synthesis is unavailable) — the Gemini
 * engine uses it to know when its voice-over actually
 * finished, so the page's mic mute brackets the real audio.
 * The hooks fire on the utterance's own start/end for callers
 * that cannot await. The promise never rejects.
 */

import { LANG_BCP47, type Lang } from "./peer";
import { pickVoiceForLang } from "./voice-warmup";

export function speakWithSpeechSynthesis(
  text: string,
  lang: Lang,
  hooks?: { onStart?: () => void; onEnd?: () => void },
): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      hooks?.onEnd?.();
      resolve();
    };
    try {
      if (typeof window === "undefined" || !window.speechSynthesis) {
        finish();
        return;
      }
      const synth = window.speechSynthesis;
      synth.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = LANG_BCP47[lang];
      utterance.rate = 1;
      const voice = pickVoiceForLang(LANG_BCP47[lang]);
      if (voice) utterance.voice = voice;
      utterance.onstart = () => hooks?.onStart?.();
      utterance.onend = finish;
      utterance.onerror = finish;
      // A missing onend (detached synthesis) must not hold the
      // mic mute forever: resolve on a generous duration estimate.
      const safetyMs = Math.min(60_000, Math.ceil(text.length / 12) * 1000 + 5000);
      setTimeout(finish, safetyMs);
      synth.speak(utterance);
    } catch {
      /* speechSynthesis unavailable — text stays on screen */
      finish();
    }
  });
}
