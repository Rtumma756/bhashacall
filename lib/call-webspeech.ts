/**
 * Web Speech fallback (Dec 3, 2026) — the no-key, no-cap backup
 * at the end of the fallback chain (Live -> Groq -> Web Speech).
 * Text-only first.
 *
 * Architecture — SPEAKER-side, by necessity: the browser's
 * SpeechRecognition hears ONLY the device microphone; it cannot
 * transcribe a remote audio stream. So this engine transcribes
 * MY speech (my language) on my phone, translates it (Groq's
 * meaning-first route first, MyMemory only when Groq does not
 * answer), and the page sends the translated text to each peer
 * (data channel if open, else the media-path return call — the
 * same transport as the roster push). The peer displays it
 * (Text only) or speaks it via speechSynthesis (Translated
 * only). The direction is reversed from Live/Groq
 * (receiver-side) — that is the only shape the Web Speech API
 * allows, and the README says so.
 *
 * Translation: MyMemory (GET api.mymemory.translated.net/get,
 * no key, CORS *). Anonymous cap 5,000 chars/day, 500 bytes per
 * request — a thin last-resort MT, not a workhorse; a long call
 * exhausts it, and quality varies by language pair. When MT
 * fails or returns the source unchanged, the ORIGINAL text is
 * delivered marked untranslated, so the peer sees my words in
 * my language rather than nothing (the page shows it as the
 * heard line, never as a translation).
 *
 * iOS Safari (AGENTS.md): recognition.start() is allowed ONLY
 * from a user gesture, and iOS ignores `continuous` — one tap =
 * one utterance. This engine starts from the fallback trigger
 * (NOT a gesture), so on iOS the first start is refused and the
 * engine arms a one-time pointerdown/touchstart listener: the
 * user's next tap starts listening, and after each utterance it
 * re-arms for the next tap (push-to-talk). On desktop,
 * continuous + auto-restart keeps it going. The engine never
 * reports a refused start as a blocked mic.
 *
 * Quality varies by browser and language — Chrome's recognition
 * is cloud-backed, iOS Safari's is Apple's on-device/cloud STT,
 * and speechSynthesis voices are the phone's system voices.
 * en/te/hi/gu are all supported by recognition on iOS 17+ and
 * by speechSynthesis on modern phones, but accuracy and voice
 * quality differ per device.
 */

import { coolLeg, isLegCooled } from "./leg-cooldown";
import { LANG_BCP47, type Lang } from "./peer";
import type { DiagEngineEventKind } from "./call-diag";
import { pickVoiceForLang } from "./voice-warmup";
import { TRANSLATION_TTS_VOLUME } from "./v5-latency";

export type WebSpeechState = "connecting" | "listening" | "failed" | "ended";
/** "service-unavailable" (Dec 5): the recognition SERVICE
 * refused the session ("service-not-allowed") — the browser's
 * speech service is not available in this context at all. That
 * is a deterministic refusal, not a transient error: burning
 * the 3-error budget on it first only delayed the honest
 * answer, and the page showed nothing while the modes sat
 * dead. It fails at once, and the page says so in plain words. */
export type WebSpeechFailureKind = "rate-limited" | "unavailable" | "unsupported" | "service-unavailable";

export interface WebSpeechCallbacks {
  /** My speech, translated into a peer's language (or the
   * original text, translated=false, when MT failed). One call
   * per peer language. */
  onMyTranslatedText(text: string, targetLang: Lang, translated: boolean): void;
  /** My speech as recognised (final only) — the local heard line. */
  onMyHeardText?(text: string, isFinal: boolean): void;
  onFailure(kind: WebSpeechFailureKind): void;
  onStateChange(state: WebSpeechState): void;
  onDiagEvent?(kind: DiagEngineEventKind, detail: string): void;
  /** Dec 6: which provider served a translation (the shared
   * route reports "groq" | "ernie" | "gemini") — the page shows
   * a fallback leg plainly. */
  onLegUsed?(step: "transcribe" | "translate", leg: "groq" | "ernie" | "gemini"): void;
}

