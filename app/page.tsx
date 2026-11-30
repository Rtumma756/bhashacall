"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CallLiveSession, type CallLiveState } from "@/lib/call-live";
import {
  LANGS,
  LANG_NAME,
  LANG_BCP47,
  LANG_SCRIPT,
  ICE_SERVERS,
  createPeer,
  getIcePairInfo,
  getPeerConfig,
  hostPeerId,
  isByeMessage,
  isHelloMessage,
  isValidRoomCode,
  makeJoinerId,
  makeRoomCode,
  textMatchesLangScript,
  type DataConnection,
  type IcePairInfo,
  type Lang,
  type MediaConnection,
  type PeerConfig,
} from "@/lib/peer";
import type { Peer } from "peerjs";

type Screen = "home" | "waiting" | "calling" | "ended";
type CallState = "idle" | "connecting" | "connected";
type LiveFailureKind = "no-key" | "rate-limited" | "unavailable" | "unsupported";

const FREE_NOTE =
  "Free — calls run on Gemini's free tier. Fair use applies; if the free tier is busy, translation pauses and you can retry.";

/** Per-language display for the big tap cards (5-year-old test): a
 * big script glyph in a coloured circle — Hindi and Telugu share
 * the 🇮🇳 flag, so the glyph is what tells them apart — plus the
 * flag, the name in its own script, and the greeting the card plays
 * aloud when tapped. `speech` is the BCP-47 tag for speechSynthesis. */
const LANG_META: Record<
  Lang,
  { glyph: string; glyphClass: string; flag: string; speech: string; hello: string }
> = {
  hi: { glyph: "हि", glyphClass: "lang-glyph-hi", flag: "🇮🇳", speech: "hi-IN", hello: "नमस्ते" },
  te: { glyph: "తె", glyphClass: "lang-glyph-te", flag: "🇮🇳", speech: "te-IN", hello: "నమస్తే" },
  en: { glyph: "En", glyphClass: "lang-glyph-en", flag: "🇬🇧", speech: "en-US", hello: "Hello" },
};

function parseLang(value: string | null): Lang | null {
  return value === "hi" || value === "te" || value === "en" ? value : null;
}

/** Tap-to-hear: say "Hello" in the language. Best-effort only — if
 * speech synthesis is unavailable it silently does nothing and
 * never blocks the tap. */
function speakHello(lang: Lang): void {
  try {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const synth = window.speechSynthesis;
    synth.cancel();
    const u = new SpeechSynthesisUtterance(LANG_META[lang].hello);
    u.lang = LANG_META[lang].speech;
    synth.speak(u);
  } catch {
    /* tap-to-hear is a nicety, never a blocker */
  }
}

/** One big tap card per language: glyph + flag + name in its own
 * script + "hear it" speaker. Tapping a card plays "Hello" in that
 * language and calls onPick. No dropdowns, no typing, no small print. */
function LangCards({
  selected,
  onPick,
  testIdPrefix,
}: {
  selected: Lang | null;
  onPick: (lang: Lang) => void;
  testIdPrefix: string;
}) {
  return (
    <div className="d-grid gap-2" role="group" aria-label="Language">
      {LANGS.map((l) => {
        const meta = LANG_META[l.code];
        return (
          <button
            key={l.code}
            type="button"
            data-testid={`${testIdPrefix}-${l.code}`}
            className={`lang-card ${selected === l.code ? "selected" : ""}`}
            onClick={() => {
              speakHello(l.code);
              onPick(l.code);
            }}
          >
            <span className={`lang-glyph ${meta.glyphClass}`} aria-hidden="true">
              {meta.glyph}
            </span>
            <span className="flex-fill">
              <span className="d-block fs-5 fw-bold lh-1">{l.native}</span>
              <span className="d-block text-muted">{l.label}</span>
            </span>
            <span className="fs-4" aria-hidden="true">
              {meta.flag}
            </span>
            <span className="fs-5" aria-hidden="true">
              🔊
            </span>
          </button>
        );
      })}
    </div>
  );
}

function buildInstruction(fromLang: Lang, toLang: Lang): string {
  return (
    `You are a live call translator on a phone call. ` +
    `The person you hear speaks ONLY ${LANG_NAME[fromLang]}. Every word they say is in ${LANG_NAME[fromLang]}. ` +
    `Translate everything you hear from ${LANG_NAME[fromLang]} into ${LANG_NAME[toLang]}. ` +
    `Speak ONLY the translation, in ${LANG_NAME[toLang]}. ` +
    `Never add explanations, greetings, or commentary. ` +
    `Never speak in ${LANG_NAME[fromLang]}. ` +
    `Transcribe what they said in ${LANG_SCRIPT[fromLang]} script, exactly as you heard it. ` +
    `If a word is unclear, leave it out — never invent a word, and never substitute a word from another language. ` +
    `If you hear silence or unclear speech, say nothing. ` +
    `Translate sentence by sentence, as the person speaks.`
  );
}

async function fetchLiveToken(): Promise<{ token?: string; error?: string }> {
  try {
    const res = await fetch("/api/live-token", { method: "POST" });
    const data: unknown = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err =
        data && typeof data === "object" && "error" in data
          ? String((data as { error?: unknown }).error)
          : "unavailable";
      return { error: err };
    }
    const token =
      data && typeof data === "object" && "token" in data
        ? String((data as { token?: unknown }).token)
        : undefined;
    return token ? { token } : { error: "unavailable" };
  } catch {
    return { error: "unavailable" };
  }
}

function mapTokenError(error: string | undefined): LiveFailureKind {
  if (error === "not_configured") return "no-key";
  if (error === "rate_limited") return "rate-limited";
  return "unavailable";
}

