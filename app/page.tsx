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
  getIceServers,
  getPeerConfig,
  getResolvedIceServers,
  hostPeerId,
  isByeMessage,
  isFloorMessage,
  isHelloMessage,
  isModeMessage,
  isValidRoomCode,
  makeJoinerId,
  makeRoomCode,
  textMatchesLangScript,
  type DataConnection,
  type FloorMessage,
  type IceCandidateErrorInfo,
  type IcePairInfo,
  type Lang,
  type MediaConnection,
  type ModeMessage,
  type PeerConfig,
  type VoiceMode,
} from "@/lib/peer";
import type { Peer } from "peerjs";

type Screen = "home" | "waiting" | "calling" | "ended";
type CallState = "idle" | "connecting" | "connected";
type LiveFailureKind = "no-key" | "rate-limited" | "unavailable" | "unsupported";

const FREE_NOTE =
  "Free — calls run on Gemini's free tier. Fair use applies; if the free tier is busy, translation pauses and you can retry.";

/**
 * The network this device is on, best-effort. The Network
 * Information API (navigator.connection.type) exists on
 * Chromium/Android only — iOS Safari does not expose it, so the
 * answer there is "unknown". Test hook
 * __BHASHACALL_TEST__.networkType overrides it for the suite.
 */
function getNetworkType(): "cellular" | "wifi" | "unknown" {
  if (typeof window !== "undefined") {
    const override = (
      window as unknown as { __BHASHACALL_TEST__?: { networkType?: string } }
    ).__BHASHACALL_TEST__?.networkType;
    if (override === "cellular" || override === "wifi") return override;
    const t = (navigator as unknown as { connection?: { type?: string } })
      .connection?.type;
    if (t === "cellular") return "cellular";
    if (t === "wifi") return "wifi";
  }
  return "unknown";
}

/**
 * Plain-words advice when the audio path cannot be built (round 7,
 * fixed round 8). The old text always said "mobile data often
 * works when Wi-Fi blocks the call" whenever no relay was
 * gathered — wrong on its face for a user already on mobile data
 * (Nov 30 8:04 p.m.: both phones on 5G, still no relay, and the
 * banner told them to switch to the network they were already
 * on). The advice now names the network this device is actually
 * on when it is known, and never tells a mobile-data user to
 * switch to mobile data. When the network is unknown (iOS Safari
 * exposes no network type) the advice stays neutral and names
 * both options. A failure where a relay WAS available keeps the
 * neutral retry.
 */
function audioBlockedAdvice(noRelay: boolean): string {
  if (!noRelay)
    return "the network blocked the call. Try again, or switch networks (Wi-Fi / mobile data).";
  const net = getNetworkType();
  if (net === "cellular")
    return "the network blocked the call and no relay answered. You're on mobile data — try switching to Wi-Fi, or end the call and start a fresh one.";
  if (net === "wifi")
    return "the network blocked the call and no relay answered. You're on Wi-Fi — try switching to mobile data, or end the call and start a fresh one.";
  return "the network blocked the call and no relay answered. Try switching networks (Wi-Fi ↔ mobile data), or end the call and start a fresh one.";
}

/** ICE-flap recovery (round 5): a mobile network wobble — or the
 * tab freezing while the user shares the link — must not end a
 * call. ICE consent freshness expires after ~15 s (RFC 8445), so a
 * frozen tab surfaces as "disconnected" and then "failed" — and
 * PeerJS 1.5.5 closes the media connection itself on "failed".
 * The old code ended the call 5 s after "disconnected" and
 * immediately when the connection closed, so one flap killed the
 * call and reported it as a hangup. Now a flap starts a recovery
 * episode instead: the call stays up, the media call is re-placed
 * once, and the call only ends if nothing comes back within the
 * grace. */
const ICE_RECOVERY_GRACE_MS = 30000;
const ICE_RECOVERY_ATTEMPT_MS = 2500;
const ICE_MAX_RECALLS_PER_CALL = 3;
/** sessionStorage key for the live call — a tab reload (iOS
 * discards background tabs) restores it instead of losing the call.
 * Privacy rule (Nov 30): the entry holds ONLY what the host needs
 * to rejoin their own live call (room, role, languages, peer id) —
 * never transcript content, never a previous call's details — and
 * teardown clears it the moment the call ends. No chat history,
 * no call history, anywhere. */
const SESSION_KEY = "bhashacall-session";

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

/** Moderated mode — the real mic handover (user, Nov 30). The
 * floor passes only when the listener's translation of the
 * speaker's turn is COMPLETE (its text is final and its
 * voice-over has drained) and the speaker has then been silent
 * for a short gap; silence alone, with a turn still in flight,
 * never hands over. The holder-side and watchdog fallbacks below
 * only repair a lost handover, never cut a live turn short. */
const MODERATED_TAKE_SILENCE_MS = 1500;
const MODERATED_HOLDER_SILENCE_MS = 12000;
const MODERATED_WATCHDOG_MS = 4000;
/** Long-monologue safeguard: one side talking continuously for
 * this long hands the floor over anyway — the listener takes it
 * (a "take" message, which always wins), even mid-sentence. The
 * speaker's sentence is cut at the turn boundary: its text stays
 * on screen, its voice-over finishes, and their mic is then
 * held until their next turn. Test hook
 * __BHASHACALL_TEST__.moderatedMaxTurnMs overrides it. */
const MODERATED_MAX_TURN_MS = 60000;
/** Plain-words mode labels, shared by the picker and the
 * "They switched to …" notice. */
const MODE_LABEL: Record<VoiceMode, string> = {
  call: "Call only",
  text: "Text only",
  translated: "Translated only",
  moderated: "Moderated",
};

/** The live call, persisted so a tab reload restores it (round 5):
 * the room code alone is not enough — the role and both languages
 * decide which screen comes back. Round 6: the session lives in
 * BOTH storages. sessionStorage is per-tab (the normal case); a
 * fresh tab on the same device — the iOS share-and-return blank, a
 * discarded background tab — has an empty sessionStorage, so the
 * localStorage mirror is the fallback that still brings the call
 * back. It expires after an hour (a call cannot be rejoined after
 * that anyway) and is cleared by teardown, dismiss, and a fresh
 * room in the URL, so it never becomes a permanent record. */
const LOCAL_KEY = "bhashacall-session";
const SESSION_TTL_MS = 60 * 60 * 1000;

type SavedSession = {
  role: "host" | "joiner";
  room: string;
  myLang: Lang;
  peerLang: Lang | null;
  /** The peer id this side registered as. Rejoining with the SAME
   * id is what lets the other side recognise the rejoin as the
   * same peer (the host's recovery acceptance matches on peer id,
   * and the re-call carries recall:true as a second signal). */
  peerId: string | null;
  /** Unix ms when the session was saved (localStorage expiry). */
  savedAt?: number;
  /** Where this restore came from — session storage or the
   * localStorage mirror (round 6). The URL alone never restores:
   * ?host=1 without a matching stored host session is a joiner
   * (host-only restore rule, Nov 30). */
  source?: "session" | "local";
};

function saveSession(s: SavedSession): void {
  try {
    const stored = JSON.stringify({
      role: s.role,
      room: s.room,
      myLang: s.myLang,
      peerLang: s.peerLang,
      peerId: s.peerId,
      savedAt: Date.now(),
    });
    sessionStorage.setItem(SESSION_KEY, stored);
    // Round 6: mirror to localStorage so a FRESH tab on this device
    // (share-and-return blank, discarded tab) restores the call too.
    localStorage.setItem(LOCAL_KEY, stored);
  } catch {
    /* private mode — the call still works, it just cannot be restored */
  }
}

function clearSession(): void {
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* ignore */
  }
  try {
    localStorage.removeItem(LOCAL_KEY);
  } catch {
    /* ignore */
  }
}

function parseSaved(raw: string | null, source: "session" | "local"): SavedSession | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as Partial<SavedSession>;
    if (
      (d.role === "host" || d.role === "joiner") &&
      typeof d.room === "string" &&
      isValidRoomCode(d.room) &&
      (d.myLang === "hi" || d.myLang === "te" || d.myLang === "en")
    ) {
      // The localStorage mirror expires: a call cannot be rejoined
      // an hour later, and a stale card on a fresh visit would be a
      // lie. sessionStorage entries are same-tab and just written,
      // so they need no age check.
      if (source === "local") {
        if (typeof d.savedAt !== "number" || Date.now() - d.savedAt > SESSION_TTL_MS) return null;
      }
      return {
        role: d.role,
        room: d.room.toLowerCase(),
        myLang: d.myLang,
        peerLang: d.peerLang === "hi" || d.peerLang === "te" || d.peerLang === "en" ? d.peerLang : null,
        peerId: typeof d.peerId === "string" && d.peerId.length > 0 ? d.peerId : null,
        savedAt: typeof d.savedAt === "number" ? d.savedAt : undefined,
        source,
      };
    }
  } catch {
    /* corrupt entry — treat as no session */
  }
  return null;
}