export interface CallWebSpeechSessionOpts {
  /** My language — what the recogniser listens for. */
  myLang: Lang;
  /** The peers' languages — one translation per target. */
  targetLangs: Lang[];
  callbacks: WebSpeechCallbacks;
  /** Tests only — defaults to the global fetch. */
  fetchFn?: typeof fetch;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<{
    isFinal: boolean;
    [index: number]: { transcript: string };
  }>;
}

const MYMEMORY_URL = "https://api.mymemory.translated.net/get";
/** MyMemory counts each request's size; 500 bytes is its per-request cap. */
const MYMEMORY_MAX_BYTES = 450;
/** Consecutive recognition errors before the session gives up. */
const MAX_CONSECUTIVE_RECOGNITION_ERRORS = 3;

function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent);
}

/** Dec 13 parity: WebSpeech is DISABLED where it cannot work
 * in-call — no ctor, iOS (start() needs a gesture per
 * utterance; the 16:53 log shows not-allowed x4 on the guest
 * phone, each restart re-probing), or a persisted refusal
 * cooldown from a previous session on this device. The page
 * checks this BEFORE minting a session and goes straight to
 * the honest failed-open state instead of churn. */
export function webSpeechSupported(): boolean {
  if (isIOS()) return false;
  if (isLegCooled("webspeech:unsupported")) return false;
  return recognitionCtor() !== null;
}

function recognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/**
 * Speak text with the phone's own voices (shared by the Groq
 * engine for non-English targets and by the Web Speech peer
 * side). Cancels any utterance in progress first — a live call
 * always speaks the latest turn, never a stale queue. Picks a
 * voice matching the language from the warmed-up cache
 * (lib/voice-warmup — the list is loaded at app start, so the
 * pick is instant instead of racing iOS's async voice load);
 * otherwise the browser's default for the utterance language.
 *
 * Returns a promise that resolves when the utterance ends (or
 * immediately when synthesis is unavailable) — the Groq engine
 * uses it to know when its voice-over actually finished, so the
 * page's mic mute brackets the real audio. The hooks fire on the
 * utterance's own start/end for callers that cannot await. The
 * promise never rejects.
 */
/** R3 SRC12: while JTCE serialized TTS is speaking/queued,
 *  no caller may synth.cancel() it mid-clause. Legacy voice
 *  queues behind instead of cutting the clause. */
let jtceTtsProtectedCount = 0;
export function setJtceTtsProtected(on: boolean): void {
  // R5 TTS: refcounted — clause A ending must not unprotect
  // clause B still queued/speaking (boolean did exactly that).
  jtceTtsProtectedCount = Math.max(
    0, jtceTtsProtectedCount + (on ? 1 : -1));
}
export function jtceTtsProtectedActive(): boolean {
  return jtceTtsProtectedCount > 0;
}
/** R14 iOS TTS prime: Safari only honours speechSynthesis
 *  after a speak() inside a user gesture; clause voice fires
 *  from a timer seconds later and can queue silently on a
 *  phone that never primed (text lands, no voice). Called
 *  from unlockAudio (Create/Join tap). Silent, once. */
let speechPrimed = false;
export function primeSpeechSynthesis(): void {
  if (speechPrimed) return;
  try {
    if (typeof window === "undefined" || !window.speechSynthesis) return;
    const u = new SpeechSynthesisUtterance(".");
    u.volume = 0;
    u.rate = 2;
    window.speechSynthesis.speak(u);
    speechPrimed = true;
  } catch { /* text stays on screen */ }
}

