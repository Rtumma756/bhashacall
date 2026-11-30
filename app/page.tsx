"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CallLiveSession, type CallLiveState } from "@/lib/call-live";
import {
  LANGS,
  LANG_NAME,
  ICE_SERVERS,
  createPeer,
  getPeerConfig,
  hostPeerId,
  isByeMessage,
  isHelloMessage,
  isValidRoomCode,
  makeJoinerId,
  makeRoomCode,
  type DataConnection,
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

function buildInstruction(fromLang: Lang, toLang: Lang): string {
  return (
    `You are a live call translator on a phone call. ` +
    `Translate everything you hear from ${LANG_NAME[fromLang]} into ${LANG_NAME[toLang]}. ` +
    `Speak ONLY the translation, in ${LANG_NAME[toLang]}. ` +
    `Never add explanations, greetings, or commentary. ` +
    `Never speak in ${LANG_NAME[fromLang]}. ` +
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

  const peerRef = useRef<Peer | null>(null);
  const peerConfigRef = useRef<PeerConfig | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  // Raw-audio fallback element (hidden <audio> in the JSX below).
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  // Gesture-time AudioContext unlock for iOS Safari (see unlockAudio).
  const audioUnlockRef = useRef<AudioContext | null>(null);
  // True once a remote stream has ever arrived in this call.
  const everConnectedRef = useRef(false);
  // True when the far side sent a graceful bye over the data channel.
  const byeReceivedRef = useRef(false);
  const mediaConnRef = useRef<MediaConnection | null>(null);
  const dataConnRef = useRef<DataConnection | null>(null);
  const liveRef = useRef<CallLiveSession | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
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

  // Deep link: ?room=XXXXXX prefills the join code.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const room = (params.get("room") ?? "").trim().toLowerCase();
    if (room && isValidRoomCode(room)) setJoinCode(room);
    // Signaling config (defaults to the free PeerJS cloud).
    void getPeerConfig().then((c) => {
      peerConfigRef.current = c;
    });
  }, []);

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
   * Raw-audio fallback: the remote stream is also attached to a hidden
   * <audio> element (see onRemoteStream). While translation is live the
   * raw audio is muted — otherwise the user hears the original AND the
   * translation, and the speaker echo trips the mic gate. Whenever
   * translation has failed, paused, or never started, the raw audio is
   * unmuted so the call still works as a plain call.
   */
  const syncRemoteAudioMute = useCallback(() => {
    const el = remoteAudioRef.current;
    if (!el) return;
    const translationLive =
      liveFailedRef.current === null &&
      (liveStateRef.current === "listening" || liveStateRef.current === "speaking");
    el.muted = translationLive;
  }, []);

  // Keep the raw-audio mute in step with the translation state.
  useEffect(() => {
    syncRemoteAudioMute();
  }, [liveState, liveFailed, syncRemoteAudioMute]);

  /**
   * iOS Safari locks audio until a user gesture resumes an
   * AudioContext. Create + resume one inside the Create/Join tap (a
   * gesture) so the page's audio stays unlocked for the call — both
   * the translation playback and the raw-audio element need it.
   */
  const unlockAudio = useCallback(() => {
    try {
      const AC =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;
      const ctx = audioUnlockRef.current ?? new AC();
      audioUnlockRef.current = ctx;
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => undefined);
      }
    } catch {
      /* audio unlock is best-effort */
    }
  }, []);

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
      callbacks: {
        onState: (s) => setLiveState(s),
        onHeardText: (text) => setHeardCaption(text),
        onTranslatedText: (text) => setTranslatedCaption(text),
        onFailure: (kind) => {
          setLiveFailed(kind);
          setLiveState("ended");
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
      // Raw-audio fallback: attach the remote stream to the hidden
      // <audio> element so the call still carries voice when
      // translation is down. (The only sound before this was the
      // Gemini translation audio — if that failed, the user heard
      // silence even though the call was up.)
      const audioEl = remoteAudioRef.current;
      if (audioEl) {
        audioEl.srcObject = stream;
        syncRemoteAudioMute();
        void audioEl.play().catch(() => undefined);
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
    [maybeStartTranslator, startTimer, syncRemoteAudioMute],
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
          __BHASHACALL_TEST__?: { fakeRemote?: boolean; fakePeerLang?: Lang };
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
            const osc = ac.createOscillator();
            osc.frequency.value = 440;
            const dest = ac.createMediaStreamDestination();
            osc.connect(dest);
            osc.start();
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
    }
    if (audioUnlockRef.current) {
      const ctx = audioUnlockRef.current;
      audioUnlockRef.current = null;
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

  const joinCall = useCallback(async () => {
    unlockAudio(); // gesture-time unlock for iOS Safari
    const code = joinCode.trim().toLowerCase();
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

  const copyLink = useCallback(async () => {
    const link = `${window.location.origin}/?room=${roomCode}`;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Copy didn't work — long-press the link to copy it.");
    }
  }, [roomCode]);

  const shareWhatsApp = useCallback(() => {
    const link = `${window.location.origin}/?room=${roomCode}`;
    const text = `Join my BhashaCall — we talk, each of us hears it in our own language. Room code ${roomCode.toUpperCase()}: ${link}`;
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank");
  }, [roomCode]);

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

  return (
    <main className="container py-3" style={{ maxWidth: 560 }}>
      {/* Raw-audio fallback (hidden): the remote stream is attached
          here, so the call still carries voice when translation is
          down. Muted while translation is live; unmuted whenever
          translation has failed or never started. */}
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

      {screen === "home" && (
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
                  <h2 className="h5 mb-0 mt-2 fw-bold">Pick your language</h2>
                  <div className="small step-sub">Hindi, Telugu or English — then create the call.</div>
                </div>
                <span className={`step-chevron ${openStep === 1 ? "rot" : ""}`} aria-hidden="true">
                  ▾
                </span>
              </div>
              {openStep === 1 && (
                <div data-testid="step-1-detail" className="mt-3" onClick={(e) => e.stopPropagation()}>
                  <div className="d-flex gap-2" role="group" aria-label="My language">
                    {LANGS.map((l) => (
                      <button
                        key={l.code}
                        type="button"
                        data-testid={`lang-${l.code}`}
                        className={`btn flex-fill py-2 ${myLang === l.code ? "btn-success" : "btn-light"}`}
                        onClick={() => {
                          // Set the ref directly as well as the state: a
                          // tap on Join can follow within milliseconds,
                          // before React has re-rendered and synced the ref.
                          setMyLang(l.code);
                          myLangRef.current = l.code;
                        }}
                      >
                        <span className="d-block fs-5">{l.native}</span>
                        <span className="d-block small">{l.label}</span>
                      </button>
                    ))}
                  </div>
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
                {typeof window !== "undefined" ? `${window.location.origin}/?room=${roomCode}` : ""}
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
            They open the link, pick their language, and join. Your language:{" "}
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
        <div>
          <div className="d-flex align-items-center justify-content-between mb-2">
            <span className={`badge fs-6 ${livePill.cls}`} data-testid="live-pill">
              {livePill.label}
            </span>
            <span className="fw-bold fs-5" data-testid="timer">
              {formatElapsed(elapsed)}
            </span>
          </div>

          <div className="card mb-3">
            <div className="card-body text-center">
              {callState === "connected" ? (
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
                  <div className="fw-semibold">Connecting…</div>
                  <div className="text-muted small">Room {roomCode.toUpperCase()}</div>
                </>
              )}
            </div>
          </div>

          <div className="card mb-3" style={{ minHeight: 180 }}>
            <div className="card-body">
              <div className="text-muted small mb-1">Translation — in {LANG_NAME[myLang]}</div>
              <p className="fs-4 mb-2" data-testid="translated-caption" style={{ minHeight: 60 }}>
                {translatedCaption || (callState === "connected" ? "Listening…" : "—")}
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
