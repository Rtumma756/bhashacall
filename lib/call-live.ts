/**
 * BhashaCall Live translation engine — one direction of a translated call.
 *
 * Forked from the proven IndiaInvest Genie Live engine
 * (~/workspace/indiainvest/lib/genie-live.ts, incl. the Nov 29 talk
 * cut-off fix 9c35c11). Same core mechanics:
 *  - ephemeral token from /api/live-token (bidiGenerateContentSetup +
 *    fieldMask — never liveConnectConstraints), model gemini-3.8-live;
 *  - audio in as 16 kHz PCM via an AudioWorklet resampler, model audio
 *    out as 24 kHz PCM played gaplessly through scheduled buffers;
 *  - mic gate: while the model is speaking (or for a 250 ms tail after
 *    its audio drains) incoming frames are DROPPED, not queued — on a
 *    phone the speaker's own voice reaches a mic and the server VAD
 *    reads it as an interruption, which cuts the reply mid-sentence;
 *  - proactive resumption reconnect at ~9 minutes so the server's
 *    ~15-min audio-session cap never ends a call mid-sentence;
 *  - one automatic reconnect on an unexpected drop.
 *
 * What is different from Genie:
 *  - INPUT IS THE REMOTE PEER'S AUDIO, not the local mic. The local
 *    mic goes to the peer over WebRTC; this engine only ever hears the
 *    remote stream, translates it, and plays the translation locally.
 *    Your own mic is never sent to the translation session.
 *  - NO idle auto-end: silence is normal on a call (listening). The
 *    call's End button governs the session lifetime.
 *  - NO function tools, NO snapshots, NO language switching mid-call:
 *    one session, one direction, one system instruction.
 *  - Transcripts are surfaced as captions: what the peer said (source
 *    language, small) and the translation (large).
 *
 * Test hook (no production effect): when `window.__CALL_LIVE_TEST__`
 * is set, `connect` is taken from there instead of the real SDK, and
 * `maxSessionMs` overrides the resumption timer — the Playwright
 * suite drives the whole engine through a mock transport this way.
 */
import {
  GoogleGenAI,
  Modality,
  type LiveServerMessage,
  type Session,
} from "@google/genai";
import { textMatchesSupportedScripts } from "./peer";

export const LIVE_MODEL = "gemini-3.8-live";
/** Remote audio in: 16 kHz 16-bit PCM mono. Model out: 24 kHz PCM mono. */
export const LIVE_INPUT_RATE = 16000;
export const LIVE_OUTPUT_RATE = 24000;
/** Lead time for scheduled model-audio buffers — a jitter buffer so
 * chunks arriving late over a mobile link do not leave audible gaps
 * between them. The 20 ms lead before this was tighter than LTE
 * WebSocket jitter, so the translation voice sounded choppy. */
export const PLAYBACK_LEAD_S = 0.2;
/** If the scheduled cursor drifts this far ahead (e.g. after a stall
 * or a long turn), resync instead of letting latency grow. */
export const PLAYBACK_MAX_AHEAD_S = 1.0;
/** Proactive resumption reconnect before the server ends a long call. */
export const LIVE_MAX_SESSION_MS = 9 * 60 * 1000;
/** After the last model buffer drains, hold the input gate this long
 * so the speaker echo dies before frames flow again. */
export const MIC_GATE_TAIL_MS = 250;
/** Buffered model audio is held until its turn completes (display
 * first, then speak) — if turnComplete never arrives, flush after
 * this long rather than holding the speech forever. */
export const PENDING_AUDIO_FLUSH_MS = 8000;
/** A turn whose text never finalises is held at most this long in
 * total (the 8 s flush re-arms while the text is incomplete) — a
 * stale-turn escape hatch so audio is never held forever if the
 * server never marks the text final. In the normal case the turn
 * speaks as soon as its text is final AND turnComplete arrives. */
export const PENDING_AUDIO_MAX_HOLD_MS = 24000;
/** A silence gap this long in the remote audio counts as a natural
 * pause — only then does a queued translation start speaking. */
export const PAUSE_GATE_MS = 900;
/** How often the pause check runs while a translation is queued. */
export const PAUSE_CHECK_MS = 250;
/** RMS above this counts as the remote person speaking (pause gate).
 * Above the echo residue of the translation coming back through the
 * peer's mic, below normal close-mic speech. */
export const SPEECH_RMS_THRESHOLD = 0.03;
/** RMS above this counts as loud, clearly-real remote speech — the
 * interrupt threshold. Deliberately higher than the pause-gate
 * threshold so the echo of our own translation (attenuated twice
 * and echo-cancelled) does not cut the translation off. */
export const INTERRUPT_RMS_THRESHOLD = 0.08;
/** Loud remote speech must sustain this long before it interrupts
 * a spoken translation (a cough or a blip must not cut it off). */
export const INTERRUPT_SUSTAIN_MS = 150;
/** A resumption held back because the model was speaking reconnects
 * no later than this after it fell due (server session cap). */
export const RESUMPTION_GRACE_MS = 60_000;
/** Token fetch + Live connect must reach "listening" within this —
 * otherwise the session fails loudly instead of hanging on
 * "Starting translation…" forever with no sound. */
export const LIVE_CONNECT_TIMEOUT_MS = 15_000;

export type CallLiveState = "connecting" | "listening" | "speaking" | "ended";
export type CallLiveFailureKind =
  | "no-key"
  | "rate-limited"
  | "unavailable"
  | "unsupported";

export interface CallLiveCallbacks {
  onState: (state: CallLiveState) => void;
  /** What the peer said, in the peer's language (interim, then final). */
  onHeardText: (text: string, isFinal: boolean) => void;
  /** The translation, in my language (interim, then final). */
  onTranslatedText: (text: string, isFinal: boolean) => void;
  onFailure: (kind: CallLiveFailureKind) => void;
  /** The peer started talking over the spoken translation — the
   * voice stopped at once (the text is already on screen). The page
   * uses this to snap the raw voice back to full volume immediately
   * instead of ramping it. */
  onInterrupted?: () => void;
  /** A turn's audio was queued for a pause (true) or is no longer
   * queued (false — it played, was dropped, or the mode flipped).
   * The page uses this for the pill ("Translation queued — speaks
   * at the next pause"). */
  onQueuedChange?: (queued: boolean) => void;
}

export interface CallLiveFetchTokenResult {
  token?: string;
  /** "no-key" | "rate-limited" | "unavailable" — mirrors the token route. */
  error?: string;
}

export interface LiveSessionLike {
  sendRealtimeInput: (params: { audio?: { data?: string; mimeType?: string } }) => void;
  close: () => void;
}