export function speakWithSpeechSynthesis(
  text: string,
  lang: Lang,
  hooks?: {
    onStart?: () => void; onEnd?: () => void; onError?: () => void;
    pitch?: number; rate?: number;
    /** JTCE serialized clause: queue, never cancel prior. */
    queue?: boolean;
  },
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
      // R3: serialized JTCE clauses never cancel each other;
      // legacy callers queue behind protected JTCE voice.
      if (!hooks?.queue && !jtceTtsProtectedActive()) synth.cancel();
      // Dec 11 hold round: an iOS audio interruption (call, Siri,
      // backgrounding) leaves speechSynthesis PAUSED — every later
      // utterance queues silently and the translation voice "stops
      // after a few minutes" while text keeps landing. Resume
      // before speaking and keep resuming while this utterance is
      // in flight.
      try { synth.resume(); } catch { /* no-op */ }
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = LANG_BCP47[lang];
      utterance.rate = hooks?.rate ?? 1;
      // Per-speaker preset pitch variant (conference fan-out);
      // default 1 everywhere else.
      utterance.pitch = hooks?.pitch ?? 1;
      // Full volume, pinned (both sides reported translation very
      // low; volume caps at 1, ducking touches only raw audio).
      utterance.volume = TRANSLATION_TTS_VOLUME;
      const voice = pickVoiceForLang(LANG_BCP47[lang]);
      if (voice) utterance.voice = voice;
      utterance.onstart = () => hooks?.onStart?.();
      utterance.onend = finish;
      utterance.onerror = () => { hooks?.onError?.(); finish(); };
      // A missing onend (detached synthesis) must not hold the
      // mic mute forever: resolve on a generous duration estimate.
      // Dec 11: the safety path also CANCELS + resumes the synth —
      // resolving alone left a wedged/paused queue that swallowed
      // every later utterance (voice dies, text continues).
      const safetyMs = Math.min(60_000, Math.ceil(text.length / 12) * 1000 + 5000);
      const resumeTick = setInterval(() => {
        if (done) { clearInterval(resumeTick); return; }
        try { if (synth.paused) synth.resume(); } catch { /* no-op */ }
      }, 1000);
      setTimeout(() => {
        clearInterval(resumeTick);
        if (!done && !hooks?.queue && !jtceTtsProtectedActive()) {
          // Legacy wedged-queue recovery only. R5 TTS: a JTCE
          // queued clause's safety timeout must NOT cancel the
          // whole queued chain behind it — finish this
          // utterance, resume, let the chain proceed.
          try { synth.cancel(); synth.resume(); } catch { /* no-op */ }
        } else if (!done) {
          try { synth.resume(); } catch { /* no-op */ }
        }
        finish();
      }, safetyMs);
      synth.speak(utterance);
    } catch {
      /* speechSynthesis unavailable — text stays on screen */
      finish();
    }
  });
}

export class CallWebSpeechSession {
  private readonly myLang: Lang;
  private readonly targetLangs: Lang[];
  private readonly callbacks: WebSpeechCallbacks;
  private readonly fetchFn: typeof fetch;

  private state: WebSpeechState = "connecting";
  private ended = false;
  private failed = false;
  private recognition: SpeechRecognitionLike | null = null;
  private gestureRetryArmed = false;
  private consecutiveRecognitionErrors = 0;
  private mtExhausted = false;

  constructor(opts: CallWebSpeechSessionOpts) {
    this.myLang = opts.myLang;
    this.targetLangs = opts.targetLangs;
    this.callbacks = opts.callbacks;
    this.fetchFn = opts.fetchFn ?? fetch.bind(window);
    // Test-only: expose the session so Playwright can observe
    // it — including a start() that fails before listening (no
    // SpeechRecognition in headless Chromium). No production
    // effect.
    if (typeof window !== "undefined") {
      const hook = (
        window as unknown as { __CALL_LIVE_TEST__?: unknown }
      ).__CALL_LIVE_TEST__;
      if (hook) {
        (window as unknown as { __CALL_WEBSPEECH_SESSION__?: CallWebSpeechSession }).__CALL_WEBSPEECH_SESSION__ =
          this;
      }
    }
  }

