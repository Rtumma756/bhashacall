/**
 * JTCE model-independent runtime — provider interfaces (Jan 1, 2027).
 * The call page talks to these interfaces only; swapping a model is
 * registering a different provider, never rewriting the call. Free
 * providers only, no retraining. Current providers: Groq ASR +
 * Groq-chain translate (server routes), Groq English TTS, browser
 * speechSynthesis for hi/gu/te (see providers.ts).
 */
export type RuntimeLang = "en" | "hi" | "gu" | "te";

export class ProviderError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "ProviderError";
  }
}
export const providerStatus = (err: unknown): number =>
  err instanceof ProviderError ? err.status : 0;

export interface AsrInput { wav: Blob; language: RuntimeLang }
export interface AsrResult { text: string; noSpeech?: boolean }
export interface AsrProvider {
  id: string;
  transcribe(input: AsrInput): Promise<AsrResult>;
}

export interface TranslateInput {
  text: string;
  from: RuntimeLang;
  to: RuntimeLang;
  /** Memory-notebook hint lines (user-visible, local-stored). */
  context?: string[];
}
export interface TranslateResult { translated: string }
export interface TranslateProvider {
  id: string;
  translate(input: TranslateInput): Promise<TranslateResult>;
}

export interface TtsInput {
  text: string;
  lang: RuntimeLang;
  /** Fires only when audio actually starts (duck original then). */
  onStart?: () => void;
}
export interface TtsProvider {
  id: string;
  canSpeak(lang: RuntimeLang): boolean;
  speak(input: TtsInput): Promise<void>;
  /** Interruption: pause/resume in-flight speech if supported. */
  pause?: () => void;
  resume?: () => void;
}