export interface LiveTransport {
  connect: (opts: {
    model: string;
    config: Record<string, unknown>;
    callbacks: {
      onopen: () => void;
      onmessage: (msg: LiveServerMessage) => void;
      onerror: (e: unknown) => void;
      onclose: () => void;
    };
  }) => Promise<LiveSessionLike>;
}

interface TestHook {
  connect?: LiveTransport["connect"];
  /** Proactive-resumption override (tests only) — defaults to LIVE_MAX_SESSION_MS. */
  maxSessionMs?: number;
  /** Connect-timeout override (tests only) — defaults to LIVE_CONNECT_TIMEOUT_MS. */
  connectTimeoutMs?: number;
}

function getTestHook(): TestHook | null {
  if (typeof window === "undefined") return null;
  const hook = (window as unknown as { __CALL_LIVE_TEST__?: TestHook }).__CALL_LIVE_TEST__;
  return hook && typeof hook === "object" ? hook : null;
}

/** AudioWorklet processor: resample the remote stream to 16 kHz Int16 PCM. */
const CAPTURE_WORKLET = `
class BhashaCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 16000;
    this.pos = 0;
    this.carry = new Float32Array(0);
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input || input.length === 0) return true;
    const merged = new Float32Array(this.carry.length + input.length);
    merged.set(this.carry, 0);
    merged.set(input, this.carry.length);
    this.carry = merged;
    const out = [];
    while (this.pos + 1 < this.carry.length) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      out.push(this.carry[i] + (this.carry[i + 1] - this.carry[i]) * frac);
      this.pos += this.step;
    }
    const consumed = Math.floor(this.pos);
    if (consumed > 0) {
      this.carry = this.carry.slice(consumed);
      this.pos -= consumed;
    }
    if (out.length > 0) {
      const pcm = new Int16Array(out.length);
      for (let n = 0; n < out.length; n++) {
        const s = Math.max(-1, Math.min(1, out[n]));
        pcm[n] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }
    return true;
  }
}
registerProcessor('bhasha-capture', BhashaCaptureProcessor);
`;

function pcmToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]);
  }
  return btoa(binary);
}

function base64ToPcm(b64: string): Int16Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

function isRateLimitError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e ?? "");
  return /429|RESOURCE_EXHAUSTED|quota|exceeded/i.test(msg);
}

export interface CallLiveOptions {
  fetchToken: () => Promise<CallLiveFetchTokenResult>;
  systemInstruction: string;
  callbacks: CallLiveCallbacks;
  /** BCP-47 codes of the languages the peer may speak, the peer's
   * chosen language first — the Live ASR candidate list (mixed
   * speech, Dec 1, 2026: people mix languages mid-sentence, so
   * one pinned code under-recognises the mixed-in words).
   * A non-empty list biases recognition toward those languages;
   * empty means the field stays unset and the server auto-detects
   * (never used — auto-detect mis-detects on short utterances,
   * the "debería" case). */
  sourceLanguageCodes?: string[];
  /** BCP-47 code of my language — the same hint for the output
   * transcription. */
  targetLanguageCode?: string;
  /**
   * Is the LOCAL user speaking right now? The page supplies this
   * from its local-mic meter (same 0.02 threshold as the Moderated
   * floor tick). The voice-over never starts while I am speaking —
   * it waits for my pause too (Bug 7). Absent = not speaking
   * (falls back to the remote-only pause gate).
   */
  isLocalSpeaking?: () => boolean;
  /** Proactive-resumption override (tests only) — defaults to LIVE_MAX_SESSION_MS. */
  maxSessionMs?: number;
  /**
   * Translated-only / Moderated mode (user, Nov 30 — the bursts
   * fix): a spoken turn is NEVER cut off mid-sentence. While true,
   * the voice-over plays to completion — the peer resuming speech
   * neither stops it (local RMS interrupt) nor abandons its
   * buffered audio (server `interrupted`), and the peer's speech
   * during playback is held by the input gate and translated as
   * the next turn. False keeps the old interrupt behaviour.
   * Changeable mid-call via setUninterruptiblePlayback().
   */
  uninterruptiblePlayback?: boolean;
  /**
   * Moderated mode — the receiver-side half of the mic handover
   * (user, Nov 30): when false, remote frames never enter the
   * Live session at all — the waiting side's audio is gated out
   * of the translation pipeline at the source (the sender-side
   * mic track is held too; this is the defence in depth for a
   * raced floor message or a failed sender gate). Defaults to
   * true. Changeable mid-call via setRemoteInputAllowed().
   */
  remoteInputAllowed?: boolean;
  /**
   * Two translation modes (user, Nov 30): when false, the
   * translation is text-only — the Live session still produces the
   * text, but no translated audio is ever queued or played, the
   * state never goes "speaking" for a turn (so the raw voice is
   * never ducked while nothing speaks), and the mic gate never
   * closes for playback. When true (default), today's
   * display-first-then-speak behaviour. Changeable mid-call via
   * setSpeakTranslation(); audio dropped while off stays dropped —
   * its text is already on screen.
   */
  speakTranslation?: boolean;
  /**
   * AudioContext created during the Create/Join tap gesture (the page
   * owns it). The session MUST reuse it — creating a second context
   * seconds later, outside any gesture, leaves it suspended on iOS
   * and both capture and playback go silent. When absent, the session
   * creates (and owns) its own context as before.
   */
  audioCtx?: AudioContext;
  /** Connect-timeout override (tests only) — defaults to LIVE_CONNECT_TIMEOUT_MS. */
  connectTimeoutMs?: number;
}