  start(): void {
    if (this.ended || this.failed) return;
    if (!webSpeechSupported()) {
      coolLeg("webspeech:unsupported", 600_000);
      this.fail("unsupported", "SpeechRecognition unavailable in this browser (disabled)");
      return;
    }
    const Ctor = recognitionCtor()!;
    this.setState("connecting");
    try {
      const recognition = new Ctor();
      recognition.lang = LANG_BCP47[this.myLang];
      // Desktop: continuous + auto-restart (AGENTS.md). iOS
      // ignores continuous — one utterance per start — and the
      // onend handler re-arms the gesture listener below.
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      recognition.onresult = (e) => this.onResult(e);
      recognition.onerror = (e) => this.onError(e);
      recognition.onend = () => this.onEnd();
      this.recognition = recognition;
      this.startRecognition();
    } catch {
      this.fail("unsupported", "could not create SpeechRecognition");
      return;
    }
    this.setState("listening");
  }

  end(_reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.disarmGestureRetry();
    try {
      this.recognition?.abort();
    } catch {
      /* already stopped */
    }
    this.recognition = null;
    try {
      window.speechSynthesis?.cancel();
    } catch {
      /* ignore */
    }
    this.setState("ended");
  }

  debug(): Record<string, unknown> {
    return {
      state: this.state,
      myLang: this.myLang,
      targetLangs: this.targetLangs,
      gestureRetryArmed: this.gestureRetryArmed,
      mtExhausted: this.mtExhausted,
      consecutiveRecognitionErrors: this.consecutiveRecognitionErrors,
    };
  }

  // -- recognition ------------------------------------------------

  private startRecognition(): void {
    if (!this.recognition || this.ended || this.failed) return;
    try {
      this.recognition.start();
      this.gestureRetryArmed = false;
    } catch (e) {
      // iOS Safari: start() outside a user gesture throws
      // NotAllowedError — NOT a blocked mic. Arm the gesture
      // retry and wait for the user's next tap (AGENTS.md).
      const name = (e as { name?: string })?.name ?? "";
      if (name === "NotAllowedError" || name === "InvalidStateError") {
        this.armGestureRetry();
      } else {
        this.fail("unavailable", `recognition start failed: ${name || "unknown"}`);
      }
    }
  }

  private armGestureRetry(): void {
    if (this.gestureRetryArmed || this.ended || this.failed) return;
    this.gestureRetryArmed = true;
    const retry = () => {
      this.disarmGestureRetry();
      if (this.ended || this.failed) return;
      this.startRecognition();
    };
    window.addEventListener("pointerdown", retry, { once: true });
    window.addEventListener("touchstart", retry, { once: true });
    // Keep the handler reachable so disarm can remove it.
    (this as unknown as { __wsGestureRetry?: () => void }).__wsGestureRetry = retry;
  }

  private disarmGestureRetry(): void {
    const retry = (this as unknown as { __wsGestureRetry?: () => void }).__wsGestureRetry;
    if (!retry) return;
    window.removeEventListener("pointerdown", retry);
    window.removeEventListener("touchstart", retry);
    (this as unknown as { __wsGestureRetry?: () => void }).__wsGestureRetry = undefined;
    this.gestureRetryArmed = false;
  }

  private onResult(e: SpeechRecognitionEventLike): void {
    if (this.ended || this.failed) return;
    // Interim results are cumulative repeats — only a FINAL
    // result is a turn (the same rule as the Live engine's
    // heard-final gate).
    for (let i = 0; i < e.results.length; i++) {
      const result = e.results[i];
      if (!result?.isFinal) continue;
      const text = (result[0]?.transcript ?? "").trim();
      if (!text) continue;
      this.consecutiveRecognitionErrors = 0;
      this.callbacks.onMyHeardText?.(text, true);
      void this.translateAndDeliver(text);
    }
  }

