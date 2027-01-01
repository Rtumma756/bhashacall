/**
 * Current free providers behind the runtime interfaces. ASR/translate
 * go through the existing server routes (Groq Whisper + Groq-first
 * translate chain, server allowlist hi/te/gu/en); TTS is Groq for
 * English and the device voice (speechSynthesis hi-IN/gu-IN/te-IN,
 * primed on the Create/Join tap) for Hindi/Gujarati/Telugu, with
 * device voice as the English fallback. No paid provider, ever:
 * a paid-only model is skipped, per standing rule.
 */
import { speakWithSpeechSynthesis } from "@/lib/call-webspeech";
import {
  ProviderError,
  type AsrProvider, type RuntimeLang, type TranslateProvider, type TtsProvider,
} from "./types";

async function jsonOrThrow(res: Response): Promise<Record<string, unknown>> {
  if (!res.ok) throw new ProviderError(res.status, `provider ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

export const groqAsrProvider: AsrProvider = {
  id: "groq-whisper",
  async transcribe({ wav, language }) {
    const form = new FormData();
    form.append("file", wav, "clause.wav");
    form.append("language", language);
    form.append("speakerLang", language);
    const data = await jsonOrThrow(
      await fetch("/api/groq-transcribe", { method: "POST", body: form }));
    return {
      text: typeof data.text === "string" ? data.text : "",
      noSpeech: data.noSpeech === true,
    };
  },
};

export const groqTranslateProvider: TranslateProvider = {
  id: "groq-translate-chain",
  async translate({ text, from, to, context }) {
    const data = await jsonOrThrow(await fetch("/api/groq-translate", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text, from, to, speakerLang: from,
        ...(context?.length ? { context } : {}),
      }),
    }));
    const translated = typeof data.translated === "string" ? data.translated.trim() : "";
    if (!translated) throw new ProviderError(502, "translate empty");
    return { translated };
  },
};

/** In-flight Groq TTS audio, so interruption can pause/resume it. */
let currentGroqAudio: HTMLAudioElement | null = null;
export const groqEnglishTtsProvider: TtsProvider = {
  id: "groq-tts-en",
  canSpeak: (lang: RuntimeLang) => lang === "en",
  async speak({ text, onStart }) {
    const res = await fetch("/api/groq-tts", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: text.slice(0, 200), lang: "en" }),
    });
    if (!res.ok) throw new ProviderError(res.status, `tts ${res.status}`);
    const url = URL.createObjectURL(await res.blob());
    const audio = new Audio(url);
    currentGroqAudio = audio;
    try {
      await new Promise<void>((resolve, reject) => {
        let started = false;
        audio.onplay = () => { started = true; onStart?.(); };
        audio.onended = () => resolve();
        audio.onerror = () => (started ? resolve() : reject(new ProviderError(502, "tts audio error")));
        void audio.play().catch(() => (started ? resolve() : reject(new ProviderError(502, "tts play refused"))));
        setTimeout(resolve, 30_000);
      });
    } finally {
      if (currentGroqAudio === audio) currentGroqAudio = null;
      URL.revokeObjectURL(url);
    }
  },
  pause: () => { try { currentGroqAudio?.pause(); } catch { /* done */ } },
  resume: () => { void currentGroqAudio?.play().catch(() => undefined); },
};

export const browserTtsProvider: TtsProvider = {
  id: "browser-tts",
  canSpeak: () => true,
  async speak({ text, lang, onStart }) {
    let started = false;
    await speakWithSpeechSynthesis(text, lang, {
      queue: true,
      onStart: () => { started = true; onStart?.(); },
    });
    // No device voice for this language = honest failure so the
    // chain/diag say so; original voice was never ducked.
    if (!started) throw new ProviderError(0, `no device voice for ${lang}`);
  },
  pause: () => { try { window.speechSynthesis?.pause(); } catch { /* done */ } },
  resume: () => { try { window.speechSynthesis?.resume(); } catch { /* done */ } },
};