export class CallLiveSession {
  private opts: CallLiveOptions;
  private session: LiveSessionLike | null = null;
  private audioCtx: AudioContext | null = null;
  private inputStream: MediaStream | null = null;
  private captureNode: AudioWorkletNode | ScriptProcessorNode | null = null;
  private playSources = new Set<AudioBufferSourceNode>();
  /** Sounding window per scheduled source (Bug 6: the debug hook's
   * playingCount counts only sources whose window covers "now" —
   * scheduled-but-future buffers don't count). */
  private playSourceWindows = new Map<AudioBufferSourceNode, { startAt: number; endAt: number }>();
  private playCursor = 0;
  private resumptionHandle: string | null = null;
  private state: CallLiveState = "connecting";
  private ended = false;
  private reconnectAttempts = 0;
  private maxSessionTimer: ReturnType<typeof setTimeout> | null = null;
  private heardTranscript = "";
  private translatedTranscript = "";
  /** Input gate: while the model is speaking, the remote frames are
   * NOT sent — the speaker's own voice would otherwise reach the
   * peer's mic (or mine, via echo) and the server VAD would read it
   * as the peer interrupting, cutting the reply mid-sentence.
   * `gateUntil` is the earliest time frames may flow again after
   * playback drains (echo tail). */
  private gateUntil = 0;
  private resumptionPending = false;
  private resumptionDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPlaybackStopReason: "interrupt" | null = null;
  /** Model audio buffered for the current turn — held until the
   * turn's text is final and displayed (display first, then speak),
   * then played in order. The spoken turn is the displayed turn,
   * never an earlier or different version. */
  private pendingAudio: string[] = [];
  /** turnComplete arrived for the current turn; the session goes back
   * to "listening" only once its buffered audio has drained. */
  private turnCompleteSeen = false;
  /** Safety flush for buffered audio whose turnComplete never arrives. */
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Timestamp of the last remote chunk that read as speech — the
   * pause gate reads this. Updated on every capture chunk, BEFORE
   * the send gate, so the peer's speech is seen even while the gate
   * is closed for the server. */
  private lastRemoteSpeechAt = 0;
  /** The audio of the latest completed turn, waiting for a pause in
   * the remote speech. Queue cap: a newer turn replaces this — an
   * older queued turn stays text-only and is never spoken. */
  private queuedSpeech: string[] | null = null;
  /** Timer that watches for a pause while a translation is queued. */
  private pauseCheckTimer: ReturnType<typeof setInterval> | null = null;
  /** A queued translation is currently playing (state stays
   * "speaking" until it drains). */
  private queuedPlaybackActive = false;
  /** Count of turn audio sets actually spoken (suite + diagnostics). */
  private playedTurnCount = 0;
  /** Text-only mode (two translation modes): when false, translated
   * audio is never queued or played — the text is the translation.
   * Defaults to true (today's text + voice). */
  private speakTranslation = true;
  /** Translated-only / Moderated: a spoken turn plays to
   * completion, never cut off mid-sentence (the bursts fix). */
  private uninterruptiblePlayback = false;
  /** Moderated floor gate: when false, remote frames never enter
   * the Live session (I hold the floor — the incoming audio is
   * the waiting side's, and must not be translated). */
  private remoteInputAllowed = true;
  /** The current turn's translated text has been marked final
   * (outputTranscription finished) — a turn is voiced only once
   * this AND turnComplete have both been seen. Reset per turn. */
  private turnTextFinal = false;
  /** When the current turn's first audio chunk was buffered — the
   * 8 s safety flush re-arms while the text is incomplete, but
   * only up to PENDING_AUDIO_MAX_HOLD_MS from here. */
  private pendingAudioSince = 0;
  /** First time of the current loud-speech burst (interrupt sustain). */
  private remoteSpeechBurstSince = 0;
  /** Test-only override for the remote-speech signal (null = real
   * RMS signal). The VM's fake mic tone never stops, so a real pause
   * cannot be produced here. */
  private testSpeechActive: boolean | null = null;
  /** Test-only override for the LOCAL-speech signal (null = the
   * page's isLocalSpeaking callback). Mirrors testSpeechActive for
   * the Bug 7 gate: the suite drives both sides of the pause. */
  private testLocalSpeechActive: boolean | null = null;
  /** False when the AudioContext was handed in (page-owned) — the
   * session must never close a context it does not own. */
  private ownsAudioCtx = true;
  /** Connect watchdog: token fetch + Live connect must reach
   * "listening" before this fires, or the session fails loudly. */
  private connectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: CallLiveOptions) {
    this.opts = opts;
    this.speakTranslation = opts.speakTranslation ?? true;
    this.uninterruptiblePlayback = opts.uninterruptiblePlayback ?? false;
    this.remoteInputAllowed = opts.remoteInputAllowed ?? true;
  }

  /**
   * Switch the bursts fix on/off mid-call. Turning it on never
   * cuts a turn already playing; turning it off restores the old
   * interrupt behaviour for later turns.
   */
  setUninterruptiblePlayback(v: boolean) {
    if (this.uninterruptiblePlayback === v) return;
    this.uninterruptiblePlayback = v;
    this.debug();
  }

  /**
   * Moderated floor gate: false while I hold the floor (the
   * incoming audio is the waiting side's and must not enter the
   * translation pipeline), true otherwise. Frames dropped while
   * gated stay dropped — the waiting side's words are not
   * translated, by design.
   */
  setRemoteInputAllowed(v: boolean) {
    if (this.remoteInputAllowed === v) return;
    this.remoteInputAllowed = v;
    this.debug();
  }

  /**
   * Test-only: feed one capture chunk through the real send site
   * and report whether it entered the pipeline (was sent to the
   * session). The VM's fake remote stream posts no frames, so
   * this is the only deterministic way to prove the Moderated
   * input gate holds: false while the gate is closed, true once
   * it reopens. The speech signal is still read off the chunk
   * either way (meters see speech even while gated).
   */
  testSendRemoteAudio(pcm: Int16Array): boolean {
    if (!this.session || !pcm.length) return false;
    const allowed = this.inputSendAllowed();
    this.sendRemoteAudio(pcm);
    return allowed;
  }

  /**
   * Switch translation modes mid-call. Turning voice off stops any
   * spoken translation at once, drops queued/buffered audio (its
   * text is already on screen), and returns the state to "listening"
   * so the raw voice is never ducked while nothing speaks. Turning
   * it back on only affects later turns.
   */
  setSpeakTranslation(v: boolean) {
    if (this.speakTranslation === v) return;
    this.speakTranslation = v;
    if (!v) {
      this.stopPlayback();
      this.clearQueuedSpeech();
      if (this.state === "speaking") this.setState("listening");
    }
    this.debug();
  }

  private setState(s: CallLiveState) {
    if (this.state === s) return;
    this.state = s;
    // The session is live — the connect watchdog has done its job.
    if (s === "listening") this.clearConnectTimeout();
    this.opts.callbacks.onState(s);
    this.debug();
  }

  /** Test-only: expose state + playback activity when the test hook is
   * present. No production effect. */
  private debug() {
    if (typeof window === "undefined" || !getTestHook()) return;
    const self = this;
    (window as unknown as { __CALL_LIVE_DEBUG__?: unknown }).__CALL_LIVE_DEBUG__ = {
      state: this.state,
      playing: this.playSources.size > 0,
      // How many model buffers are SOUNDING at once (Bug 6: a
      // folded turn shows up to 7 here; a healthy turn shows 1).
      // playSources alone would count merely-scheduled buffers —
      // a batched turn schedules all its chunks up front, so that
      // number is the chunk count, not the overlap.
      playingCount: (() => {
        const now = this.audioCtx?.currentTime ?? 0;
        let n = 0;
        for (const w of this.playSourceWindows.values()) {
          if (now >= w.startAt && now < w.endAt) n++;
        }
        return n;
      })(),
      hasResumptionHandle: this.resumptionHandle !== null,
      gated: !this.inputSendAllowed(),
      resumptionPending: this.resumptionPending,
      ctxState: this.audioCtx?.state ?? null,
      playLeadS: PLAYBACK_LEAD_S,
      playedTurns: this.playedTurnCount,
      speakTranslation: this.speakTranslation,
      uninterruptible: this.uninterruptiblePlayback,
      turnTextFinal: this.turnTextFinal,
      // The Moderated floor gate (false = remote frames are gated
      // out of the pipeline because I hold the floor).
      inputGated: !this.remoteInputAllowed,
      // Live values (getters, so the suite reads them fresh):
      get remotePaused() {
        return self.isRemotePaused();
      },
      get localSpeaking() {
        return self.isLocalSpeaking();
      },
      get paused() {
        return self.isPaused();
      },
      get remoteSpeechMsAgo() {
        return Date.now() - self.lastRemoteSpeechAt;
      },
      get queuedSpeech() {
        return self.queuedSpeech !== null;
      },
      // Test-only: force the session into the failed state (the
      // suite's Bug 4/5 checks need a liveFailed banner to act on).
      forceEnd: () => self.fail("unavailable"),
    };
  }

  /** Arm the connect watchdog: if the session has not reached
   * "listening" within the timeout, fail loudly instead of hanging
   * on "Starting translation…" forever with no sound. */
  private armConnectTimeout() {
    this.clearConnectTimeout();
    const hook = getTestHook();
    const ms = this.opts.connectTimeoutMs ?? hook?.connectTimeoutMs ?? LIVE_CONNECT_TIMEOUT_MS;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.ended) return;
      if (this.state === "connecting") this.fail("unavailable");
    }, ms);
  }

  private clearConnectTimeout() {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  /** May remote audio flow to the server right now? Closed while the
   * model is speaking or its audio is still playing (echo guard),
   * and for a short tail after playback drains. Also closed by
   * the Moderated floor gate (remoteInputAllowed false — I hold
   * the floor, so the incoming audio is the waiting side's). */
  private inputSendAllowed(): boolean {
    if (this.ended) return false;
    if (!this.remoteInputAllowed) return false;
    if (this.state === "speaking" || this.playSources.size > 0) return false;
    return Date.now() >= this.gateUntil;
  }

  /** One send site for remote audio (worklet + ScriptProcessor paths):
   * the speech signal is read off every chunk BEFORE the gate, so
   * the pause gate and the mid-translation interrupt see the peer's
   * speech even while the gate is closed for the server; frames are
   * then dropped while the gate is closed. */
  private sendRemoteAudio(pcm: Int16Array) {
    if (!this.session || !pcm.length) return;
    this.noteRemoteAudioActivity(pcm);
    if (!this.inputSendAllowed()) return;
    try {
      this.session.sendRealtimeInput({
        audio: { data: pcmToBase64(pcm), mimeType: `audio/pcm;rate=${LIVE_INPUT_RATE}` },
      });
    } catch {
      /* session closing */
    }
  }

  /** Read the remote-speech signal out of one capture chunk. */
  private noteRemoteAudioActivity(pcm: Int16Array) {
    if (this.testSpeechActive !== null) return; // the suite drives it
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) {
      const s = pcm[i] / 32768;
      sum += s * s;
    }
    const rms = Math.sqrt(sum / pcm.length);
    if (rms >= SPEECH_RMS_THRESHOLD) this.lastRemoteSpeechAt = Date.now();
    this.noteRemoteSpeechBurst(rms >= INTERRUPT_RMS_THRESHOLD);
  }

  /** Track a burst of loud remote speech; a sustained burst cuts a
   * spoken translation off at once — unless the turn is
   * uninterruptible (Translated-only / Moderated: the voice-over
   * plays to completion, and the peer resuming speech never cuts
   * it — that cut, firing ~150 ms into every resumed sentence,
   * is what chopped the translation into bursts of gibberish). */
  private noteRemoteSpeechBurst(loud: boolean) {
    if (!loud) {
      this.remoteSpeechBurstSince = 0;
      return;
    }
    if (this.uninterruptiblePlayback) return;
    if (this.playSources.size === 0) return;
    if (!this.remoteSpeechBurstSince) this.remoteSpeechBurstSince = Date.now();
    if (Date.now() - this.remoteSpeechBurstSince >= INTERRUPT_SUSTAIN_MS) {
      this.remoteSpeechBurstSince = 0;
      this.interruptForRemoteSpeech();
    }
  }

  /** The peer started talking over the spoken translation — stop it
   * at once and restore the raw voice. The text is already on
   * screen, so nothing is lost. */
  private interruptForRemoteSpeech() {
    if (this.ended) return;
    this.stopPlayback("interrupt");
    this.setState("listening");
    this.opts.callbacks.onInterrupted?.();
  }

  /** True when the remote side has been quiet for a natural pause. */
  private isRemotePaused(): boolean {
    if (this.testSpeechActive === true) return false;
    if (this.testSpeechActive === false) return true;
    return Date.now() - this.lastRemoteSpeechAt >= PAUSE_GATE_MS;
  }

  /** Am I speaking right now (page's local-mic meter, or the test
   * override)? The voice-over must never start over my own voice. */
  private isLocalSpeaking(): boolean {
    if (this.testLocalSpeechActive !== null) return this.testLocalSpeechActive;
    try {
      return this.opts.isLocalSpeaking?.() ?? false;
    } catch {
      return false;
    }
  }

  /** True when BOTH sides are quiet — the only moment a queued
   * translation may start speaking (Bug 7: the old gate read only
   * the remote side, so a queued voice-over fired into my ear
   * mid-sentence whenever the peer was silent — i.e. whenever I
   * was the one talking). */
  private isPaused(): boolean {
    return this.isRemotePaused() && !this.isLocalSpeaking();
  }

  /** Test-only: drive the local-speech signal directly (mirrors
   * testSetRemoteSpeechActive). Null hands it back to the page's
   * real local-mic meter. */
  testSetLocalSpeechActive(active: boolean | null) {
    this.testLocalSpeechActive = active;
    this.debug();
  }

  /** Test-only: drive the remote-speech signal directly. The VM's
   * fake mic tone never stops, so a real pause cannot be produced
   * here; null hands the signal back to the real RMS measurement. */
  testSetRemoteSpeechActive(active: boolean | null) {
    this.testSpeechActive = active;
    if (active === true) {
      this.lastRemoteSpeechAt = Date.now();
      this.noteRemoteSpeechBurst(true);
    } else if (active === false) {
      this.lastRemoteSpeechAt = 0;
      this.remoteSpeechBurstSince = 0;
    }
  }

  /** Test-only: feed capture PCM straight into the speech-signal
   * reader. The VM's remote stream is silent (0 RTP bytes — the
   * worklet posts zero frames), so the RMS path cannot be exercised
   * through real audio here; this is the only way to prove the
   * voice-activity measurement reads real levels. */
  testFeedRemoteAudio(pcm: Int16Array) {
    this.noteRemoteAudioActivity(pcm);
  }

  /** Start the session: token -> Live connect -> capture remote stream. */
  async start(inputStream: MediaStream): Promise<void> {
    if (this.ended) return;
    this.inputStream = inputStream;
    this.setState("connecting");
    if (
      typeof window === "undefined" ||
      !window.WebSocket ||
      !(window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
    ) {
      this.fail("unsupported");
      return;
    }
    // Resolve the AudioContext FIRST, from the gesture-created one the
    // page hands in. Creating a second context here, seconds after
    // the tap, leaves it suspended on iOS — capture receives no
    // frames and scheduled playback buffers never sound, while the UI
    // still says "Translating • Live". A closed handed-in context
    // (torn down by an earlier call) falls back to a fresh one.
    const AC =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) {
      this.fail("unsupported");
      return;
    }
    const shared = this.opts.audioCtx;
    if (shared && shared.state !== "closed") {
      this.audioCtx = shared;
      this.ownsAudioCtx = false;
    } else {
      this.audioCtx = new AC();
      this.ownsAudioCtx = true;
    }
    if (this.audioCtx.state === "suspended") {
      try {
        await this.audioCtx.resume();
      } catch {
        /* resume on next gesture; diagnostics show the lock */
      }
    }
    const tokenResult = await this.opts.fetchToken();
    if (this.ended) return;
    if (!tokenResult.token) {
      this.fail(
        tokenResult.error === "rate-limited"
          ? "rate-limited"
          : tokenResult.error === "no-key"
            ? "no-key"
            : "unavailable",
      );
      return;
    }
    if (this.ended) return;
    try {
      await this.connectLive(tokenResult.token, null);
    } catch (e) {
      if (this.ended) return;
      this.fail(isRateLimitError(e) ? "rate-limited" : "unavailable");
      return;
    }
    // Test-only: expose the session so Playwright can drive the engine
    // directly. No production effect.
    if (getTestHook()) {
      (window as unknown as { __CALL_LIVE_SESSION__?: CallLiveSession }).__CALL_LIVE_SESSION__ = this;
    }
    this.startCapture();
    this.startTimers();
  }

  private async connectLive(token: string, resumptionHandle: string | null): Promise<void> {
    this.armConnectTimeout();
    const config: Record<string, unknown> = {
      responseModalities: [Modality.AUDIO],
      systemInstruction: this.opts.systemInstruction,
      sessionResumption: resumptionHandle ? { handle: resumptionHandle } : {},
      // Mixed speech (Dec 1, 2026): the peer's words arrive in
      // several languages at once, so the session gets the full
      // candidate list, their chosen language first — not one
      // pinned code (which under-recognises the mixed-in words)
      // and never an empty list (auto-detect mis-detects on short
      // utterances, the "debería" case).
      inputAudioTranscription:
        this.opts.sourceLanguageCodes && this.opts.sourceLanguageCodes.length > 0
          ? { languageCodes: [...this.opts.sourceLanguageCodes] }
          : {},
      outputAudioTranscription: this.opts.targetLanguageCode
        ? { languageCodes: [this.opts.targetLanguageCode] }
        : {},
    };
    const callbacks = {
      onopen: () => {
        this.setState("listening");
      },
      onmessage: (msg: LiveServerMessage) => this.handleMessage(msg),
      onerror: (e: unknown) => {
        if (this.ended) return;
        if (isRateLimitError(e)) {
          this.fail("rate-limited");
          return;
        }
        this.handleUnexpectedClose();
      },
      onclose: () => {
        if (this.ended) return;
        this.handleUnexpectedClose();
      },
    };
    const hook = getTestHook();
    if (hook?.connect) {
      this.session = await hook.connect({ model: LIVE_MODEL, config, callbacks });
    } else {
      const ai = new GoogleGenAI({
        apiKey: token,
        httpOptions: { apiVersion: "v1beta" },
      });
      this.session = (await ai.live.connect({
        model: LIVE_MODEL,
        config: config as never,
        callbacks: callbacks as never,
      })) as unknown as LiveSessionLike;
    }
  }

  private handleMessage(msg: LiveServerMessage) {
    if (this.ended) return;
    const content = msg.serverContent;
    if (msg.setupComplete) {
      this.setState("listening");
    }
    if (msg.sessionResumptionUpdate?.newHandle) {
      this.resumptionHandle = msg.sessionResumptionUpdate.newHandle;
    }
    if (msg.goAway) {
      // Server will end the call soon — resume proactively instead,
      // but not mid-reply: hold it until the turn completes.
      if (this.state === "speaking" || this.playSources.size > 0) {
        this.resumptionPending = true;
        this.armResumptionDeadline();
        this.debug();
      } else {
        void this.reconnectWithResumption();
      }
      return;
    }
    if (content?.inputTranscription?.text) {
      const text = content.inputTranscription.text;
      // Mixed speech (Dec 1, 2026): the peer's sentence can hold
      // words in several of the app's languages at once, so the
      // chunk guard accepts any supported script — a chunk with
      // letters but none in a supported script is a
      // mis-transcription, not the peer's words, and is dropped
      // rather than shown as their words. (Script cannot tell
      // Spanish from English — both Latin — so a "debería"-class
      // word can pass this guard now; the multi-language ASR pin
      // plus the rewritten instruction carry that protection.)
      if (textMatchesSupportedScripts(text)) {
        this.heardTranscript = (this.heardTranscript + " " + text).trim();
        this.opts.callbacks.onHeardText(this.heardTranscript, !!content.inputTranscription.finished);
      }
    }
    if (content?.outputTranscription?.text) {
      const text = content.outputTranscription.text;
      this.translatedTranscript = (this.translatedTranscript + " " + text).trim();
      // Complete turns only (the bursts fix): this turn's text is
      // final when the server marks its last chunk finished. The
      // 8 s safety flush (no turnComplete yet) is gated on this —
      // a turn whose text is still streaming is held, never
      // voiced. turnComplete itself is the completion signal for
      // the turn (the model finished generating it, so its full
      // text is on screen) and releases the audio regardless of
      // the flag — the flag may lag or be absent on the final
      // chunk, and holding on it would strand a finished turn.
      if (content.outputTranscription.finished) {
        this.turnTextFinal = true;
      }
      // Text-only mode: the text still flows, but the state never
      // goes "speaking" for it — nothing is spoken, so the raw
      // voice must never duck.
      if (this.speakTranslation) this.setState("speaking");
      this.opts.callbacks.onTranslatedText(this.translatedTranscript, !!content.outputTranscription.finished);
    }
    const parts = content?.modelTurn?.parts ?? [];
    for (const part of parts) {
      const inline = (part as { inlineData?: { data?: string; mimeType?: string } }).inlineData;
      if (inline?.data && (inline.mimeType ?? "").startsWith("audio/")) {
        // Text-only mode: the audio is never buffered — the text is
        // the translation, and nothing is spoken.
        if (!this.speakTranslation) continue;
        this.setState("speaking");
        // Display first, then speak: hold this turn's audio until
        // its text is final and on screen (turnComplete) instead of
        // playing it the instant it arrives. The spoken turn is the
        // displayed turn — never an earlier or different version.
        if (this.pendingAudio.length === 0) this.pendingAudioSince = Date.now();
        this.pendingAudio.push(inline.data);
        this.armFlushTimer();
        this.debug();
      }
    }
    if (content?.interrupted) {
      // The peer spoke over the translation — in the old behaviour
      // this stopped playback at once and dropped any buffered
      // audio for the abandoned turn. In Translated-only /
      // Moderated the turn is uninterruptible: audio already
      // playing runs to completion (the peer's resumed speech
      // never cuts it); only when nothing is playing does an
      // abandoned turn's buffered audio get dropped, so the state
      // cannot stick on "speaking" with nothing to play.
      if (this.uninterruptiblePlayback) {
        if (this.playSources.size === 0) {
          this.clearPendingAudio();
          // (Bug 2: an abandoned turn's QUEUED audio is dropped
          // here too — otherwise it plays at the next pause, out
          // of order, after the interruption.)
          this.clearQueuedSpeech();
          if (this.state === "speaking") this.setState("listening");
        }
      } else {
        this.stopPlayback("interrupt");
        this.setState("listening");
        this.opts.callbacks.onInterrupted?.();
      }
    }
    if (content?.turnComplete) {
      this.turnCompleteSeen = true;
      // turnComplete is the completion signal: the model finished
      // this turn, so its full text is on screen and its buffered
      // audio may play — a turn is voiced only once complete.
      this.flushPendingAudio(true);
      this.finishTurn();
    }
  }

  private finishTurn() {
    this.heardTranscript = "";
    this.translatedTranscript = "";
    // The next turn starts un-finalised: its text must be marked
    // final before any of its audio is voiced.
    this.turnTextFinal = false;
    // Display first: if the turn's audio is still queued or playing,
    // stay "speaking" until it drains — and hold any pending
    // resumption until then too, so the reconnect cannot drop speech
    // the user has not heard yet. The drain handler finishes the turn.
    // (Bug 1: a pause-queued turn counts too — without it the
    // session dropped to "listening" the moment turnComplete arrived
    // and the Moderated take fired ~1.3 s into a 6 s voice-over.)
    if (this.pendingAudio.length > 0 || this.playSources.size > 0 || this.queuedSpeech) return;
    this.turnCompleteSeen = false;
    this.setState("listening");
    // If the turn's speech is queued for a pause, hold the
    // resumption until it has played; the drain handler runs it.
    if (!this.queuedSpeech) this.maybeResumeAfterTurn();
  }

  /** A resumption held back while the model spoke happens once the
   * turn (including its spoken audio) is fully done. */
  private maybeResumeAfterTurn() {
    if (!this.resumptionPending) return;
    this.resumptionPending = false;
    if (this.resumptionDeadlineTimer) {
      clearTimeout(this.resumptionDeadlineTimer);
      this.resumptionDeadlineTimer = null;
    }
    void this.reconnectWithResumption();
  }

  /** Play the buffered audio for the turn whose text is now final and
   * displayed — the spoken turn is the displayed turn, in order.
   * Pause-gated: the voice never starts while the remote person is
   * mid-sentence; it waits for a natural pause, and only the latest
   * queued turn ever speaks.
   *
   * Complete turns only (the bursts fix): a turn is voiced only
   * once it is complete. turnComplete is the completion signal
   * (fromTurnComplete) — the model's turn is done, its full text
   * is on screen, so its audio plays. The safety flush (no
   * turnComplete — fromTurnComplete false) is stricter: it voices
   * only when the turn's text is marked final, because without
   * turnComplete the turn may still be streaming — a partial or
   * garbled chunk is held, never voiced. While the text is
   * incomplete the flush re-arms, up to PENDING_AUDIO_MAX_HOLD_MS
   * from the first buffered chunk; past that, a stale turn flushes
   * rather than being held forever. */
  private flushPendingAudio(fromTurnComplete = false) {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingAudio.length === 0) return;
    if (!fromTurnComplete && !this.turnTextFinal) {
      if (Date.now() - this.pendingAudioSince < PENDING_AUDIO_MAX_HOLD_MS) {
        this.armFlushTimer(4000);
        this.debug();
        return;
      }
      // Stale escape hatch: the text never finalised in 24 s —
      // speak what is buffered rather than holding it forever.
    }
    const chunks = this.pendingAudio;
    this.pendingAudio = [];
    this.pendingAudioSince = 0;
    this.queueOrPlaySpeech(chunks);
  }

  /** Speak a turn's audio now if BOTH sides are paused, else queue
   * it for the next pause. Queue cap: a newer turn replaces
   * whatever is queued — the older one stays text-only, never spoken. */
  private queueOrPlaySpeech(chunks: string[]) {
    if (chunks.length === 0) return;
    // Belt and braces: the mode can flip while audio is buffered —
    // a turn that arrives after the switch stays text-only.
    if (!this.speakTranslation) return;
    if (this.isPaused()) {
      this.playedTurnCount++;
      for (const data of chunks) this.playAudio(data);
      return;
    }
    this.setQueuedSpeech(chunks);
    this.armPauseCheck();
  }

  /** Watch for a pause while a translation is queued; speak it the
   * moment one arrives. */
  private armPauseCheck() {
    if (this.pauseCheckTimer) return;
    this.pauseCheckTimer = setInterval(() => {
      if (this.ended || !this.queuedSpeech) {
        if (this.pauseCheckTimer) {
          clearInterval(this.pauseCheckTimer);
          this.pauseCheckTimer = null;
        }
        return;
      }
      if (this.isPaused()) this.playQueuedSpeech();
    }, PAUSE_CHECK_MS);
  }

  /** Speak the queued turn now that a pause has arrived. */
  private playQueuedSpeech() {
    if (!this.queuedSpeech) return;
    // The mode flipped while this turn was queued — it stays
    // text-only; its text is already on screen.
    if (!this.speakTranslation) {
      this.clearQueuedSpeech();
      return;
    }
    const chunks = this.queuedSpeech;
    this.setQueuedSpeech(null);
    if (this.pauseCheckTimer) {
      clearInterval(this.pauseCheckTimer);
      this.pauseCheckTimer = null;
    }
    this.queuedPlaybackActive = true;
    this.playedTurnCount++;
    this.setState("speaking");
    for (const data of chunks) this.playAudio(data);
  }

  /** Set the pause-queued turn (or clear it), notifying the page
   * when the queued state changes — the pill reads it. */
  private setQueuedSpeech(chunks: string[] | null) {
    const wasQueued = this.queuedSpeech !== null;
    this.queuedSpeech = chunks;
    const isQueued = chunks !== null;
    if (wasQueued !== isQueued) {
      try {
        this.opts.callbacks.onQueuedChange?.(isQueued);
      } catch {
        /* pill only — never break playback */
      }
    }
    this.debug();
  }

  /** Drop a queued translation (end / reconnect): its text is
   * already on screen, so nothing is lost. */
  private clearQueuedSpeech() {
    this.setQueuedSpeech(null);
    if (this.pauseCheckTimer) {
      clearInterval(this.pauseCheckTimer);
      this.pauseCheckTimer = null;
    }
  }

  /** Safety: a turn whose turnComplete never arrives must not hold
   * its audio forever — flush what is buffered so the user hears the
   * translation for the text already shown. The flush itself is
   * text-final-gated (see flushPendingAudio): while the text is
   * still streaming it re-arms instead of voicing a partial turn. */
  private armFlushTimer(ms: number = PENDING_AUDIO_FLUSH_MS) {
    if (this.flushTimer || this.pendingAudio.length === 0) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.ended) return;
      this.flushPendingAudio();
    }, ms);
  }

  /** Drop buffered audio (interrupt / end / reconnect): the turn is
   * abandoned, its speech must not play later out of order. */
  private clearPendingAudio() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingAudio = [];
    this.pendingAudioSince = 0;
    this.turnCompleteSeen = false;
  }

  private async reconnectWithResumption() {
    if (this.ended || this.reconnectAttempts >= 1) return;
    this.reconnectAttempts++;
    await this.reconnect();
  }

  private async reconnect() {
    if (this.ended) return;
    this.resumptionPending = false;
    if (this.resumptionDeadlineTimer) {
      clearTimeout(this.resumptionDeadlineTimer);
      this.resumptionDeadlineTimer = null;
    }
    // Back to "connecting" — the watchdog applies to the reconnect
    // too, so a hung reconnect fails loudly instead of leaving the
    // UI on "Translating • Live" with no sound.
    this.setState("connecting");
    this.closeSessionOnly();
    this.stopPlayback();
    this.clearQueuedSpeech();
    const tokenResult = await this.opts.fetchToken();
    if (this.ended) return;
    if (!tokenResult.token) {
      this.fail(
        tokenResult.error === "rate-limited"
          ? "rate-limited"
          : tokenResult.error === "no-key"
            ? "no-key"
            : "unavailable",
      );
      return;
    }
    try {
      await this.connectLive(tokenResult.token, this.resumptionHandle);
    } catch (e) {
      if (this.ended) return;
      this.fail(isRateLimitError(e) ? "rate-limited" : "unavailable");
    }
  }

  private handleUnexpectedClose() {
    if (this.ended) return;
    if (this.reconnectAttempts < 1 && this.resumptionHandle) {
      this.reconnectAttempts++;
      void this.reconnect();
      return;
    }
    this.fail("unavailable");
  }

  private startTimers() {
    const hook = getTestHook();
    if (this.maxSessionTimer) clearTimeout(this.maxSessionTimer);
    const maxSessionMs = this.opts.maxSessionMs ?? hook?.maxSessionMs ?? LIVE_MAX_SESSION_MS;
    this.maxSessionTimer = setTimeout(() => {
      if (this.ended) return;
      // Never cut a reply to reconnect: if the model is speaking,
      // hold the resumption until the turn completes — with a hard
      // deadline so a very long turn cannot run past the server cap.
      if (this.state === "speaking" || this.playSources.size > 0) {
        this.resumptionPending = true;
        this.armResumptionDeadline();
        this.debug();
        return;
      }
      void this.reconnectWithResumption();
    }, maxSessionMs);
  }

  /** Hard deadline for a held-back resumption: reconnect regardless
   * once it fires, so a very long turn cannot outrun the server cap. */
  private armResumptionDeadline() {
    if (this.resumptionDeadlineTimer) clearTimeout(this.resumptionDeadlineTimer);
    this.resumptionDeadlineTimer = setTimeout(() => {
      this.resumptionDeadlineTimer = null;
      if (this.ended || !this.resumptionPending) return;
      this.resumptionPending = false;
      void this.reconnectWithResumption();
    }, RESUMPTION_GRACE_MS);
  }

  /** Capture the REMOTE stream (never the local mic) into 16 kHz PCM.
   * Uses the session's AudioContext — the gesture-created one handed
   * in by the page, or the one start() created. Never creates a
   * second context here: on iOS it would start suspended and the
   * capture worklet would receive no frames at all. */
  private async startCapture(): Promise<void> {
    const stream = this.inputStream;
    if (!stream) return;
    const ctx = this.audioCtx;
    if (!ctx) {
      this.fail("unsupported");
      return;
    }
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch {
        /* resume on next gesture */
      }
    }
    const source = ctx.createMediaStreamSource(stream);
    let node: AudioWorkletNode | ScriptProcessorNode | null = null;
    try {
      const blob = new Blob([CAPTURE_WORKLET], { type: "application/javascript" });
      const url = URL.createObjectURL(blob);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // AudioWorklet.addModule can hang forever in headless Chromium
        // (and on some devices): race it against a 5s timeout so a hung
        // load falls through to the ScriptProcessor path below instead
        // of stalling the session before it ever connects.
        await Promise.race([
          ctx.audioWorklet.addModule(url),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("AudioWorklet addModule timed out")), 5000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        URL.revokeObjectURL(url);
      }
      const worklet = new AudioWorkletNode(ctx, "bhasha-capture");
      worklet.port.onmessage = (e: MessageEvent) => {
        if (this.ended || !this.session) return;
        const pcm = new Int16Array(e.data as ArrayBuffer);
        this.sendRemoteAudio(pcm);
      };
      node = worklet;
    } catch {
      // AudioWorklet unavailable (older Safari) — ScriptProcessor fallback.
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      const ratio = ctx.sampleRate / LIVE_INPUT_RATE;
      let carry = new Float32Array(0);
      let pos = 0;
      proc.onaudioprocess = (e) => {
        if (this.ended || !this.session) return;
        const input = e.inputBuffer.getChannelData(0);
        const merged = new Float32Array(carry.length + input.length);
        merged.set(carry, 0);
        merged.set(input, carry.length);
        carry = merged;
        const out: number[] = [];
        while (pos + 1 < carry.length) {
          const i = Math.floor(pos);
          const frac = pos - i;
          out.push(carry[i] + (carry[i + 1] - carry[i]) * frac);
          pos += ratio;
        }
        const consumed = Math.floor(pos);
        if (consumed > 0) {
          carry = carry.slice(consumed);
          pos -= consumed;
        }
        if (!out.length) return;
        const pcm = new Int16Array(out.length);
        for (let n = 0; n < out.length; n++) {
          const s = Math.max(-1, Math.min(1, out[n]));
          pcm[n] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        this.sendRemoteAudio(pcm);
      };
      node = proc;
    }
    if (node) {
      source.connect(node);
      // ScriptProcessor needs a destination connection to run; the
      // worklet does not, but connecting a zero-gain node is harmless
      // for both and keeps one code path.
      const silent = ctx.createGain();
      silent.gain.value = 0;
      node.connect(silent);
      silent.connect(ctx.destination);
      this.captureNode = node;
    }
  }

  private playAudio(base64: string) {
    if (!this.audioCtx || this.ended) return;
    const ctx = this.audioCtx;
    if (ctx.state === "suspended") {
      // iOS Safari: buffers scheduled while the context is suspended
      // never play. Resume first — the Create/Join tap already
      // unlocked audio on the page, so this normally resolves at once.
      void ctx.resume().catch(() => undefined);
    }
    let pcm: Int16Array;
    try {
      pcm = base64ToPcm(base64);
    } catch {
      return;
    }
    if (!pcm.length) return;
    this.lastPlaybackStopReason = null;
    const buffer = ctx.createBuffer(1, pcm.length, LIVE_OUTPUT_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    // Jitter buffer: schedule ahead of "now" so chunks arriving late
    // over a mobile link still queue smoothly. The cursor is resynced
    // ONLY at the start of a playback run (nothing scheduled yet):
    // a turn is scheduled as one synchronous batch loop, and
    // resyncing mid-batch folds it — every chunk past ~1 s of audio
    // was re-stacked on top of already-scheduled ones, so a 6 s
    // turn drained in ~1.2 s with up to 7 chunks playing at once
    // (Bug 6, the "fast forward"). Within a run the cursor runs
    // purely contiguously; a batch's cursor running far ahead is
    // correct — the audio IS that long, and it must play over its
    // full duration.
    const now = ctx.currentTime;
    if (
      this.playSources.size === 0 &&
      (this.playCursor < now || this.playCursor - now > PLAYBACK_MAX_AHEAD_S)
    ) {
      this.playCursor = now + PLAYBACK_LEAD_S;
    }
    const startAt = this.playCursor;
    try {
      src.start(startAt);
    } catch {
      return;
    }
    this.playCursor = startAt + buffer.duration;
    this.playSources.add(src);
    this.playSourceWindows.set(src, { startAt, endAt: startAt + buffer.duration });
    this.debug();
    src.onended = () => {
      this.playSources.delete(src);
      this.playSourceWindows.delete(src);
      if (this.playSources.size === 0) {
        // Last model buffer drained: hold the input gate a short tail
        // so the speaker echo dies before frames flow again. No tail
        // after an interruption stop — the peer is speaking now.
        this.gateUntil =
          Date.now() + (this.lastPlaybackStopReason === "interrupt" ? 0 : MIC_GATE_TAIL_MS);
        // Display-first: the turn's spoken translation has finished
        // — only now does the session go back to listening (and any
        // held resumption runs). Covers both the immediate-play path
        // (turnCompleteSeen) and the pause-gated path
        // (queuedPlaybackActive).
        if ((this.turnCompleteSeen || this.queuedPlaybackActive) && this.pendingAudio.length === 0) {
          this.turnCompleteSeen = false;
          this.queuedPlaybackActive = false;
          this.setState("listening");
          this.maybeResumeAfterTurn();
        }
      }
      this.debug();
    };
  }

  /** Stop every scheduled playback buffer at once. Also drops any
   * buffered audio for the current turn: an interrupted / ended /
   * reconnecting turn is abandoned, and its speech must not play
   * later out of order. (Bug 2: the queued turn is dropped here
   * too — stopPlayback is the one stop site for every path.) */
  private stopPlayback(reason: "interrupt" | null = null) {
    this.clearPendingAudio();
    this.clearQueuedSpeech();
    this.queuedPlaybackActive = false;
    this.lastPlaybackStopReason = reason;
    for (const src of this.playSources) {
      try {
        src.stop();
      } catch {
        /* already stopped */
      }
      try {
        src.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.playSources.clear();
    this.playSourceWindows.clear();
    if (this.audioCtx) this.playCursor = this.audioCtx.currentTime;
    this.debug();
  }

  private closeSessionOnly() {
    const s = this.session;
    this.session = null;
    if (s) {
      try {
        s.close();
      } catch {
        /* ignore */
      }
    }
  }

  private fail(kind: CallLiveFailureKind) {
    if (this.ended) return;
    this.end("failed");
    this.opts.callbacks.onFailure(kind);
  }

  /** End everything: session, audio, timers. One tap ends all voice. */
  end(_reason: "user" | "failed" = "user") {
    if (this.ended) {
      this.setState("ended");
      return;
    }
    this.ended = true;
    this.clearConnectTimeout();
    if (this.maxSessionTimer) {
      clearTimeout(this.maxSessionTimer);
      this.maxSessionTimer = null;
    }
    if (this.resumptionDeadlineTimer) {
      clearTimeout(this.resumptionDeadlineTimer);
      this.resumptionDeadlineTimer = null;
    }
    this.resumptionPending = false;
    this.stopPlayback();
    this.clearQueuedSpeech();
    this.closeSessionOnly();
    if (this.captureNode) {
      try {
        this.captureNode.disconnect();
      } catch {
        /* ignore */
      }
      this.captureNode = null;
    }
    // NOTE: the input stream belongs to the WebRTC call — the call
    // teardown stops its tracks. Never stop them here.
    this.inputStream = null;
    if (this.audioCtx) {
      const ctx = this.audioCtx;
      this.audioCtx = null;
      // A page-owned (gesture-created) context outlives the session —
      // the page closes it on teardown. Only close one this session
      // created itself.
      if (this.ownsAudioCtx) void ctx.close().catch(() => undefined);
    }
    this.setState("ended");
  }
}