function formatElapsed(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export default function Home() {
  const [screen, setScreen] = useState<Screen>("home");
  const [myLang, setMyLang] = useState<Lang>("te");
  const [joinCode, setJoinCode] = useState("");
  const [roomCode, setRoomCode] = useState("");
  const [callState, setCallState] = useState<CallState>("idle");
  const [peerLang, setPeerLang] = useState<Lang | null>(null);
  const [liveState, setLiveState] = useState<CallLiveState>("connecting");
  const [liveFailed, setLiveFailed] = useState<LiveFailureKind | null>(null);
  const [translatedCaption, setTranslatedCaption] = useState("");
  const [heardCaption, setHeardCaption] = useState("");
  const [muted, setMuted] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [showInstall, setShowInstall] = useState(true);
  const [endReason, setEndReason] = useState("");
  const [dataReady, setDataReady] = useState(false);
  const [dataDebug, setDataDebug] = useState<{ ice: string | null; dc: string | null }>({
    ice: null,
    dc: null,
  });
  const [remoteIsFake, setRemoteIsFake] = useState(false);
  const [mediaIce, setMediaIce] = useState<string | null>(null);
  const [openStep, setOpenStep] = useState(1);
  // The host's language, carried in the share link (?hostLang=te):
  // the joiner opens the link and is asked ONE question instead of
  // the home screen. Null = no language in the link (old links) —
  // the joiner gets the normal home screen and picks their own.
  const [inviteHostLang, setInviteHostLang] = useState<Lang | null>(null);
  // Silence auto-fallback: the call is connected but the translation
  // has produced no audio for a while — hear the other person raw
  // instead of sitting on "Listening…" in silence.
  const [rawFallback, setRawFallback] = useState(false);
  // The media path never built (stream arrived but ICE never
  // connected and no audio flows): say so plainly instead of leaving
  // the user on "Connecting audio…" forever.
  const [audioStuck, setAudioStuck] = useState(false);
  // The hidden <audio> element's play() was rejected (iOS autoplay
  // policy) — offer a tap-to-hear button instead of silent failure.
  const [remoteAudioBlocked, setRemoteAudioBlocked] = useState(false);
  // The shared AudioContext is still suspended (iOS lock not lifted).
  const [audioLocked, setAudioLocked] = useState(false);
  // Remote sound actually arriving? Measured by an AnalyserNode on
  // the remote stream (null = not measured yet).
  const [remoteSound, setRemoteSound] = useState<boolean | null>(null);
  // Capture vs playback, for diagnostics: did any heard text arrive
  // (capture alive) and did the model ever speak (playback has data)?
  const [heardAny, setHeardAny] = useState(false);
  const [spokeAny, setSpokeAny] = useState(false);
  // How the media is actually flowing (direct / STUN / TURN relay).
  const [icePair, setIcePair] = useState<IcePairInfo | null>(null);

  const peerRef = useRef<Peer | null>(null);
  const peerConfigRef = useRef<PeerConfig | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  // Raw-audio fallback element (hidden <audio> in the JSX below).
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  // ONE AudioContext for the whole call, created during the Create /
  // Join tap gesture and reused by the translation session for capture
  // AND playback. A second context created later, outside any gesture,
  // starts suspended on iOS — capture receives no frames and scheduled
  // playback buffers never sound, while the UI still says
  // "Translating • Live".
  const sharedAudioCtxRef = useRef<AudioContext | null>(null);
  // True once a remote stream has ever arrived in this call.
  const everConnectedRef = useRef(false);
  // True when the far side sent a graceful bye over the data channel.
  const byeReceivedRef = useRef(false);
  const mediaConnRef = useRef<MediaConnection | null>(null);
  const mediaPcRef = useRef<RTCPeerConnection | null>(null);
  const dataConnRef = useRef<DataConnection | null>(null);
  const liveRef = useRef<CallLiveSession | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Silence-fallback clock: when the call connected, and when the
  // translation last spoke.
  const connectedAtRef = useRef(0);
  const lastSpokeAtRef = useRef(0);
  const rawFallbackRef = useRef(false);
  // Remote-sound analyser (level meter on the remote stream).
  const analyserRef = useRef<AnalyserNode | null>(null);
  const analyserSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  // Peak-hold for the sound meter: speech (and the test tone) pulses,
  // and a single 10 ms sample can land in a gap — remember the last
  // loud sample for 3 s instead of flickering "No sound arriving".
  const lastSoundAtRef = useRef(0);
  // True once the sound meter has ever detected remote audio in this
  // call. The "Hearing them directly" note only makes sense once
  // there was something to hear — when ICE never connects and no
  // sound ever arrives, it must NOT show (round-3 bug: it did, while
  // the user heard nothing at all).
  const everHeardSoundRef = useRef(false);
  const diagTickRef = useRef(0);
  const screenRef = useRef<Screen>("home");
  const myLangRef = useRef<Lang>("te");
  const peerLangRef = useRef<Lang | null>(null);
  const callStateRef = useRef<CallState>("idle");
  const liveStateRef = useRef<CallLiveState>("connecting");
  const liveFailedRef = useRef<LiveFailureKind | null>(null);

  screenRef.current = screen;
  myLangRef.current = myLang;
  peerLangRef.current = peerLang;
  callStateRef.current = callState;
  liveStateRef.current = liveState;
  liveFailedRef.current = liveFailed;
  rawFallbackRef.current = rawFallback;

  // Deep link: ?room=XXXXXX prefills the join code.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const room = (params.get("room") ?? "").trim().toLowerCase();
    if (room && isValidRoomCode(room)) {
      setJoinCode(room);
      // The host's language rides in the link (?hostLang=te): the
      // joiner is asked one question instead of the home screen.
      // An unknown/missing value falls back to the normal home flow.
      const hostLang = parseLang(params.get("hostLang"));
      if (hostLang) setInviteHostLang(hostLang);
    }
    // Signaling config (defaults to the free PeerJS cloud).
    void getPeerConfig().then((c) => {
      peerConfigRef.current = c;
    });
  }, []);

  // The media path is REALLY up only once ICE is connected (or a
  // candidate pair has succeeded). The remote-stream event fires
  // before any RTP flows — it is NOT "connected", and the screen must
  // not say so until audio can actually flow.
  const audioConnected =
    mediaIce === "connected" || mediaIce === "completed" || icePair?.kind != null;

  // Test hook (no production effect): expose live state for Playwright.
  useEffect(() => {
    (window as unknown as { __BHASHACALL__?: unknown }).__BHASHACALL__ = {
      screen,
      callState,
      liveState,
      liveFailed,
      roomCode,
      peerLang,
      myLang,
      inviteHostLang,
      dataReady,
      dataDebug,
      remoteIsFake,
      mediaIce,
      translatedCaption,
      heardCaption,
      muted,
      elapsed,
      error,
      iceServers: ICE_SERVERS,
      rawFallback,
      remoteAudioBlocked,
      audioLocked,
      remoteSound,
      heardAny,
      spokeAny,
      icePair,
      audioCtxState: sharedAudioCtxRef.current?.state ?? null,
      audioConnected,
      audioStuck,
      everHeardSound: everHeardSoundRef.current,
      // Raw-audio ducking (round 4): current + target volume of the
      // hidden remote <audio> element — full (1) while listening,
      // ducked (~0.2) while the translation speaks, never muted.
      remoteVolume: remoteVolumeRef.current,
      remoteVolumeTarget: remoteVolumeTargetRef.current,
      // The ICE servers the live RTCPeerConnection was actually built
      // with — proves the TURN config reached the connection (a
      // config PeerJS dropped would show up here as STUN-only).
      pcIceServers:
        mediaPcRef.current?.getConfiguration().iceServers ?? null,
    };
  });

  const stopTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const startTimer = useCallback(() => {
    // Idempotent: a swap from the fake fallback stream to the real one
    // must not restart the clock.
    if (timerRef.current) return;
    setElapsed(0);
    timerRef.current = setInterval(() => setElapsed((e) => e + 1), 1000);
  }, [stopTimer]);

  /**
   * Play the hidden remote <audio> element. play() can reject on iOS
   * (autoplay policy) — never swallow that silently: flag it so the
   * call screen offers a "Tap to hear them" button that retries from
   * a tap gesture.
   */
  const tryPlayRemoteAudio = useCallback(() => {
    const el = remoteAudioRef.current;
    if (!el || !el.srcObject) return;
    let p: Promise<void> | undefined;
    try {
      p = el.play();
    } catch {
      setRemoteAudioBlocked(true);
      return;
    }
    if (p) {
      p.then(() => setRemoteAudioBlocked(false)).catch(() => setRemoteAudioBlocked(true));
    }
  }, []);

  /**
   * Raw-audio ducking (round 4): the raw voice NEVER cuts out. While
   * the translation speaks it dips to a quiet bed under the
   * translation (so the translation is clearly heard on top); when
   * the model stops it ramps back to full volume. The old hard mute
   * toggle cut the raw voice mid-word every time the model started
   * or stopped — in a real conversation that fires after every
   * sentence, which is exactly the choppiness the user heard on
   * mobile data. The volume ramps in small steps (~200 ms) instead
   * of flipping, and the element itself is never muted or paused.
   * If translation fails, raw is never ducked.
   */
  const DUCKED_VOLUME = 0.2;
  const VOLUME_RAMP_STEP = 0.1;
  const VOLUME_RAMP_TICK_MS = 30;
  const remoteVolumeRef = useRef(1);
  const remoteVolumeTargetRef = useRef(1);
  const remoteVolumeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const syncRemoteAudioDuck = useCallback(() => {
    const el = remoteAudioRef.current;
    if (!el) return;
    // The element itself is never muted — ducking is by volume only,
    // so the stream is never paused or cut.
    el.muted = false;
    remoteVolumeTargetRef.current =
      liveFailedRef.current === null && liveStateRef.current === "speaking" ? DUCKED_VOLUME : 1;
    if (!remoteVolumeTimerRef.current) {
      remoteVolumeTimerRef.current = setInterval(() => {
        const el2 = remoteAudioRef.current;
        if (!el2) {
          if (remoteVolumeTimerRef.current) clearInterval(remoteVolumeTimerRef.current);
          remoteVolumeTimerRef.current = null;
          return;
        }
        const cur = remoteVolumeRef.current;
        const target = remoteVolumeTargetRef.current;
        const diff = target - cur;
        const next =
          Math.abs(diff) <= VOLUME_RAMP_STEP ? target : cur + Math.sign(diff) * VOLUME_RAMP_STEP;
        remoteVolumeRef.current = next;
        el2.volume = next;
        if (next === target) {
          if (remoteVolumeTimerRef.current) clearInterval(remoteVolumeTimerRef.current);
          remoteVolumeTimerRef.current = null;
        }
      }, VOLUME_RAMP_TICK_MS);
    }
    if (remoteVolumeTargetRef.current === 1) tryPlayRemoteAudio();
  }, [tryPlayRemoteAudio]);

  /** Interrupt snap: the peer started talking over the spoken
   * translation, so the raw voice goes back to full volume AT ONCE
   * (no ~200 ms ramp) — the peer is mid-sentence and must be heard
   * immediately. The normal turn-end return stays a smooth ramp. */
  const snapRemoteVolumeFull = useCallback(() => {
    const el = remoteAudioRef.current;
    remoteVolumeTargetRef.current = 1;
    remoteVolumeRef.current = 1;
    if (remoteVolumeTimerRef.current) {
      clearInterval(remoteVolumeTimerRef.current);
      remoteVolumeTimerRef.current = null;
    }
    if (el) {
      el.volume = 1;
      el.muted = false;
    }
  }, []);

  // Keep the raw-audio duck in step with the translation state.
  useEffect(() => {
    syncRemoteAudioDuck();
  }, [liveState, liveFailed, syncRemoteAudioDuck]);

  /**
   * iOS Safari locks audio until a user gesture resumes an
   * AudioContext. Create + resume ONE context inside the Create/Join
   * tap (a gesture) and keep it for the whole call — the translation
   * session reuses it for capture and playback. Verify it is actually
   * "running" afterwards: on iOS resume() can silently fail, and a
   * suspended context means no capture frames and no playback sound.
   */
  const unlockAudio = useCallback(() => {
    try {
      const AC =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;
      const ctx = sharedAudioCtxRef.current ?? new AC();
      sharedAudioCtxRef.current = ctx;
      if (ctx.state === "suspended") {
        void ctx
          .resume()
          .then(() => setAudioLocked(ctx.state !== "running"))
          .catch(() => setAudioLocked(true));
      } else {
        setAudioLocked(ctx.state !== "running");
      }
    } catch {
      setAudioLocked(true);
    }
  }, []);

  // Retry the audio unlock from any tap on the call screen — the
  // user's tap IS a gesture, so it can lift an iOS audio lock that
  // the Create/Join tap failed to lift.
  const retryAudioOnTap = useCallback(() => {
    if (sharedAudioCtxRef.current?.state === "suspended") unlockAudio();
    if (remoteAudioBlocked) tryPlayRemoteAudio();
  }, [remoteAudioBlocked, tryPlayRemoteAudio, unlockAudio]);

  /**
   * Diagnostics tick (1 s while on a connected call): remote-sound
   * level, the ICE pair the audio is actually using, the audio-lock
   * state, and the silence note — if the translation has produced no
   * audio for a while, the screen says so ("Hearing them directly —
   * translation is quiet right now"). The raw voice itself is audible
   * whenever the model is not speaking (see syncRemoteAudioDuck), so
   * this tick only drives the note, never the duck. (Test hook: set
   * window.__BHASHACALL_TEST__.silenceMs to shorten the threshold;
   * production default is 10 s.)
   */
  useEffect(() => {
    if (screen !== "calling" || callState !== "connected") return;
    lastSoundAtRef.current = 0;
    const id = setInterval(() => {
      const ctx = sharedAudioCtxRef.current;
      if (ctx) setAudioLocked(ctx.state !== "running");
      if (analyserRef.current) {
        const arr = new Float32Array(analyserRef.current.fftSize);
        analyserRef.current.getFloatTimeDomainData(arr);
        let sum = 0;
        for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
        if (Math.sqrt(sum / arr.length) > 0.01) {
          lastSoundAtRef.current = Date.now();
          everHeardSoundRef.current = true;
        }
        setRemoteSound(Date.now() - lastSoundAtRef.current < 3000);
      }
      // Test-only: this VM's ICE never completes (0 RTP bytes), so
      // the meter can never fire here; the suite simulates "sound was
      // heard" via __BHASHACALL_TEST__.forceHeardSound to exercise
      // the silence-fallback path. On a real phone the meter fires
      // from real speech. The flag only stands in for the ever-heard
      // latch — the meter display itself stays honest.
      if (
        (window as unknown as { __BHASHACALL_TEST__?: { forceHeardSound?: boolean } })
          .__BHASHACALL_TEST__?.forceHeardSound
      ) {
        everHeardSoundRef.current = true;
      }
      diagTickRef.current += 1;
      if (diagTickRef.current % 2 === 0) {
        void getIcePairInfo(mediaPcRef.current)
          .then((info) => setIcePair(info))
          .catch(() => undefined);
      }
      if (
        !liveFailedRef.current &&
        liveStateRef.current !== "speaking" &&
        remoteStreamRef.current &&
        !rawFallbackRef.current &&
        // Only when remote sound has actually arrived at some point:
        // "Hearing them directly" while nothing was ever heard is a
        // lie (round-3 screenshot: the note showed, silence reigned).
        everHeardSoundRef.current
      ) {
        const silenceMs =
          (window as unknown as { __BHASHACALL_TEST__?: { silenceMs?: number } })
            .__BHASHACALL_TEST__?.silenceMs ?? 10000;
        const since = Date.now() - Math.max(lastSpokeAtRef.current, connectedAtRef.current);
        if (since > silenceMs) setRawFallback(true);
      }
    }, 1000);
    return () => clearInterval(id);
  }, [screen, callState]);

  // The moment the translation speaks again, the raw fallback ends —
  // the user goes back to hearing the translation only.
  useEffect(() => {
    if (liveState === "speaking" && rawFallbackRef.current) setRawFallback(false);
  }, [liveState]);

  const endLive = useCallback(() => {
    if (liveRef.current) {
      liveRef.current.end("user");
      liveRef.current = null;
    }
    setLiveFailed(null);
    setLiveState("connecting");
  }, []);

  const maybeStartTranslator = useCallback(() => {
    if (liveRef.current) return;
    const remote = remoteStreamRef.current;
    const from = peerLangRef.current;
    if (!remote || !from) return;
    const to = myLangRef.current;
    const session = new CallLiveSession({
      fetchToken: async () => {
        const r = await fetchLiveToken();
        if (r.token) return { token: r.token };
        return { error: mapTokenError(r.error) };
      },
      systemInstruction: buildInstruction(from, to),
      // Pin the transcription language: auto-detection mis-detects
      // on short utterances (Spanish "debería" as the Telugu
      // original). The engine also drops any transcribed chunk whose
      // script does not match the peer's language.
      sourceLanguageCode: LANG_BCP47[from],
      targetLanguageCode: LANG_BCP47[to],
      // The gesture-created AudioContext — the session reuses it for
      // capture and playback (see unlockAudio). Never let the session
      // create a second context later: on iOS it would stay suspended
      // and the call would be silent while the pill says live.
      audioCtx: sharedAudioCtxRef.current ?? undefined,
      callbacks: {
        onState: (s) => {
          if (s === "speaking") {
            lastSpokeAtRef.current = Date.now();
            setSpokeAny(true);
          }
          setLiveState(s);
        },
        onHeardText: (text) => {
          const from = peerLangRef.current;
          // Second net behind the engine's chunk guard: never show
          // text as the peer's words when it reads as another
          // language (the "debería" case — a Spanish word labelled
          // Telugu). The previous caption stays until real words land.
          if (text.trim() && from && !textMatchesLangScript(text, from)) return;
          if (text.trim()) setHeardAny(true);
          setHeardCaption(text);
        },
        onTranslatedText: (text) => {
          if (text.trim()) {
            lastSpokeAtRef.current = Date.now();
            setSpokeAny(true);
          }
          setTranslatedCaption(text);
        },
        onFailure: (kind) => {
          setLiveFailed(kind);
          setLiveState("ended");
        },
        onInterrupted: () => {
          snapRemoteVolumeFull();
        },
      },
    });
    liveRef.current = session;
    setLiveFailed(null);
    void session.start(remote).catch(() => {
      /* onFailure handles it */
    });
  }, []);

  const retryTranslation = useCallback(() => {
    if (liveRef.current) {
      liveRef.current.end("user");
      liveRef.current = null;
    }
    setLiveFailed(null);
    setLiveState("connecting");
    // Re-arm the silence clock for the fresh session.
    setRawFallback(false);
    setSpokeAny(false);
    lastSpokeAtRef.current = 0;
    connectedAtRef.current = Date.now();
    maybeStartTranslator();
  }, [maybeStartTranslator]);

  const onRemoteStream = useCallback(
    (stream: MediaStream, isFake = false) => {
      const existing = remoteStreamRef.current;
      if (existing) {
        const existingIsFake =
          (existing as unknown as { __bhashaFake?: boolean }).__bhashaFake === true;
        if (!existingIsFake) return; // real stream already driving the call
        if (isFake) return; // fake fallback already in place
        // The real stream arrived after the fake fallback: swap to it
        // (the fake track never ends, so hangup detection and the
        // translator must move to the real track).
        for (const t of existing.getTracks()) {
          try {
            t.stop();
          } catch {
            /* ignore */
          }
        }
        if (liveRef.current) {
          liveRef.current.end("user");
          liveRef.current = null;
        }
      }
      remoteStreamRef.current = stream;
      setRemoteIsFake(isFake);
      everConnectedRef.current = true;
      // Arm the silence-fallback clock for this call.
      connectedAtRef.current = Date.now();
      lastSpokeAtRef.current = 0;
      setRawFallback(false);
      setAudioStuck(false);
      everHeardSoundRef.current = false;
      setHeardAny(false);
      setSpokeAny(false);
      // Raw-audio fallback: attach the remote stream to the hidden
      // <audio> element so the call still carries voice when
      // translation is down. (The only sound before this was the
      // Gemini translation audio — if that failed, the user heard
      // silence even though the call was up.)
      const audioEl = remoteAudioRef.current;
      if (audioEl) {
        audioEl.srcObject = stream;
        syncRemoteAudioDuck();
        tryPlayRemoteAudio();
      }
      // Remote-sound level meter for the diagnostics line: an
      // AnalyserNode on the remote stream, driven by the shared
      // gesture-created AudioContext.
      const ctx = sharedAudioCtxRef.current;
      if (ctx) {
        try {
          const src = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 512;
          src.connect(analyser);
          analyserSourceRef.current = src;
          analyserRef.current = analyser;
        } catch {
          /* level meter is diagnostics only */
        }
      }
      // Hangup detection that needs no signaling and no data channel:
      // when the other side closes its peer connection, our inbound
      // track ends. (PeerJS MediaConnection.close() is local-only and
      // the server does not broadcast LEAVE, so the media 'close'
      // event alone cannot carry a hangup.)
      for (const track of stream.getAudioTracks()) {
        track.onended = () => {
          if (screenRef.current === "calling" || screenRef.current === "waiting") {
            endCall("The other person left the call.");
          }
        };
      }
      setCallState("connected");
      setScreen("calling");
      startTimer();
      maybeStartTranslator();
    },
    // endCall is referenced in the track handler but intentionally left
    // out of the deps: it is defined below this callback (TDZ at
    // render time) and is stable — its own deps never change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [maybeStartTranslator, startTimer, syncRemoteAudioDuck, tryPlayRemoteAudio],
  );

  /**
   * One incoming-call handler for BOTH sides. The side that has no
   * media connection yet is answering the main call: it answers, then
   * places a short return call whose metadata carries its own language
   * (the caller reads it and closes that call at once — no audio flows
   * on it). A side already in a call only reads the language from an
   * incoming call if it is still unknown, then closes it.
   * (The data channel also carries the hello, but data channels are the
   * flakiest part of WebRTC — the media path is the reliable one, so
   * the handshake rides on media both ways.)
   */
  const wireMediaConn = useCallback(
    (conn: MediaConnection) => {
      mediaConnRef.current = conn;
      // Track the media ICE state for diagnostics (addEventListener —
      // never overwrite PeerJS's own oniceconnectionstatechange).
      const pc = (conn as unknown as { peerConnection?: RTCPeerConnection }).peerConnection;
      if (pc) {
        mediaPcRef.current = pc;
        const trackIce = () => setMediaIce(pc.iceConnectionState);
        pc.addEventListener("iceconnectionstatechange", trackIce);
        trackIce();
      }
      conn.on("stream", (stream) => onRemoteStream(stream));
      // TEST ONLY (no production effect unless the flag is set before
      // load): simulate the peer's audio arriving, so the translation
      // engine, captions, mute, timer and end-call can be verified in
      // environments where WebRTC ICE cannot complete (this VM blocks
      // UDP outright — proven with EPERM — so no real media can flow
      // here; real two-device calls are verified on real phones).
      // fakePeerLang fills in the peer's language when the data
      // channel (which also needs ICE) cannot deliver the hello — the
      // call-metadata path is still exercised for real on the host.
      const hook = (
        window as unknown as {
          __BHASHACALL_TEST__?: {
            fakeRemote?: boolean;
            fakePeerLang?: Lang;
            /** Test only: fake remote stream carries no sound, so the
             * silence note must NOT appear and the audio-stuck note
             * must appear instead. */
            fakeSilent?: boolean;
          };
        }
      ).__BHASHACALL_TEST__;
      if (hook?.fakeRemote) {
        setTimeout(() => {
          if (mediaConnRef.current !== conn) return;
          // The fake language is applied even when the real remote
          // stream beat the hook: the stream can arrive before the
          // data channel delivers the hello.
          if (!peerLangRef.current && hook.fakePeerLang) {
            setPeerLang(hook.fakePeerLang);
            peerLangRef.current = hook.fakePeerLang;
          }
          if (remoteStreamRef.current) {
            // The real stream arrived before the language did — start
            // the translator now that both are known.
            maybeStartTranslator();
            return;
          }
          try {
            const AC =
              window.AudioContext ??
              (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
            if (!AC) return;
            const ac = new AC();
            const dest = ac.createMediaStreamDestination();
            if (!hook.fakeSilent) {
              const osc = ac.createOscillator();
              osc.frequency.value = 440;
              osc.connect(dest);
              osc.start();
            }
            (dest.stream as unknown as { __bhashaFake?: boolean }).__bhashaFake = true;
            onRemoteStream(dest.stream, true);
          } catch {
            /* test hook only — ignore */
          }
        }, 800);
      }
      conn.on("close", () => {
        if (screenRef.current === "calling" || screenRef.current === "waiting") {
          endCall("The other person left the call.");
        }
      });
      conn.on("error", () => {
        if (screenRef.current === "calling" || screenRef.current === "waiting") {
          endCall("The call dropped. Try again.");
        }
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [maybeStartTranslator, onRemoteStream],
  );

  /**
   * One incoming-call handler for BOTH sides. The side that has no
   * media connection yet is answering the main call: it answers, then
   * places a short return call whose metadata carries its own language
   * (the caller reads it and closes that call at once — no audio flows
   * on it). A side already in a call only reads the language from an
   * incoming call if it is still unknown, then closes it.
   * (The data channel also carries the hello, but data channels are the
   * flakiest part of WebRTC — the media path is the reliable one, so
   * the handshake rides on media both ways.)
   */
  const handleIncomingCall = useCallback(
    (incoming: MediaConnection, localStream: MediaStream) => {
      const metaLang = (incoming.metadata as { lang?: unknown } | undefined)?.lang;
      const validMetaLang =
        metaLang === "hi" || metaLang === "te" || metaLang === "en" ? metaLang : null;
      if (!mediaConnRef.current) {
        // Main call: answer it.
        if (validMetaLang) {
          setPeerLang(validMetaLang);
          peerLangRef.current = validMetaLang;
        }
        incoming.answer(localStream);
        wireMediaConn(incoming);
        try {
          const peer = peerRef.current;
          if (peer) {
            const back = peer.call(incoming.peer, localStream, {
              metadata: { lang: myLangRef.current },
            });
            back.on("error", () => {
              /* the caller closing it is the normal path */
            });
            setTimeout(() => {
              try {
                back.close();
              } catch {
                /* already closed */
              }
            }, 10000);
          }
        } catch {
          /* return call is best-effort */
        }
        return;
      }
      // Already in a call: this is the other side's return call (or a
      // third caller). Learn the language if still unknown, then close.
      if (!peerLangRef.current && validMetaLang) {
        setPeerLang(validMetaLang);
        peerLangRef.current = validMetaLang;
        maybeStartTranslator();
      }
      try {
        incoming.close();
      } catch {
        /* ignore */
      }
    },
    [maybeStartTranslator, wireMediaConn],
  );

  const wireDataConn = useCallback(
    (conn: DataConnection, isHost: boolean) => {
      dataConnRef.current = conn;
      const pc = (conn as unknown as { peerConnection?: RTCPeerConnection }).peerConnection;
      const trackIce = () => {
        const dc = (conn as unknown as { dataChannel?: RTCDataChannel }).dataChannel;
        setDataDebug({
          ice: pc?.iceConnectionState ?? null,
          dc: dc?.readyState ?? null,
        });
      };
      if (pc) {
        pc.oniceconnectionstatechange = trackIce;
        trackIce();
      }
      conn.on("open", () => {
        setDataReady(true);
        trackIce();
        // The joiner announces its language first; the host answers
        // with its own, so both sides learn the pair.
        if (!isHost) {
          try {
            conn.send({ type: "hello", lang: myLangRef.current });
          } catch {
            /* conn closing */
          }
        }
      });
      conn.on("data", (data: unknown) => {
        if (isHelloMessage(data)) {
          setPeerLang(data.lang);
          peerLangRef.current = data.lang;
          if (isHost) {
            try {
              conn.send({ type: "hello", lang: myLangRef.current });
            } catch {
              /* conn closing */
            }
          }
          maybeStartTranslator();
        } else if (isByeMessage(data)) {
          // Graceful hangup from the far side — remember it, so an ICE
          // disconnect afterwards is reported as a hangup, not a
          // network failure.
          byeReceivedRef.current = true;
          endCall("The other person left the call.");
        }
      });
      conn.on("close", () => {
        if (screenRef.current === "calling") {
          endCall("The other person left the call.");
        }
      });
      conn.on("error", () => {
        /* media path carries the call; data errors alone are not fatal */
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [maybeStartTranslator],
  );

  const teardown = useCallback(() => {
    stopTimer();
    endLive();
    if (dataConnRef.current) {
      try {
        dataConnRef.current.close();
      } catch {
        /* ignore */
      }
      dataConnRef.current = null;
    }
    if (mediaConnRef.current) {
      try {
        mediaConnRef.current.close();
      } catch {
        /* ignore */
      }
      mediaConnRef.current = null;
    }
    if (peerRef.current) {
      try {
        peerRef.current.destroy();
      } catch {
        /* ignore */
      }
      peerRef.current = null;
    }
    if (localStreamRef.current) {
      for (const track of localStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          /* ignore */
        }
      }
      localStreamRef.current = null;
    }
    remoteStreamRef.current = null;
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = null;
      remoteAudioRef.current.volume = 1;
    }
    if (remoteVolumeTimerRef.current) {
      clearInterval(remoteVolumeTimerRef.current);
      remoteVolumeTimerRef.current = null;
    }
    remoteVolumeRef.current = 1;
    remoteVolumeTargetRef.current = 1;
    if (analyserSourceRef.current) {
      try {
        analyserSourceRef.current.disconnect();
      } catch {
        /* ignore */
      }
      analyserSourceRef.current = null;
    }
    analyserRef.current = null;
    mediaPcRef.current = null;
    connectedAtRef.current = 0;
    lastSpokeAtRef.current = 0;
    setRawFallback(false);
    setAudioStuck(false);
    everHeardSoundRef.current = false;
    setRemoteAudioBlocked(false);
    setAudioLocked(false);
    setRemoteSound(null);
    setHeardAny(false);
    setSpokeAny(false);
    setIcePair(null);
    if (sharedAudioCtxRef.current) {
      const ctx = sharedAudioCtxRef.current;
      sharedAudioCtxRef.current = null;
      void ctx.close().catch(() => undefined);
    }
    everConnectedRef.current = false;
    byeReceivedRef.current = false;
    setCallState("idle");
    setPeerLang(null);
    setRemoteIsFake(false);
    setMediaIce(null);
    setDataReady(false);
    setDataDebug({ ice: null, dc: null });
    setMuted(false);
    setTranslatedCaption("");
    setHeardCaption("");
  }, [endLive, stopTimer]);

  const endCall = useCallback(
    (reason: string) => {
      if (dataConnRef.current) {
        try {
          dataConnRef.current.send({ type: "bye" });
        } catch {
          /* already gone */
        }
      }
      setEndReason(reason);
      teardown();
      setScreen("ended");
    },
    [teardown],
  );

  // Hangup vs network failure via ICE: when the far side closes its
  // peer connection, ICE consent expiry takes ~15 s to surface as
  // "disconnected". Give it a short grace (a blip can recover), then
  // end the call. But an ICE disconnect with no bye from the far side
  // is NOT a hangup — it is the network blocking the media path (the
  // exact failure real phones hit on mobile data / symmetric NAT).
  // Report it honestly instead of "the other person left".
  const endCallRef = useRef(endCall);
  endCallRef.current = endCall;
  useEffect(() => {
    if (screen !== "calling" && screen !== "waiting") return;
    if (callState !== "connected") return;
    if (mediaIce !== "disconnected" && mediaIce !== "failed" && mediaIce !== "closed") return;
    const t = setTimeout(() => {
      if (screenRef.current === "calling" || screenRef.current === "waiting") {
        endCallRef.current(
          byeReceivedRef.current
            ? "The other person left the call."
            : "Couldn't connect the audio — the network blocked the direct call. Try again, ideally on Wi-Fi.",
        );
      }
    }, 5000);
    return () => clearTimeout(t);
  }, [mediaIce, screen, callState]);

  // Audio stuck: the remote stream arrived but ICE never connects —
  // no pair succeeds and no audio flows. After a grace period, say
  // so plainly instead of leaving the user on "Connecting audio…"
  // forever. The call stays up (the user can end or retry); the
  // screen just stops pretending. Test hook:
  // __BHASHACALL_TEST__.audioStuckMs shortens the grace (production
  // default 20 s).
  useEffect(() => {
    if (audioConnected) {
      setAudioStuck(false);
      return;
    }
    if (screen !== "calling" || callState !== "connected") return;
    const grace =
      (window as unknown as { __BHASHACALL_TEST__?: { audioStuckMs?: number } })
        .__BHASHACALL_TEST__?.audioStuckMs ?? 20000;
    const t = setTimeout(() => {
      if (screenRef.current === "calling" && callStateRef.current === "connected") {
        setAudioStuck(true);
      }
    }, grace);
    return () => clearTimeout(t);
  }, [screen, callState, audioConnected]);

  // ICE failure BEFORE the call ever connects: signaling worked (the
  // link/code joined both sides) but no media path could be built —
  // the network blocked the audio. End with the honest message
  // instead of leaving the user on "Connecting…" forever.
  useEffect(() => {
    if (screen !== "calling" && screen !== "waiting") return;
    if (callState === "connected" || everConnectedRef.current) return;
    if (mediaIce !== "disconnected" && mediaIce !== "failed" && mediaIce !== "closed") return;
    const t = setTimeout(() => {
      if (
        (screenRef.current === "calling" || screenRef.current === "waiting") &&
        callStateRef.current !== "connected" &&
        !everConnectedRef.current
      ) {
        endCallRef.current(
          "Couldn't connect the audio — the network blocked the direct call. Try again, ideally on Wi-Fi.",
        );
      }
    }, 5000);
    return () => clearTimeout(t);
  }, [mediaIce, screen, callState]);
  useEffect(() => {
    const onUnload = () => {
      if (dataConnRef.current) {
        try {
          dataConnRef.current.send({ type: "bye" });
        } catch {
          /* ignore */
        }
      }
    };
    window.addEventListener("beforeunload", onUnload);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      teardown();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const getMic = useCallback(async (): Promise<MediaStream | null> => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      localStreamRef.current = stream;
      return stream;
    } catch (e) {
      const name = e instanceof Error ? e.name : "";
      setError(
        name === "NotAllowedError" || name === "SecurityError"
          ? "Microphone blocked — allow the mic for this site in your browser settings, then try again."
          : "Could not open the microphone on this device.",
      );
      return null;
    }
  }, []);

  const createCall = useCallback(async () => {
    unlockAudio(); // gesture-time unlock for iOS Safari
    setError("");
    const stream = await getMic();
    if (!stream) return;
    const code = makeRoomCode();
    setRoomCode(code);
    setCallState("connecting");
    setScreen("waiting");
    const peer = createPeer(hostPeerId(code), peerConfigRef.current ?? undefined);
    peerRef.current = peer;
    peer.on("open", () => {
      setCallState("connecting");
    });
    peer.on("connection", (conn) => {
      wireDataConn(conn, true);
    });
    peer.on("call", (incoming) => handleIncomingCall(incoming, stream));
    peer.on("error", (err: unknown) => {
      const type = (err as { type?: string })?.type ?? "";
      if (type === "unavailable-id") {
        setError("That room code is busy — tap Create again for a new one.");
        teardown();
        setScreen("home");
      } else if (type === "peer-unavailable") {
        // Host side: the joiner is gone; keep waiting.
      } else if (type === "network" || type === "socket-error" || type === "server-error") {
        setError("Could not reach the call server. Check your connection and try again.");
        teardown();
        setScreen("home");
      }
    });
  }, [getMic, handleIncomingCall, teardown, unlockAudio, wireDataConn]);

  const joinCall = useCallback(async (codeOverride?: string) => {
    unlockAudio(); // gesture-time unlock for iOS Safari
    const code = (codeOverride ?? joinCode).trim().toLowerCase();
    if (!isValidRoomCode(code)) {
      setError("Enter the 6-character room code from the other person.");
      return;
    }
    setError("");
    const stream = await getMic();
    if (!stream) return;
    setRoomCode(code);
    setCallState("connecting");
    setScreen("calling");
    const peer = createPeer(makeJoinerId(), peerConfigRef.current ?? undefined);
    peerRef.current = peer;
    const hostId = hostPeerId(code);
    // Incoming calls: the host's return call, which carries the host's
    // language in its metadata. Without this the joiner would never
    // learn the host's language when the data channel cannot open.
    peer.on("call", (incoming) => handleIncomingCall(incoming, stream));
    peer.on("open", () => {
      const conn = peer.connect(hostId, { reliable: true });
      wireDataConn(conn, false);
      // Place the media call immediately, in parallel with the data
      // channel — the call must not wait for the data channel to open.
      // The language handshake rides on the call metadata both ways;
      // the translator starts once both the remote stream and the
      // peer's language are known.
      const call = peer.call(hostId, stream, { metadata: { lang: myLangRef.current } });
      wireMediaConn(call);
      conn.on("error", () => {
        setError("Could not reach that room — check the code and try again.");
        teardown();
        setScreen("home");
      });
    });
    peer.on("error", (err: unknown) => {
      const type = (err as { type?: string })?.type ?? "";
      if (type === "peer-unavailable") {
        setError("Nobody is waiting in that room yet — check the code with the other person.");
        teardown();
        setScreen("home");
      } else if (type === "network" || type === "socket-error" || type === "server-error") {
        setError("Could not reach the call server. Check your connection and try again.");
        teardown();
        setScreen("home");
      }
    });
  }, [getMic, handleIncomingCall, joinCode, teardown, unlockAudio, wireDataConn, wireMediaConn]);

  const toggleMute = useCallback(() => {
    const stream = localStreamRef.current;
    if (!stream) return;
    const next = !muted;
    for (const track of stream.getAudioTracks()) track.enabled = !next;
    setMuted(next);
  }, [muted]);

  /** The share link carries the host's language (?hostLang=te) so the
   * joiner is asked one question on open. The room code is unchanged. */
  const shareLink = useCallback(() => {
    return `${window.location.origin}/?room=${roomCode}&hostLang=${myLang}`;
  }, [roomCode, myLang]);

  const copyLink = useCallback(async () => {
    const link = shareLink();
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Copy didn't work — long-press the link to copy it.");
    }
  }, [shareLink]);

  const shareWhatsApp = useCallback(() => {
    const link = shareLink();
    const text = `Join my BhashaCall — we talk, each of us hears it in our own language. Room code ${roomCode.toUpperCase()}: ${link}`;
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank");
  }, [roomCode, shareLink]);

  const newCall = useCallback(() => {
    teardown();
    setScreen("home");
    setRoomCode("");
    setJoinCode("");
    setEndReason("");
    setElapsed(0);
  }, [teardown]);

  const isIOS =
    typeof navigator !== "undefined" &&
    (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

  const livePill =
    liveState === "listening" || liveState === "speaking"
      ? { label: "Translating • Live", cls: "bg-success" }
      : liveState === "connecting"
        ? { label: "Starting translation…", cls: "bg-warning text-dark" }
        : liveFailed
          ? { label: "Translation paused", cls: "bg-danger" }
          : { label: "Translation off", cls: "bg-secondary" };

  // Diagnostics line (plain words, small text under the timer): how
  // the call connected, how the audio is flowing, whether translation
  // is producing, and whether remote sound is arriving — plus a
  // second line separating capture-dead from playback-dead (did we
  // hear them at all? did the model ever speak? is audio locked?).
  // This is what the user reports back if the call still fails.
  // "Call connected" means audio can actually flow (ICE connected or
  // a pair succeeded) — NOT merely that the remote-stream event
  // fired, which happens before any RTP flows.
  const mediaLabel = audioConnected
    ? "Call connected"
    : audioStuck
      ? "Audio couldn't connect"
      : everConnectedRef.current && callState !== "connected"
        ? "Call dropped"
        : "Connecting audio…";
  const gatheredTypes = [
    icePair?.hasHost ? "host" : null,
    icePair?.hasSrflx ? "srflx" : null,
  ].filter(Boolean);
  const audioLabel =
    icePair?.kind === "relay"
      ? "Audio: via relay"
      : icePair?.kind === "srflx"
        ? "Audio: via internet"
        : icePair?.kind === "direct"
          ? "Audio: direct"
          : icePair && !icePair.relayAvailable
            ? gatheredTypes.length > 0
              ? `Audio: still connecting… (no relay found; candidates: ${gatheredTypes.join(" + ")})`
              : "Audio: still connecting… (no relay found; no candidates gathered)"
            : "Audio: still connecting…";
  const translationLabel = liveFailed
    ? "Translation paused"
    : liveState === "speaking"
      ? "Translation speaking"
      : liveState === "listening"
        ? "Translation live"
        : "Starting translation…";
  const soundLabel =
    remoteSound === null ? "Sound: …" : remoteSound ? "Hearing sound" : "No sound arriving";

  return (
    <main className="container py-3" style={{ maxWidth: 560 }}>
      {/* Raw-audio fallback (hidden): the remote stream is attached
          here, so the call carries voice from the moment it connects.
          It plays continuously — while the translation speaks it
          only dips to a quiet bed under the translation (volume
          ducking with a smooth ramp, round 4), never muted or
          paused, so the raw voice is never cut mid-word. */}
      <audio
        ref={remoteAudioRef}
        data-testid="remote-audio"
        autoPlay
        playsInline
        aria-hidden="true"
        style={{ position: "absolute", width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
      />
      <header className="d-flex align-items-center justify-content-between mb-3">
        <div>
          <h1 className="h4 mb-0 fw-bold">BhashaCall</h1>
          <div className="text-muted small">Talk. Each hears their own language.</div>
        </div>
        <span className="badge bg-success fs-6" data-testid="free-badge">Free</span>
      </header>

      {screen === "home" && inviteHostLang && (
        <div data-testid="joiner-question">
          <div className="card mb-3">
            <div className="card-body">
              <h2 className="h4 fw-bold mb-1">They speak {LANG_NAME[inviteHostLang]}.</h2>
              <p className="fs-5 mb-3">What do you speak?</p>
              <LangCards
                selected={null}
                testIdPrefix="joiner-lang"
                onPick={(l) => {
                  // One tap joins directly with the right pair: my
                  // language is the card just tapped; theirs came in
                  // the link. Set the ref too — joinCall reads it for
                  // the handshake metadata.
                  setMyLang(l);
                  myLangRef.current = l;
                  void joinCall(joinCode);
                }}
              />
              <p className="text-muted small mt-3 mb-2">Room {joinCode.toUpperCase()}</p>
              <button
                type="button"
                data-testid="joiner-back"
                className="btn btn-link btn-sm p-0"
                onClick={() => setInviteHostLang(null)}
              >
                ← Not this call? Go back
              </button>
            </div>
          </div>
          {error && (
            <div className="alert alert-danger" role="alert" data-testid="error">
              {error}
            </div>
          )}
          <p className="text-muted small">{FREE_NOTE}</p>
        </div>
      )}

      {screen === "home" && !inviteHostLang && (
        <div>
          {/* Looping silent demo: Hindi ↔ Telugu, translated live. */}
          <div className="card mb-3" data-testid="demo-animation">
            <div className="card-body py-2">
              <div className="fw-semibold small mb-1">Watch it work — a silent demo</div>
              <div className="demo-stage" aria-hidden="true">
                <div className="demo-exchange">
                  <div className="demo-row">
                    <span className="demo-avatar demo-avatar-hi">हि</span>
                    <div className="demo-bubble">नमस्ते, कैसे हो?</div>
                    <span className="demo-tag">Hindi</span>
                  </div>
                  <div className="demo-mid">
                    <span className="demo-dot" />
                    <span className="demo-dot" />
                    <span className="demo-dot" />
                    <span className="demo-mid-text">translating…</span>
                  </div>
                  <div className="demo-row demo-row-end">
                    <span className="demo-tag">Telugu</span>
                    <div className="demo-bubble demo-bubble-te">నమస్తే, ఎలా ఉన్నారు?</div>
                    <span className="demo-avatar demo-avatar-te">తె</span>
                  </div>
                </div>
                <div className="demo-exchange demo-exchange-2">
                  <div className="demo-row">
                    <span className="demo-avatar demo-avatar-te">తె</span>
                    <div className="demo-bubble demo-bubble-te">నేను బాగున్నాను, నువ్వు?</div>
                    <span className="demo-tag">Telugu</span>
                  </div>
                  <div className="demo-mid">
                    <span className="demo-dot" />
                    <span className="demo-dot" />
                    <span className="demo-dot" />
                    <span className="demo-mid-text">translating…</span>
                  </div>
                  <div className="demo-row demo-row-end">
                    <span className="demo-tag">Hindi</span>
                    <div className="demo-bubble">मैं ठीक हूँ, तुम बताओ?</div>
                    <span className="demo-avatar demo-avatar-hi">हि</span>
                  </div>
                </div>
              </div>
              <div className="text-muted small">
                One speaks Hindi, the other hears Telugu — and back again.
              </div>
            </div>
          </div>

          {/* Step 1 — pick your language & create the call. */}
          <section
            data-testid="step-1"
            role="button"
            tabIndex={0}
            aria-expanded={openStep === 1}
            className={`step-card step-enter mb-3 ${openStep === 1 ? "open" : ""}`}
            style={{ backgroundImage: "url(/steps/step1.jpg)", animationDelay: "0.05s" }}
            onClick={() => setOpenStep(1)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setOpenStep(1);
              }
            }}
          >
            <div className="step-scrim" />
            <div className="step-body p-3">
              <div className="d-flex align-items-start justify-content-between">
                <div>
                  <span className="step-num">1</span>
                  <h2 className="h5 mb-0 mt-2 fw-bold">I speak…</h2>
                  <div className="small step-sub">Tap your language — then create the call.</div>
                </div>
                <span className={`step-chevron ${openStep === 1 ? "rot" : ""}`} aria-hidden="true">
                  ▾
                </span>
              </div>
              {openStep === 1 && (
                <div data-testid="step-1-detail" className="mt-3" onClick={(e) => e.stopPropagation()}>
                  <LangCards
                    selected={myLang}
                    testIdPrefix="lang"
                    onPick={(l) => {
                      // Set the ref directly as well as the state: a
                      // tap on Create can follow within milliseconds,
                      // before React has re-rendered and synced the ref.
                      setMyLang(l);
                      myLangRef.current = l;
                    }}
                  />
                  <button
                    type="button"
                    data-testid="create-btn"
                    className="btn btn-success btn-lg w-100 py-3 mt-3 fw-bold"
                    onClick={() => void createCall()}
                  >
                    📞 Create a call
                  </button>
                </div>
              )}
            </div>
          </section>

          {/* Step 2 — share the link / code, or join with one you got. */}
          <section
            data-testid="step-2"
            role="button"
            tabIndex={0}
            aria-expanded={openStep === 2}
            className={`step-card step-enter mb-3 ${openStep === 2 ? "open" : ""}`}
            style={{ backgroundImage: "url(/steps/step2.jpg)", animationDelay: "0.15s" }}
            onClick={() => setOpenStep(2)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setOpenStep(2);
              }
            }}
          >
            <div className="step-scrim" />
            <div className="step-body p-3">
              <div className="d-flex align-items-start justify-content-between">
                <div>
                  <span className="step-num">2</span>
                  <h2 className="h5 mb-0 mt-2 fw-bold">Share the link</h2>
                  <div className="small step-sub">Send the code — or join with one you got.</div>
                </div>
                <span className={`step-chevron ${openStep === 2 ? "rot" : ""}`} aria-hidden="true">
                  ▾
                </span>
              </div>
              {openStep === 2 && (
                <div data-testid="step-2-detail" className="mt-3" onClick={(e) => e.stopPropagation()}>
                  <div className="input-group input-group-lg">
                    <input
                      type="text"
                      data-testid="join-input"
                      className="form-control text-uppercase"
                      placeholder="6-letter code"
                      maxLength={6}
                      value={joinCode}
                      onChange={(e) => setJoinCode(e.target.value.toLowerCase().replace(/[^a-z0-9]/g, ""))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void joinCall();
                      }}
                      aria-label="Room code"
                    />
                    <button
                      type="button"
                      data-testid="join-btn"
                      className="btn btn-primary fw-bold"
                      onClick={() => void joinCall()}
                    >
                      Join
                    </button>
                  </div>
                  <p className="small mt-2 mb-0" style={{ color: "rgba(255,255,255,0.85)" }}>
                    Got a link instead? Open it — the code fills in for you. Creating a call
                    gives you a link to share.
                  </p>
                </div>
              )}
            </div>
          </section>

          {error && (
            <div className="alert alert-danger" role="alert" data-testid="error">
              {error}
            </div>
          )}

          {/* Step 3 — talk; each hears the other in their own language. */}
          <section
            data-testid="step-3"
            role="button"
            tabIndex={0}
            aria-expanded={openStep === 3}
            className={`step-card step-enter mb-3 ${openStep === 3 ? "open" : ""}`}
            style={{ backgroundImage: "url(/steps/step3.jpg)", animationDelay: "0.25s" }}
            onClick={() => setOpenStep(3)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setOpenStep(3);
              }
            }}
          >
            <div className="step-scrim" />
            <div className="step-body p-3">
              <div className="d-flex align-items-start justify-content-between">
                <div>
                  <span className="step-num">3</span>
                  <h2 className="h5 mb-0 mt-2 fw-bold">Talk</h2>
                  <div className="small step-sub">Each person hears the other in their own language.</div>
                </div>
                <span className={`step-chevron ${openStep === 3 ? "rot" : ""}`} aria-hidden="true">
                  ▾
                </span>
              </div>
              {openStep === 3 && (
                <div data-testid="step-3-detail" className="mt-3" onClick={(e) => e.stopPropagation()}>
                  <p className="mb-2" style={{ color: "rgba(255,255,255,0.92)" }}>
                    Speak in short sentences and pause — the translation plays after each one.
                    Earphones give the clearest sound.
                  </p>
                  <p className="small mb-0" style={{ color: "rgba(255,255,255,0.85)" }}>
                    {FREE_NOTE}
                  </p>
                </div>
              )}
            </div>
          </section>

          {showInstall && (
            <div className="alert alert-light border d-flex justify-content-between align-items-start" role="note">
              <div className="small">
                <strong>Install it like an app:</strong>{" "}
                {isIOS
                  ? "tap Share, then “Add to Home Screen”."
                  : "open your browser menu, then “Install app” or “Add to Home Screen”."}
              </div>
              <button
                type="button"
                className="btn-close ms-2"
                aria-label="Dismiss install hint"
                onClick={() => setShowInstall(false)}
              />
            </div>
          )}

          <p className="text-muted small">
            No account. No recording, no stored calls. Calls are peer-to-peer, with a relay
            server to help on strict networks — a few very strict office networks may still
            fail to connect. For the clearest translation, use earphones — speakerphone can
            echo the translation back. Speak in short sentences and pause — the translation
            plays after each sentence.
          </p>
        </div>
      )}

      {screen === "waiting" && (
        <div className="text-center">
          <div className="card mb-3">
            <div className="card-body">
              <div className="text-muted">Room code — share it</div>
              <div className="display-4 fw-bold tracking-wide" data-testid="room-code">
                {roomCode.toUpperCase()}
              </div>
              <div className="text-muted small mb-3" data-testid="call-link">
                {typeof window !== "undefined" ? shareLink() : ""}
              </div>
              <div className="d-grid gap-2">
                <button
                  type="button"
                  data-testid="copy-link"
                  className="btn btn-outline-primary btn-lg"
                  onClick={() => void copyLink()}
                >
                  {copied ? "✓ Link copied" : "Copy link"}
                </button>
                <button
                  type="button"
                  data-testid="whatsapp-share"
                  className="btn btn-success btn-lg"
                  onClick={shareWhatsApp}
                >
                  Share on WhatsApp
                </button>
              </div>
            </div>
          </div>
          <div className="spinner-border text-success mb-2" role="status" aria-label="Waiting" />
          <p className="fw-semibold">Waiting for the other person…</p>
          <p className="text-muted small">
            They open the link, tap their language, and join. Your language:{" "}
            <strong>{LANG_NAME[myLang]}</strong>.
          </p>
          {error && (
            <div className="alert alert-danger" role="alert" data-testid="error">
              {error}
            </div>
          )}
          <button
            type="button"
            data-testid="cancel-btn"
            className="btn btn-outline-secondary"
            onClick={() => {
              teardown();
              setScreen("home");
            }}
          >
            Cancel
          </button>
        </div>
      )}

      {screen === "calling" && (
        <div onClick={retryAudioOnTap}>
          <div className="d-flex align-items-center justify-content-between mb-2">
            <span className={`badge fs-6 ${livePill.cls}`} data-testid="live-pill">
              {livePill.label}
            </span>
            <span className="fw-bold fs-5" data-testid="timer">
              {formatElapsed(elapsed)}
            </span>
          </div>

          <div className="text-muted small mb-2" data-testid="call-diag">
            {mediaLabel} • {audioLabel} • {translationLabel} • {soundLabel}
            <br />
            Heard them: {heardAny ? "yes" : "no"} • Translation spoke: {spokeAny ? "yes" : "no"} • Audio:{" "}
            {audioLocked ? "locked — tap the screen" : "unlocked"}
          </div>

          <div className="card mb-3">
            <div className="card-body text-center">
              {audioConnected ? (
                <>
                  <div className="fs-5 fw-semibold mb-1">
                    {peerLang ? `They speak ${LANG_NAME[peerLang]}` : "Connected"}
                    {"  →  "}
                    {`You hear ${LANG_NAME[myLang]}`}
                  </div>
                  <div className="text-muted small">Speak in short sentences — the translation plays after each one.</div>
                </>
              ) : (
                <>
                  <div className="spinner-border text-success mb-2" role="status" aria-label="Connecting" />
                  <div className="fw-semibold">Connecting audio…</div>
                  <div className="text-muted small">Room {roomCode.toUpperCase()}</div>
                </>
              )}
            </div>
          </div>

          <div className="card mb-3" style={{ minHeight: 180 }}>
            <div className="card-body">
              <div className="text-muted small mb-1">Translation — in {LANG_NAME[myLang]}</div>
              <p className="fs-4 mb-2" data-testid="translated-caption" style={{ minHeight: 60 }}>
                {translatedCaption || (audioConnected ? "Listening…" : "Waiting for audio…")}
              </p>
              {heardCaption && (
                <p className="text-muted small mb-0" data-testid="heard-caption">
                  They said ({peerLang ? LANG_NAME[peerLang] : ""}): {heardCaption}
                </p>
              )}
            </div>
          </div>

          {liveFailed && (
            <div className="alert alert-warning" role="alert" data-testid="live-error">
              {liveFailed === "no-key"
                ? "Translation is not set up on this site yet — the call itself still works, but you will hear the other person untranslated."
                : liveFailed === "rate-limited"
                  ? "The free translation tier is busy right now. The call continues — tap Retry to restart translation."
                  : "Translation dropped. The call continues — tap Retry to restart translation."}{" "}
              <button
                type="button"
                data-testid="retry-translation"
                className="btn btn-sm btn-warning ms-1"
                onClick={retryTranslation}
              >
                Retry translation
              </button>
            </div>
          )}

          {audioStuck && (
            <div className="alert alert-danger" role="alert" data-testid="audio-failed-note">
              The audio couldn&apos;t connect — the network blocked the call. Try again, ideally on
              Wi-Fi.
            </div>
          )}

          {rawFallback && !liveFailed && !audioStuck && (
            <div className="alert alert-info" role="note" data-testid="raw-fallback-note">
              Hearing them directly — translation is quiet right now.
            </div>
          )}

          {remoteAudioBlocked && (
            <div className="d-grid mb-3">
              <button
                type="button"
                data-testid="tap-to-hear-btn"
                className="btn btn-warning btn-lg fw-bold"
                onClick={() => {
                  unlockAudio();
                  tryPlayRemoteAudio();
                }}
              >
                🔊 Tap to hear them
              </button>
            </div>
          )}

          {error && (
            <div className="alert alert-danger" role="alert" data-testid="error">
              {error}
            </div>
          )}

          <div className="d-flex gap-2">
            <button
              type="button"
              data-testid="mute-btn"
              className={`btn btn-lg flex-fill ${muted ? "btn-warning" : "btn-outline-secondary"}`}
              onClick={toggleMute}
              disabled={callState !== "connected"}
            >
              {muted ? "🔇 Unmute" : "🎙️ Mute"}
            </button>
            <button
              type="button"
              data-testid="end-btn"
              className="btn btn-danger btn-lg flex-fill fw-bold"
              onClick={() => endCall("You ended the call.")}
            >
              📵 End call
            </button>
          </div>
          <p className="text-muted small text-center mt-2">
            Earphones give the clearest translation — speakerphone can echo it back.
          </p>
        </div>
      )}

      {screen === "ended" && (
        <div className="text-center">
          <div className="card mb-3">
            <div className="card-body">
              <h2 className="h5">Call ended</h2>
              <p className="text-muted mb-1">{endReason || "The call has ended."}</p>
              <p className="text-muted small">Duration: {formatElapsed(elapsed)}</p>
              <button
                type="button"
                data-testid="new-call-btn"
                className="btn btn-success btn-lg w-100 mt-2"
                onClick={newCall}
              >
                New call
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
