"use client";
/**
 * Simple 4-language call — English / Hindi / Gujarati / Telugu, any
 * pair (Jan 1, 2027, marker simple-4lang-r3; r2 was EN<->Telugu
 * only, share panel + held boxes unchanged). Stateless clause
 * pipeline (AUDIT-R17.md), one engine, speaker-owned:
 * own mic -> worklet 16k PCM ring -> VAD clause (350ms cut, 4s cap)
 * -> /api/groq-transcribe (language hint = speaker) ->
 * /api/groq-translate (any pair) -> data channel -> peer renders in
 * the speaker's big fixed box + TTS (en: groq-tts; hi/gu/te:
 * speechSynthesis hi-IN/gu-IN/te-IN primed on tap). Original voice
 * audible at full volume until TTS actually starts, then ducked to
 * 0.15; TTS failure falls back to device voice, never mute.
 * No persistent AI session: nothing expires at 10 minutes.
 * Leg failure: 429 queue+backoff, other failure retry once then the
 * clause drops visibly; the call itself never tears down for quota.
 * No live provisional text (speaking indicator only, as r1/r2).
 * Architecture slices (Jan 1): model-independent runtime providers
 * (lib/jtce-runtime), memory notebook (local only), utterance
 * states + correction + interruption pause. See BUILD-ARCHITECTURE.md.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { renderSVG } from "uqr";
import type { DataConnection, MediaConnection, Peer } from "peerjs";
import { createPeer, getPeerConfig } from "@/lib/peer";
import {
  MIC_CONSTRAINT_LADDER,
  captureWorkletSource,
  encodeWav16kMono,
} from "@/lib/stt-capture";
import { VadSegmenter, speakerFrameFeatures } from "@/lib/jtce-vnext/speaker";
import { primeSpeechSynthesis } from "@/lib/call-webspeech";
import {
  ProviderRegistry, providerStatus, runWithFallback,
  addNotebookEntry, notebookContextHint, parseNotebook, removeNotebookEntry,
  serializeNotebook, NOTEBOOK_STORAGE_KEY, makeUtteranceId,
  type AsrProvider, type NotebookEntry, type NotebookKind,
  type TranslateProvider, type TtsProvider,
} from "@/lib/jtce-runtime";
import {
  browserTtsProvider, groqAsrProvider, groqEnglishTtsProvider, groqTranslateProvider,
} from "@/lib/jtce-runtime/providers";
import { warmUpVoices } from "@/lib/voice-warmup";
import {
  SIMPLE_LANGS,
  SIMPLE_MARKER,
  SerialQueue,
  PcmRing,
  applyClause,
  backoffMs,
  buildGuestLink,
  guestPeerId,
  heartbeatStale,
  hostPeerId,
  isQuotaStatus,
  isSimpleLang,
  isValidPair,
  langLabel,
  makeCode,
  otherLang,
  parseSimpleParams,
  redialDelayMs,
  MAX_LEG_RETRIES,
  MAX_QUOTA_RETRIES,
  type SimpleLang,
  type SimpleRow,
} from "@/lib/simple-ente";

type Status = "idle" | "starting" | "waiting" | "connecting" | "connected"
  | "reconnecting" | "ended" | "peer-ended" | "error";
type Msg =
  | { type: "hello"; lang: SimpleLang }
  | { type: "speaking"; on: boolean }
  | { type: "clause"; seq: number; id?: string; heard: string; translated: string;
      from?: SimpleLang; to?: SimpleLang; replacesId?: string }
  | { type: "ping"; t: number }
  | { type: "pong"; t: number }
  | { type: "bye" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* Model-independent runtime: legs are provider chains (fallback +
 * serving-engine diag), not hard-coded fetches. Free providers only. */
const asrProviders = new ProviderRegistry<AsrProvider>().register(groqAsrProvider).list();
const translateProviders = new ProviderRegistry<TranslateProvider>().register(groqTranslateProvider).list();
const ttsProviders = new ProviderRegistry<TtsProvider>()
  .register(groqEnglishTtsProvider).register(browserTtsProvider).list();