function readSession(): SavedSession | null {
  try {
    const fromSession = parseSaved(sessionStorage.getItem(SESSION_KEY), "session");
    if (fromSession) return fromSession;
  } catch {
    /* ignore */
  }
  try {
    const fromLocal = parseSaved(localStorage.getItem(LOCAL_KEY), "local");
    if (fromLocal) return fromLocal;
    // An expired (or corrupt) local entry is dead weight — drop it
    // so it can never surface a stale restore card later.
    localStorage.removeItem(LOCAL_KEY);
  } catch {
    /* ignore */
  }
  return null;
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
  // Synchronous copy of the mute state — the mic gate composes
  // mute + floor-hold, and the gate runs outside render.
  const mutedRef = useRef(false);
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
  // Media-path diagnostics, third line under the timer (round 10):
  // which side of the call is silent — my mic, the RTP flow, the
  // remote track, or the playback element. Each token names one
  // failure point, so the next two-phone test settles it without
  // guessing. mic: "live" (level present) / "silent" (track live
  // and enabled but no level) / "off" (no live enabled track) /
  // "—" (meter unavailable). rtpDelta: inbound RTP bytes grown
  // since the last 2 s poll — +0 for 10 s while connected means
  // the pair is stalled, not flowing (the round-7 "Call connected"
  // latch hid this).
  type MediaDiag = {
    mic: "live" | "silent" | "off" | "—";
    rtpBytes: number;
    rtpDelta: number;
    rtpStalled: boolean;
    rxTrack: "live" | "muted" | "ended" | "none";
    play: "playing" | "paused" | "none";
    playMuted: boolean;
    // Raw local-mic level (not rendered on the line) — exposed in
    // __BHASHACALL__ so a test can tell a dead meter from a quiet
    // room.
    localRms: number;
    // Short label of the active input ("AirPods", "iPhone
    // Microphone") — round 11: shows WHICH mic is actually in
    // use, so a Bluetooth route problem is visible, not guessed.
    // The label is a hint, not proof (WebKit has shown a device
    // name while the audio was the built-in mic — laz.dev); the
    // level is the truth.
    micLabel: string;
  };
  const [mediaDiag, setMediaDiag] = useState<MediaDiag>({
    mic: "—",
    rtpBytes: 0,
    rtpDelta: 0,
    rtpStalled: false,
    rxTrack: "none",
    play: "none",
    playMuted: false,
    localRms: 0,
    micLabel: "",
  });
  // Capture vs playback, for diagnostics: did any heard text arrive
  // (capture alive) and did the model ever speak (playback has data)?
  const [heardAny, setHeardAny] = useState(false);
  const [spokeAny, setSpokeAny] = useState(false);
  // Four call modes (user, Nov 30, confirmed; default Call only):
  // "call" = a plain voice call — no text, no translation, no Live
  // session at all; "text" = raw voice + text translation, no
  // voice-over (the fallback when the spoken translation sounds
  // off); "translated" = text + spoken voice-over, raw voice muted
  // entirely (the clean mode for talking over each other — one voice
  // only); "moderated" = turn-taking with the app as moderator,
  // paired with translated-only audio. SHARED, not per-phone
  // (user, Nov 30): a switch on either phone applies on both,
  // synced over the data channel (see sendMode /
  // applyModeMessage) — and the other side sees a "They switched
  // to …" notice. The choice persists across calls in the tab.
  const [voiceMode, setVoiceModeState] = useState<VoiceMode>("call");
  const voiceModeRef = useRef<VoiceMode>("call");
  // Moderated mode — the floor. "open": nobody is speaking, either
  // side can take it by speaking. "mine": my turn to speak.
  // "theirs": their turn — I wait, my mic HELD. Synced over the
  // data channel; the holder's turn ends only when the listener's
  // translation of it is complete (text final + voice-over
  // drained), and then the listener TAKES the floor — silence
  // alone never hands it over while a turn is in flight. The ref
  // is the synchronous copy the floor tick and the data handler read.
  type FloorState = "open" | "mine" | "theirs";
  const [floor, setFloor] = useState<FloorState>("open");
  const floorRef = useRef<FloorState>("open");
  // Am I the host of this call? Set when the data connection is
  // wired; the floor tie-break (both sides take the floor at once)
  // lets the host keep it and the joiner yield.
  const isHostRef = useRef(false);
  // Last voice-activity timestamps (page meters, not the engine's
  // VAD): local mic and remote stream. The floor tick reads them.
  const lastLocalSpeechAtRef = useRef(0);
  const lastRemoteSpeechAtRef = useRef(0);
  // Local-mic level meter for the floor tick (the remote one already
  // exists as analyserRef for the sound meter).
  const localAnalyserRef = useRef<AnalyserNode | null>(null);
  const localAnalyserSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  // Whether the remote side has spoken at least once since the
  // current floor began — the watchdog (lost-take repair) must
  // not fire before the new holder has even started: after a
  // legitimate take the old holder would otherwise free the floor
  // 4 s later, while the new holder is still thinking, and
  // re-take it by speaking — the floor ping-pongs. Reset on every
  // floor change.
  const remoteSpokeSinceFloorRef = useRef(false);
  // The listener's translation of the current turn completed (its
  // text is final and its voice-over drained) while I was waiting
  // — the signal that lets my side TAKE the floor. Set in the
  // Live onState callback, cleared on every floor change.
  const turnDoneRef = useRef(false);
  // When the last turn completed on my engine — the watchdog must
  // not fire in the breath after a turn drains, or it would race
  // the take.
  const lastTurnCompletedAtRef = useRef(0);
  // When translation text last arrived on my engine (heard or
  // translated) — the watchdog must not fire while a turn is still
  // generating, even if the remote side has been silent 4 s.
  const lastTurnActivityAtRef = useRef(0);
  // When the remote side's current run of continuous speech began
  // (0 = not speaking) — the max-turn safeguard reads it.
  const remoteSpeechRunSinceRef = useRef(0);
  // The last floor state this side decided (and tried to send —
  // the suite reads it to prove a "take" was decided).
  const lastFloorSentRef = useRef<FloorMessage["state"] | null>(null);
  // Mode sync (user, Nov 30): the last mode actually sent, a mode
  // switch that could not be sent yet (the data channel was not
  // open — it goes out when the channel opens), and the wall-clock
  // ms of my latest mode change (local tap or accepted remote
  // switch) for the stale-message + host-tie-break rules.
  const lastModeSentRef = useRef<VoiceMode | null>(null);
  const pendingModeRef = useRef<VoiceMode | null>(null);
  const modeStampRef = useRef(0);
  // The transient "They switched to …" notice (the other side's
  // mode switch), cleared after 5 s.
  const [modeNotice, setModeNotice] = useState<string | null>(null);
  const modeNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Floor helpers (Moderated mode). setFloorState keeps the ref and
  // the rendered state in step, and clears the turn-done signal —
  // a turn that completed under the old floor must not hand over
  // the new one. sendFloor is best-effort over the data channel —
  // a lost message is repaired by the other side's own meter
  // (speculative take), by the take, and by the watchdog.
  // applyFloorMessage translates the sender's claim into my side
  // of the floor.
  const setFloorState = useCallback((f: FloorState) => {
    floorRef.current = f;
    turnDoneRef.current = false;
    // A new hold starts unspoken: the watchdog must not fire
    // until the holder has spoken at least once under it.
    remoteSpokeSinceFloorRef.current = false;
    // A new hold also starts with a fresh holder-silence clock:
    // the 12 s fallback ("I stopped long ago, no take arrived")
    // reads lastLocalSpeechAt, which is ancient for a side that
    // just TOOK the floor without having spoken yet — without
    // this stamp the fallback fires on the very next tick after
    // the take, handing the floor straight back via "yours"
    // before anyone can observe the take. (Round 8: the 31d/33b
    // take waitFors timed out exactly this way — the take fired,
    // the fallback undid it within 200 ms, and the 500 ms-polling
    // waitFor never saw the window.)
    if (f === "mine") lastLocalSpeechAtRef.current = Date.now();
    setFloor(f);
  }, []);
  const sendFloor = useCallback((state: FloorMessage["state"]) => {
    // Record the decision even when the channel is down — the
    // suite reads this to prove the floor tick DECIDED to take
    // the floor (the wire itself is untestable in the VM).
    lastFloorSentRef.current = state;
    const conn = dataConnRef.current;
    if (!conn?.open) return;
    try {
      conn.send({ type: "floor", state });
    } catch {
      /* conn closing */
    }
  }, []);
  const applyFloorMessage = useCallback(
    (state: FloorMessage["state"]) => {
      if (state === "mine") {
        // They took the floor — unless I hold it too, I am the
        // host, and I spoke in the last 2 s (a genuine
        // simultaneous take: host keeps it, joiner yields). If I
        // have been silent longer than that, my hold is stale —
        // their take is the lost-handover repair, not a collision
        // — so the claim wins. Their claim itself is evidence they
        // just spoke: stamp the remote clock so the watchdog gives
        // them a fresh 4 s window instead of freeing the floor on
        // the next tick. (0541b4c watchdog fix — do not regress.)
        if (
          floorRef.current === "mine" &&
          isHostRef.current &&
          Date.now() - lastLocalSpeechAtRef.current < 2000
        )
          return;
        lastRemoteSpeechAtRef.current = Date.now();
        setFloorState("theirs");
      } else if (state === "take") {
        // They are TAKING the floor because the previous turn
        // completed on their side (its translation text is final
        // and its voice-over drained) or the max-turn safeguard
        // fired. A take always wins over a held floor — the
        // holder's turn is done, and the holder yields even while
        // still speaking (the safeguard's whole point). Stamp the
        // remote clock so the watchdog gives the new holder a
        // fresh 4 s window to start speaking.
        if (floorRef.current === "theirs") return; // already waiting
        lastRemoteSpeechAtRef.current = Date.now();
        setFloorState("theirs");
      } else if (state === "yours") {
        // They handed the floor to me. Stamp the local-speech
        // clock so the floor tick gives me a fresh window to
        // start speaking instead of releasing it on the next tick.
        lastLocalSpeechAtRef.current = Date.now();
        setFloorState("mine");
      } else {
        setFloorState("open");
      }
    },
    [setFloorState],
  );
  // Mode sync (user, Nov 30): a switch on either phone applies on
  // both. sendMode is best-effort over the data channel; when the
  // channel is not open the switch is remembered as pending and
  // goes out when the channel opens (see wireDataConn) — until
  // then the other side simply stays on its mode, and the modes
  // can diverge. The receiver is applyModeMessage (defined after
  // setVoiceMode, reached here through its ref so the data
  // handler, defined earlier, can call it).
  const sendMode = useCallback((mode: VoiceMode, at: number) => {
    const conn = dataConnRef.current;
    if (conn?.open) {
      try {
        conn.send({ type: "mode", mode, at });
        lastModeSentRef.current = mode;
        pendingModeRef.current = null;
        return;
      } catch {
        /* conn closing — fall through to pending */
      }
    }
    pendingModeRef.current = mode;
  }, []);
  const applyModeMessageRef = useRef<(m: ModeMessage) => void>(() => {});
  // How the media is actually flowing (direct / STUN / TURN relay).
  const [icePair, setIcePair] = useState<IcePairInfo | null>(null);
  // Synchronous copy of the latest pair info: the ICE-failure effect
  // (round 7) picks the advice from whether a relay was ever
  // gathered, and React state lags a render behind the effect.
  const icePairRef = useRef<IcePairInfo | null>(null);
  // Last ICE candidate error seen on the current media pc
  // (round 8): the browser fires icecandidateerror per failed
  // server — the only signal that distinguishes "TURN server
  // unreachable" from "credential rejected" from "carrier blocks
  // TURN". Without it every relay failure looked identical ("no
  // relay found"). Reset per connection like the media-flow latch;
  // exposed on the state hook so the diagnostics line and the
  // suite can read it.
  const iceCandidateErrorRef = useRef<IceCandidateErrorInfo | null>(null);
  const [iceCandidateError, setIceCandidateError] =
    useState<IceCandidateErrorInfo | null>(null);
  // Data-connection errors seen this page (round 7): the suite
  // asserts the error really fired while the call screen survived
  // it — the count is the positive signal, not the absence of a
  // banner.
  const dataConnErrorsRef = useRef(0);
  // Media actually flowing (round 7 follow-up): true once inbound
  // RTP bytes have ever arrived on the current media pc. ICE
  // "connected" alone is not a call — the Nov 30 4:37 p.m. test
  // showed a "connected direct" pair carrying zero audio in both
  // directions. The label gates on this, and the host's dead-retry
  // acceptance (handleIncomingCall) reads the ref.
  const [mediaFlowing, setMediaFlowing] = useState(false);
  const mediaFlowingRef = useRef(false);
  // RTP growth tracking (round 10): the round-7 mediaFlowing latch
  // stays true forever once any bytes arrive, so a pair that stops
  // carrying media still reads as flowing — and the host's dead-
  // retry acceptance (which reads the latch) then closes the live
  // retry as a "third caller" while the host hears nothing (the
  // Nov 30 4:37 p.m. pattern). Bytes grown since the last poll and
  // when they last grew at all: no growth for 10 s while connected
  // is a stalled pair.
  const prevRemoteBytesRef = useRef(0);
  const rtpDeltaRef = useRef(0);
  const lastRemoteBytesGrowthAtRef = useRef(0);
  const rtpStalledRef = useRef(false);
  // Audio-element kick (round 10, WebKit bug 198545): iOS Safari
  // sometimes wedges remote-audio playback — the track is live,
  // RTP flows, the element reports playing, yet nothing sounds.
  // The documented workaround is .pause() then .play() (a plain
  // .play() does nothing once wedged). Bounded: only while no
  // sound has ever been heard, at most once per 10 s, max 3 kicks.
  const lastAudioKickAtRef = useRef(0);
  const audioKickCountRef = useRef(0);
  const [audioKicks, setAudioKicks] = useState(0);
  // Round 11 — Bluetooth (AirPods) mic: iOS pins web capture to
  // the built-in mic by default (WebKit 211192, REOPENED); the one
  // web-side lever is navigator.audioSession 'play-and-record'
  // after the grant. A route change mid-call (AirPods connect /
  // disconnect) can also leave the live track silent while it
  // still reads "live" — the mic is re-acquired and swapped in
  // with replaceTrack, so the call never drops.
  const micSwapInFlightRef = useRef(false);
  const micSwapCountRef = useRef(0);
  const lastMicSwapAtRef = useRef(0);
  const micSilentSinceRef = useRef(0);
  const silentSwapCountRef = useRef(0);
  const [micSwaps, setMicSwaps] = useState(0);
  // What navigator.audioSession is set to ('auto' = untouched
  // default; 'play-and-record' = the round-11 kick ran;
  // 'unsupported' = no such API — every non-WebKit browser).
  const [micSession, setMicSession] = useState<"auto" | "play-and-record" | "unsupported">("auto");
  // Mirror for the diagnostics tick + devicechange listener, which
  // are defined before reacquireMic (same pattern as
  // startRecoveryRef / applyModeMessageRef).
  const reacquireMicRef = useRef<(reason: "devicechange" | "silent") => Promise<boolean>>(
    async () => false,
  );
  // ICE-flap recovery (round 5): the call is wobbling and we are
  // trying to bring it back — the screen stays up, the timer keeps
  // running, and the call only ends if the grace runs out.
  const [reconnecting, setReconnecting] = useState(false);
  // A call was live in this tab when the page went away (reload,
  // discarded background tab) — offer to rejoin it.
  const [restoreSession, setRestoreSession] = useState<SavedSession | null>(null);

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
  // How many times a data connection has opened in this call.
  // The floor resets on a RE-open only (count > 1): a first open
  // that lands late — the VM's ICE negotiates the channel seconds
  // after connect, long after a floor was taken — must not clobber
  // a live floor and its turn-done signal mid-turn. In production
  // the channel opens within ~1 s of connect, while the floor is
  // still open, so skipping the reset on first open is a no-op
  // there; a re-open after a drop is a genuine turn boundary.
  const dataConnOpenCountRef = useRef(0);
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
  const lastLocalSoundAtRef = useRef(0);
  // Same peak-hold for the LOCAL mic meter (round 10): the VM's
  // fake mic tone beeps with gaps, and real speech has pauses —
  // without it the "Mic:" token flickers live/silent sample to
  // sample. The meter reads "live" while a loud sample landed
  // within the last 3 s.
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
  // The previous Live state, tracked in the onState callback
  // itself (rendered state can lag a drain by a render).
  const prevLiveStateRef = useRef<CallLiveState>("connecting");
  const liveFailedRef = useRef<LiveFailureKind | null>(null);
  // Round 5 mirrors (read inside event handlers, where React state
  // may lag a render behind the real ICE/socket state).
  const reconnectingRef = useRef(false);
  const mediaIceRef = useRef<string | null>(null);
  const tearingDownRef = useRef(false);
  // A new real stream should swap in for the current one (a
  // recovery re-call landed) instead of being ignored.
  const expectReplacementRef = useRef(false);
  // Recovery episode (round 5): ONE record per call — the end timer
  // is armed once, at the first flap, and is not re-armed by later
  // flaps in the same call; only a clean ICE recovery clears it.
  const recoveryRef = useRef<{
    firstFlapAt: number;
    recalls: number;
    recallTimer: ReturnType<typeof setTimeout> | null;
    endTimer: ReturnType<typeof setTimeout> | null;
    episodeActive: boolean;
  } | null>(null);
  // Cumulative re-call count for the test hook: recoveryRef is
  // nulled when an episode closes, so the per-episode count is
  // lost exactly when a recovery succeeds — the hook must read
  // this instead (round 5).
  const totalRecallsRef = useRef(0);
  const roleRef = useRef<"host" | "joiner" | null>(null);
  const startRecoveryRef = useRef<(reason: string) => void>(() => {});
  const endRecoveryEpisodeRef = useRef<() => void>(() => {});

  screenRef.current = screen;
  myLangRef.current = myLang;
  peerLangRef.current = peerLang;
  callStateRef.current = callState;
  liveStateRef.current = liveState;
  liveFailedRef.current = liveFailed;
  mutedRef.current = muted;
  rawFallbackRef.current = rawFallback;

  // Deep link: ?room=XXXXXX prefills the join code.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const room = (params.get("room") ?? "").trim().toLowerCase();
    const hostLang = room && isValidRoomCode(room) ? parseLang(params.get("hostLang")) : null;
    if (room && isValidRoomCode(room)) {
      setJoinCode(room);
      // The host's language rides in the link (?hostLang=te): the
      // joiner is asked one question instead of the home screen.
      // An unknown/missing value falls back to the normal home flow.
      if (hostLang) setInviteHostLang(hostLang);
    }
    // Reload restore (round 5, extended round 6) — HOST ONLY (user
    // rule, Nov 30): the "Your call was interrupted" card belongs
    // ONLY to the person who created the session, on the device
    // that created it, for that same room. A joiner arriving on a
    // room link must always get the normal join flow — the stored
    // session history must never leak the card to them.
    // - The stored session must be a HOST session for the same
    //   room (or no room in the URL — this device's own host
    //   session, e.g. a bare reload).
    // - A room in the URL WITHOUT ?host=1 is a join-link arrival:
    //   never a restore card, whatever storage holds.
    // - ?host=1 alone proves nothing: it must ALSO match a stored
    //   host session for the same room (a joiner opening a shared
    //   address-bar URL carries ?host=1 too) — otherwise the
    //   visitor is a joiner.
    // - A stored room that differs from the URL room is stale:
    //   drop it so it can never surface a card later.
    // The localStorage mirror (round 6) still covers the host's
    // own fresh tab (share-and-return blank): the stored session
    // IS there, so the host restores from the mirror — the URL
    // alone no longer restores anything.
    const saved = readSession();
    const hostFlag = params.get("host") === "1";
    const isHostRestore =
      saved !== null &&
      saved.role === "host" &&
      (!room || (room === saved.room && hostFlag));
    if (isHostRestore) {
      setRestoreSession(saved);
      setJoinCode(saved.room);
      setRoomCode(saved.room);
      setMyLang(saved.myLang);
      myLangRef.current = saved.myLang;
      if (saved.peerLang) {
        setPeerLang(saved.peerLang);
        peerLangRef.current = saved.peerLang;
      }
      setInviteHostLang(null);
    } else if (saved && room && room !== saved.room) {
      clearSession();
    }
    // Signaling config (defaults to the free PeerJS cloud).
    void getPeerConfig().then((c) => {
      peerConfigRef.current = c;
    });
    // Warm the TURN resolution (round 7): the static-auth credential
    // is computed and /api/turn is fetched once at load, so the
    // first Create/Join tap does not wait on them — and the page
    // hook shows the resolved list (with the live TURN entries) to
    // the suite from the start.
    void getIceServers();
  }, []);

  // The media path is REALLY up only once ICE is connected (or a
  // candidate pair has succeeded). The remote-stream event fires
  // before any RTP flows — it is NOT "connected", and the screen must
  // not say so until audio can actually flow.
  const audioConnected =
    mediaIce === "connected" || mediaIce === "completed" || icePair?.kind != null;

  // Persist the live call (round 5): a tab reload or a discarded
  // background tab restores it instead of losing the room. Saved on
  // every change while in a call; cleared by teardown.
  useEffect(() => {
    if ((screen === "waiting" || screen === "calling") && roomCode && roleRef.current) {
      saveSession({
        role: roleRef.current,
        room: roomCode,
        myLang,
        peerLang,
        peerId: peerRef.current?.id ?? null,
      });
    }
  }, [screen, roomCode, myLang, peerLang]);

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
      // How many times a data connection has opened in this call
      // (test-only: the floor resets on a re-open only, never on a
      // late first open — see wireDataConn).
      dataOpens: dataConnOpenCountRef.current,
      dataDebug,
      remoteIsFake,
      mediaIce,
      translatedCaption,
      heardCaption,
      muted,
      elapsed,
      error,
      // The ICE servers the last created peer was actually built
      // with (round 7: STUN + live TURN entries), falling back to
      // the static baseline before any peer exists.
      iceServers: getResolvedIceServers() ?? ICE_SERVERS,
      // Data-connection errors seen this page (round 7): the suite
      // asserts the error really fired while the call survived it.
      dataConnErrors: dataConnErrorsRef.current,
      // Round 7 follow-up: has any RTP media ever flowed on the
      // current pc? The suite asserts the "connected" card stays
      // honest (waiting for audio) while this is false.
      mediaFlowing,
      // Round 10 — media-path diagnostics: which side is silent
      // (local mic / RTP flow / remote track / playback element),
      // the RTP stall flag, and how many element kicks fired.
      mediaDiag,
      rtpStalled: rtpStalledRef.current,
      audioKicks,
      // Round 11 — Bluetooth mic: how many mic swaps happened,
      // what navigator.audioSession is set to, and the live local
      // + sender track ids (a swap that landed changes both).
      micSwaps,
      micSession,
      micTrackId: localStreamRef.current?.getAudioTracks()[0]?.id ?? null,
      senderTrackId:
        mediaPcRef.current
          ?.getSenders()
          .find((s) => s.track?.kind === "audio")?.track?.id ?? null,
      // Translation mode for this phone (Call only / Text only /
      // Translated only / Moderated). Default "call".
      voiceMode,
      // The floor in Moderated mode: "open" (nobody speaking),
      // "mine" (my turn), "theirs" (their turn — please wait).
      floor,
      // Moderated mic handover: while I wait (floor "theirs") my
      // mic is HELD (track disabled at the source); the last floor
      // state actually sent (a "take" proves the handover fired);
      // turnDone proves the listener's translation completed.
      micHeld: voiceMode === "moderated" && floor === "theirs",
      localMicLive: localStreamRef.current?.getAudioTracks()[0]?.enabled ?? null,
      lastFloorSent: lastFloorSentRef.current,
      turnDone: turnDoneRef.current,
      // Mode sync (user, Nov 30): a switch on either phone applies
      // on both. The transient notice the other side sees, the last
      // mode actually sent, and whether a switch is still waiting
      // for the data channel to open (the fallback — see sendMode).
      modeNotice,
      lastModeSent: lastModeSentRef.current,
      modePending: pendingModeRef.current !== null,
      // Test-only: simulate receiving a mode message from the other
      // side (the data channel never opens in the VM, so the wire
      // itself is untestable here — the two-phone test must confirm
      // real sync). Goes through the same receive handler as the
      // wire, including the stale-message and host-tie-break rules.
      injectMode: (mode: VoiceMode) =>
        applyModeMessageRef.current({ type: "mode", mode, at: Date.now() }),
      // Test-only: simulate receiving a floor message from the other
      // side (the data channel never opens in the VM, so the wire
      // itself is untestable here — the two-phone test must confirm
      // real sync). Exposed on the state hook, not on
      // __BHASHACALL_TEST__, so the suite always reads the live
      // function instead of a stale object it replaced.
      injectFloor: applyFloorMessage,
      rawFallback,
      remoteAudioBlocked,
      audioLocked,
      remoteSound,
      heardAny,
      spokeAny,
      icePair,
      // Round 8 — last ICE candidate error on the live pc (see the
      // listener in wireMediaConn): why the relay did not answer.
      iceCandidateError,
      // Test-only: inject a fake ICE candidate error (the VM's ICE
      // never gathers a relay, so a real event cannot be produced
      // here — the two-phone test must confirm the real errors).
      // Goes through the same recording path as the wire listener.
      injectIceCandidateError: (rec: IceCandidateErrorInfo) => {
        iceCandidateErrorRef.current = rec;
        setIceCandidateError(rec);
      },
      audioCtxState: sharedAudioCtxRef.current?.state ?? null,
      audioConnected,
      audioStuck,
      everHeardSound: everHeardSoundRef.current,
      // Round 5 — ICE-flap recovery + reload restore.
      reconnecting,
      restoreSession: restoreSession !== null,
      restoreRoom: restoreSession?.room ?? null,
      restoreRole: restoreSession?.role ?? null,
      // Round 6 — where the restore came from (session storage or
      // the localStorage mirror). The URL alone never restores.
      restoreSource: restoreSession?.source ?? null,
      recoveryRecalls: totalRecallsRef.current,
      recoveryActive: recoveryRef.current?.episodeActive ?? false,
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

  // Test-only (no production effect): let the suite drive the media
  // ICE state. This VM's ICE never completes, so a real flap cannot
  // be produced here — the suite flips the state by hand and asserts
  // the recovery behaviour. iceGraceMs shortens the 30 s grace the
  // same way audioStuckMs shortens the stuck grace. setIceState
  // also sets iceDriven: while it is true, the real pc's
  // trackIce listener does NOT overwrite the driven state (the
  // pair can complete mid-flap and would otherwise heal the
  // driven "disconnected" before the re-call fires, so the
  // recovery would never be exercised). The suite clears it by
  // setting __BHASHACALL_TEST__.iceDriven = false.
  useEffect(() => {
    const hook = (
      window as unknown as {
        __BHASHACALL_TEST__?: { setIceState?: (s: string) => void; iceGraceMs?: number; iceDriven?: boolean };
      }
    ).__BHASHACALL_TEST__;
    if (!hook) return;
    hook.setIceState = (s: string) => {
      // Driving a bad state pins it (iceDriven) so the real pc
      // cannot heal it before the re-call fires; driving a good
      // state releases the pin, so the suite can reset to
      // "connected" between two driven flaps (otherwise the second
      // setIceState("disconnected") would be a no-op — same value —
      // and the ICE effect would never re-run).
      hook.iceDriven =
        s === "disconnected" || s === "failed" || s === "closed";
      mediaIceRef.current = s;
      setMediaIce(s as RTCIceConnectionState);
    };
  }, []);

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
   * Audio-element kick (round 10): the WebKit 198545 workaround —
   * when iOS Safari wedges remote playback (track live, RTP
   * flowing, element "playing", no sound), a plain play() does
   * nothing; pause() then play() re-primes the element. Only used
   * when the call is up and no sound has ever been heard, bounded
   * by the diagnostics tick (max 3 kicks per call, ≥10 s apart),
   * and from a real tap (retryAudioOnTap) when playback was
   * blocked. Never pauses an element with no stream attached.
   */
  const kickRemoteAudio = useCallback(() => {
    const el = remoteAudioRef.current;
    if (!el || !el.srcObject) return;
    try {
      el.pause();
    } catch {
      /* already paused — play() below still re-primes */
    }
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
    audioKickCountRef.current += 1;
    setAudioKicks(audioKickCountRef.current);
    lastAudioKickAtRef.current = Date.now();
  }, []);

  /**
   * Lazy local-mic level meter, shared by the Moderated floor tick
   * and the diagnostics tick (round 10: the mic level is part of
   * the media diagnostics in every mode, not just Moderated).
   * Deliberately NOT connected to the destination — the local mic
   * must never play back to the speaker; the analyser still pulls
   * levels from the live source.
   */
  const ensureLocalAnalyser = useCallback(() => {
    if (localAnalyserRef.current) return;
    if (!localStreamRef.current || !sharedAudioCtxRef.current) return;
    try {
      const ctx = sharedAudioCtxRef.current;
      const src = ctx.createMediaStreamSource(localStreamRef.current);
      const an = ctx.createAnalyser();
      an.fftSize = 2048;
      src.connect(an);
      localAnalyserRef.current = an;
      localAnalyserSourceRef.current = src;
    } catch {
      /* analyser unavailable — the meter reads "—" */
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
    // Translated-only / Moderated modes: the raw voice is muted
    // entirely, at all times — one clean translated voice, no
    // ducking dance, no bleed under the voice-over. The element is
    // muted AND at volume 0; the remote stream itself is untouched
    // and still feeds the translation engine.
    if (voiceModeRef.current === "translated" || voiceModeRef.current === "moderated") {
      if (remoteVolumeTimerRef.current) {
        clearInterval(remoteVolumeTimerRef.current);
        remoteVolumeTimerRef.current = null;
      }
      remoteVolumeTargetRef.current = 0;
      remoteVolumeRef.current = 0;
      el.volume = 0;
      el.muted = true;
      return;
    }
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
   * immediately. The normal turn-end return stays a smooth ramp.
   * Translated-only / Moderated: the raw voice stays muted even
   * when the peer talks over the translation — one voice only, no
   * bleed. */
  const snapRemoteVolumeFull = useCallback(() => {
    if (voiceModeRef.current === "translated" || voiceModeRef.current === "moderated") return;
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

  /**
   * iOS Bluetooth mic routing (round 11): WebKit pins web
   * getUserMedia capture to the built-in mic by default, even with
   * AirPods connected (WebKit 211192, REOPENED; measured
   * on-device by laz.dev on Safari 26.6.1 — every request variant,
   * including asking for the device by id, still recorded the
   * built-in mic). The one web-side lever is WebKit's
   * navigator.audioSession: setting type='play-and-record' AFTER
   * the capture grant kicks iOS into re-routing input to the
   * connected external mic (setting it before the grant works only
   * ~half the time — kody-video PR #85). Feature-detected and
   * iOS-gated: a no-op where the API does not exist (every
   * non-WebKit browser). Returns the type actually in force, for
   * the diagnostics line. Shipped Safari 16.4+. Defined here —
   * before teardown — because teardown releases the session.
   */
  const engageRecordAudioSession = useCallback((): "play-and-record" | "unsupported" | "auto" => {
    try {
      const nav = navigator as unknown as { audioSession?: { type?: string } };
      const session = nav.audioSession;
      if (!session) return "unsupported";
      if (session.type !== "play-and-record") session.type = "play-and-record";
      return "play-and-record";
    } catch {
      return "unsupported";
    }
  }, []);

  /**
   * The play-and-record session is sticky after capture ends and
   * degrades playback output — restore hi-fi routing when the mic
   * is released (kody-video pattern: 'playback' then 'auto').
   */
  const releaseRecordAudioSession = useCallback(() => {
    try {
      const nav = navigator as unknown as { audioSession?: { type?: string } };
      const session = nav.audioSession;
      if (!session) return;
      session.type = "playback";
      session.type = "auto";
    } catch {
      /* non-WebKit — no-op */
    }
  }, []);

  // Retry the audio unlock from any tap on the call screen — the
  // user's tap IS a gesture, so it can lift an iOS audio lock that
  // the Create/Join tap failed to lift.
  const retryAudioOnTap = useCallback(() => {
    if (sharedAudioCtxRef.current?.state === "suspended") unlockAudio();
    // A tap is a real gesture — the strongest re-prime for a
    // wedged element (round 10, WebKit 198545): pause()+play(),
    // not just play().
    if (remoteAudioBlocked) kickRemoteAudio();
  }, [remoteAudioBlocked, kickRemoteAudio, unlockAudio]);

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
    lastLocalSoundAtRef.current = 0;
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
      // Round 10 — media-path diagnostics (one short line) + the
      // two self-heals. Local mic: live (level present) / silent
      // (track live+enabled but no level) / off (no live enabled
      // track) / — (meter unavailable). Remote track: live /
      // muted / ended / none. Element: playing / paused / none
      // (+muted when the element is muted). RTP delta: bytes grown
      // since the last 2 s poll.
      ensureLocalAnalyser();
      const localTrack = localStreamRef.current?.getAudioTracks()[0];
      let localRms = 0;
      if (localAnalyserRef.current) {
        const arr = new Float32Array(localAnalyserRef.current.fftSize);
        localAnalyserRef.current.getFloatTimeDomainData(arr);
        let sum = 0;
        for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
        localRms = Math.sqrt(sum / arr.length);
      }
      // Local-mic threshold is LOWER than the remote meter's 0.01:
      // the track is also sent through the PeerConnection, whose
      // noise suppression progressively kills a steady tone — the
      // VM's fake tone decays from ~0.3 to a ~0.007 plateau (the
      // remote meter reads the peer's stream, which is not
      // suppressed the same way). Speech is 0.05+ and digital
      // silence is ~0.000, so 0.003 separates "capturing" from
      // "capturing nothing" on both.
      if (localRms > 0.003) lastLocalSoundAtRef.current = Date.now();
      const mic: MediaDiag["mic"] =
        !localTrack || localTrack.readyState !== "live" || !localTrack.enabled
          ? "off"
          : !localAnalyserRef.current
            ? "—"
            : Date.now() - lastLocalSoundAtRef.current < 3000
              ? "live"
              : "silent";
      // Round 11: which input is actually in use. Labels are only
      // populated after a mic grant — this tick runs with one.
      const micLabel = (localTrack?.label ?? "").replace(/^Default\s*-\s*/i, "").slice(0, 24);
      const remoteTrack = remoteStreamRef.current?.getAudioTracks()[0];
      const rxTrack: MediaDiag["rxTrack"] = !remoteTrack
        ? "none"
        : remoteTrack.readyState === "ended"
          ? "ended"
          : remoteTrack.muted
            ? "muted"
            : "live";
      const el = remoteAudioRef.current;
      const play: MediaDiag["play"] =
        !el || !el.srcObject ? "none" : el.paused ? "paused" : "playing";
      const rtpBytes = icePairRef.current?.remoteBytesReceived ?? 0;
      // A stalled pair still shows the old "Call connected" label
      // (the latch), but the diagnostics line says +0 · stalled,
      // and the dead-retry check treats it as dead.
      const stalled =
        callStateRef.current === "connected" &&
        icePairRef.current !== null &&
        rtpBytes > 0 &&
        Date.now() - lastRemoteBytesGrowthAtRef.current > 10000;
      rtpStalledRef.current = stalled;
      setMediaDiag({
        mic,
        rtpBytes,
        rtpDelta: rtpDeltaRef.current,
        rtpStalled: stalled,
        rxTrack,
        play,
        playMuted: el ? el.muted : false,
        localRms: Math.round(localRms * 1000) / 1000,
        micLabel,
      });
      // Self-heal 1 — a paused element with a stream attached is
      // never intentional (nothing in the app pauses it; iOS
      // backgrounding does). Re-play it at once; the blocked flag
      // only rises if play() actually rejects.
      if (el && el.srcObject && el.paused) tryPlayRemoteAudio();
      // Self-heal 2 — the WebKit 198545 kick: connected, RTP
      // flowing, raw audible in this mode, but no sound has EVER
      // been heard. The element claims to be playing while silent;
      // pause()+play() re-primes it. Bounded: ≥10 s apart, max 3.
      // (Test hook: audioKickMs shortens the first-kick delay;
      // production default is 5 s.)
      const kickMs =
        (window as unknown as { __BHASHACALL_TEST__?: { audioKickMs?: number } })
          .__BHASHACALL_TEST__?.audioKickMs ?? 5000;
      if (
        el &&
        el.srcObject &&
        !el.paused &&
        (voiceModeRef.current === "call" || voiceModeRef.current === "text") &&
        !everHeardSoundRef.current &&
        connectedAtRef.current > 0 &&
        Date.now() - connectedAtRef.current > kickMs &&
        Date.now() - lastAudioKickAtRef.current > 10000 &&
        audioKickCountRef.current < 3
      ) {
        kickRemoteAudio();
      }
      // Round 11 — silent-mic watchdog: a mic that reads silent
      // while the peer is audibly talking back is a dead capture,
      // not a quiet user — the user is mid-conversation and
      // nothing is leaving this phone. Re-acquire (standard
      // constraints first, relaxed on the second swap of the same
      // episode); at most 2 swaps per episode, then the
      // diagnostics line keeps saying silent and the user retries
      // by hand. Gated on the peer being heard recently so a quiet
      // listener never churns the mic — and the mic must read
      // "silent", never "off" (muted/held reads "off" by design).
      // Test hook micSilentMs shortens the window;
      // forceMicWatchdog drops the peer-heard gate (the VM never
      // hears the peer — no RTP flows here).
      if (mic === "live") {
        micSilentSinceRef.current = 0;
        silentSwapCountRef.current = 0;
      } else if (mic === "silent" && callStateRef.current === "connected") {
        if (!micSilentSinceRef.current) micSilentSinceRef.current = Date.now();
        const silentMs =
          (window as unknown as { __BHASHACALL_TEST__?: { micSilentMs?: number } })
            .__BHASHACALL_TEST__?.micSilentMs ?? 10000;
        const peerHeardRecently =
          everHeardSoundRef.current ||
          Date.now() - lastSoundAtRef.current < 15000 ||
          (window as unknown as { __BHASHACALL_TEST__?: { forceMicWatchdog?: boolean } })
            .__BHASHACALL_TEST__?.forceMicWatchdog === true;
        // Round 11 — the first 30 s of a call: the user is saying
        // hello, so a silent mic then is a dead capture, not a
        // quiet listener — fire without waiting for the peer to
        // speak first. This is the AirPods-connected-before-the-
        // call case: the mic is silent from the start, and the
        // peer may not have spoken yet either. A swap of a silent
        // track is inaudible (replaceTrack, no renegotiation), so
        // a quiet listener loses nothing; the 2-swap cap still
        // bounds it.
        const inEarlyCall =
          connectedAtRef.current > 0 && Date.now() - connectedAtRef.current < 30000;
        if (
          (peerHeardRecently || inEarlyCall) &&
          Date.now() - micSilentSinceRef.current > silentMs &&
          Date.now() - lastMicSwapAtRef.current > 10000 &&
          silentSwapCountRef.current < 2
        ) {
          void reacquireMicRef.current("silent");
        }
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
          .then((info) => {
            icePairRef.current = info;
            setIcePair(info);
            // RTP growth (round 10): bytes are cumulative per pc.
            // The delta since the last poll is what the diagnostics
            // line shows; the last growth time is the stall signal.
            // A stall after flow started is NOT just an ICE matter
            // any more — the dead-retry check reads it (round 10).
            const delta = Math.max(0, info.remoteBytesReceived - prevRemoteBytesRef.current);
            prevRemoteBytesRef.current = info.remoteBytesReceived;
            rtpDeltaRef.current = delta;
            if (delta > 0) lastRemoteBytesGrowthAtRef.current = Date.now();
            // Latch media flow: once any RTP bytes arrive on this
            // pc, media is flowing. The latch is reset per
            // connection in wireMediaConn and in teardown; the
            // stall signal above is what ages it.
            if (info.remoteBytesReceived > 0 && !mediaFlowingRef.current) {
              mediaFlowingRef.current = true;
              setMediaFlowing(true);
            }
          })
          .catch(() => undefined);
      }
      if (
        !liveFailedRef.current &&
        liveStateRef.current !== "speaking" &&
        remoteStreamRef.current &&
        !rawFallbackRef.current &&
        // Only Text-only mode has both a raw voice to hear AND a
        // translation to fall back from. In Call only there is no
        // translation at all; in Translated-only / Moderated the raw
        // is muted by design — the note would be a lie in all three.
        voiceModeRef.current === "text" &&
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
  }, [screen, callState, ensureLocalAnalyser, tryPlayRemoteAudio, kickRemoteAudio]);

  // Moderated mode — the floor tick, and the REAL mic handover
  // (user, Nov 30). Every 200 ms while the call is connected and
  // the mode is Moderated:
  // - floor "open": whoever starts speaking takes it (host wins a
  //   genuine simultaneous take); the voice-over playing never
  //   takes the floor over the speaker.
  // - floor "mine" (I hold it): I keep it while I speak. Silence
  //   alone does NOT hand it over — the handover comes from the
  //   listener, whose translation must finish first (see the
  //   "theirs" arm). Only the 12 s holder-silence fallback hands
  //   it over from my side: I stopped speaking long ago and no
  //   take arrived, so either their engine produced nothing or
  //   the take was lost — a deadlock breaker, not a turn rule.
  // - floor "theirs" (I wait): my mic is HELD (see
  //   syncModeratedGates) and their audio is gated out of my
  //   translation pipeline. The floor passes to me ONLY when (a)
  //   the translation of their turn completed on my phone — its
  //   text is final and its voice-over drained (turnDone) — AND
  //   they have then been silent for a short gap, at which point
  //   I TAKE it (sendFloor("take"), which always wins); or (b)
  //   the max-turn safeguard: they have talked continuously for
  //   60 s, so I take it even mid-sentence. The 4 s watchdog only
  //   repairs a lost take: it frees the floor to "open" when they
  //   have been silent 4 s with no turn playing, queued, or just
  //   completed — never while a translation is still in flight,
  //   so the take (checked first, in the same tick) always
  //   pre-empts it.
  useEffect(() => {
    if (screen !== "calling" || callState !== "connected" || voiceMode !== "moderated") return;
    const rmsOf = (an: AnalyserNode | null): number => {
      if (!an) return 0;
      const arr = new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(arr);
      let sum = 0;
      for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
      return Math.sqrt(sum / arr.length);
    };
    const id = setInterval(() => {
      // Lazy local-mic meter (shared helper — the diagnostics tick
      // uses the same meter in every mode). NOTE: while my mic is
      // held (floor "theirs") the track is disabled, so this meter
      // reads silence — by design: I cannot take the floor by
      // speaking while I wait; the handover comes from the
      // completed translation.
      ensureLocalAnalyser();
      // Test-only overrides: the VM's fake mic tone reads as
      // permanent speech and the fake remote oscillator likewise,
      // so deterministic floor tests drive the meters directly.
      // moderatedMaxTurnMs shortens the 60 s safeguard the same way.
      const testHook = (
        window as unknown as {
          __BHASHACALL_TEST__?: {
            floorSpeech?: { local?: boolean | null; remote?: boolean | null };
            moderatedMaxTurnMs?: number;
          };
        }
      ).__BHASHACALL_TEST__;
      const override = testHook?.floorSpeech;
      const maxTurnMs =
        typeof testHook?.moderatedMaxTurnMs === "number" && testHook.moderatedMaxTurnMs > 0
          ? testHook.moderatedMaxTurnMs
          : MODERATED_MAX_TURN_MS;
      const now = Date.now();
      const localSpeech = override?.local ?? rmsOf(localAnalyserRef.current) > 0.02;
      const remoteSpeech = override?.remote ?? rmsOf(analyserRef.current) > 0.02;
      if (localSpeech) lastLocalSpeechAtRef.current = now;
      if (remoteSpeech) {
        lastRemoteSpeechAtRef.current = now;
        remoteSpokeSinceFloorRef.current = true;
        if (!remoteSpeechRunSinceRef.current) remoteSpeechRunSinceRef.current = now;
      } else if (now - lastRemoteSpeechAtRef.current >= MODERATED_TAKE_SILENCE_MS) {
        // A real gap in their speech ends the continuous run.
        remoteSpeechRunSinceRef.current = 0;
      }
      // While the translated voice-over is speaking, the other side
      // is mid-turn — don't take the floor over it.
      const iSpeak = localSpeech && liveStateRef.current !== "speaking";
      const floorNow = floorRef.current;
      if (floorNow === "open") {
        if (iSpeak && !remoteSpeech) {
          setFloorState("mine");
          sendFloor("mine");
        } else if (iSpeak && remoteSpeech) {
          // Both started at once: the host keeps the floor, the
          // joiner yields (same tie-break as applyFloorMessage).
          if (isHostRef.current) {
            setFloorState("mine");
            sendFloor("mine");
          } else {
            setFloorState("theirs");
          }
        } else if (remoteSpeech) {
          // Speculative take: wait regardless of whether the other
          // side's claim message has arrived yet.
          setFloorState("theirs");
        }
      } else if (floorNow === "mine") {
        // I hold it. Silence alone does not hand it over — the
        // listener takes it once my turn's translation is
        // complete. Only the long-silence fallback hands over
        // from my side (I stopped long ago, no take arrived).
        if (now - lastLocalSpeechAtRef.current >= MODERATED_HOLDER_SILENCE_MS) {
          setFloorState("theirs");
          sendFloor("yours");
          lastRemoteSpeechAtRef.current = now;
        }
      } else {
        // They hold it; I wait, mic held. The handover is mine
        // to take — checked before the watchdog, in the same tick,
        // so a completed turn always pre-empts the repair.
        const remoteSilentMs = now - lastRemoteSpeechAtRef.current;
        const turnComplete =
          turnDoneRef.current && remoteSilentMs >= MODERATED_TAKE_SILENCE_MS;
        const maxTurn =
          remoteSpeechRunSinceRef.current > 0 &&
          now - remoteSpeechRunSinceRef.current >= maxTurnMs;
        if (turnComplete || maxTurn) {
          // Their turn is fully translated and heard (or they
          // talked past the safeguard) — my turn now.
          remoteSpeechRunSinceRef.current = 0;
          setFloorState("mine");
          sendFloor("take");
        } else if (
          remoteSpokeSinceFloorRef.current &&
          remoteSilentMs >= MODERATED_WATCHDOG_MS &&
          liveStateRef.current !== "speaking" &&
          now - lastTurnCompletedAtRef.current >= 1000 &&
          now - lastTurnActivityAtRef.current >= MODERATED_WATCHDOG_MS
        ) {
          // Lost-take repair only: they have been silent 4 s, no
          // turn is playing or just completed, AND no translation
          // text has arrived in 4 s either — so no turn is still
          // generating. (Without the activity guard the watchdog
          // could fire mid-translation on a long turn, whose
          // generation + voice-over outlasts 4 s of remote
          // silence.) The holder-must-have-spoken guard above is
          // what stops the post-handover ping-pong: after a
          // legitimate take the new holder has not spoken yet, so
          // the old holder (now waiting) must not free the floor
          // 4 s later and re-take it by speaking — the floor
          // stays theirs until they speak, and if they never do,
          // their own 12 s holder-silence fallback hands it
          // back. (0541b4c watchdog fix — the stamp on every
          // transition into "theirs" is what keeps this from
          // firing on a fresh handover on the next tick.)
          const queued =
            (window as unknown as { __CALL_LIVE_DEBUG__?: { queuedSpeech?: boolean } })
              .__CALL_LIVE_DEBUG__?.queuedSpeech === true;
          if (!queued) {
            setFloorState("open");
            sendFloor("open");
          }
        }
      }
    }, 200);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, callState, voiceMode, ensureLocalAnalyser]);

  // The mic gate, kept in step with the floor and the mode (an
  // effect below re-runs it on every floor / mode / mute change):
  // - sender side: while I wait in Moderated (floor "theirs") my
  //   local mic track is HELD — disabled at the source, so my
  //   audio never leaves this phone while the other side holds
  //   the floor. It composes with the user's own mute: the track
  //   is live only when neither is holding it.
  // - receiver side: while I hold the floor (floor "mine") my
  //   translation engine ignores incoming remote frames — the
  //   waiting side's audio never enters the pipeline (defence in
  //   depth for a raced floor message or a failed sender gate).
  // - voice-over: Translated-only and Moderated turns are
  //   uninterruptible — they play to completion (the bursts fix).
  const syncModeratedGates = useCallback(() => {
    const mode = voiceModeRef.current;
    const f = floorRef.current;
    const held = mode === "moderated" && f === "theirs";
    const track = localStreamRef.current?.getAudioTracks()[0];
    if (track) track.enabled = !mutedRef.current && !held;
    liveRef.current?.setRemoteInputAllowed(!(mode === "moderated" && f === "mine"));
    liveRef.current?.setUninterruptiblePlayback(mode === "translated" || mode === "moderated");
  }, []);

  useEffect(() => {
    syncModeratedGates();
  }, [floor, voiceMode, muted, syncModeratedGates]);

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
    // Call only: a plain voice call — no Live session at all, no
    // text, no translation. Every call site funnels through here,
    // so the mode check belongs here, not at each site.
    if (voiceModeRef.current === "call") return;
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
      // Four call modes: this phone's current choice (default Call
      // only — which never reaches here). The spoken translation is
      // on in Translated-only and Moderated, off in Text-only.
      // Mid-call switches go through setVoiceMode, which calls the
      // session's setter directly.
      speakTranslation: voiceModeRef.current !== "text",
      // Complete turns only (the bursts fix): in Translated-only
      // and Moderated a spoken turn plays to completion, never
      // cut off mid-sentence.
      uninterruptiblePlayback:
        voiceModeRef.current === "translated" || voiceModeRef.current === "moderated",
      // Moderated floor gate: while I hold the floor, the incoming
      // audio is the waiting side's and never enters the pipeline.
      remoteInputAllowed: !(voiceModeRef.current === "moderated" && floorRef.current === "mine"),
      // The gesture-created AudioContext — the session reuses it for
      // capture and playback (see unlockAudio). Never let the session
      // create a second context later: on iOS it would stay suspended
      // and the call would be silent while the pill says live.
      audioCtx: sharedAudioCtxRef.current ?? undefined,
      callbacks: {
        onState: (s) => {
          // Moderated handover signal: a turn's voice-over just
          // drained while I was waiting — the speaker's turn is
          // fully translated and heard, so my side may TAKE the
          // floor once they have then been silent for a short gap.
          // (The transition is tracked here, not from rendered
          // state — the engine can drain between renders.)
          const prev = prevLiveStateRef.current;
          prevLiveStateRef.current = s;
          if (prev === "speaking" && s === "listening") {
            if (voiceModeRef.current === "moderated" && floorRef.current === "theirs") {
              turnDoneRef.current = true;
              lastTurnCompletedAtRef.current = Date.now();
            }
          }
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
          if (text.trim()) {
            setHeardAny(true);
            // A turn is in flight — the Moderated watchdog must not
            // fire while the translation is still generating.
            lastTurnActivityAtRef.current = Date.now();
          }
          setHeardCaption(text);
        },
        onTranslatedText: (text) => {
          if (text.trim()) {
            lastSpokeAtRef.current = Date.now();
            // A turn is in flight — the Moderated watchdog must not
            // fire while the translation is still generating.
            lastTurnActivityAtRef.current = Date.now();
            // "Translation spoke" must mean spoken: in text-only
            // mode the text arrives but nothing speaks.
            if (voiceModeRef.current !== "text") setSpokeAny(true);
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
        // A recovery re-call landed: its stream replaces the current
        // one even when the current one is real (round 5). The old
        // path is dead or dying — the new pc is the live path now.
        const replacing = expectReplacementRef.current === true;
        if (!existingIsFake && !replacing) return; // real stream already driving the call
        if (isFake) return; // fake fallback already in place
        // The real stream arrived after the fake fallback (or after a
        // recovery re-call): swap to it (the fake track never ends,
        // so hangup detection and the translator must move to the
        // real track).
        expectReplacementRef.current = false;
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
      // A stream arriving proves the room was reached — any earlier
      // "could not reach that room" text is stale and must not sit
      // under a live call (round 7).
      setError("");
      // Arm the silence-fallback clock for this call.
      connectedAtRef.current = Date.now();
      lastSpokeAtRef.current = 0;
      setRawFallback(false);
      setAudioStuck(false);
      everHeardSoundRef.current = false;
      // A fresh stream restarts the RTP stall clock — the first
      // poll has not run yet, so the pair is not stalled.
      lastRemoteBytesGrowthAtRef.current = Date.now();
      prevRemoteBytesRef.current = 0;
      rtpDeltaRef.current = 0;
      rtpStalledRef.current = false;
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
          // The analyser must reach the destination to pull audio
          // on Safari — a graph that ends at the analyser can read
          // flat zeros even while RTP flows (round 7 follow-up:
          // "No sound arriving" must measure the real stream, not
          // a stalled graph). A zero-gain node keeps it silent
          // while making the graph live in every browser.
          const sink = ctx.createGain();
          sink.gain.value = 0;
          analyser.connect(sink);
          sink.connect(ctx.destination);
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
      // event alone cannot carry a hangup.) A track ending is only a
      // hangup when ICE is still healthy: after an ICE failure
      // PeerJS closes the connection itself, which closes the pc and
      // ends the track as a side effect — that is the local close
      // cascade, not the other person hanging up, so it recovers
      // instead of ending (round 5).
      for (const track of stream.getAudioTracks()) {
        track.onended = () => {
          if (tearingDownRef.current) return;
          if (remoteStreamRef.current !== stream) return; // superseded by a re-call swap
          if (screenRef.current === "calling" || screenRef.current === "waiting") {
            const ice = mediaIceRef.current;
            const iceBad = ice === "failed" || ice === "disconnected" || ice === "closed";
            if (byeReceivedRef.current || !iceBad) {
              endCall("The other person left the call.");
            } else {
              startRecoveryRef.current("track-ended");
            }
          }
        };
      }
      setCallState("connected");
      setScreen("calling");
      startTimer();
      // A stream arriving means the media path is live again — a
      // recovery re-call that delivered closes its episode (round 5).
      endRecoveryEpisodeRef.current();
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
      // A new connection means a new pc and new stats — the media
      // flow latch restarts at 0 bytes (round 7 follow-up).
      mediaFlowingRef.current = false;
      setMediaFlowing(false);
      // Round 10: the RTP growth/stall trackers restart with the pc.
      prevRemoteBytesRef.current = 0;
      rtpDeltaRef.current = 0;
      lastRemoteBytesGrowthAtRef.current = 0;
      rtpStalledRef.current = false;
      // Track the media ICE state for diagnostics (addEventListener —
      // never overwrite PeerJS's own oniceconnectionstatechange).
      const pc = (conn as unknown as { peerConnection?: RTCPeerConnection }).peerConnection;
      if (pc) {
        mediaPcRef.current = pc;
        // Round 8 — ICE candidate errors: record the last one
        // (reset per connection, like the media-flow latch). The
        // diagnostics line shows it when no relay was found, so the
        // next failed call reports WHY the relay did not answer
        // instead of only that it did not.
        iceCandidateErrorRef.current = null;
        setIceCandidateError(null);
        pc.addEventListener("icecandidateerror", (ev) => {
          if (mediaPcRef.current !== pc) return;
          const e = ev as unknown as {
            url?: unknown;
            errorCode?: unknown;
            errorText?: unknown;
          };
          const rec: IceCandidateErrorInfo = {
            url: typeof e.url === "string" ? e.url : "",
            errorCode: typeof e.errorCode === "number" ? e.errorCode : null,
            errorText: typeof e.errorText === "string" ? e.errorText : "",
          };
          iceCandidateErrorRef.current = rec;
          setIceCandidateError(rec);
        });
        // addEventListener — never overwrite PeerJS's own
        // oniceconnectionstatechange (it closes the connection on
        // ICE "failed"). The ref is the synchronous copy the
        // close/error classifiers read (React state lags a render).
        // Ignore state changes from a pc this connection has been
        // superseded by a re-call (round 5) — the abandoned pc must
        // not drive the flap logic.
        const trackIce = () => {
          if (mediaPcRef.current !== pc) return;
          // Test-only: while the suite drives the ICE state
          // (iceDriven), the real pc must not overwrite it — the
          // pair completing mid-flap would otherwise heal the
          // driven "disconnected" before the re-call fires.
          const driven = (
            window as unknown as { __BHASHACALL_TEST__?: { iceDriven?: boolean } }
          ).__BHASHACALL_TEST__?.iceDriven;
          if (driven) return;
          mediaIceRef.current = pc.iceConnectionState;
          setMediaIce(pc.iceConnectionState);
        };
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
        if (tearingDownRef.current) return;
        if (conn !== mediaConnRef.current) return; // superseded by a re-call
        if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
        if (callStateRef.current !== "connected" && !everConnectedRef.current) return; // setup failure — the pre-connect ICE effect governs
        // A close is never, by itself, a hangup (round 5): it fires
        // when PeerJS closes the connection on an ICE failure, when
        // the server reports the peer gone (LEAVE — which is also
        // what a tab reload looks like), and when the far side hangs
        // up. The hangup is delivered by the explicit bye and by the
        // remote track ending — both of which end the call at once —
        // so a close only ever starts recovery here. Ending on it
        // would kill the call on every reload.
        startRecoveryRef.current("media-close");
      });
      conn.on("error", () => {
        if (tearingDownRef.current) return;
        if (conn !== mediaConnRef.current) return; // superseded by a re-call
        if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
        // PeerJS emits an error (then closes the connection) when ICE
        // fails — that is the flap path, not a hangup. The close that
        // follows classifies it; start recovery here so the re-call
        // is already queued. Before the call ever connects an error
        // is a setup failure, as before.
        if (callStateRef.current === "connected" || everConnectedRef.current) {
          startRecoveryRef.current("media-error");
        } else {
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
        // Round 11: answer with the CURRENT mic — a Bluetooth swap
        // before connect (devicechange while waiting) replaces
        // localStreamRef, and the stale parameter would answer with
        // the dead track.
        const liveStream = localStreamRef.current ?? localStream;
        incoming.answer(liveStream);
        wireMediaConn(incoming);
        try {
          const peer = peerRef.current;
          if (peer) {
            const back = peer.call(incoming.peer, liveStream, {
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
      // Recovery re-call (round 5): a second media call from the
      // SAME peer while the call is up is the other side re-placing
      // the call after an ICE flap — accept it as a replacement
      // instead of closing it. The return call (host -> joiner, for
      // the language handshake) arrives BEFORE the call is connected
      // and is not a re-call, so it still takes the close path below.
      // A rejoin also flags recall:true in its metadata (round 5):
      // it is the same peer even if its id had to change because the
      // old registration had not expired yet. A third caller —
      // neither the same peer nor a recall — is closed, as before.
      const metaRecall = (incoming.metadata as { recall?: unknown } | undefined)?.recall === true;
      if (
        (incoming.peer === mediaConnRef.current.peer || metaRecall) &&
        (callStateRef.current === "connected" ||
          everConnectedRef.current ||
          reconnectingRef.current)
      ) {
        expectReplacementRef.current = true;
        incoming.answer(localStreamRef.current ?? localStream);
        wireMediaConn(incoming);
        return;
      }
      // Round 7 follow-up (Nov 30, 4:37 p.m. test — both phones on
      // mobile data, Wi-Fi off): the host showed "Call connected •
      // Audio: direct" while hearing NOTHING, and the joiner was
      // stuck "still connecting" — the host's pair was a dead first
      // attempt (its joiner had gone) and the live retry was closed
      // here as a "third caller". A retry must replace a connection
      // that is carrying no media. Dead = no RTP bytes ever arrived
      // on the current pc, or the remote track ended, or ICE is
      // disconnected/failed/closed. Round 10: the latch alone is
      // not enough — a first attempt can deliver a few bytes and
      // then die, leaving the latch true on a dead pair — so no
      // RTP growth for 10 s (rtpStalled) is dead too. Host-only: on
      // the joiner side an incoming call with no media yet is the
      // host's return call (language handshake), which must still
      // be closed.
      // (In the first ~2 s of a healthy call no bytes have been
      // polled yet, so a second caller in that window also replaces
      // the first — acceptable: the first attempt had carried no
      // media yet, and a retry is far likelier than a third caller
      // in a two-person call.)
      const remoteTrack = remoteStreamRef.current?.getAudioTracks()[0];
      const currentDead =
        rtpStalledRef.current ||
        !mediaFlowingRef.current ||
        remoteTrack?.readyState === "ended" ||
        mediaIceRef.current === "disconnected" ||
        mediaIceRef.current === "failed" ||
        mediaIceRef.current === "closed";
      if (roleRef.current === "host" && currentDead) {
        expectReplacementRef.current = true;
        incoming.answer(localStreamRef.current ?? localStream);
        wireMediaConn(incoming);
        return;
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
      isHostRef.current = isHost;
      const pc = (conn as unknown as { peerConnection?: RTCPeerConnection }).peerConnection;
      const trackIce = () => {
        const dc = (conn as unknown as { dataChannel?: RTCDataChannel }).dataChannel;
        setDataDebug({
          ice: pc?.iceConnectionState ?? null,
          dc: dc?.readyState ?? null,
        });
      };
      if (pc) {
        // addEventListener — never overwrite PeerJS's own
        // oniceconnectionstatechange (round 7 follow-up): the
        // negotiator emits the "connection-closed" error the app
        // classifies, and overwriting it silently killed the whole
        // data-error path — the suite's killDataConn close fired no
        // error at all, which is why check 29b timed out. The media
        // connection already uses addEventListener for the same
        // reason; the data connection must too.
        pc.addEventListener("iceconnectionstatechange", trackIce);
        trackIce();
      }
      conn.on("open", () => {
        setDataReady(true);
        trackIce();
        dataConnOpenCountRef.current += 1;
        // A RE-open is a natural turn boundary: the floor opens on
        // both sides (each side resets on its own re-open, so no
        // message is needed to converge). A FIRST open is not: it
        // can land seconds after connect — after a floor was taken
        // and a turn is mid-translation — and resetting then would
        // clobber the live floor and clear turnDone, killing a
        // handover that was about to fire. (Round 8: the 33b take
        // timed out exactly this way when the VM's ICE finally
        // opened the channel mid-turn.)
        if (dataConnOpenCountRef.current > 1) setFloorState("open");
        // A mode switch made while the channel was down goes out
        // now — until then the other side stayed on its mode (the
        // fallback; modes can diverge while the channel is down).
        // Nothing is sent on a first open with no pending switch:
        // both sides broadcasting their mode on open would swap
        // them instead of converging them.
        if (pendingModeRef.current) {
          const m = pendingModeRef.current;
          pendingModeRef.current = null;
          sendMode(m, modeStampRef.current);
        }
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
        if (isFloorMessage(data)) {
          // Moderated mode: the other side's floor claim / handover.
          applyFloorMessage(data.state);
        } else if (isModeMessage(data)) {
          // Mode sync: a switch on the other phone applies here
          // too, with a "They switched to …" notice.
          applyModeMessageRef.current(data);
        } else if (isHelloMessage(data)) {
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
        if (conn !== dataConnRef.current) return; // superseded by a rejoin
        // The data channel has its own peer connection and can flap
        // on its own — its close is not a hangup. Only an explicit
        // bye ends the call; the media path (and the recovery around
        // it) governs the call lifetime (round 5).
        setDataReady(false);
      });
      conn.on("error", () => {
        /* media path carries the call; data errors alone are not fatal */
      });
      // TEST ONLY (round 7): drive a REAL DataConnection error, so
      // the suite can prove the call screen survives it. PeerJS
      // emits the error when send() is called before the channel
      // opens ("not-open") — the same conn.on("error") path an ICE
      // failure (negotiation-failed / connection-closed) takes.
      // Closing the data pc cannot drive it: Chrome does not
      // dispatch iceconnectionstatechange on close(), so the
      // negotiator's "connection-closed" never fires from a local
      // close (proven with a probe Nov 30 — the pc reaches state
      // "closed" with no event at all). The send is deferred 500 ms
      // so joinCall's own error handler (registered after
      // wireDataConn) is in place first, and guarded on !conn.open
      // so a channel that did open is never spammed. Production
      // never sets this flag.
      const testHook = (
        window as unknown as { __BHASHACALL_TEST__?: { failDataConn?: boolean } }
      ).__BHASHACALL_TEST__;
      if (testHook?.failDataConn) {
        setTimeout(() => {
          try {
            if (!conn.open) conn.send({ type: "hello", lang: myLangRef.current });
          } catch {
            /* send on a closing connection */
          }
        }, 500);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [maybeStartTranslator],
  );

  const teardown = useCallback(() => {
    tearingDownRef.current = true;
    endRecoveryEpisodeRef.current();
    clearSession();
    stopTimer();
    // Privacy rule (Nov 30): no record of the call survives it —
    // the elapsed time is cleared with the captions, so nothing
    // about the ended call lingers in state.
    setElapsed(0);
    endLive();
    if (dataConnRef.current) {
      try {
        dataConnRef.current.close();
      } catch {
        /* ignore */
      }
      dataConnRef.current = null;
    }
    dataConnOpenCountRef.current = 0;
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
    // Round 11: release the sticky play-and-record session so
    // playback after the call is not degraded, and reset the
    // mic-swap trackers with the call.
    releaseRecordAudioSession();
    micSwapInFlightRef.current = false;
    micSwapCountRef.current = 0;
    lastMicSwapAtRef.current = 0;
    micSilentSinceRef.current = 0;
    silentSwapCountRef.current = 0;
    setMicSwaps(0);
    setMicSession("auto");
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
    iceCandidateErrorRef.current = null;
    setIceCandidateError(null);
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
    icePairRef.current = null;
    mediaFlowingRef.current = false;
    setMediaFlowing(false);
    // Round 10: the RTP growth/stall trackers and the kick count
    // die with the call; the diagnostics line resets with them.
    prevRemoteBytesRef.current = 0;
    rtpDeltaRef.current = 0;
    lastRemoteBytesGrowthAtRef.current = 0;
    rtpStalledRef.current = false;
    lastAudioKickAtRef.current = 0;
    audioKickCountRef.current = 0;
    lastLocalSoundAtRef.current = 0;
    setAudioKicks(0);
    setMediaDiag({
      mic: "—",
      rtpBytes: 0,
      rtpDelta: 0,
      rtpStalled: false,
      rxTrack: "none",
      play: "none",
      playMuted: false,
      localRms: 0,
      micLabel: "",
    });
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
    mediaIceRef.current = null;
    setDataReady(false);
    setDataDebug({ ice: null, dc: null });
    setMuted(false);
    setTranslatedCaption("");
    setHeardCaption("");
    // Moderated mode: the floor dies with the call.
    floorRef.current = "open";
    setFloor("open");
    turnDoneRef.current = false;
    lastTurnCompletedAtRef.current = 0;
    lastTurnActivityAtRef.current = 0;
    remoteSpeechRunSinceRef.current = 0;
    remoteSpokeSinceFloorRef.current = false;
    lastFloorSentRef.current = null;
    // Mode sync: a switch notice must not outlive the call, and a
    // pending switch for a dead channel dies with it.
    if (modeNoticeTimerRef.current) {
      clearTimeout(modeNoticeTimerRef.current);
      modeNoticeTimerRef.current = null;
    }
    setModeNotice(null);
    pendingModeRef.current = null;
    lastModeSentRef.current = null;
    modeStampRef.current = 0;
    if (localAnalyserSourceRef.current) {
      try {
        localAnalyserSourceRef.current.disconnect();
      } catch {
        /* ignore */
      }
      localAnalyserSourceRef.current = null;
    }
    localAnalyserRef.current = null;
    lastLocalSpeechAtRef.current = 0;
    lastRemoteSpeechAtRef.current = 0;
  }, [endLive, releaseRecordAudioSession, stopTimer]);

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

  // ICE-flap recovery (round 5). The old code ended the call 5 s
  // after ICE "disconnected" — but consent freshness expires after
  // ~15 s (RFC 8445), so a frozen tab (user switched apps to share
  // the link) surfaces as "disconnected" then "failed", and PeerJS
  // closes the media connection itself on "failed". One flap killed
  // the call and reported it as a hangup. Now a flap starts a
  // recovery episode: the call stays up, the media call is re-placed,
  // and the call only ends if nothing comes back within the grace.
  const endCallRef = useRef(endCall);
  endCallRef.current = endCall;

  const setReconnectingBoth = useCallback((v: boolean) => {
    reconnectingRef.current = v;
    setReconnecting(v);
  }, []);

  /** Close the recovery episode (ICE good again, or a replacement
   * stream arrived). The per-call record is cleared only on a clean
   * recovery — the end timer is armed once, at the first flap. */
  const endRecoveryEpisode = useCallback(() => {
    const rec = recoveryRef.current;
    if (rec) {
      if (rec.recallTimer) clearTimeout(rec.recallTimer);
      if (rec.endTimer) clearTimeout(rec.endTimer);
    }
    recoveryRef.current = null;
    setReconnectingBoth(false);
  }, [setReconnectingBoth]);
  endRecoveryEpisodeRef.current = endRecoveryEpisode;

  /** Re-place the media call after a flap. PeerJS has no ICE-restart
   * renegotiation path (it never listens for negotiationneeded), so
   * the recovery is a fresh media call to the same peer — the other
   * side accepts it as a replacement (see handleIncomingCall). */
  const attemptRecall = useCallback(() => {
    const rec = recoveryRef.current;
    if (!rec || !rec.episodeActive || tearingDownRef.current) return;
    if (rec.recalls >= ICE_MAX_RECALLS_PER_CALL) return;
    const peer = peerRef.current;
    const target = mediaConnRef.current?.peer;
    const stream = localStreamRef.current;
    if (!peer || peer.destroyed || !target || !stream) return;
    if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
    rec.recalls++;
    totalRecallsRef.current++;
    // Signaling first: if the socket died while the tab was frozen,
    // the peer id is unregistered and an offer has nowhere to go
    // (PeerJS drops sends on a dead socket). Re-register, then place
    // the call once the socket is open again.
    let placed = false;
    const placeOnce = () => {
      if (placed) return;
      placed = true;
      if (!recoveryRef.current || !recoveryRef.current.episodeActive || tearingDownRef.current) return;
      if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
      const p = peerRef.current;
      const t = mediaConnRef.current?.peer;
      const s = localStreamRef.current;
      if (!p || p.destroyed || !t || !s) return;
      expectReplacementRef.current = true;
      try {
        // recall:true flags the re-call as the same peer (round 5):
        // the far side accepts it as a replacement even if the peer
        // id changed since the call started.
        const rec2 = p.call(t, s, { metadata: { lang: myLangRef.current, recall: true } });
        wireMediaConn(rec2);
      } catch {
        /* the grace timer governs the end */
      }
    };
    let socketWasDown = false;
    try {
      if (peer.disconnected) {
        peer.reconnect();
        socketWasDown = true;
      }
    } catch {
      /* the grace timer governs the end */
    }
    if (socketWasDown) {
      try {
        peer.once("open", () => setTimeout(placeOnce, 100));
      } catch {
        /* fall through to the timeout */
      }
      setTimeout(placeOnce, 2500);
    } else {
      placeOnce();
    }
  }, [wireMediaConn]);

  const startRecovery = useCallback(
    (reason: string) => {
      if (tearingDownRef.current) return;
      if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
      // A recovery episode means the call is live and being retried
      // — a stale "room unreachable" banner under "Reconnecting…"
      // would be a contradiction (round 7).
      setError("");
      // Signaling first: a dead socket unregisters the peer id, so
      // no re-call can reach us until it is back.
      try {
        const peer = peerRef.current;
        if (peer && !peer.destroyed && peer.disconnected) peer.reconnect();
      } catch {
        /* the recall attempt retries it */
      }
      if (recoveryRef.current?.episodeActive) return; // already recovering
      const rec = {
        firstFlapAt: Date.now(),
        recalls: recoveryRef.current?.recalls ?? 0,
        recallTimer: null as ReturnType<typeof setTimeout> | null,
        endTimer: null as ReturnType<typeof setTimeout> | null,
        episodeActive: true,
      };
      recoveryRef.current = rec;
      setReconnectingBoth(true);
      // Give ICE a moment to self-recover (a sub-second blip needs
      // no re-call), then re-place the media call, with a little
      // jitter so both sides do not re-call at the same instant.
      rec.recallTimer = setTimeout(
        () => attemptRecall(),
        ICE_RECOVERY_ATTEMPT_MS + Math.floor(Math.random() * 1500),
      );
      // One grace per call, armed at the FIRST flap: if nothing has
      // come back by then, end honestly. Re-checks the state at fire
      // time — a recovery that landed in the meantime just closes
      // the episode instead of ending the call.
      const hookGrace = (
        window as unknown as { __BHASHACALL_TEST__?: { iceGraceMs?: number } }
      ).__BHASHACALL_TEST__?.iceGraceMs;
      const grace =
        typeof hookGrace === "number" && hookGrace > 0 ? hookGrace : ICE_RECOVERY_GRACE_MS;
      rec.endTimer = setTimeout(() => {
        if (recoveryRef.current !== rec) return;
        if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
        endRecoveryEpisode();
        // The episode is still active: in 30 s no re-call delivered
        // a stream and ICE never came back to connected — the media
        // path has not come back, so this is a sustained failure.
        // The ICE state itself cannot be the test (round 5 fix):
        // when the peer vanishes before a pair is ever nominated,
        // ICE sits at "checking" forever — it never turns bad, yet
        // nothing can flow. A landed recovery closes the episode
        // first (a stream arrival, or ICE back to connected), so an
        // episode still active here means nothing landed.
        if (screenRef.current === "calling") {
          endCallRef.current(
            "The call dropped — the connection didn't come back. Try again.",
          );
          return;
        }
        // Waiting screen (no media yet): only a still-dead socket
        // ends the wait — a recovered socket means keep waiting for
        // the joiner to arrive.
        const p = peerRef.current;
        const socketDown = !p || p.destroyed || p.disconnected;
        if (socketDown) {
          endCallRef.current(
            "The call dropped — the connection didn't come back. Try again.",
          );
        }
      }, grace);
      void reason; // the reason is for diagnostics; the behaviour is the same
    },
    [attemptRecall, endRecoveryEpisode, setReconnectingBoth],
  );
  startRecoveryRef.current = startRecovery;

  useEffect(() => {
    if (screen !== "calling" && screen !== "waiting") return;
    if (callState !== "connected" && !everConnectedRef.current) return;
    if (mediaIce === "connected" || mediaIce === "completed") {
      // ICE self-healed after a brief freeze — close the episode.
      endRecoveryEpisode();
      return;
    }
    if (mediaIce !== "disconnected" && mediaIce !== "failed" && mediaIce !== "closed") return;
    startRecovery(`ice-${mediaIce}`);
  }, [mediaIce, screen, callState, endRecoveryEpisode, startRecovery]);

  // iOS freezes the tab's JS when it is backgrounded (e.g. while the
  // user shares the link in WhatsApp) — the PeerJS socket dies and
  // ICE consent stops. On return, re-register the peer id and run
  // recovery if the media path is down. A reload (pageshow from the
  // back/forward cache) restores via the saved session instead.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
      const peer = peerRef.current;
      try {
        if (peer && !peer.destroyed && peer.disconnected) peer.reconnect();
      } catch {
        /* recovery owns the outcome */
      }
      if (sharedAudioCtxRef.current?.state === "suspended") {
        void sharedAudioCtxRef.current.resume().catch(() => undefined);
      }
      const ice = mediaIceRef.current;
      if (ice === "disconnected" || ice === "failed" || ice === "closed") {
        startRecoveryRef.current("visible");
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onVisible);
    };
  }, []);

  // Service-worker takeover (round 6): when a new SW takes over
  // after a deploy (v1 -> v2), the already-loaded page still runs
  // the OLD chunks — reload once so the fresh document + chunks
  // load. The v2 SW uses skipWaiting + clients.claim, so
  // controllerchange fires promptly after the update is found.
  // Never yank a live call: the running page's JS is already loaded
  // and working — the fresh code loads on the next navigation. So
  // the reload fires only from the home screen. And only when a
  // controller already existed at attach (a first install has none
  // — its document is already fresh, and a reload would just flash).
  useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    if (process.env.NODE_ENV !== "production") return;
    let reloaded = false;
    const hadController = navigator.serviceWorker.controller !== null;
    const onControllerChange = () => {
      if (!hadController || reloaded) return;
      if (screenRef.current !== "home") return;
      reloaded = true;
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
    return () => {
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
    };
  }, []);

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
          `Couldn't connect the audio — ${audioBlockedAdvice(!icePairRef.current?.hasRelay)}`,
        );
      }
    }, 5000);
    return () => clearTimeout(t);
  }, [mediaIce, screen, callState]);
  // Teardown on unmount. NOTE (round 5): there is deliberately NO
  // bye on beforeunload. A tab reload fires beforeunload, and a bye
  // would make the other side end the call at once — exactly the
  // failure a reload-restore is supposed to survive. A graceful
  // hangup still sends bye explicitly from the End button; a tab
  // going away (close or reload) looks like a network flap to the
  // other side, and the recovery grace decides: a rejoin within the
  // grace resumes the call, a tab that never comes back ends it
  // after 30 s with the honest "didn't come back" message.
  useEffect(() => {
    return () => {
      teardown();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const getMic = useCallback(async (): Promise<MediaStream | null> => {
    // Round 11 — initial acquisition with a Bluetooth mic already
    // connected (the reported bug: AirPods on before the call, mic
    // silent from the start). Two things, both cheap:
    // (a) kick the audio session BEFORE the grant too — MDN's own
    // example sets play-and-record before getUserMedia, and the
    // post-grant kick below stays (kody-video: before works ~half
    // the time, after is the reliable one; both together is the
    // best-effort maximum). Note on enumeration: on iOS
    // enumerateDevices exposes a single opaque "default" input,
    // so there is no AirPods deviceId to select — the default
    // input follows the OS audio session, which is what the kick
    // influences (WebKit 211192).
    // (b) constraint fallback — Safari iOS handles
    // echoCancellation/noiseSuppression inconsistently with an
    // HFP (Bluetooth hands-free) mic; if the processed grant
    // fails, retry plain {audio:true} before giving up.
    engageRecordAudioSession();
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (e) {
        const name = e instanceof Error ? e.name : "";
        setError(
          name === "NotAllowedError" || name === "SecurityError"
            ? "Microphone blocked — allow the mic for this site in your browser settings, then try again."
            : "Could not open the microphone on this device.",
        );
        return null;
      }
    }
    localStreamRef.current = stream;
    // Post-grant kick — the documented re-route nudge.
    setMicSession(engageRecordAudioSession());
    return stream;
  }, [engageRecordAudioSession]);

  /**
   * Mic re-acquisition (round 11): swap the live mic track without
   * dropping the call. The new track is pushed into the live
   * PeerConnection with replaceTrack (no renegotiation, no re-call);
   * if the call is not placed yet, the swapped stream is what the
   * next answer/call uses (handleIncomingCall prefers the ref).
   * The old track is stopped only after the swap lands, so a failed
   * swap leaves the working mic untouched. A "silent" swap uses
   * relaxed constraints on the second attempt of the same episode —
   * Safari iOS handles echoCancellation/noiseSuppression
   * inconsistently with an HFP (Bluetooth hands-free) mic, and
   * plain {audio:true} is the most compatible grant.
   */
  const reacquireMic = useCallback(
    async (reason: "devicechange" | "silent"): Promise<boolean> => {
      if (tearingDownRef.current || micSwapInFlightRef.current) return false;
      const oldStream = localStreamRef.current;
      const oldTrack = oldStream?.getAudioTracks()[0];
      if (!oldStream || !oldTrack) return false;
      micSwapInFlightRef.current = true;
      try {
        const relaxed = reason === "silent" && silentSwapCountRef.current >= 1;
        // Round 11: route the new grant to the current input —
        // same before-grant kick as getMic (see there).
        engageRecordAudioSession();
        let next: MediaStream | null = null;
        try {
          next = await navigator.mediaDevices.getUserMedia(
            relaxed
              ? { audio: true }
              : { audio: { echoCancellation: true, noiseSuppression: true } },
          );
        } catch {
          if (!relaxed) {
            try {
              next = await navigator.mediaDevices.getUserMedia({ audio: true });
            } catch {
              next = null;
            }
          }
        }
        if (!next) return false;
        const newTrack = next.getAudioTracks()[0];
        if (!newTrack) {
          for (const t of next.getTracks()) {
            try {
              t.stop();
            } catch {
              /* ignore */
            }
          }
          return false;
        }
        // The new grant re-routes capture on iOS (AirPods) — same
        // kick as the first grant.
        setMicSession(engageRecordAudioSession());
        // Swap the track into the live connection first; only then
        // retire the old stream, so a failed swap is invisible.
        const pc = mediaPcRef.current;
        const sender = pc
          ?.getSenders()
          .find((s) => s.track === oldTrack || s.track?.kind === "audio");
        if (sender) {
          try {
            await sender.replaceTrack(newTrack);
          } catch {
            for (const t of next.getTracks()) {
              try {
                t.stop();
              } catch {
                /* ignore */
              }
            }
            return false;
          }
        }
        try {
          oldTrack.stop();
        } catch {
          /* ignore */
        }
        localStreamRef.current = next;
        // The local level meter reads from the old stream — rebuild
        // it from the new one on the next tick.
        if (localAnalyserSourceRef.current) {
          try {
            localAnalyserSourceRef.current.disconnect();
          } catch {
            /* ignore */
          }
          localAnalyserSourceRef.current = null;
        }
        localAnalyserRef.current = null;
        lastLocalSoundAtRef.current = 0;
        // The new track inherits the mute / Moderated-hold gates.
        syncModeratedGates();
        if (reason === "silent") silentSwapCountRef.current += 1;
        lastMicSwapAtRef.current = Date.now();
        micSilentSinceRef.current = 0;
        micSwapCountRef.current += 1;
        setMicSwaps(micSwapCountRef.current);
        return true;
      } finally {
        micSwapInFlightRef.current = false;
      }
    },
    [engageRecordAudioSession, syncModeratedGates],
  );
  reacquireMicRef.current = reacquireMic;

  // Round 11 — Bluetooth route change (AirPods connect/disconnect
  // mid-call): iOS fires devicechange; re-acquire the mic so the
  // new route is actually captured. Debounced — a route change
  // fires several notifications in a row (WebKit's own device
  // manager debounces the same way). No mic yet (home screen) =
  // no-op; the next getMic picks the new default.
  useEffect(() => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.addEventListener) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onDeviceChange = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (!localStreamRef.current) return;
        if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
        void reacquireMicRef.current("devicechange");
      }, 800);
    };
    navigator.mediaDevices.addEventListener("devicechange", onDeviceChange);
    return () => {
      navigator.mediaDevices.removeEventListener("devicechange", onDeviceChange);
      if (timer) clearTimeout(timer);
    };
  }, []);

  const createCall = useCallback(async (codeOverride?: string, attempt = 0) => {
    // A previous peer left registered answers stale rooms (round 7
    // follow-up): creating a second call without destroying the
    // first leaves the old peer id live on the server, so a joiner
    // dialing the old room still reaches a peer whose screen has
    // moved on — the host's screen can then show a stale pair while
    // the live joiner never completes. Tear it down first; the fresh
    // call re-saves its own session when the screen changes.
    teardown();
    unlockAudio(); // gesture-time unlock for iOS Safari
    tearingDownRef.current = false;
    setError("");
    const stream = await getMic();
    if (!stream) return;
    // A rejoin reuses the saved room code (the peer id is derived
    // from it, so the joiner can reach the same room); a fresh call
    // makes a new one.
    const code = codeOverride ?? makeRoomCode();
    roleRef.current = "host";
    setRoomCode(code);
    // The room rides in the URL too (round 5): a tab reload keeps
    // the code, and the saved session restores the rest. Round 6:
    // &host=1 marks the HOST's own tab, so a reload of that tab
    // restores as host — but only together with a matching stored
    // host session (host-only restore rule, Nov 30: the flag alone
    // proves nothing). The share link never carries it — a joiner
    // opening it must get the one-question screen, not a host
    // restore.
    try {
      window.history.replaceState(null, "", `/?room=${code}&hostLang=${myLangRef.current}&host=1`);
    } catch {
      /* history unavailable — the session still restores */
    }
    setCallState("connecting");
    setScreen("waiting");
    const peer = await createPeer(hostPeerId(code), peerConfigRef.current ?? undefined);
    peerRef.current = peer;
    peer.on("open", () => {
      // A reconnect re-firing "open" mid-call must not knock the
      // call back to "connecting".
      if (callStateRef.current === "connected") return;
      setCallState("connecting");
    });
    peer.on("connection", (conn) => {
      wireDataConn(conn, true);
    });
    peer.on("call", (incoming) => handleIncomingCall(incoming, stream));
    peer.on("error", (err: unknown) => {
      const type = (err as { type?: string })?.type ?? "";
      if (type === "unavailable-id") {
        // Rejoining a room whose old registration has not expired
        // on the server yet — retry once with the same code before
        // giving up (round 5).
        if (codeOverride && attempt === 0) {
          try {
            peer.destroy();
          } catch {
            /* ignore */
          }
          peerRef.current = null;
          if (localStreamRef.current) {
            for (const t of localStreamRef.current.getTracks()) {
              try {
                t.stop();
              } catch {
                /* ignore */
              }
            }
            localStreamRef.current = null;
          }
          setTimeout(() => void createCall(codeOverride, 1), 2500);
          return;
        }
        setError("That room code is busy — tap Create again for a new one.");
        teardown();
        setScreen("home");
      } else if (type === "peer-unavailable") {
        // Host side: the joiner is gone; keep waiting.
      } else if (type === "network" || type === "socket-error" || type === "server-error") {
        // A dead socket mid-call is a flap, not a failure: recover
        // (re-register the peer id) instead of tearing the call
        // down. Before any call exists it is a setup failure.
        if (reconnectingRef.current) return;
        if (screenRef.current === "calling" || screenRef.current === "waiting") {
          startRecoveryRef.current("peer-network");
          return;
        }
        setError("Could not reach the call server. Check your connection and try again.");
        teardown();
        setScreen("home");
      }
    });
  }, [getMic, handleIncomingCall, teardown, unlockAudio, wireDataConn]);

  const joinCall = useCallback(
    async (codeOverride?: string, peerIdOverride?: string, attempt = 0) => {
      // Same stale-peer rule as createCall (round 7 follow-up): a
      // double-tap on a language card must not leave two live
      // joiner peers — the first one's continuation stalls harmlessly
      // (a destroyed peer never opens) and the second owns the call.
      teardown();
      unlockAudio(); // gesture-time unlock for iOS Safari
      tearingDownRef.current = false;
      const code = (codeOverride ?? joinCode).trim().toLowerCase();
      if (!isValidRoomCode(code)) {
        setError("Enter the 6-character room code from the other person.");
        return;
      }
      setError("");
      const stream = await getMic();
      if (!stream) return;
      roleRef.current = "joiner";
      setRoomCode(code);
      setCallState("connecting");
      setScreen("calling");
      // A rejoin re-registers with the SAME peer id (round 5) so the
      // host recognises the re-call as the same peer. If the old
      // registration has not expired yet, retry once with a fresh id.
      const peer = await createPeer(peerIdOverride ?? makeJoinerId(), peerConfigRef.current ?? undefined);
      peerRef.current = peer;
      const hostId = hostPeerId(code);
      // Incoming calls: the host's return call, which carries the host's
      // language in its metadata. Without this the joiner would never
      // learn the host's language when the data channel cannot open.
      peer.on("call", (incoming) => handleIncomingCall(incoming, stream));
      peer.on("open", () => {
        // A reconnect re-firing "open" mid-call must not place a second
        // media call — the recovery re-call (attemptRecall) owns that.
        // Only place the call when there is no live one yet.
        if (
          mediaConnRef.current &&
          (callStateRef.current === "connected" || reconnectingRef.current)
        ) {
          return;
        }
        const conn = peer.connect(hostId, { reliable: true });
        wireDataConn(conn, false);
        // Place the media call immediately, in parallel with the data
        // channel — the call must not wait for the data channel to open.
        // The language handshake rides on the call metadata both ways;
        // the translator starts once both the remote stream and the
        // peer's language are known. A rejoin flags recall:true so the
        // host accepts it as the same peer even if the id had to change
        // (round 5).
        const call = peer.call(hostId, stream, {
          metadata: { lang: myLangRef.current, ...(peerIdOverride ? { recall: true } : {}) },
        });
        wireMediaConn(call);
        conn.on("error", () => {
          // A data-connection error is NOT a room failure (round 7):
          // the data channel has its own peer connection, and its
          // ICE can fail — no relay, no direct path — while the
          // media call is already placed and the room demonstrably
          // reached (signaling worked, the media call went out, the
          // language handshake rides the media path). The data
          // channel is best-effort — wireDataConn's own error
          // handler is a no-op for the same reason — so a data
          // error while a media connection exists is ignored and
          // the media path (ICE effects, audio-stuck note) governs
          // the outcome. Only when no media connection was ever
          // placed is this a setup failure.
          dataConnErrorsRef.current++;
          if (reconnectingRef.current) return;
          if (mediaConnRef.current) return;
          setError("Could not reach that room — check the code and try again.");
          teardown();
          setScreen("home");
        });
      });
      peer.on("error", (err: unknown) => {
        const type = (err as { type?: string })?.type ?? "";
        if (type === "unavailable-id") {
          // Rejoining with a peer id whose old registration has not
          // expired on the server yet — retry once with a fresh id
          // (round 5). The re-call still carries recall:true, so the
          // host accepts it as the same peer.
          if (peerIdOverride && attempt === 0) {
            try {
              peer.destroy();
            } catch {
              /* ignore */
            }
            peerRef.current = null;
            setTimeout(() => void joinCall(codeOverride, undefined, 1), 2500);
            return;
          }
          setError("Could not reach that room — check the code and try again.");
          teardown();
          setScreen("home");
        } else if (type === "peer-unavailable") {
        // During recovery a failed re-call to a gone peer is not a
        // setup failure — the grace timer governs the end.
        if (reconnectingRef.current) return;
        setError("Nobody is waiting in that room yet — check the code with the other person.");
        teardown();
        setScreen("home");
      } else if (type === "network" || type === "socket-error" || type === "server-error") {
        // A dead socket mid-call is a flap, not a failure: recover
        // (re-register the peer id) instead of tearing the call
        // down. Before any call exists it is a setup failure.
        if (reconnectingRef.current) return;
        if (screenRef.current === "calling" || screenRef.current === "waiting") {
          startRecoveryRef.current("peer-network");
          return;
        }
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

  /**
   * Four call modes (user, Nov 30, confirmed; default Call only):
   * switch between Call only (a plain voice call — the Live
   * session stops, no text, no translation), Text only (raw
   * voice + text, no voice-over — the fallback when the spoken
   * translation sounds off), Translated only (text + voice-over,
   * raw voice muted entirely — the clean mode when both sides talk
   * at once) and Moderated (turn-taking with a real mic handover,
   * translated-only audio).
   * SHARED, not per-phone (user, Nov 30): a switch made here is
   * broadcast over the data channel and applies on the other
   * phone too (opts.broadcast false only when applying a switch
   * that arrived from the other side — otherwise the two phones
   * would echo it back and forth). Switching into or out of Call
   * only stops / (re)starts the Live session here; the same
   * switch, applied on the other side, does the same there.
   * The engine's spoken-translation and floor gates follow the
   * mode at once; the raw-audio duck follows the translation
   * state. Call only never ducks — nothing speaks.
   */
  const setVoiceMode = useCallback(
    (mode: VoiceMode, opts?: { broadcast?: boolean }) => {
      const prev = voiceModeRef.current;
      voiceModeRef.current = mode;
      setVoiceModeState(mode);
      if (mode === "call") {
        // Plain voice call: stop the Live session and clear any
        // stale translation so nothing lingers on screen.
        endLive();
        setTranslatedCaption("");
        setHeardCaption("");
        rawFallbackRef.current = false;
        setRawFallback(false);
      } else {
        // Voice-over on in Translated-only and Moderated, off in
        // Text-only.
        liveRef.current?.setSpeakTranslation(mode !== "text");
        // Leaving Call only for a translation mode: (re)start the
        // session. A no-op until the remote stream / peer language
        // is in — the onRemoteStream / hello paths start it then.
        if (prev === "call") maybeStartTranslator();
      }
      if (mode === "translated" || mode === "moderated") {
        rawFallbackRef.current = false;
        setRawFallback(false);
      }
      // Entering or leaving Moderated resets the floor to open on
      // both sides — a mode switch is a turn boundary.
      if (mode === "moderated" || prev === "moderated") {
        setFloorState("open");
        sendFloor("open");
      }
      // Translated-only / Moderated mute the raw element at once
      // (no ducking dance); leaving them restores the duck in step
      // with the translation state. Call only never ducks — nothing
      // speaks.
      syncRemoteAudioDuck();
      // The mic hold, the engine input gate and the
      // uninterruptible voice-over all follow the mode + floor.
      syncModeratedGates();
      // Share the switch — unless this call IS the other side's
      // switch arriving. A switch with no data channel open is
      // remembered as pending and sent when the channel opens.
      if (opts?.broadcast === false) return;
      const at = Date.now();
      modeStampRef.current = at;
      sendMode(mode, at);
    },
    [syncRemoteAudioDuck, endLive, maybeStartTranslator, setFloorState, sendFloor, syncModeratedGates, sendMode],
  );

  /**
   * A mode switch arriving over the data channel (or via the
   * injectMode test hook — same handler). Rules, in order:
   * 1. Stale: a switch older than my latest change by >1.5 s is a
   *    late delivery — it must not rewind a newer switch.
   * 2. Already there: same mode — nothing to do, and no notice
   *    (a duplicate delivery must not re-show it).
   * 3. Near-simultaneous switches (within 1.5 s): the HOST's
   *    choice wins. The host keeps its mode and re-broadcasts it
   *    so the joiner converges; the joiner always applies.
   * 4. Otherwise apply the switch locally (which stops/starts
   *    the Live session as the mode requires) and show the
   *    transient "They switched to …" notice for 5 s.
   */
  const applyModeMessage = useCallback(
    (msg: ModeMessage) => {
      const dt = msg.at - modeStampRef.current;
      if (dt < -1500) return; // stale — my mode is newer
      if (msg.mode === voiceModeRef.current) return; // already there
      if (
        Math.abs(dt) <= 1500 &&
        roleRef.current === "host" &&
        voiceModeRef.current !== msg.mode
      ) {
        // Near-simultaneous switch, and I am the host: my choice
        // wins — re-assert it so the other side converges.
        const at = Date.now();
        modeStampRef.current = at;
        sendMode(voiceModeRef.current, at);
        return;
      }
      modeStampRef.current = Math.max(modeStampRef.current, msg.at);
      setVoiceMode(msg.mode, { broadcast: false });
      setModeNotice(`They switched to ${MODE_LABEL[msg.mode]}`);
      if (modeNoticeTimerRef.current) clearTimeout(modeNoticeTimerRef.current);
      modeNoticeTimerRef.current = setTimeout(() => {
        modeNoticeTimerRef.current = null;
        setModeNotice(null);
      }, 5000);
    },
    [setVoiceMode, sendMode],
  );
  applyModeMessageRef.current = applyModeMessage;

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
    const text = `Join my JusTalk — we talk, each of us hears it in our own language. Room code ${roomCode.toUpperCase()}: ${link}`;
    // Round 6: prefer the native share sheet. window.open(wa.me)
    // creates a NEW tab, and on iOS returning from WhatsApp can
    // land the user on that tab — blank, address bar empty —
    // instead of the call tab. navigator.share presents the sheet
    // IN this tab, so there is no stray tab to land on. Fall back
    // to wa.me where Web Share is unavailable; a cancelled sheet
    // (AbortError) is not an error — the user just stays on the
    // waiting screen.
    const nav = window.navigator as Navigator & {
      share?: (data: ShareData) => Promise<void>;
    };
    if (typeof nav.share === "function") {
      void nav.share({ text, url: link }).catch((e: unknown) => {
        if (e instanceof Error && e.name === "AbortError") return;
        window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank");
      });
      return;
    }
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank");
  }, [roomCode, shareLink]);

  /** Join from the step-2 code box (round 6): if this device was the
   * HOST of the room typed in — e.g. the tab went blank after
   * sharing and the user reopened the site and typed the code —
   * re-register as the host instead of joining your own room as a
   * second peer (which would dial a dead host and hang). */
  const joinByCode = useCallback(async () => {
    const code = joinCode.trim().toLowerCase();
    const saved = readSession();
    if (saved && saved.role === "host" && saved.room === code) {
      await createCall(code);
      return;
    }
    await joinCall();
  }, [joinCode, createCall, joinCall]);

  const newCall = useCallback(() => {
    teardown();
    tearingDownRef.current = false;
    setRestoreSession(null);
    setScreen("home");
    setRoomCode("");
    setJoinCode("");
    setEndReason("");
    setElapsed(0);
  }, [teardown]);

  /** Rejoin the saved call after a reload (round 5): the same room,
   * the same role — the host re-registers as bc-<code>. The restore
   * card itself is host-only (Nov 30), so in practice this is only
   * ever reached as host; the joiner branch is kept so the function
   * stays correct if ever called with a joiner session, but no UI
   * path offers a joiner a rejoin — a joiner reloads into the
   * normal join flow instead. A tap, so getUserMedia has its
   * gesture. */
  const rejoinCall = useCallback(async () => {
    const saved = restoreSession ?? readSession();
    if (!saved) return;
    setRestoreSession(null);
    if (saved.role === "host") {
      await createCall(saved.room);
    } else {
      await joinCall(saved.room, saved.peerId ?? undefined);
    }
  }, [restoreSession, createCall, joinCall]);

  const isIOS =
    typeof navigator !== "undefined" &&
    (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

  // In Call only there is no translation session at all, so the
  // pill says so instead of "Starting translation…" (the Live
  // state sits at "connecting" with no session behind it).
  const livePill =
    voiceMode === "call"
      ? { label: "Call only", cls: "bg-secondary" }
      : liveState === "listening" || liveState === "speaking"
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
  // "Call connected" means audio can actually flow (ICE connected
  // or a pair succeeded) — NOT merely that the remote-stream event
  // fired, which happens before any RTP flows. Round 7 follow-up:
  // ICE connected with zero RTP bytes is "Connected — waiting for
  // audio…", never "Call connected" (Nov 30 4:37 p.m. test: host
  // showed connected/direct while hearing nothing, both sides).
  const mediaLabel = reconnecting
    ? "Reconnecting…"
    : audioConnected && mediaFlowing
      ? "Call connected"
      : audioConnected
        ? "Connected — waiting for audio…"
        : audioStuck
          ? "Audio couldn't connect"
          : everConnectedRef.current && callState !== "connected"
            ? "Call dropped"
            : "Connecting audio…";
  const gatheredTypes = [
    icePair?.hasHost ? "host" : null,
    icePair?.hasSrflx ? "srflx" : null,
  ].filter(Boolean);
  // Round 8 — why no relay: "no relay offered" means the pc was
  // built without any TURN entry at all (credential computation
  // failed); a TURN error means the server answered with a
  // failure. Either detail turns the next failed call into a
  // diagnosable one instead of a bare "no relay found".
  const relayFailureDetail =
    icePair && !icePair.relayAvailable
      ? [
          icePair.turnOffered === 0 ? "no relay offered" : null,
          iceCandidateError
            ? `TURN error ${iceCandidateError.errorCode ?? "?"}${iceCandidateError.errorText ? `: ${iceCandidateError.errorText}` : ""}`
            : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
  const audioLabel =
    icePair?.kind === "relay"
      ? "Audio: via relay"
      : icePair?.kind === "srflx"
        ? "Audio: via internet"
        : icePair?.kind === "direct"
          ? "Audio: direct"
          : icePair && !icePair.relayAvailable
            ? gatheredTypes.length > 0
              ? `Audio: still connecting… (no relay found; candidates: ${gatheredTypes.join(" + ")}${relayFailureDetail ? `; ${relayFailureDetail}` : ""})`
              : "Audio: still connecting… (no relay found; no candidates gathered)"
            : "Audio: still connecting…";
  const translationLabel =
    voiceMode === "call"
      ? "No translation"
      : liveFailed
        ? "Translation paused"
        : liveState === "speaking"
          ? "Translation speaking"
          : liveState === "listening"
            ? "Translation live"
            : "Starting translation…";
  const soundLabel =
    remoteSound === null ? "Sound: …" : remoteSound ? "Hearing sound" : "No sound arriving";

  // Test-only: force a render crash to prove the error boundary
  // renders a message + reload button instead of a white page.
  if (
    typeof window !== "undefined" &&
    (
      window as unknown as { __BHASHACALL_TEST__?: { crashRender?: boolean } }
    ).__BHASHACALL_TEST__?.crashRender
  ) {
    throw new Error("test render crash (crashRender hook)");
  }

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
          <h1 className="h4 mb-0 fw-bold">JusTalk</h1>
          <div className="text-muted small">Talk. Each hears their own language.</div>
        </div>
        <span className="badge bg-success fs-6" data-testid="free-badge">Free</span>
      </header>

      {/* Reload restore (round 5): a call was live in this tab when
          the page went away (reload, discarded background tab).
          Offer to rejoin the same room instead of silently losing it. */}
      {screen === "home" && restoreSession && (
        <div className="card mb-3 border-warning" data-testid="restore-call">
          <div className="card-body">
            <h2 className="h5 fw-bold mb-1">Your call was interrupted</h2>
            <p className="mb-3">
              Room {restoreSession.room.toUpperCase()} — you were{" "}
              {restoreSession.role === "host" ? "the host" : "in the call"} as{" "}
              {LANG_NAME[restoreSession.myLang]}. Tap to rejoin the same room.
            </p>
            <div className="d-grid gap-2">
              <button
                type="button"
                data-testid="rejoin-btn"
                className="btn btn-success btn-lg fw-bold"
                onClick={() => void rejoinCall()}
              >
                📞 Rejoin the call
              </button>
              <button
                type="button"
                data-testid="restore-dismiss-btn"
                className="btn btn-outline-secondary"
                onClick={() => {
                  clearSession();
                  setRestoreSession(null);
                }}
              >
                Start a new call instead
              </button>
            </div>
          </div>
        </div>
      )}

      {screen === "home" && inviteHostLang && !restoreSession && (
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
                  // the link. Set the refs too — joinCall reads them
                  // for the handshake metadata, and the translator
                  // starts as soon as the stream arrives (the pair
                  // is already known — no round-trip needed).
                  setMyLang(l);
                  myLangRef.current = l;
                  if (inviteHostLang) {
                    setPeerLang(inviteHostLang);
                    peerLangRef.current = inviteHostLang;
                  }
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
                        if (e.key === "Enter") void joinByCode();
                      }}
                      aria-label="Room code"
                    />
                    <button
                      type="button"
                      data-testid="join-btn"
                      className="btn btn-primary fw-bold"
                      onClick={() => void joinByCode()}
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
          {reconnecting && (
            <p className="text-warning fw-semibold" data-testid="reconnecting-note">
              Connection wobbled — reconnecting…
            </p>
          )}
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
            <br />
            <span data-testid="call-diag-media">
              Mic: {mediaDiag.mic}
              {mediaDiag.micLabel ? ` (${mediaDiag.micLabel})` : ""} • RTP{" "}
              {mediaDiag.rtpBytes.toLocaleString()} (+{mediaDiag.rtpDelta.toLocaleString()}
              {mediaDiag.rtpStalled ? " · stalled" : ""}) • Rx: {mediaDiag.rxTrack} • Play: {mediaDiag.play}
              {mediaDiag.playMuted ? " (muted)" : ""}
            </span>
          </div>

          {reconnecting && (
            <div className="alert alert-warning" role="status" data-testid="reconnecting-note">
              Connection wobbled — reconnecting… The call stays up while we retry.
            </div>
          )}

          <div className="card mb-3">
            <div className="card-body text-center">
              {audioConnected && mediaFlowing ? (
                <>
                  <div className="fs-5 fw-semibold mb-1">
                    {peerLang ? `They speak ${LANG_NAME[peerLang]}` : "Connected"}
                    {"  →  "}
                    {`You hear ${LANG_NAME[myLang]}`}
                  </div>
                  <div className="text-muted small">
                    {voiceMode === "call"
                      ? "Just talk — a plain voice call, no translation."
                      : voiceMode === "text"
                        ? "Speak in short sentences — the translation shows as text."
                        : voiceMode === "translated"
                          ? "Speak in short sentences — you hear only the translated voice."
                          : "Speak in short sentences — take turns, you hear only the translated voice."}
                  </div>
                </>
              ) : audioConnected ? (
                <>
                  <div className="fw-semibold">Connected — waiting for audio…</div>
                  <div className="text-muted small">The connection is up but no audio has arrived yet. Room {roomCode.toUpperCase()}</div>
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

          {/* Call only has no translation UI at all — no Live
            session, no captions. The other three modes show the
            translation card. */}
          {voiceMode !== "call" && (
            <div className="card mb-3" style={{ minHeight: 180 }}>
              <div className="card-body">
                <div className="text-muted small mb-1">Translation — in {LANG_NAME[myLang]}</div>
                <p className="fs-4 mb-2" data-testid="translated-caption" style={{ minHeight: 60 }}>
                  {translatedCaption || (audioConnected && mediaFlowing ? "Listening…" : "Waiting for audio…")}
                </p>
                {heardCaption && (
                  <p className="text-muted small mb-0" data-testid="heard-caption">
                    They said ({peerLang ? LANG_NAME[peerLang] : ""}): {heardCaption}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Four call modes (user, Nov 30): Call only (default — a
            plain voice call), Text only (the fallback when the
            spoken translation sounds off), Translated only (one
            clean translated voice, raw muted) and Moderated (a
            real mic handover: one person speaks at a time, the
            waiting side's mic is held, the turn passes only after
            the full translation has played). SHARED, not per-phone:
            a switch on either phone applies on both, over the data
            channel, with a "They switched to …" notice. */}
          <div className="mb-3" data-testid="voice-mode-toggle">
            <div className="d-grid gap-2" style={{ gridTemplateColumns: "1fr 1fr" }}>
              <button
                type="button"
                data-testid="voice-mode-call"
                className={`btn btn-sm ${voiceMode === "call" ? "btn-success" : "btn-outline-secondary"}`}
                aria-pressed={voiceMode === "call"}
                onClick={() => setVoiceMode("call")}
              >
                Call only
              </button>
              <button
                type="button"
                data-testid="voice-mode-text"
                className={`btn btn-sm ${voiceMode === "text" ? "btn-success" : "btn-outline-secondary"}`}
                aria-pressed={voiceMode === "text"}
                onClick={() => setVoiceMode("text")}
              >
                Text only
              </button>
              <button
                type="button"
                data-testid="voice-mode-translated"
                className={`btn btn-sm ${voiceMode === "translated" ? "btn-success" : "btn-outline-secondary"}`}
                aria-pressed={voiceMode === "translated"}
                onClick={() => setVoiceMode("translated")}
              >
                Translated only
              </button>
              <button
                type="button"
                data-testid="voice-mode-moderated"
                className={`btn btn-sm ${voiceMode === "moderated" ? "btn-success" : "btn-outline-secondary"}`}
                aria-pressed={voiceMode === "moderated"}
                onClick={() => setVoiceMode("moderated")}
              >
                Moderated
              </button>
            </div>
            <p className="text-muted small text-center mt-1 mb-0">
              {voiceMode === "call"
                ? "A plain voice call — no text, no translation."
                : voiceMode === "text"
                  ? "You hear their voice and read the translation. Use this if the spoken translation sounds off."
                  : voiceMode === "translated"
                    ? "You hear just the translated voice — the raw voice is muted. Cleanest when you talk over each other."
                    : "One person speaks at a time — your mic is held while you wait, and your turn comes only after their full translation has played. You hear only the translated voice."}
            </p>
          </div>

          {/* Moderated mode — the floor, BIG. The waiting side must
            not be able to miss it: when the other person holds the
            floor, the whole card says so in large type, with the
            mic-held fact underneath. Green: my turn. Amber, large:
            their turn — I wait, my mic is held. Grey: nobody is
            speaking. */}
          {voiceMode === "moderated" && (
            <div
              className={`alert text-center ${floor === "mine" ? "alert-success" : floor === "theirs" ? "alert-warning" : "alert-secondary"}`}
              role="status"
              data-testid="floor-indicator"
              data-floor={floor}
            >
              {floor === "mine" ? (
                <>
                  <div className="fs-3 fw-bold">Your turn — speak now</div>
                  <div className="fs-6">They&apos;ll hear the translation when your turn is done.</div>
                </>
              ) : floor === "theirs" ? (
                <>
                  <div className="fs-3 fw-bold">🎙️ They&apos;re talking — please wait for your turn</div>
                  <div className="fs-6 fw-semibold">
                    Your microphone is held until your turn. You&apos;ll speak once their translation has finished.
                  </div>
                </>
              ) : (
                <>
                  <div className="fs-4 fw-bold">No one is speaking</div>
                  <div className="fs-6">Speak to take your turn.</div>
                </>
              )}
            </div>
          )}

          {/* Mode sync: the other side switched the mode — a
            transient notice, gone after 5 s. */}
          {modeNotice && (
            <div
              className="alert alert-info d-flex justify-content-between align-items-center"
              role="status"
              data-testid="mode-switch-notice"
            >
              <span className="fw-semibold">{modeNotice}</span>
              <button
                type="button"
                className="btn-close"
                aria-label="Dismiss"
                onClick={() => {
                  if (modeNoticeTimerRef.current) {
                    clearTimeout(modeNoticeTimerRef.current);
                    modeNoticeTimerRef.current = null;
                  }
                  setModeNotice(null);
                }}
              />
            </div>
          )}

          {liveFailed && voiceMode !== "call" && (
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

          {audioStuck && !reconnecting && (
            <div className="alert alert-danger" role="alert" data-testid="audio-failed-note">
              The audio couldn&apos;t connect — {audioBlockedAdvice(!icePair?.hasRelay)}
            </div>
          )}

          {rawFallback && voiceMode === "text" && !liveFailed && !audioStuck && (
            <div className="alert alert-info" role="note" data-testid="raw-fallback-note">
              Hearing them directly — translation is quiet right now.
            </div>
          )}

          {/* Tap-to-hear is for the raw voice. In Translated-only /
            Moderated the raw is muted by design — there is nothing
            to hear by tapping — so the button only shows in Call
            only and Text only. */}
          {remoteAudioBlocked && voiceMode !== "translated" && voiceMode !== "moderated" && (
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
              {/* No duration, no room, no transcript: once a call
                  ends there is no record of it anywhere in the app
                  (privacy rule, Nov 30 — no chat history, no call
                  history). The timer is visible during the call. */}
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