  private onError(e: { error?: string }): void {
    if (this.ended || this.failed) return;
    const error = e.error ?? "";
    // "no-speech" is normal (a pause); "aborted" is our own
    // stop. Neither is a failure.
    if (error === "no-speech" || error === "aborted") return;
    if (error === "not-allowed") {
      // Mic blocked OR start outside a gesture. One gesture
      // retry; a second refusal with no result is deterministic
      // on this device — disable + fail once, never re-probe x4.
      this.consecutiveRecognitionErrors++;
      if (this.consecutiveRecognitionErrors >= 2) {
        coolLeg("webspeech:unsupported", 600_000);
        this.fail("unsupported", "recognition not allowed on this device (disabled)");
        return;
      }
      this.armGestureRetry();
      return;
    }
    if (error === "service-not-allowed") {
      // Dec 5: the recognition SERVICE refused the session —
      // the browser's speech service is not available in this
      // context (Dec 5 call: both phones hit this after Groq
      // died, and the modes went silently dead). Deterministic:
      // fail at once with a distinct kind so the page can say
      // so in plain words, instead of burning the 3-error
      // budget on a refusal that will not clear.
      coolLeg("webspeech:unsupported", 600_000);
      this.fail("service-unavailable", "recognition service not allowed in this browser");
      return;
    }
    // "network" (the recogniser's cloud backend unreachable) and
    // "audio-capture" (no mic) — a few in a row means the
    // fallback cannot hear, so give up cleanly.
    this.consecutiveRecognitionErrors++;
    this.callbacks.onDiagEvent?.("quiet-note", `webspeech recognition error: ${error}`);
    if (this.consecutiveRecognitionErrors >= MAX_CONSECUTIVE_RECOGNITION_ERRORS) {
      this.fail("unavailable", `recognition errored ${this.consecutiveRecognitionErrors}x: ${error}`);
    }
  }

  private onEnd(): void {
    if (this.ended || this.failed) return;
    // Desktop continuous: the recogniser ends on its own after a
    // long pause — restart it (AGENTS.md: auto-restart, never
    // silently reset). iOS: continuous is ignored, so each
    // utterance ends the session — the next start needs a
    // gesture, so re-arm the tap listener instead.
    if (isIOS()) {
      this.armGestureRetry();
    } else {
      this.startRecognition();
    }
  }

  // -- translation -------------------------------------------------

  private async translateAndDeliver(text: string): Promise<void> {
    if (this.ended || this.failed) return;
    const targets = this.targetLangs.filter((t) => t !== this.myLang);
    if (targets.length === 0) return;
    if (this.mtExhausted) {
      // The daily MT cap is spent — deliver the original text
      // marked untranslated rather than nothing.
      for (const target of targets) {
        this.callbacks.onMyTranslatedText(text, target, false);
      }
      return;
    }
    for (const target of targets) {
      if (this.ended || this.failed) return;
      const translated = await this.translateOne(text, target);
      if (this.ended || this.failed) return;
      if (translated === null) {
        // MT failed for this target — original text, flagged.
        this.callbacks.onMyTranslatedText(text, target, false);
      } else {
        this.callbacks.onMyTranslatedText(translated, target, true);
      }
    }
  }