export default function SimplePage() {
  const [status, setStatus] = useState<Status>("idle");
  const [myLang, setMyLang] = useState<SimpleLang>("en");
  const [theirLang, setTheirLang] = useState<SimpleLang>("te");
  const [code, setCode] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [role, setRole] = useState<"host" | "guest">("host");
  const [hearOn, setHearOn] = useState(true);
  const [myRows, setMyRows] = useState<SimpleRow[]>([]);
  const [theirRows, setTheirRows] = useState<SimpleRow[]>([]);
  const [meSpeaking, setMeSpeaking] = useState(false);
  const [themSpeaking, setThemSpeaking] = useState(false);
  const [diag, setDiag] = useState("ready");
  const [shareLink, setShareLink] = useState("");
  const [shareOpen, setShareOpen] = useState(true);
  const [copied, setCopied] = useState(false);
  const [played, setPlayed] = useState(0);
  const [notebook, setNotebook] = useState<NotebookEntry[]>([]);
  const [notebookText, setNotebookText] = useState("");
  const [notebookKind, setNotebookKind] = useState<NotebookKind>("name");
  const [correctionArmed, setCorrectionArmed] = useState(false);
  const [lastEngine, setLastEngine] = useState("none yet");
  const [ttsPaused, setTtsPaused] = useState(false);
  const [rejoin, setRejoin] = useState<{code:string;role:"host"|"guest";lang:SimpleLang;peer:SimpleLang}|null>(null);

  const statusRef = useRef<Status>("idle");
  const myLangRef = useRef<SimpleLang>("en");
  const theirLangRef = useRef<SimpleLang>("te");
  const hearRef = useRef(true);
  const roleRef = useRef<"host" | "guest">("host");
  const codeRef = useRef("");
  const peerRef = useRef<Peer | null>(null);
  const dataRef = useRef<DataConnection | null>(null);
  const mediaRef = useRef<MediaConnection | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const seqRef = useRef(0);
  const receivedSeqRef = useRef(new Set<number>());
  const receivedIdRef = useRef(new Set<string>());
  const notebookRef = useRef<NotebookEntry[]>([]);
  const correctionArmedRef = useRef(false);
  const myRowsRef = useRef<SimpleRow[]>([]);
  const ttsPlayingRef = useRef(false);
  const ttsPausedRef = useRef(false);
  const userSpeakingRef = useRef(false);
  const lastContextRef = useRef<string[]>([]);
  const lastSeenRef = useRef(0);
  const endedRef = useRef(false);
  const redialAttemptRef = useRef(0);
  const redialTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hbMsRef = useRef(5_000);
  const countersRef = useRef({ sent: 0, rendered: 0, ttsStarted: 0, dropped: 0, quotaWaits: 0, reconnects: 0, pings: 0 });
  const pipelineQueueRef = useRef(new SerialQueue());
  const ttsQueueRef = useRef(new SerialQueue());
  const captureCleanupRef = useRef<(() => void) | null>(null);
  const themBoxRef = useRef<HTMLDivElement | null>(null);
  const youBoxRef = useRef<HTMLDivElement | null>(null);

  const setStatusBoth = (s: Status) => { statusRef.current = s; setStatus(s); };
  const lastNoteRef = useRef("");
  const note = useCallback((m: string) => { if (m === lastNoteRef.current) return; lastNoteRef.current = m; setDiag(m); }, []);
  const markPlayed = useCallback(() => { countersRef.current.ttsStarted++; setPlayed(countersRef.current.ttsStarted); }, []);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    // r3 link encodes the pair: lang = this phone, peer = other
    // phone. r2 links (lang only) still parse via otherLang default.
    const { code: c, role: r, lang, peer } = parseSimpleParams(window.location.search);
    const hb = Number(q.get("hb"));
    if (hb >= 200 && hb <= 10_000) hbMsRef.current = hb;
    setRole(r); roleRef.current = r;
    setMyLang(lang); myLangRef.current = lang;
    setTheirLang(peer); theirLangRef.current = peer;
    if (c) { setCode(c); setJoinCode(c); codeRef.current = c; }
    try {
      const saved = JSON.parse(sessionStorage.getItem("simple-ente-session") || "null") as
        { code?: string; role?: "host" | "guest"; lang?: SimpleLang; peer?: SimpleLang; seq?: number; myRows?: SimpleRow[]; theirRows?: SimpleRow[] } | null;
      if (saved?.code && isSimpleLang(saved.lang)) {
        setRejoin({ code: saved.code, role: saved.role === "guest" ? "guest" : "host", lang: saved.lang,
          peer: isSimpleLang(saved.peer) ? saved.peer : otherLang(saved.lang) });
        if (saved.myRows) setMyRows(saved.myRows);
        if (saved.theirRows) setTheirRows(saved.theirRows);
        if (saved.seq) seqRef.current = saved.seq;
      }
    } catch { /* nothing saved */ }
    try {
      const entries = parseNotebook(localStorage.getItem(NOTEBOOK_STORAGE_KEY));
      notebookRef.current = entries; setNotebook(entries);
    } catch { /* private mode: notebook is session-only */ }
    warmUpVoices();
  }, []);

  const send = useCallback((msg: Msg) => {
    try { if (dataRef.current?.open) dataRef.current.send(msg); } catch { /* reconnect handles */ }
  }, []);

  /* ---------- TTS (receiver side), original ducked only while speaking ---------- */
  const duck = (on: boolean) => {
    if (remoteAudioRef.current) remoteAudioRef.current.volume = on ? 0.15 : 1;
  };
  const speakTranslation = useCallback((text: string, rowId?: string) => {
    if (!hearRef.current || !text.trim()) return;
    void ttsQueueRef.current.run(async () => {
      if (!hearRef.current) return;
      const lang = myLangRef.current;
      try {
        // Provider chain: groq-tts-en first for English, browser
        // device voice (hi-IN/gu-IN/te-IN, primed on tap) otherwise
        // and as English fallback. Original audible until onStart.
        const { providerId } = await runWithFallback(
          ttsProviders.filter((p) => p.canSpeak(lang)),
          (provider) => provider.speak({
            text, lang,
            onStart: () => {
              markPlayed(); duck(true); ttsPlayingRef.current = true;
              // User already speaking: pause at once, resume on stop.
              if (userSpeakingRef.current && !ttsPausedRef.current) {
                ttsProviders.forEach((p) => p.pause?.());
                ttsPausedRef.current = true; setTtsPaused(true);
              }
              if (rowId) setTheirRows((rows) => rows.map((r) =>
                r.id === rowId ? { ...r, state: "played" as const } : r));
            },
          }),
        );
        setLastEngine((prev) => `tts=${providerId} · ${prev.replace(/^tts=[^·]+· /, "")}`);
      } catch (err) {
        note(`voice failed (${err instanceof Error ? err.message : "tts"}) — text on screen, original audible`);
      } finally {
        ttsPlayingRef.current = false;
        duck(false);
      }
    });
  }, [markPlayed, note]);

  /* Interruption: I start speaking while translation voice plays ->
   * pause it (never talk over the user), resume when I stop. New
   * incoming clauses queue behind it in the serial TTS queue. */
  const handleInterruption = useCallback((speaking: boolean) => {
    userSpeakingRef.current = speaking;
    if (speaking && ttsPlayingRef.current && !ttsPausedRef.current) {
      ttsProviders.forEach((p) => p.pause?.());
      ttsPausedRef.current = true; setTtsPaused(true);
      note("interrupted — translation voice paused while you speak");
    } else if (!speaking && ttsPausedRef.current) {
      ttsProviders.forEach((p) => p.resume?.());
      ttsPausedRef.current = false; setTtsPaused(false);
      note("translation voice resumed");
    }
  }, [note]);

  /* ---------- clause pipeline (speaker side, stateless) ---------- */
  const runLeg = useCallback(async <T,>(fn: () => Promise<T>, leg: string): Promise<T> => {
    let quotaRetries = 0;
    let legRetries = 0;
    for (;;) {
      try { return await fn(); } catch (err) {
      const status = providerStatus(err);
      if (isQuotaStatus(status) && quotaRetries < MAX_QUOTA_RETRIES) {
        countersRef.current.quotaWaits++;
        note(`${leg} quota — queued, retrying (call stays up)`);
        await sleep(backoffMs(quotaRetries++));
        continue;
      }
      if (!isQuotaStatus(status) && legRetries < MAX_LEG_RETRIES) {
        legRetries++;
        await sleep(600);
        continue;
      }
      throw new Error(`${leg} failed (${status || "network"})`);
      }
    }
  }, [note]);

  const publishClause = useCallback(async (heard: string) => {
    const from = myLangRef.current;
    const to = theirLangRef.current;
    if (from === to) { note("same language — plain voice call, no translation"); return; }
    const context = notebookContextHint(notebookRef.current);
    lastContextRef.current = context;
    const { value, providerId } = await runLeg(
      () => runWithFallback(translateProviders,
        (p) => p.translate({ text: heard, from, to, context })), "translate");
    const translated = value.translated;
    setLastEngine((prev) => prev.startsWith("tts=")
      ? `${prev.split(" · ")[0]} · translate=${providerId}`
      : `translate=${providerId}`);
    const seq = ++seqRef.current;
    const id = makeUtteranceId(roleRef.current, seq);
    // Correction: next clause replaces my last utterance by id.
    const replacesId = correctionArmedRef.current
      ? myRowsRef.current[myRowsRef.current.length - 1]?.id : undefined;
    if (correctionArmedRef.current) {
      correctionArmedRef.current = false; setCorrectionArmed(false);
    }
    setMyRows((rows) => applyClause(rows,
      { seq, id, state: "delivered", heard, translated, at: Date.now(), replacesId }));
    send({ type: "clause", seq, id, heard, translated, from, to, replacesId });
    countersRef.current.sent++;
    note(replacesId ? `correction sent ${from}→${to}` : `clause ${seq} sent ${from}→${to}`);
  }, [runLeg, note, send]);

  const processClauseAudio = useCallback((pcm: Float32Array) => {
    void pipelineQueueRef.current.run(async () => {
      try {
        const wav = encodeWav16kMono(pcm);
        const { value, providerId } = await runLeg(
          () => runWithFallback(asrProviders,
            (p) => p.transcribe({ wav, language: myLangRef.current })), "transcribe");
        setLastEngine((prev) => `${prev} · asr=${providerId}`.replace("none yet · ", ""));
        const heard = (value.text || "").trim();
        if (!heard || value.noSpeech) { note("no speech in clause — nothing sent"); return; }
        await publishClause(heard);
      } catch (err) {
        countersRef.current.dropped++;
        note(`clause dropped: ${err instanceof Error ? err.message : "leg failed"} — voice continues`);
      }
    });
  }, [runLeg, note, publishClause]);

  /* ---------- capture: worklet 16k frames -> ring + VAD ---------- */
  const startCapture = useCallback(async (stream: MediaStream) => {
    const ctx = new AudioContext();
    await ctx.resume().catch(() => undefined);
    const source = ctx.createMediaStreamSource(stream);
    const ring = new PcmRing();
    const vad = new VadSegmenter({ generation: "simple", participantId: roleRef.current });
    const onFrame = (pcm16: Int16Array) => {
      const pcm = new Float32Array(pcm16.length);
      for (let i = 0; i < pcm16.length; i++) pcm[i] = pcm16[i] / 32768;
      const tMs = performance.now();
      ring.push(tMs, pcm);
      const events = vad.pushFrame({ ...speakerFrameFeatures(pcm), tMs });
      for (const ev of events) {
        if (ev.type === "onset") { setMeSpeaking(true); handleInterruption(true); send({ type: "speaking", on: true }); }
        if (ev.type === "clause") {
          const audio = ring.slice(ev.clauseStartMs - 300, ev.clauseEndMs + 100);
          if (audio.length >= 1600) processClauseAudio(audio);
        }
        if (ev.type === "utterance-final") { setMeSpeaking(false); handleInterruption(false); send({ type: "speaking", on: false }); }
      }
    };
    let node: AudioNode | null = null;
    try {
      const blob = new Blob([captureWorkletSource("simple-capture")], { type: "application/javascript" });
      const url = URL.createObjectURL(blob);
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      const worklet = new AudioWorkletNode(ctx, "simple-capture");
      worklet.port.onmessage = (e: MessageEvent<ArrayBuffer>) => onFrame(new Int16Array(e.data));
      source.connect(worklet);
      node = worklet;
    } catch {
      // Fallback: ScriptProcessor + naive decimation to 16k frames.
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      const ratio = ctx.sampleRate / 16_000;
      proc.onaudioprocess = (e) => {
        const input = e.inputBuffer.getChannelData(0);
        const out = new Int16Array(Math.floor(input.length / ratio));
        for (let i = 0; i < out.length; i++) {
          const v = Math.max(-1, Math.min(1, input[Math.floor(i * ratio)]));
          out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
        }
        onFrame(out);
      };
      source.connect(proc);
      proc.connect(ctx.destination);
      node = proc;
    }
    captureCleanupRef.current = () => {
      try { node?.disconnect(); source.disconnect(); void ctx.close(); } catch { /* done */ }
      ring.clear();
    };
  }, [handleInterruption, processClauseAudio, send]);

  /* ---------- peer wiring + reconnect state machine ---------- */
  const teardown = useCallback((final: Status) => {
    endedRef.current = true;
    try { sessionStorage.removeItem("simple-ente-session"); } catch { /* done */ }
    if (redialTimerRef.current) clearTimeout(redialTimerRef.current);
    captureCleanupRef.current?.();
    try { dataRef.current?.close(); } catch { /* done */ }
    try { mediaRef.current?.close(); } catch { /* done */ }
    try { peerRef.current?.destroy(); } catch { /* done */ }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    duck(false);
    setMeSpeaking(false); setThemSpeaking(false);
    setStatusBoth(final);
  }, []);

  const handleData = useCallback((msg: Msg) => {
    lastSeenRef.current = Date.now();
    if (msg.type === "ping") { send({ type: "pong", t: msg.t }); return; }
    if (msg.type === "pong") return;
    if (msg.type === "hello") {
      if (!isSimpleLang(msg.lang)) { note("refused: unknown language"); return; }
      theirLangRef.current = msg.lang; setTheirLang(msg.lang);
      note(msg.lang === myLangRef.current
        ? "same language — plain voice call, no translation"
        : `connected ${myLangRef.current}↔${msg.lang}`);
      return;
    }
    if (msg.type === "speaking") { setThemSpeaking(msg.on); return; }
    if (msg.type === "bye") { note("peer ended the call"); teardown("peer-ended"); return; }
    if (msg.type === "clause") {
      setThemSpeaking(false);
      // Dedupe by utterance id (seq fallback), never by text.
      if (msg.id ? receivedIdRef.current.has(msg.id)
                 : receivedSeqRef.current.has(msg.seq)) return;
      if (msg.id) receivedIdRef.current.add(msg.id);
      receivedSeqRef.current.add(msg.seq);
      setTheirRows((rows) => applyClause(rows,
        { seq: msg.seq, id: msg.id, state: "delivered", heard: msg.heard,
          translated: msg.translated, at: Date.now(), replacesId: msg.replacesId }));
      countersRef.current.rendered++;
      speakTranslation(msg.translated, msg.id);
    }
  }, [note, send, speakTranslation, teardown]);

  const wireData = useCallback((conn: DataConnection) => {
    dataRef.current = conn;
    conn.on("open", () => {
      lastSeenRef.current = Date.now();
      redialAttemptRef.current = 0;
      setStatusBoth("connected");
      send({ type: "hello", lang: myLangRef.current });
      note("data connected");
    });
    conn.on("data", (d) => handleData(d as Msg));
    conn.on("close", () => { if (!endedRef.current) scheduleReconnect("data closed"); });
    conn.on("error", () => { if (!endedRef.current) scheduleReconnect("data error"); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleData, note, send]);

  const wireMedia = useCallback((call: MediaConnection) => {
    mediaRef.current = call;
    call.on("stream", (remote) => {
      const audio = remoteAudioRef.current;
      if (audio) {
        audio.srcObject = remote;
        audio.volume = 1; // original audible first, always
        void audio.play().catch(() => note("tap Hear to enable sound"));
      }
      note("voice connected (original audible)");
    });
    call.on("close", () => { if (!endedRef.current) scheduleReconnect("media closed"); });
    call.on("error", () => { if (!endedRef.current) scheduleReconnect("media error"); });
    const pc = (call as unknown as { peerConnection?: RTCPeerConnection }).peerConnection;
    pc?.addEventListener("iceconnectionstatechange", () => {
      if (pc.iceConnectionState === "failed" && !endedRef.current) {
        try { pc.restartIce(); } catch { /* redial below */ }
        scheduleReconnect("ICE failed");
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note]);

  const dialGuest = useCallback(() => {
    const peer = peerRef.current;
    const stream = streamRef.current;
    if (!peer || peer.destroyed || !stream || endedRef.current) return;
    const hostId = hostPeerId(codeRef.current);
    note(`dialing ${hostId}…`);
    const conn = peer.connect(hostId, { reliable: true });
    wireData(conn);
    // Media after data opens (or 3s fallback): simultaneous
    // connect+call candidate trickle proved unreliable in the
    // local PeerServer VM harness; sequential is deterministic.
    let mediaDialed = false;
    const dialMedia = () => {
      if (mediaDialed || endedRef.current) return;
      mediaDialed = true;
      if (peerRef.current && streamRef.current) wireMedia(peerRef.current.call(hostId, streamRef.current));
    };
    conn.on("open", dialMedia);
    setTimeout(dialMedia, 3_000);
  }, [note, wireData, wireMedia]);

  const scheduleReconnect = useCallback((why: string) => {
    if (endedRef.current || statusRef.current === "idle") return;
    if (redialTimerRef.current) return;
    countersRef.current.reconnects++;
    setStatusBoth("reconnecting");
    note(`dropped (${why}) — reconnecting, boxes kept`);
    const delay = redialDelayMs(redialAttemptRef.current++);
    redialTimerRef.current = setTimeout(() => {
      redialTimerRef.current = null;
      if (endedRef.current) return;
      const peer = peerRef.current;
      if (peer && peer.disconnected && !peer.destroyed) {
        try { peer.reconnect(); } catch { /* next round */ }
      }
      if (roleRef.current === "guest") dialGuest();
      else setStatusBoth("waiting"); // host re-accepts on same id
      // Keep trying until data opens again.
      setTimeout(() => {
        if (!endedRef.current && !dataRef.current?.open) scheduleReconnect("still down");
      }, Math.max(3_000, hbMsRef.current));
    }, delay);
  }, [dialGuest, note]);

  /* Heartbeat: 5s ping, 15s silence = re-dial (accelerated in tests via ?hb=). */
  useEffect(() => {
    const timer = setInterval(() => {
      if (!dataRef.current?.open || endedRef.current) return;
      countersRef.current.pings++;
      send({ type: "ping", t: Date.now() });
      if (heartbeatStale(lastSeenRef.current, Date.now(), Math.max(15_000, hbMsRef.current * 3))
        && lastSeenRef.current > 0 && Date.now() - lastSeenRef.current > hbMsRef.current * 3) {
        scheduleReconnect("heartbeat stale");
      }
    }, hbMsRef.current);
    return () => clearInterval(timer);
  }, [scheduleReconnect, send]);

  const start = useCallback(async (startRole: "host" | "guest", startCode: string) => {
    primeSpeechSynthesis(); // iOS gesture rule, on the tap
    warmUpVoices();
    endedRef.current = false;
    roleRef.current = startRole; setRole(startRole);
    codeRef.current = startCode.toUpperCase(); setCode(startCode.toUpperCase());
    // r2: share panel IMMEDIATELY on Create tap, before mic/peer —
    // r1 only set the link after peer creation, as tiny plain text.
    if (startRole === "host") {
      setShareOpen(true); setCopied(false);
      setShareLink(buildGuestLink(window.location.origin, startCode, theirLangRef.current, myLangRef.current));
    }
    setStatusBoth("starting");
    note("asking for microphone…");
    let stream: MediaStream | null = null;
    for (const constraints of MIC_CONSTRAINT_LADDER) {
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: constraints }); break; }
      catch { /* next rung */ }
    }
    if (!stream) { setStatusBoth("error"); note("microphone blocked — allow mic in browser settings"); return; }
    streamRef.current = stream;
    void startCapture(stream);
    const cfg = await getPeerConfig();
    const myId = startRole === "host" ? hostPeerId(startCode) : guestPeerId(startCode);
    const peer = await createPeer(myId, cfg);
    peerRef.current = peer;
    peer.on("open", () => {
      note(startRole === "host" ? `waiting for guest — code ${startCode.toUpperCase()}` : "joining…");
      setStatusBoth(startRole === "host" ? "waiting" : "connecting");
      if (startRole === "guest") dialGuest();
    });
    peer.on("connection", (conn) => {
      if (dataRef.current?.open && conn.peer !== dataRef.current.peer) {
        note("third phone refused — pair only"); conn.close(); return;
      }
      wireData(conn);
    });
    peer.on("call", (call) => {
      if (mediaRef.current?.open && call.peer !== mediaRef.current.peer) {
        note("third phone refused — pair only"); call.close(); return;
      }
      call.answer(streamRef.current ?? undefined); wireMedia(call);
    });
    peer.on("disconnected", () => {
      if (endedRef.current) return;
      note("signaling dropped — reconnecting");
      try { peer.reconnect(); } catch { scheduleReconnect("signaling"); }
    });
    peer.on("error", (err) => {
      const type = (err as { type?: string }).type || "";
      note(`peer error: ${type || "unknown"}`);
      if (endedRef.current) return;
      if (type === "peer-unavailable" && roleRef.current === "guest") scheduleReconnect("host not there yet");
      else if (type === "network" || type === "server-error" || type === "socket-error" || type === "socket-closed") {
        try { peer.reconnect(); } catch { scheduleReconnect(type); }
      }
    });
  }, [dialGuest, note, scheduleReconnect, startCapture, wireData, wireMedia]);

  const endCall = useCallback(() => {
    send({ type: "bye" });
    note("you ended the call");
    teardown("ended");
  }, [note, send, teardown]);

  /* Test hook (synthetic E2E): injectSpoken bypasses ASR only —
   * translate, data channel, render and TTS all run for real. */
  useEffect(() => {
    (window as unknown as { __simple: unknown }).__simple = {
      marker: SIMPLE_MARKER,
      getState: () => ({
        status: statusRef.current, code: codeRef.current, role: roleRef.current,
        myLang: myLangRef.current, theirLang: theirLangRef.current, hearOn: hearRef.current,
        counters: { ...countersRef.current }, diag,
        lastEngine, notebook: notebookRef.current.map((e) => e.text),
        lastContext: lastContextRef.current, correctionArmed: correctionArmedRef.current,
        ttsPaused: ttsPausedRef.current,
        peerOpen: !!peerRef.current && !peerRef.current.disconnected && !peerRef.current.destroyed,
        dataOpen: !!dataRef.current?.open, mediaOpen: !!mediaRef.current?.open,
        dataPeer: dataRef.current?.peer ?? null,
        dataIce: (dataRef.current as unknown as { peerConnection?: RTCPeerConnection } | null)?.peerConnection?.iceConnectionState ?? null,
        mediaIce: (mediaRef.current as unknown as { peerConnection?: RTCPeerConnection } | null)?.peerConnection?.iceConnectionState ?? null,
      }),
      injectSpoken: (text: string) => pipelineQueueRef.current.run(async () => {
        try { await publishClause(text); }
        catch (err) {
          countersRef.current.dropped++;
          note(`clause dropped: ${err instanceof Error ? err.message : "leg failed"} — voice continues`);
        }
      }),
      iceStats: async () => {
        const pc = (dataRef.current as unknown as { peerConnection?: RTCPeerConnection } | null)?.peerConnection;
        if (!pc) return null;
        const out: string[] = [];
        (await pc.getStats()).forEach((r) => {
          const x = r as unknown as Record<string, unknown>;
          if (r.type === "local-candidate" || r.type === "remote-candidate")
            out.push(`${r.type} ${x.candidateType} ${x.protocol} ${x.address}:${x.port}`);
          if (r.type === "candidate-pair") out.push(`pair ${x.state} nominated=${x.nominated}`);
        });
        return { ice: pc.iceConnectionState, gathering: pc.iceGatheringState, out };
      },
      simulateDrop: () => { try { dataRef.current?.close(); } catch { /* drop */ } },
      simulateInterruption: (on: boolean) => handleInterruption(on),
      endCall,
    };
  }, [diag, endCall, handleInterruption, lastEngine, note, publishClause]);

  useEffect(() => {
    if (!code || endedRef.current) return;
    try {
      sessionStorage.setItem("simple-ente-session", JSON.stringify({
        code, role: roleRef.current, lang: myLangRef.current, peer: theirLangRef.current,
        seq: seqRef.current, myRows, theirRows,
      }));
    } catch { /* private mode */ }
  }, [code, myRows, theirRows, myLang, theirLang]);

  useEffect(() => { myRowsRef.current = myRows; }, [myRows]);
  const saveNotebook = (entries: NotebookEntry[]) => {
    notebookRef.current = entries; setNotebook(entries);
    try { localStorage.setItem(NOTEBOOK_STORAGE_KEY, serializeNotebook(entries)); }
    catch { /* private mode */ }
  };

  /* Background/drop is first-class (r16: tab hidden, data dead,
   * reconnects 0). On return to foreground / back online: resume
   * audio + synth, and re-dial immediately if the channel is stale. */
  useEffect(() => {
    const wake = () => {
      if (document.visibilityState !== "visible" || endedRef.current) return;
      if (!["connected", "reconnecting", "waiting", "connecting"].includes(statusRef.current)) return;
      try { window.speechSynthesis?.resume(); } catch { /* no synth */ }
      if (remoteAudioRef.current?.srcObject) void remoteAudioRef.current.play().catch(() => undefined);
      const stale = !dataRef.current?.open
        || (lastSeenRef.current > 0 && Date.now() - lastSeenRef.current > hbMsRef.current * 3);
      if (stale) scheduleReconnect("back from background");
      else note("back — call still connected");
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => { document.removeEventListener("visibilitychange", wake); window.removeEventListener("online", wake); };
  }, [note, scheduleReconnect]);

  /* r2 share panel: QR from existing uqr dep (free, no service). */
  const qrSvg = useMemo(() => {
    if (!shareLink) return "";
    try { return renderSVG(shareLink, { border: 2 }); } catch { return ""; }
  }, [shareLink]);
  const copyLink = useCallback(async () => {
    if (!shareLink) return;
    let ok = false;
    try { await navigator.clipboard.writeText(shareLink); ok = true; } catch { /* fallback below */ }
    if (!ok) {
      try {
        const ta = document.createElement("textarea");
        ta.value = shareLink; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        ok = document.execCommand("copy"); ta.remove();
      } catch { ok = false; }
    }
    if (ok) { setCopied(true); setTimeout(() => setCopied(false), 3_000); }
    else note("copy failed — long-press the link box to copy");
  }, [note, shareLink]);
  const shareViaSheet = useCallback(async () => {
    if (!shareLink) return;
    if (navigator.share) {
      try {
        await navigator.share({ title: "JusTalk Simple call", text: `Join my call — you speak ${langLabel(theirLangRef.current)}, I speak ${langLabel(myLangRef.current)} (code ${codeRef.current})`, url: shareLink });
        return;
      } catch (err) {
        if ((err as { name?: string })?.name === "AbortError") return; // user cancelled sheet
      }
    }
    await copyLink(); // fallback: copy + Copied feedback
  }, [copyLink, shareLink]);
  /* Once connected, collapse the big panel (Share button stays). */
  useEffect(() => { if (status === "connected") setShareOpen(false); }, [status]);
  /* Held boxes: internal scroll pinned to latest, box size never moves. */
  useEffect(() => { const el = themBoxRef.current; if (el) el.scrollTop = el.scrollHeight; }, [theirRows]);
  useEffect(() => { const el = youBoxRef.current; if (el) el.scrollTop = el.scrollHeight; }, [myRows]);

  const inCall = ["starting", "waiting", "connecting", "connected", "reconnecting"].includes(status);
  const sameLang = inCall && theirLang === myLang && status === "connected";
  const pairOk = isValidPair(myLang, theirLang);

  /* Change MY language (before join or in-call): propagate to the
   * peer over the data channel (hello), update labels/boxes/TTS,
   * and keep the host share link encoding the current pair. Same
   * language as peer in-call is allowed with a plain warning +
   * voice only (publishClause refuses) so a pair can swap sides;
   * Create/Join are blocked on a same-language pair (home guard). */
  const changeMyLang = (l: SimpleLang) => {
    primeSpeechSynthesis(); // gesture: prime hi/gu/te device voice
    setMyLang(l); myLangRef.current = l;
    if (dataRef.current?.open) send({ type: "hello", lang: l });
    if (roleRef.current === "host" && codeRef.current)
      setShareLink(buildGuestLink(window.location.origin, codeRef.current, theirLangRef.current, l));
    note(l === theirLangRef.current
      ? "same language — plain voice call, no translation"
      : `I speak ${langLabel(l)} · other phone ${langLabel(theirLangRef.current)}`);
  };
  const changeTheirLang = (l: SimpleLang) => {
    setTheirLang(l); theirLangRef.current = l;
    if (roleRef.current === "host" && codeRef.current && shareLink)
      setShareLink(buildGuestLink(window.location.origin, codeRef.current, l, myLangRef.current));
  };

  const langPicker = (
    label: string, value: SimpleLang, onPick: (l: SimpleLang) => void, testPrefix: string,
    compact = false,
  ) => (
    <div>
      <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 6 }}>{label}</div>
      <div style={{ display: "grid", gridTemplateColumns: compact ? "repeat(4, 1fr)" : "1fr 1fr", gap: 8 }}>
        {SIMPLE_LANGS.map((m) => (
          <button key={m.code} onClick={() => onPick(m.code)}
            aria-pressed={value === m.code} data-testid={`${testPrefix}-${m.code}`}
            aria-label={`${label}: ${m.label}`}
            style={{
              padding: compact ? "10px 2px" : 14, fontSize: compact ? 14 : 18,
              borderRadius: 12, cursor: "pointer",
              border: value === m.code ? "3px solid #14532d" : "1px solid #d1d5db",
              background: value === m.code ? "#dcfce7" : "#fff", fontWeight: 700,
            }}>
            {compact ? m.native : m.native === m.label ? m.label : `${m.native} ${m.label}`}
          </button>
        ))}
      </div>
    </div>
  );

  const box = (title: string, lang: SimpleLang, rows: SimpleRow[], speaking: boolean, mine: boolean) => (
    <section aria-label={title} data-testid={mine ? "you-box" : "them-box"} style={{
      flex: "none", height: 248, border: "2px solid #14532d", borderRadius: 16,
      padding: 12, background: mine ? "#f0fdf4" : "#eff6ff", display: "flex",
      flexDirection: "column", overflow: "hidden", boxSizing: "border-box",
    }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}>
        <span>{title} · {langLabel(lang)}</span>
        <span aria-live="polite" style={{ color: speaking ? "#b45309" : "#9ca3af" }}>
          {speaking ? "● speaking…" : "○"}
        </span>
      </div>
      <div ref={mine ? youBoxRef : themBoxRef} style={{ flex: 1, overflowY: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ marginTop: "auto" }} />
        {rows.slice(-6).map((r, i, arr) => {
          const latest = i === arr.length - 1;
          return (
            <div key={r.seq} data-seq={r.seq}>
              <div style={{ fontSize: latest ? 30 : 16, lineHeight: 1.25, fontWeight: latest ? 700 : 400, color: latest ? "#111827" : "#6b7280" }}>
                {mine ? r.heard : r.translated}
              </div>
              <div style={{ fontSize: latest ? 16 : 13, color: "#4b5563" }}>
                {mine ? r.translated : r.heard}
                {r.state && <span style={{ fontSize: 11, color: "#9ca3af" }}> · {r.state}</span>}
              </div>
            </div>
          );
        })}
        {rows.length === 0 && <div style={{ color: "#9ca3af", fontSize: 18 }}>…</div>}
      </div>
    </section>
  );

  return (
    <main style={{
      maxWidth: 640, margin: "0 auto", padding: 12, minHeight: "100dvh",
      display: "flex", flexDirection: "column", gap: 10, boxSizing: "border-box",
      fontFamily: "system-ui, sans-serif",
    }}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <strong style={{ fontSize: 18 }}>JusTalk Simple · English · हिन्दी · ગુજરાતી · తెలుగు</strong>
        <span style={{ fontSize: 12, color: "#6b7280", whiteSpace: "nowrap" }}>{SIMPLE_MARKER}</span>
      </header>
      <div aria-live="polite" style={{ fontSize: 15 }}>
        Status: <strong data-testid="status">{status}</strong>
        {code && <> · Code <strong data-testid="code">{code}</strong></>}
        {sameLang && <span style={{ color: "#b45309", fontWeight: 700 }}> · Same language — voice only, no translation</span>}
      </div>

      {!inCall && status !== "ended" && status !== "peer-ended" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {langPicker("I speak", myLang, changeMyLang, "my-lang")}
          {langPicker("Other phone speaks", theirLang, changeTheirLang, "peer-lang")}
          {!pairOk && (
            <div data-testid="same-lang-warning" role="alert" style={{
              padding: 14, fontSize: 17, fontWeight: 700, borderRadius: 12,
              border: "3px solid #b45309", background: "#fffbeb", color: "#92400e",
            }}>
              Both phones are set to {langLabel(myLang)} — pick two different
              languages, or there is nothing to translate.
            </div>
          )}
          {rejoin && (
            <button onClick={() => { setMyLang(rejoin.lang); myLangRef.current = rejoin.lang; setTheirLang(rejoin.peer); theirLangRef.current = rejoin.peer; void start(rejoin.role, rejoin.code); }}
              data-testid="rejoin"
              style={{ padding: 16, fontSize: 19, borderRadius: 12, background: "#b45309", color: "#fff", border: 0, fontWeight: 800, cursor: "pointer" }}>
              Rejoin call {rejoin.code} ({langLabel(rejoin.lang)})
            </button>
          )}
          <button onClick={() => void start("host", makeCode())} disabled={!pairOk}
            data-testid="create-call"
            style={{ padding: 16, fontSize: 19, borderRadius: 12, background: pairOk ? "#14532d" : "#9ca3af", color: "#fff", border: 0, fontWeight: 700, cursor: pairOk ? "pointer" : "not-allowed" }}>
            Create call
          </button>
          <div style={{ display: "flex", gap: 8 }}>
            <input value={joinCode} onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
              placeholder="CODE" aria-label="Join code" maxLength={6}
              style={{ flex: 1, padding: 14, fontSize: 18, borderRadius: 12, border: "1px solid #d1d5db", textTransform: "uppercase" }} />
            <button disabled={joinCode.trim().length < 4 || !pairOk}
              onClick={() => void start("guest", joinCode.trim())} data-testid="join-call"
              style={{ padding: "14px 20px", fontSize: 18, borderRadius: 12, background: pairOk ? "#1d4ed8" : "#9ca3af", color: "#fff", border: 0, fontWeight: 700, cursor: pairOk ? "pointer" : "not-allowed" }}>
              Join call
            </button>
          </div>
        </div>
      )}

      {(status === "ended" || status === "peer-ended") && (
        <button onClick={() => { window.location.href = "/simple"; }}
          style={{ padding: 16, fontSize: 18, borderRadius: 12, background: "#14532d", color: "#fff", border: 0, fontWeight: 700, cursor: "pointer" }}>
          Start a new call
        </button>
      )}

      {shareLink && role === "host" && status !== "idle" && status !== "ended" && status !== "peer-ended" && (
        shareOpen ? (
          <section data-testid="share-panel" aria-label="Share this call" style={{
            border: "3px solid #14532d", borderRadius: 16, padding: 16,
            background: "#f0fdf4", display: "flex", flexDirection: "column", gap: 12,
          }}>
            <div style={{ fontSize: 24, fontWeight: 800, lineHeight: 1.2 }}>
              Send this link to the other phone
            </div>
            <div style={{ fontSize: 16 }}>
              {status === "connected"
                ? "Connected. You can hide this — Share stays on screen."
                : "Waiting for the other phone to join…"}
              {" "}You speak <strong>{langLabel(myLang)}</strong>, other phone
              speaks <strong>{langLabel(theirLang)}</strong>.
            </div>
            <input readOnly value={shareLink} data-testid="share-link" aria-label="Guest join link"
              onFocus={(e) => e.target.select()} onClick={(e) => (e.target as HTMLInputElement).select()}
              style={{
                width: "100%", boxSizing: "border-box", padding: 14, fontSize: 16,
                borderRadius: 12, border: "2px solid #14532d", background: "#fff",
              }} />
            <div style={{ display: "flex", gap: 10 }}>
              <button onClick={() => void copyLink()} data-testid="copy-link"
                style={{ flex: 1, padding: 18, fontSize: 20, borderRadius: 12, background: copied ? "#16a34a" : "#14532d", color: "#fff", border: 0, fontWeight: 800, cursor: "pointer" }}>
                {copied ? "Copied ✓" : "Copy link"}
              </button>
              <button onClick={() => void shareViaSheet()} data-testid="share-button"
                style={{ flex: 1, padding: 18, fontSize: 20, borderRadius: 12, background: "#1d4ed8", color: "#fff", border: 0, fontWeight: 800, cursor: "pointer" }}>
                Share
              </button>
            </div>
            <div style={{ textAlign: "center" }}>
              <div style={{ fontSize: 15, color: "#374151" }}>or the other phone enters this code</div>
              <div data-testid="share-code" style={{ fontSize: 48, fontWeight: 900, letterSpacing: 6, lineHeight: 1.1 }}>{code}</div>
            </div>
            {qrSvg && (
              <div style={{ textAlign: "center" }}>
                <div data-testid="share-qr" aria-label="QR code for guest link"
                  style={{ width: 190, height: 190, margin: "0 auto", background: "#fff", padding: 8, borderRadius: 12, boxSizing: "border-box" }}
                  dangerouslySetInnerHTML={{ __html: qrSvg.replace("<svg", '<svg width="100%" height="100%"') }} />
                <div style={{ fontSize: 15, color: "#374151", marginTop: 6 }}>or point the other phone camera at this QR</div>
              </div>
            )}
            {status === "connected" && (
              <button onClick={() => setShareOpen(false)} data-testid="share-hide"
                style={{ padding: 14, fontSize: 17, borderRadius: 12, background: "#fff", color: "#14532d", border: "2px solid #14532d", fontWeight: 800, cursor: "pointer" }}>
                Hide share panel
              </button>
            )}
          </section>
        ) : (
          <button onClick={() => setShareOpen(true)} data-testid="share-open"
            style={{ padding: 16, fontSize: 19, borderRadius: 12, background: "#1d4ed8", color: "#fff", border: 0, fontWeight: 800, cursor: "pointer" }}>
            Share link · code {code}
          </button>
        )
      )}

      {inCall && langPicker("I speak", myLang, changeMyLang, "incall-lang", true)}
      {inCall && sameLang && (
        <div data-testid="same-lang-warning" role="alert" style={{
          padding: 14, fontSize: 17, fontWeight: 700, borderRadius: 12,
          border: "3px solid #b45309", background: "#fffbeb", color: "#92400e",
        }}>
          Both phones are set to {langLabel(myLang)} — voice only, no
          translation. Pick a different language above to translate again.
        </div>
      )}
      <button onClick={() => { const v = !hearOn; setHearOn(v); hearRef.current = v; if (!v) duck(false); }}
        aria-pressed={hearOn} data-testid="hear-toggle"
        style={{
          padding: 14, fontSize: 18, borderRadius: 12, cursor: "pointer", fontWeight: 800,
          border: "3px solid #14532d", background: hearOn ? "#14532d" : "#fff",
          color: hearOn ? "#fff" : "#14532d",
        }}>
        Hear translation: {hearOn ? "ON" : "OFF"}
      </button>

      {box("Them", theirLang, theirRows, themSpeaking, false)}
      {box("You", myLang, myRows, meSpeaking, true)}

      {inCall && (
        <button disabled={myRows.length === 0}
          onClick={() => {
            const v = !correctionArmed;
            correctionArmedRef.current = v; setCorrectionArmed(v);
            note(v ? "correction armed — your next sentence replaces your last"
                   : "correction cancelled");
          }}
          aria-pressed={correctionArmed} data-testid="correct-last"
          style={{ padding: 14, fontSize: 17, borderRadius: 12, cursor: "pointer", fontWeight: 800,
            border: "3px solid #b45309", background: correctionArmed ? "#b45309" : "#fff",
            color: correctionArmed ? "#fff" : "#92400e" }}>
          {correctionArmed ? "Speak correction now — replaces your last sentence (tap to cancel)"
                           : "Correct my last sentence"}
        </button>
      )}
      <section data-testid="notebook" aria-label="Memory notebook" style={{
        border: "2px solid #d1d5db", borderRadius: 16, padding: 12,
        display: "flex", flexDirection: "column", gap: 8,
      }}>
        <strong style={{ fontSize: 17 }}>Memory notebook</strong>
        <div style={{ fontSize: 14, color: "#4b5563" }}>
          Names and terms saved on this phone only. They are sent as a
          translation hint with each sentence you speak — nothing else
          leaves this phone. Clear anytime.
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          {(["name", "term", "note"] as NotebookKind[]).map((k) => (
            <button key={k} onClick={() => setNotebookKind(k)} aria-pressed={notebookKind === k}
              data-testid={`notebook-kind-${k}`}
              style={{ flex: 1, padding: 10, fontSize: 15, borderRadius: 10, cursor: "pointer",
                fontWeight: 700, textTransform: "capitalize",
                border: notebookKind === k ? "3px solid #14532d" : "1px solid #d1d5db",
                background: notebookKind === k ? "#dcfce7" : "#fff" }}>
              {k}
            </button>
          ))}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <input value={notebookText} onChange={(e) => setNotebookText(e.target.value)}
            placeholder="e.g. Rakesh, Priya, Toronto" aria-label="Notebook entry"
            data-testid="notebook-input" maxLength={120}
            style={{ flex: 1, padding: 12, fontSize: 16, borderRadius: 10, border: "1px solid #d1d5db" }} />
          <button data-testid="notebook-add"
            onClick={() => {
              saveNotebook(addNotebookEntry(notebookRef.current, notebookKind, notebookText));
              setNotebookText("");
            }}
            style={{ padding: "12px 18px", fontSize: 16, borderRadius: 10, background: "#14532d",
              color: "#fff", border: 0, fontWeight: 800, cursor: "pointer" }}>
            Add
          </button>
        </div>
        {notebook.map((e) => (
          <div key={e.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 16 }}>
            <span><strong style={{ textTransform: "capitalize" }}>{e.kind}:</strong> {e.text}</span>
            <button aria-label={`Remove ${e.text}`} data-testid={`notebook-remove-${e.id}`}
              onClick={() => saveNotebook(removeNotebookEntry(notebookRef.current, e.id))}
              style={{ padding: "6px 12px", fontSize: 15, borderRadius: 8, cursor: "pointer",
                border: "1px solid #d1d5db", background: "#fff" }}>
              Remove
            </button>
          </div>
        ))}
        {notebook.length > 0 && (
          <button data-testid="notebook-clear" onClick={() => saveNotebook([])}
            style={{ padding: 12, fontSize: 16, borderRadius: 10, cursor: "pointer", fontWeight: 800,
              border: "2px solid #b91c1c", background: "#fff", color: "#b91c1c" }}>
            Clear notebook
          </button>
        )}
      </section>
      {inCall && (
        <button onClick={endCall} data-testid="end-call"
          style={{ padding: 16, fontSize: 19, borderRadius: 12, background: "#b91c1c", color: "#fff", border: 0, fontWeight: 800, cursor: "pointer" }}>
          End call
        </button>
      )}
      <footer style={{ fontSize: 12, color: "#6b7280" }} data-testid="diag">
        {diag} · sent {countersRef.current.sent} · rendered {countersRef.current.rendered}
        {" "}· <strong data-testid="played">voice played: {played}</strong> · dropped {countersRef.current.dropped}
        {" "}· quota-waits {countersRef.current.quotaWaits} · reconnects {countersRef.current.reconnects}
        {" "}· <span data-testid="engine">engine: {lastEngine}</span>
        {ttsPaused && <span data-testid="tts-paused"> · voice paused (you are speaking)</span>}
      </footer>
      <audio ref={remoteAudioRef} autoPlay playsInline />
    </main>
  );
}