  /**
   * Translate one turn into one language. Meaning-first, always
   * (Dec 3 standing rule): the Groq route carries the
   * meaning-first prompt, so it is tried FIRST whenever it
   * answers — MyMemory is a raw MT endpoint with no instruction
   * and a tiny anonymous daily quota (429 = spent for the day,
   * measured live Dec 3), so it is only the no-key fallback.
   * Returns the translation, or null when both failed (the caller
   * delivers the original text instead). A MyMemory 429 means the
   * daily cap is spent — the engine stops translating and
   * delivers originals from then on (the session itself keeps
   * listening). */
  private async translateOne(text: string, target: Lang): Promise<string | null> {
    // Groq first (meaning-first). A non-OK status (503 no key,
    // 429 free-tier, 502 upstream) falls through to MyMemory —
    // never fail the turn while the fallback might work.
    try {
      const res = await this.fetchFn("/api/groq-translate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // "auto" (Dec 3): the speaker may slip into another
        // language mid-sentence — the route detects what was
        // actually said instead of trusting the declared language.
        body: JSON.stringify({ text, from: "auto", speakerLang: this.myLang, to: target }),
      });
      if (res.ok) {
        const data = (await res.json()) as { translated?: unknown; via?: string };
        const translated = typeof data?.translated === "string" ? data.translated.trim() : "";
        // Dec 6: the route reports which leg served the turn —
        // the page shows a fallback leg plainly.
        if (data.via === "groq" || data.via === "ernie" || data.via === "gemini") {
          this.callbacks.onLegUsed?.("translate", data.via);
        }
        if (translated) return translated;
      }
    } catch {
      /* Groq unreachable — fall through to MyMemory */
    }
    const chunks = splitForMyMemory(text);
    const out: string[] = [];
    for (const chunk of chunks) {
      const params = new URLSearchParams({
        q: chunk,
        langpair: `${this.myLang}|${target}`,
      });
      let res: Response;
      try {
        res = await this.fetchFn(`${MYMEMORY_URL}?${params.toString()}`);
      } catch {
        return null;
      }
      if (res.status === 429) {
        this.mtExhausted = true;
        this.callbacks.onDiagEvent?.("quiet-note", "mymemory daily cap spent");
        return null;
      }
      if (!res.ok) return null;
      let data: { responseData?: { translatedText?: string }; responseStatus?: number };
      try {
        data = (await res.json()) as typeof data;
      } catch {
        return null;
      }
      if (data.responseStatus !== 200) return null;
      const translated = (data.responseData?.translatedText ?? "").trim();
      // MyMemory returns the source unchanged when it has no
      // translation for the pair — that is not a translation.
      if (!translated || translated.toLowerCase() === chunk.toLowerCase()) return null;
      out.push(translated);
    }
    return out.join(" ").trim() || null;
  }

  // -- state ------------------------------------------------------

  private setState(state: WebSpeechState): void {
    if (this.state === state) return;
    this.state = state;
    try {
      this.callbacks.onStateChange(state);
    } catch {
      /* ignore */
    }
  }

  private fail(kind: WebSpeechFailureKind, detail: string): void {
    if (this.failed || this.ended) return;
    this.failed = true;
    this.disarmGestureRetry();
    try {
      this.recognition?.abort();
    } catch {
      /* ignore */
    }
    this.setState("failed");
    this.callbacks.onDiagEvent?.("quiet-note", `webspeech failed: ${detail}`);
    this.callbacks.onFailure(kind);
  }
}

/** Split a turn into <=450-byte pieces for MyMemory's per-request
 * cap, on word boundaries (a single long word is hard-split). */
export function splitForMyMemory(text: string): string[] {
  const encoder = new TextEncoder();
  const words = text.split(/\s+/).filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  for (const word of words) {
    const next = current ? current + " " + word : word;
    if (encoder.encode(next).length <= MYMEMORY_MAX_BYTES) {
      current = next;
      continue;
    }
    if (current) chunks.push(current);
    if (encoder.encode(word).length <= MYMEMORY_MAX_BYTES) {
      current = word;
    } else {
      // One word over the cap — hard-split it by bytes.
      let rest = word;
      while (encoder.encode(rest).length > MYMEMORY_MAX_BYTES) {
        let cut = rest.length;
        while (cut > 0 && encoder.encode(rest.slice(0, cut)).length > MYMEMORY_MAX_BYTES) cut--;
        chunks.push(rest.slice(0, Math.max(cut, 1)));
        rest = rest.slice(Math.max(cut, 1));
      }
      current = rest;
    }
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [text];
}
