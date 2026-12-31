"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { CallLiveSession, GROUP_MAX_QUEUE_WAIT_MS, VOICE_OVER_MAX_WAIT_ABSOLUTE_MS, type CallLiveState, type HeldState } from "@/lib/call-live";
import { CallGroqSession, type GroqFailureKind } from "@/lib/call-groq";
import { CallV4Session, V4_QUEUE_CAP_1V1, V4_QUEUE_CAP_GROUP } from "@/lib/call-v4";
import { V4_STT_LEG_LABEL, type V4SttLeg } from "@/lib/v4-routing";
import {
  deriveTranslationDisplay,
  newPeerTranslationState,
  type V5LedgerSnapshot,
  type V5PeerTranslationState,
  type V5SttLegLabel,
  type V5TranslationState,
  type V5TurnOutcome,
  type V5TurnRecord,
} from "@/lib/v5-outcome-ledger";
import {
  applyModePolicy,
  micTrackEnabled,
  newRecipientState,
  type V5Floor,
  type V5ModeApplied,
  type V5RecipientState,
  type V5VoiceMode,
} from "@/lib/v5-mode-policy";
import { readEngineFlag, type V5EngineFlag } from "@/lib/v5-feature-flag";
import {
  FALLBACK_ENGINE_LABEL,
  fallbackDecision,
  retryCountAfterFailure,
  GEMINI4_DISCLOSURE,
  GEMINI4_ENGINE_LABEL,
  GEMINI4_PAUSED_LABEL,
  Gemini4Instrumentation,
  gemini4RetryAction,
  presetVoiceForSpeaker,
  GEMINI4_STAGE_LABELS,
  GEMINI4_TOKEN_ROUTE,
  readPrimaryEngine,
  shouldUseGemini4,
  type Gemini4FailureKind,
  type PrimaryEngine,
} from "@/lib/gemini4-live-translate";
import {
  CallWebSpeechSession,
  webSpeechSupported,
  setJtceTtsProtected,
  jtceTtsProtectedActive,
  speakWithSpeechSynthesis,
  primeSpeechSynthesis,
  type WebSpeechFailureKind,
} from "@/lib/call-webspeech";
import { CallDiag, type DiagEngineEventKind } from "@/lib/call-diag";
import {
  applyTranscriptTurnPatch,
  dedupeFeedTurns,
  enrichSyncPatch,
  holdActionForDroppedTurn,
  shouldAutoScrollFeed,
  turnBadgeLang,
  turnFeedState,
  twoLineFeedLines,
  type DeliveredFinals,
  type EngineTurnMeta,
  type TranscriptTurn,
  type TranscriptTurnPatch,
} from "@/lib/transcript-turns";
import {
  buildConversationContext,
  createConcurrencyLimiter,
  deriveStatusBanner,
  isRescuableHeardFinal,
  staleTurnAction,
  isTranslationQuiet,
  RAW_DUCKED_VOLUME,
  RESCUE_MAX_CONCURRENT,
  TRANSLATION_TTS_VOLUME,
  sharedFinalTranslateScheduler,
  parseRetryAfterMs,
} from "@/lib/v5-latency";
import { validateHeardText, validateTranslatedText } from "@/lib/validation-gateway";
import {
  UtteranceRegistry,
  VOICE_QUEUE_MAX_AGE_MS,
  isSyncTurnId,
} from "@/lib/utterance-registry";
import { InviteQr, ParticipantAvatar } from "@/components/conference/ConferenceStage";
import { translationCoverageViolations, transliterationViolation } from "@/lib/translation-quality";
import { JustTalkHero, JustTalkWaveMark, type JustTalkHeroState } from "@/components/justtalk/JustTalkHero";
import { LanguageDropdown } from "@/components/justtalk/LanguageDropdown";
import {
  coreLangForCode,
  isCoreLanguageCode,
  isJustTalkLanguageCode,
  justTalkLanguage,
} from "@/lib/justtalk-languages";
import {
  assignColorIndex,
  avatarColorFor,
  canHostControl,
  ConferenceLatency,
  ConferenceVoiceQueue,
  displayNameFor,
  FanoutRegistry,
  initialsFor,
  LATENCY_STAGE_LABELS,
  mergeConferenceParticipants,
  myRoutingAction,
  parsePeerUnavailableId,
  PRESENCE_HEARTBEAT_MS,
  routingPlan,
  sanitizeDisplayName,
  shouldPruneSilentPeer,
  shouldTakeoverDesignated,
  verifyFanoutSender,
  verifyHostControlSender,
  type ConfParticipant,
  type LatencyStage,
} from "@/lib/conference";
import { warmUpVoices, pickVoiceForLang, pitchForSpeaker } from "@/lib/voice-warmup";
import { departureAction, electHost, isDuplicateDeparture, participantCount, presenceNotice, shouldTakeRoomAlias } from "@/lib/multi-call-drop";
import { isCreditPhrase, isExactRepetitionX2, isRepetitionLoop } from "@/lib/hallucination-guard";
import {
  clearTabLock,
  clearTombstoneForRoom,
  isTerminalEndReason,
  decideRestore,
  isTombstoned,
  otherTabHoldsCall,
  readTabLock,
  stampTabLock,
  writeTombstone,
} from "@/lib/session-lifecycle";
import {
  buildSttFormData,
  captureWorkletSource,
  encodeWav16kMono,
  enforceEchoCancellation,
  MIC_CONSTRAINT_LADDER,
  MIC_CONSTRAINTS_PROCESSING_OFF,
  micSettingsSnapshot,
} from "@/lib/stt-capture";
import {
  EchoGuardRegistry,
  localSpeechRmsThreshold,
  type EchoPlayedSource,
} from "@/lib/echo-guard";
import {
  markFinalSyncDelivered,
  pendingFinalSyncsForPeer,
  queuePendingFinalSync,
  retargetPendingFinalSyncs,
  type PendingFinalSync,
} from "@/lib/turn-sync-queue";
import {
  LANGS,
  LANG_NAME,
  LANG_BCP47,
  ICE_SERVERS,
  createPeer,
  getIcePairInfo,
  getIceServers,
  getPeerConfig,
  getResolvedIceServers,
  hostPeerId,
  isBackgroundedMessage,
  isByeMessage,
  isClarifyMessage,
  isFloorMessage,
  isFloorStateMessage,
  isFloorTakeMessage,
  isFullMessage,
  isHelloMessage,
  isHostControlMessage,
  isPresenceMessage,
  isProfileMessage,
  isLeavingMessage,
  isModeMessage,
  isReplacedMessage,
  isReturnedMessage,
  isRosterMessage,
  isJtceControlMessage,
  isJtceEnvelopeMessage,
  isPlaybackIntentMessage,
  isSpeakingMessage,
  isTurnSyncMessage,
  isValidRoomCode,
  isWsTextMessage,
  getOrCreateDeviceId,
  makeJoinerId,
  makeRoomCode,
  MAX_PARTICIPANTS,
  asrLanguageCodes,
  heardTextDroppedByScriptGuard,
  hasSpeechText,
  languageLockViolation,
  type DataConnection,
  type ClarifyMessage,
  type FloorMessage,
  type FloorStateMessage,
  type HostControlMessage,
  type PresenceMessage,
  type ProfileMessage,
  type FloorTakeMessage,
  type IceCandidateErrorInfo,
  type IcePairInfo,
  type Lang,
  type MediaConnection,
  type ModeMessage,
  type PeerConfig,
  type PeerMessage,
  type RosterMessage,
  type RosterPeer,
  type SpeakingMessage,
  type TurnSyncMessage,
  type VoiceMode,
  type WsTextMessage,
} from "@/lib/peer";
import {
  JTCE_BUILD_MARKER,
  JTCE_SPEAKER_MARKER,
  JTCE_STORAGE_KEY,
  generationFromSearch,
  jtceOn,
  resolveEngineAB,
  resolveJtceMode,
  withJtceParam,
  type JtceMode,
} from "@/lib/jtce-vnext/flag";
import {
  EnvelopeTransport,
  SpeakerCapture,
  combineAbortSignals,
  VadSegmenter,
  capturePlan,
  classifySpeakerFrame,
  estimateSpeechMs,
  speakerFrameFeatures,
  speakerReadingHoldMs,
  InterimAccelerator,
  InterimOnsetBinding,
  PENDING_RETRY_MAX_ATTEMPTS,
  hedgedRace,
  isTalkSurfaceTap,
  pendingRetryDelayMs,
  shouldDropClearedCapEnvelope,
  validateSpeakerEnvelope,
  slicePcmRing,
  MIN_CLAUSE_SAMPLES,
  ASR_LEG_TIMEOUT_MS,
  TRANSLATE_LEG_TIMEOUT_MS,
  filterTargetLangs,
  isSameLanguageRoom,
  chooseSecondLeg,
  isDeterministicAsrShapeError,
  type ClauseVadEvent,
  type SpeakerEnvelope,
} from "@/lib/jtce-vnext/speaker";
import { stallVerdict } from "@/lib/jtce-vnext/leg-pool";
import { aliasKeyFor, type JtceLang } from "@/lib/jtce-vnext/envelope";
import { classifyFrame, frameFeatures } from "@/lib/jtce-vnext/gates";
import { JtceCallSession } from "@/lib/jtce-vnext/live";
import type { ReplayEntry } from "@/lib/jtce-vnext/ledger";
import { generationShortHash, mintRoomGeneration } from "@/lib/jtce-vnext/room";
import { latencyDiagLine, readingHoldMs } from "@/lib/jtce-vnext/quota-latency";
import {
  buildTranslateMultiBody, parseTranslateMultiResponse,
} from "@/lib/jtce-vnext/translate-contract";
import type { Peer } from "peerjs";

type Screen = "home" | "waiting" | "calling" | "ended";
type CallState = "idle" | "connecting" | "connected";
type LiveFailureKind = "no-key" | "rate-limited" | "unavailable" | "unsupported" | "session-unavailable" | "model-unavailable";

/** Speaking indicator (Dec 1): a peer-signaled "speaking"
 * expires this long after the last refresh without one — a lost
 * "false" can never stick the badge on. Longer than the ~2 s
 * send heartbeat. */
const SPEAKING_SIGNAL_TTL_MS = 4000;

const FREE_NOTE =
  "Free — calls run on Gemini's free tier. Fair use applies; if the free tier is busy, translation retries on its own a few times — or tap Retry to restart it.";

/** Display name for a participant: the full catalogue name when
 * they picked a non-core language (their core `lang` is only the
 * English fallback and must never label them), else the core
 * name. Null when neither is known yet. */
function participantLanguageName(
  langCode: string | null | undefined,
  lang: Lang | null | undefined,
): string | null {
  return justTalkLanguage(langCode)?.name ?? (lang ? LANG_NAME[lang] : null);
}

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
/** Recovery grace for a peer who told us they backgrounded the
 * app (Dec 3 minimize fix): iOS suspends the WKWebView and its
 * socket dies, but the user is coming back — give them 3 minutes
 * before the call ends for them, and show a "stepped away" note
 * meanwhile. Without the backgrounded signal the 30 s grace
 * above still applies. */
const BACKGROUNDED_GRACE_MS = 180000;
/** Fast-close grace (Dec 5 follow-up #3): a peer whose tab
 * genuinely closed sends "leaving" on pagehide — the survivor
 * ends the call after this grace instead of waiting out the
 * 3-minute backgrounded grace (the Dec 5 UAT: 121–151 s). The
 * grace is what keeps a tab RELOAD alive: a reload fires
 * pagehide too, and the reloaded tab rejoins within a few
 * seconds — its hello (or media, or "returned") cancels the
 * timer. 10 s is comfortably above a reload and far below the
 * 15 s no-message path and the 3-minute grace. If the message
 * never arrives (crash, killed tab, dead channel) the
 * watchdog/grace still ends the call exactly as today. */
const LEAVING_GRACE_MS = 10000;
/** Rejoin registration retries (Dec 5 round 4): a reloaded tab
 * re-registers its peer id, but the old registration can still
 * be held by the server for a few seconds — the first attempt
 * then fails "unavailable-id" even though the room is live and
 * the code is ours. A rejoin retries on this backoff (3
 * attempts, ~12 s total) instead of giving up at once; the
 * give-up path restores the interrupted-call card (see
 * failRejoin), never the "room code is busy" dead end. */
const REJOIN_MAX_ATTEMPTS = 8;
const REJOIN_BACKOFF_MS = [2500, 5000, 5000, 5000, 5000, 5000, 5000, 5000];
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
  gu: { glyph: "ગુ", glyphClass: "lang-glyph-gu", flag: "🇮🇳", speech: "gu-IN", hello: "નમસ્તે" },
  en: { glyph: "En", glyphClass: "lang-glyph-en", flag: "🇬🇧", speech: "en-US", hello: "Hello" },
};

/** Flag for the call-screen language cards (Dec 10, reference
 * layout): the reference shows the US flag for English, where
 * LANG_META above uses 🇬🇧 — the cards follow the reference. */
const LANG_FLAG_CALL: Record<Lang, string> = {
  hi: "🇮🇳",
  te: "🇮🇳",
  gu: "🇮🇳",
  en: "🇺🇸",
};

function parseLang(value: string | null): Lang | null {
  return value === "hi" || value === "te" || value === "gu" || value === "en" ? value : null;
}

/** Tap-to-hear: say "Hello" in the language. Best-effort only — if
 * speech synthesis is unavailable it silently does nothing and
 * never blocks the tap. */
function speakHello(lang: Lang): void {
  try {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const synth = window.speechSynthesis;
    // R5 TTS: tap-to-hear never cancels a protected JTCE chain.
    if (!jtceTtsProtectedActive()) synth.cancel();
    const u = new SpeechSynthesisUtterance(LANG_META[lang].hello);
    u.lang = LANG_META[lang].speech;
    u.volume = TRANSLATION_TTS_VOLUME;
    // Dec 3 voice-pick fix: the voice comes from the warmed-up
    // cache (loaded at app start), so the greeting speaks in the
    // right voice immediately instead of racing iOS's async load.
    const voice = pickVoiceForLang(LANG_META[lang].speech);
    if (voice) u.voice = voice;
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

function buildInstruction(fromLang: Lang, toLang: Lang, textOnly = false): string {
  return (
    `You are a live call translator on a phone call. ` +
    // Mixed speech (Dec 1, 2026): the person speaks MAINLY their
    // chosen language but mixes in words from other languages —
    // especially English and Hindi — mid-sentence. Every word,
    // whatever language it was spoken in, is transcribed and
    // translated; nothing is dropped for being the "wrong"
    // language, and nothing is invented.
    `The person you hear speaks mainly ${LANG_NAME[fromLang]}, but they often mix in words from other languages — especially English and Hindi. Expect mixed speech. ` +
    // Any language, any switch (Dec 3 — the bar): the speaker
    // may switch language mid-call, or speak a different language
    // than the one they picked. Follow THEM — translate whatever
    // language they are speaking now, into the target. Never
    // assume the picked language is the spoken one.
    `If the speaker switches to another language mid-call, follow them — translate whatever language they are speaking now into ${LANG_NAME[toLang]}. ` +
    `Translate EVERYTHING you hear — every word, whatever language it was spoken in — into ${LANG_NAME[toLang]}. ` +
    // Meaning, not words (Dec 2, 2026 — quality bar): the
    // translation must carry the sense, intent and tone of what
    // was said, in natural target-language phrasing — a literal
    // word-for-word rendering that loses the meaning is a wrong
    // translation, even if every word is accounted for.
    `Translate the meaning, not just the words — say it the way a native ${LANG_NAME[toLang]} speaker would, keeping the sense, intent and tone; prefer a natural sentence over a word-for-word rendering. ` +
    // Text only (Dec 2, 2026; wording corrected Dec 3): the
    // receiver reads the translation — nothing is played out loud
    // on their phone — but the model still SPEAKS it: audio is
    // the only response modality gemini-3.8-live supports, and
    // the transcript of that speech is what the receiver reads
    // (a TEXT setup is refused by the server, code 1007 — Dec 2
    // round 3). The old wording told the model to speak "in short
    // pieces as the person speaks — do not wait for the sentence
    // to finish": for code-mixed speech that forces a guess
    // before the sentence's meaning resolves, and the guess is
    // what the user reads as "jumbled". Translate each complete
    // sentence as soon as its meaning is clear — never a fragment
    // or a guess — and close each turn promptly when they pause.
    (textOnly
      ? `Speak the translation out loud — the receiver reads the transcript of your words. ` +
        `Translate each complete sentence as soon as its meaning is clear — never speak a fragment or a guess; if the sentence is still unfolding, wait for it to finish, then translate the whole sentence with its meaning and context. ` +
        `Close each turn promptly when they pause. `
      : `Speak ONLY the translation, in ${LANG_NAME[toLang]}. ` +
        // Dec 4: the spoken branch had none of the
        // complete-sentence guidance the text branch carries — a
        // pause mid-sentence split the sentence into fragments
        // that lost sense. A short pause is a breather, not the
        // end of the sentence: keep it together, translate the
        // whole sentence once its meaning is clear.
        `Translate each complete sentence as soon as its meaning is clear — never speak a fragment or a guess; a short pause mid-sentence is a breather, not the end of the sentence — keep the sentence together and translate the whole sentence once its meaning is clear. `) +
    `Never add explanations, greetings, or commentary. ` +
    // Dec 3: the old line told the model to "transcribe what they
    // said exactly as you heard it" — in the model's mouth that
    // reads as "repeat their words", so under pressure it echoed
    // the original (the Dec 3 call's "Hindi to Hindi") or talked
    // about itself instead of translating. The server already
    // transcribes the original; the model ONLY speaks the
    // translation, never the original words.
    `Never repeat their original words back, and never speak in ${LANG_NAME[fromLang]}. ` +
    // Dec 13 translation-quality: pure target language/script
    // for the WHOLE utterance incl. code-mixed parts; speaker
    // gender/person preserved, never defaulted masculine
    // (Gujarati બોલી feminine -> Hindi बोलती हूँ); no invented
    // words/names tacked on (the stray इंदू).
    `Speak ONLY ${LANG_NAME[toLang]}, in its own script, for the whole utterance including any mixed-language parts. ` +
    `Preserve the speaker's gender and person exactly as they mark it — never default to masculine. ` +
    `If a word is unclear, leave it out — never invent a word or a name, never add words at the end, and never drop a word because it was spoken in another language. ` +
    `If you hear silence or unclear speech, say nothing. ` +
    `Translate sentence by sentence, as the person speaks.`
  );
}

/** Short peer id for diagnostics + transcript keys (PeerJS ids
 * are long; the first 8 chars identify a peer within a call). */
function shortPeerId(id: string): string {
  return id.slice(0, 8);
}

/** Per-peer Live retry (Dec 1 group fix): backoff after a failed
 * session start (rate-limited / unavailable only — a missing key
 * never retries). */
const LIVE_RETRY_MAX = 3;
const LIVE_RETRY_DELAYS_MS = [5000, 15000, 30000];
/** Lag-rescue threshold (Dec 4): a heard-final turn with no
 * translation this long is translated by Groq even while the Live
 * session is still up — the Dec 4 call's Live session transcribed
 * for ~175 s without ever completing a turn, and the stall
 * watchdog never fired because ANY server message (including a
 * transcription) reset it. Healthy Live turns complete in ~1–3 s,
 * so 6 s rescues only the stalled tail without racing good turns.
 * First-wins: whichever engine delivers first shows; the late
 * final is dropped as a duplicate. */
const LAG_RESCUE_MS = 6000;
/** Dec 10 (guest-stall fix): the rescue loop is BOUNDED. A turn
 * gets at most this many rescue translate attempts; when they
 * run out the turn is marked FAILED (terminal) instead of
 * re-firing ~1/s forever. The engine tail is NOT counted here —
 * this bounds the page-level rescue only. */
const RESCUE_MAX_ATTEMPTS = 3;
/** Dec 10: backoff between rescue attempts — attempt N waits
 * this long after attempt N-1 fails (5 s, then 10 s). A stuck
 * turn is re-tried at ~6 s, ~11 s and ~21 s after its
 * heard-final, then marked failed. */
const RESCUE_BACKOFF_BASE_MS = 2000; // Dec26: alternate-leg rescue, short backoff
/** Dec 10: a 429 parks the turn for a full burst window
 * (Dec 20: 15 s, alternate leg on retry — bounded terminal
 * inside the stale watchdog deadline, never a 3-minute spin)
 * instead of re-firing next
 * second — the old loop tripped the route's own 10/min burst
 * cap and rate-limited itself (and the engine) into 429s. The
 * parked attempt still counts toward RESCUE_MAX_ATTEMPTS, so a
 * persistently throttled turn still reaches a terminal failed
 * state (after at most 3 parks) instead of parking forever. */
const RESCUE_429_PARK_MS = 4000; // Dec26: was 15s park = Delayed minute
/** Per-peer jitter, 0–3 s, stable per peer id: three sessions
 * failing together used to retry at the same instant and 429
 * again as one — the jitter spreads the retries so they do not
 * collide a second time. */
function liveRetryJitterMs(peerId: string): number {
  let h = 0;
  for (let i = 0; i < peerId.length; i++) h = (h * 31 + peerId.charCodeAt(i)) % 3000;
  return h;
}
function liveRetryDelayMs(attempt: number, peerId?: string): number {
  // Test-only: shorten the backoff so the suite can prove the
  // retry fires without waiting 5 s.
  if (typeof window !== "undefined") {
    const override = (
      window as unknown as { __BHASHACALL_TEST__?: { liveRetryDelayMs?: number } }
    ).__BHASHACALL_TEST__?.liveRetryDelayMs;
    if (typeof override === "number" && override >= 0) return override;
  }
  const base = LIVE_RETRY_DELAYS_MS[Math.min(Math.max(attempt - 1, 0), LIVE_RETRY_DELAYS_MS.length - 1)];
  return base + (peerId ? liveRetryJitterMs(peerId) : 0);
}

async function fetchLiveToken(route = "/api/live-token"): Promise<{ token?: string; error?: string }> {
  // Test-only: force a token error (e.g. "not_configured") so the
  // suite can drive the no-key banner without unsetting the key.
  if (typeof window !== "undefined") {
    const forced = (
      window as unknown as { __BHASHACALL_TEST__?: { forceTokenError?: string } }
    ).__BHASHACALL_TEST__?.forceTokenError;
    if (typeof forced === "string" && forced) return { error: forced };
  }
  try {
    // AUDIO only (Dec 2 round 3, enforced server-side Dec 3):
    // the model refuses TEXT setups, so no modality is sent —
    // the route mints AUDIO whatever the caller asks.
    const res = await fetch(route, {
      method: "POST",
    });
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
 * "They switched to …" notice. Renamed Dec 3 (review P1-1):
 * the old names (Call only / Text only / Translated only /
 * Moderated) read as settings; the new ones say what you get. */
const MODE_LABEL: Record<VoiceMode, string> = {
  call: "Original voice",
  text: "Read translation",
  translated: "Hear translation",
  moderated: "Take turns",
};
/** One-line hint per mode, shown under its picker button so
 * the choice is clear BEFORE tapping (review P1-1). */
const MODE_HINT: Record<VoiceMode, string> = {
  call: "Just their voice, no translation",
  text: "Hear them, read the translation",
  translated: "Only the translated voice",
  moderated: "One speaks at a time",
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
/** Auto-rejoin window (Dec 3 share/minimize fix): a saved host
 * session fresher than this is rejoined AUTOMATICALLY on mount
 * — the user left seconds ago (WhatsApp share, minimize) and is
 * back, so the room must just be there, no tap. Older than this
 * the restore card shows instead (manual tap), so a stale room
 * never rejoins itself. */
const AUTO_REJOIN_FRESH_MS = 5 * 60 * 1000;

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
  /** The room's voice mode + its switch stamp (Dec 5 round 4):
   * the mode is the room's shared state — a host reload must
   * carry it back into the room, or the host reverts to Call
   * only and the joiner converges on the wrong mode. Saved on
   * every switch while in a call (see the save effect below);
   * absent in older sessions, which read as Call only. */
  mode?: VoiceMode;
  modeAt?: number;
  /** The OTHER participants at save time (Dec 5 round 4), each
   * with the language last known for them (Dec 6): a rejoining
   * host dials them back — the joiner cannot re-dial, because
   * its media conn may not have closed yet (ICE takes seconds
   * to notice a dead remote) and the 10 s leaving grace fires
   * first — and the restored roster keeps their language from
   * the first sighting instead of re-learning it over the wire
   * (Dec 6 UAT: a host reload relabelled the guest "Guest 1",
   * language lost). Absent in older sessions, which read as no
   * peers (the old behaviour: wait for the joiner to re-dial);
   * a bare id string (pre-Dec-6 sessions) reads as unknown
   * language. */
  peers?: Array<{ id: string; lang: Lang | null }>;
  /** Where this restore came from — session storage, the
   * localStorage mirror (round 6), or the URL itself (Dec 4 Move
   * to Safari: a Safari tab has a different localStorage from
   * the in-app sheet, so the host's &host=1 URL is the only
   * signal there). A URL restore is card-only, never
   * auto-rejoin: the URL alone must not claim host by itself. */
  source?: "session" | "local" | "url";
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
      mode: s.mode ?? "call",
      modeAt: s.modeAt ?? 0,
      peers: s.peers ?? [],
    });
    sessionStorage.setItem(SESSION_KEY, stored);
    // Round 6: mirror to localStorage so a FRESH tab on this device
    // (share-and-return blank, discarded tab) restores the call too.
    localStorage.setItem(LOCAL_KEY, stored);
  } catch {
    /* private mode — the call still works, it just cannot be restored */
  }
}

/** Dec 17 session lifecycle: explicit End clears EVERYTHING
 * call-shaped on this device — session (room/peer id/host
 * alias), the diag transcript store — and writes a tombstone
 * so reopening the same link starts fresh instead of
 * resurrecting the old room. Pagehide/drop never calls this:
 * the drop/rejoin-same-code path is preserved. */
function clearSessionForExplicitEnd(room: string): void {
  clearSession();
  try {
    localStorage.removeItem("bhashacall-diag-logs");
  } catch {
    /* ignore */
  }
  try {
    writeTombstone(localStorage, room);
  } catch {
    /* ignore */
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
      (d.myLang === "hi" || d.myLang === "te" || d.myLang === "gu" || d.myLang === "en")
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
        peerLang: d.peerLang === "hi" || d.peerLang === "te" || d.peerLang === "gu" || d.peerLang === "en" ? d.peerLang : null,
        peerId: typeof d.peerId === "string" && d.peerId.length > 0 ? d.peerId : null,
        savedAt: typeof d.savedAt === "number" ? d.savedAt : undefined,
        // Dec 5 round 4: the saved mode rides back into the room
        // on reload. modeAt 0 is valid — a mode that never
        // switched in the tab — so it is checked for number, not
        // truthiness (the same trap as the Dec 5 modeAt fix).
        mode:
          d.mode === "call" || d.mode === "text" || d.mode === "translated" || d.mode === "moderated"
            ? d.mode
            : "call",
        modeAt: typeof d.modeAt === "number" && d.modeAt >= 0 ? d.modeAt : 0,
        // Dec 5 round 4: the saved peers ride back into the
        // room on reload (host dials them). Capped — a room
        // holds 4 at most. Dec 6: each entry carries the
        // language last known for that peer, so the restored
        // roster keeps it from the first sighting; a bare id
        // string (pre-Dec-6 sessions) reads as unknown
        // language, never as a different one.
        peers: Array.isArray(d.peers)
          ? (d.peers as unknown[])
              .map((p: unknown): { id: string; lang: Lang | null } | null => {
                if (typeof p === "string" && p.length > 0) return { id: p, lang: null };
                if (p && typeof p === "object") {
                  const id = (p as { id?: unknown }).id;
                  if (typeof id !== "string" || id.length === 0) return null;
                  const l = (p as { lang?: unknown }).lang;
                  return {
                    id,
                    lang: l === "hi" || l === "te" || l === "gu" || l === "en" ? l : null,
                  };
                }
                return null;
              })
              .filter((p): p is { id: string; lang: Lang | null } => p !== null)
              .slice(0, 8)
          : [],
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
  const [myLang, setMyLang] = useState<Lang>("en");
  // Dec 12 hero: full Gemini Live Translate catalogue codes for
  // the Your / Their dropdowns (lib/justtalk-languages.ts).
  // Defaults per the approved reference: Your English, Their
  // Telugu. `myLang` above stays the CORE language every engine
  // path routes on — for a non-core pick it holds the "en"
  // fallback and myLangCode carries the real selection, which
  // the Gemini 4 session uses as its target code. Their is a
  // preference/invite hint only: the guest still picks their own
  // language independently on the joiner screen.
  const [myLangCode, setMyLangCode] = useState<string>("en");
  const [theirLangCode, setTheirLangCode] = useState<string>("te");
  // Conference identity (Dec 11): my chosen display name, remembered
  // on this device. Empty = render as Host / Guest N (old behaviour).
  const [myName, setMyName] = useState("");
  const myNameRef = useRef("");
  useEffect(() => {
    try {
      const saved = sanitizeDisplayName(window.localStorage.getItem("justalk-name") ?? "");
      if (saved) { setMyName(saved); myNameRef.current = saved; }
    } catch { /* storage unavailable */ }
  }, []);
  const setMyNameBoth = useCallback((raw: string) => {
    const clean = sanitizeDisplayName(raw);
    setMyName(clean);
    myNameRef.current = clean;
    try { window.localStorage.setItem("justalk-name", clean); } catch { /* ignore */ }
  }, []);
  const [joinCode, setJoinCode] = useState("");
  const [roomCode, setRoomCode] = useState("");
  const roomCodeRef = useRef("");
  useEffect(() => {
    roomCodeRef.current = roomCode;
  }, [roomCode]);
  const [callState, setCallState] = useState<CallState>("idle");
  const [peerLang, setPeerLang] = useState<Lang | null>(null);
  const [liveState, setLiveState] = useState<CallLiveState>("connecting");
  // Is a completed turn's voice-over queued for the next pause?
  // Drives the pill ("Translation queued — speaks at the next
  // pause"). Set by the primary session's onQueuedChange.
  const [translationQueued, setTranslationQueued] = useState(false);
  const [liveFailed, setLiveFailed] = useState<LiveFailureKind | null>(null);
  /** V5 Phase 3 (D3): `chainDead` is RETIRED as a concept — the
   * single Web-Speech-only flag is replaced by the per-peer
   * translation state below (set through ONE setter by every
   * engine onFailure, primary or not). This state variable
   * survives ONLY as a derived mirror for the fail-open banner +
   * the test hook (`translation-local.spec.ts` asserts
   * `h.chainDead`), and is written exclusively by
   * `setPeerTranslationState` — no engine writes it directly
   * any more. Its value means "some peer is failed-open". */
  const [chainDead, setChainDead] = useState<"service-unavailable" | "unsupported" | "exhausted" | null>(null);
  // Dec 6 UAT: which step died — the banner names it
  // ("Transcription stopped" vs "Translation stopped"). The
  // Groq engine reports the step on failure; Web Speech is
  // recognition, so its failure is always "transcribe". Kept as
  // a derived mirror alongside chainDead (see above).
  const [chainDeadStep, setChainDeadStep] = useState<"transcribe" | "translate" | null>(null);
  /** V5 Phase 3 (D3): per-peer translation state — the single
   * failure-flag authority (§7.2-D3). Each peer owns
   * `translationState ∈ {live, degraded, failed-over, paused,
   * failed-open, off-by-mode, unknown}` + cause + failedAt, set
   * through `setPeerTranslationState` by EVERY engine onFailure.
   * The pill + diagnostics derive from these flags via the §7.5
   * table — there is no fallthrough string. */
  const [peerTranslationStates, setPeerTranslationStates] = useState<
    Record<string, V5PeerTranslationState>
  >({});
  const peerTranslationStatesRef = useRef<Record<string, V5PeerTranslationState>>({});
  /** V5 Phase 3 (§1.3): one flag, two engines — the engine this
   * call runs. Default `v4` (V4 stays the fallback until V5
   * passes real-world acceptance); `?engine=v5` or a stored
   * `justalk-engine=v5` preference selects V5. Flippable per
   * call without a redeploy. */
  const [engineFlag] = useState<V5EngineFlag>(() => readEngineFlag());
  /** Dec 12: Gemini 4 Live Translate is the PRIMARY engine;
   * `?engine=v4|v5|speculative` pins the speculative pipeline.
   * `engineUi` is what the label honestly shows right now:
   * gemini4 serving, the backup engine serving (fallback /
   * speculative), or "paused" — a non-core pair whose Gemini 4
   * session is down and for whom NO backup was started. */
  const [primaryEngine] = useState<PrimaryEngine>(() => readPrimaryEngine());
  const [engineUi, setEngineUi] = useState<"gemini4" | "fallback" | "speculative" | "paused">(
    () => (readPrimaryEngine() === "gemini4" ? "gemini4" : "speculative"),
  );
  const gemini4InstrRef = useRef(new Gemini4Instrumentation());
  const gemini4TurnStartedAtRef = useRef(new Map<string, number>());
  /** M5: latest unclaimed speech onset per peer (capture RMS).
   * The next Gemini 4 turn for that peer claims it as its
   * latency-clock start; without an onset (continuous speech)
   * the clock falls back to first heard interim. */
  const gemini4OnsetRef = useRef(new Map<string, number>());
  /** Dec 13: turn ids whose first caption already recorded a
   * latency sample (first heard interim per turn, once).
   * Cleared on teardown with the other per-call sync state. */
  const gemini4CaptionRecordedRef = useRef(new Set<string>());
  /** M2: retry timers re-enter through the routing dispatcher,
   * which is defined after startLiveFor — via this ref. */
  const maybeStartTranslatorForRef = useRef<(peerId: string) => void>(() => {});
  const claimGemini4TurnStart = useCallback(
    (peerId: string, turnId: string): number => {
      const existing = gemini4TurnStartedAtRef.current.get(turnId);
      if (existing) return existing;
      const now = Date.now();
      const onset = gemini4OnsetRef.current.get(peerId);
      const started =
        onset && now - onset >= 0 && now - onset < 20_000 ? onset : now;
      if (onset) gemini4OnsetRef.current.delete(peerId);
      gemini4TurnStartedAtRef.current.set(turnId, started);
      // Prune stale entries (failed/stalled turns) so the map
      // never grows for the call's life.
      if (gemini4TurnStartedAtRef.current.size > 50) {
        for (const [id, at] of gemini4TurnStartedAtRef.current) {
          if (now - at > 60_000) gemini4TurnStartedAtRef.current.delete(id);
        }
      }
      return started;
    },
    [],
  );
  /** V5 Phase 3 (D1): mode/policy lives on the RECIPIENT, never
   * on a session. One entry per peer: the applicator updates it
   * on every mode switch and reads the effective value back
   * into `modeApplied` (diagnostics). */
  const recipientPolicyRef = useRef<Map<string, V5RecipientState>>(new Map());
  const modeAppliedRef = useRef<V5ModeApplied | null>(null);
  /** V5 Phase 3 (D2/§7.7): turn records created at segmentation
   * (engine `onTurnRecord`), keyed by turn id — the watchdog
   * watches THESE, not heard-finals. Each entry carries its
   * peer, so the watchdog can escalate a stale record against
   * the peer whose session owns it. */
  const v5TurnRecordsRef = useRef<Map<string, { peerId: string; record: V5TurnRecord }>>(new Map());
  const v5TurnOutcomesRef = useRef<Map<string, { outcome: V5TurnOutcome; at: number }>>(new Map());
  /** V5 Phase 3 (D2): the last ledger snapshot per peer, kept
   * when its session dies. The V4 onFailure handler nulls
   * `rec.v4` at once, which would take the dead session's
   * ledger with it — the budget-exhaustion evidence would be
   * unreadable exactly when it matters. Stashed here before
   * the null; the hook reads the live session first, then this. */
  const v5LastLedgerRef = useRef<Map<string, V5LedgerSnapshot>>(new Map());
  /** V5 Phase 3 (§7.7 OBS-1): wasted rescue POSTs — a rescue
   * that fired for a merely-slow engine translation. Counted in
   * diagnostics, never hidden. */
  const rescueWastedPostsRef = useRef(0);
  /** V5 Phase 3 (§7.7): the call-mode watchdog skip is logged,
   * not silent — once per call. */
  const watchdogCallModeLoggedRef = useRef(false);
  /** V5 Phase 3 (§7.7): turn ids already noted as stale by the
   * watchdog, so a stalled record is diagnosed once, not every
   * second for the rest of the call. */
  const watchdogStaleTurnsNotedRef = useRef(new Set<string>());
  /** V5 Phase 3 (§7.7): when the session started, for the §7.5
   * row 10/11 split (starting < 10 s vs stalled ≥ 10 s). */
  const sessionStartedAtRef = useRef<number>(Date.now());
  const [translatedCaption, setTranslatedCaption] = useState("");
  const [heardCaption, setHeardCaption] = useState("");
  // Per-peer rolling transcript (Dec 1 group fix): one entry per
  // turn, per peer. The old single caption line let any peer's
  // turn overwrite another's mid-sentence — in a group call a
  // translation vanished before it was fully read, and in Text
  // only (where the text IS the translation) that was the whole
  // translation lost. Interim chunks update the peer's open turn
  // in place (smooth stream, no flicker); a final turn stays on
  // screen while later turns append below it. Capped at 4 turns
  // (no clutter on a phone); the latest turn is mirrored into
  // translatedCaption / heardCaption for the 1:1 paths + suite.
  const [transcriptTurns, setTranscriptTurns] = useState<TranscriptTurn[]>([]);
  const transcriptTurnsRef = useRef<TranscriptTurn[]>([]);
  // Engine attempts this call, in start order ("live" | "groq" |
  // "webspeech") — the suite reads it to prove which engine is
  // primary per mode (Dec 3: Text only starts Groq, the spoken
  // modes start Live). Test-only read path; capped, no UI.
  const engineAttemptsRef = useRef<string[]>([]);
  // Rolling translation feed (user, Dec 1): the per-peer
  // rolling transcript as a feed, newest at the bottom, each
  // line labelled with who said it. Memory-only: it derives
  // from transcriptTurns (no second store), keeps the WHOLE
  // session, and dies with the call. Dec 9 (P2): the feed is
  // the inline transcript panel — the slide-over drawer and
  // its feedOpen state are retired.
  // P0-4 (Dec 3): the diagnostics strip (mic rms / RTP / Rx /
  // Play) is hidden by default — the live pill above it is the
  // human status line. It appears with ?debug=1 in the URL, or
  // by tapping the live pill 5 times within 2 s (tap again 5
  // times to hide it). Initialised false and enabled in an
  // effect, so the server render and the first client render
  // agree (no hydration mismatch on ?debug=1).
  const [showDiag, setShowDiag] = useState(false);
  const diagTapRef = useRef({ count: 0, firstAt: 0 });
  useEffect(() => {
    try {
      if (new URLSearchParams(window.location.search).get("debug") === "1") {
        setShowDiag(true);
      }
    } catch {
      /* ignore */
    }
  }, []);
  const onLivePillTap = useCallback((e: React.MouseEvent) => {
    // The pill sits inside the tap-to-retry-audio area — the
    // diag toggle must not also fire an audio retry.
    e.stopPropagation();
    const now = Date.now();
    const t = diagTapRef.current;
    if (now - t.firstAt > 2000) {
      t.count = 1;
      t.firstAt = now;
    } else {
      t.count += 1;
    }
    if (t.count >= 5) {
      t.count = 0;
      t.firstAt = 0;
      setShowDiag((v) => !v);
    }
  }, []);
  const [muted, setMuted] = useState(false);
  // Dec 10 (phone-test-3, reference layout): Speaker — whether
  // this phone plays call audio at all (remote voice + translation
  // voice-over). ON by default. OFF mutes the remote <audio>
  // elements and cancels any in-flight voice-over, so the call
  // goes silent on this side only; the mic still transmits. This
  // is the reference screen's third call control; the web has no
  // earpiece/speaker routing API, so the control is a real
  // hear/don't-hear toggle, not a routing switch.
  const [speakerOn, setSpeakerOn] = useState(true);
  const speakerOnRef = useRef(true);
  // P0-2 (Dec 3): the call is up but this phone has no mic
  // stream (blocked, or the device has none) — the user hears
  // the other side but cannot be heard. The banner offers a
  // retry; a successful retry re-dials with the new stream
  // (redialAfterMic) because a receive-only connection cannot
  // gain a sender without renegotiation.
  const [micMissing, setMicMissing] = useState(false);
  const micMissingRef = useRef(false);
  const setMicMissingBoth = useCallback((v: boolean) => {
    micMissingRef.current = v;
    setMicMissing(v);
  }, []);
  // P1-1 (Dec 3): the mic watchdog caught the speakerphone AEC
  // gray zone (mic reads live, nothing audible leaves it) —
  // suggest Take turns once per call. Reset in teardown.
  const [echoSuggest, setEchoSuggest] = useState(false);
  const echoSuggestShownRef = useRef(false);
  // P1-4 (Dec 3): "Show what they said" — the heard (original)
  // line under each translation. Default ON: the current
  // behaviour is to show it; the toggle hides it everywhere
  // (caption + history + feed) at once.
  const [showOriginal, setShowOriginal] = useState(true);
  // P1-6 (Dec 3): on a phone the participants list collapses to
  // an avatar strip; tap to expand the full list. Desktop always
  // shows the full list.
  const [participantsExpanded, setParticipantsExpanded] = useState(false);
  // Dec 10 (phone-test-3, reference layout): the call screen's
  // Settings sheet (holds Hear translation — the one mode with
  // no pill), the info card (room code, participants, mode,
  // languages), and which language card's dropdown is open
  // ("mine" | "peer" | null). All local UI state, no call effect.
  const [settingsOpen, setSettingsOpen] = useState(false);
  // R13: Esc closes Settings (was ✕/backdrop only).
  useEffect(() => {
    if (!settingsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSettingsOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen]);
  const [infoOpen, setInfoOpen] = useState(false);
  const [langMenuOpen, setLangMenuOpen] = useState<"mine" | "peer" | null>(null);
  // Dec 26 fix round 2: language is picked once — a menu opened
  // before connect must close the moment the call connects (the
  // chevrons disable, but an already-open menu stayed usable).
  useEffect(() => {
    // R10: speaker mode allows in-call language change, so an
    // open menu stays usable after connect there.
    if (callState === "connected" && jtceModeRef.current !== "speaker") setLangMenuOpen(null);
  }, [callState]);
  // P2-3 (Dec 3): the earphone nudge is a one-time modal on the
  // first connect in a translation mode — not a footer paragraph
  // nobody reads. localStorage flag, once per device.
  const [earphoneNudge, setEarphoneNudge] = useState(false);
  const earphoneNudgeShownRef = useRef(false);
  // P2-5 (Dec 3): offline banner — navigator.onLine + the
  // online/offline events, on the home, waiting and calling
  // screens. A call cannot start or survive offline, and the
  // "Connecting…" spinner alone never says why. Initialised true
  // and synced in an effect, so the server render and the first
  // client render agree (no hydration mismatch when offline).
  const [isOnline, setIsOnline] = useState(true);
  useEffect(() => {
    setIsOnline(navigator.onLine);
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);
  const dismissEarphoneNudge = useCallback(() => {
    setEarphoneNudge(false);
    try {
      window.localStorage.setItem("bhashacall-earphone-nudge-seen", "1");
    } catch {
      /* ignore */
    }
  }, []);
  // Synchronous copy of the mute state — the mic gate composes
  // mute + floor-hold, and the gate runs outside render.
  const mutedRef = useRef(false);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  // Dec 4 swipe-down fix: the WhatsApp share fallback (no Web
  // Share) copies the link instead of navigating — the button
  // shows the confirmation, and the call page stays alive.
  const [waCopied, setWaCopied] = useState(false);
  // Dec 4 — Move to Safari: the button copies the move link and
  // shows the confirmation + how-to note.
  const [safariMoveCopied, setSafariMoveCopied] = useState(false);
  // In-call invite feedback (Dec 1): which confirmation the
  // Add-someone tap produced — native-sheet shared, or link
  // copied as the fallback. Memory-only, gone when the call ends.
  const [inviteCopied, setInviteCopied] = useState(false);
  const [inviteShared, setInviteShared] = useState(false);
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
  // Dec 12 hero: full catalogue codes riding the invite link —
  // the host's real pick (?hostLangCode=fr) and the guest
  // language the host suggested (?guestLang=te). The guest's own
  // pick stays independent: guestLang only pre-selects the
  // joiner dropdown, the core cards still join in one tap.
  const [inviteHostLangCode, setInviteHostLangCode] = useState<string | null>(null);
  const [inviteGuestLangCode, setInviteGuestLangCode] = useState<string>("te");
  // Silence auto-fallback: the call is connected but the translation
  // has produced no audio for a while — hear the other person raw
  // instead of sitting on "Listening…" in silence.
  const [rawFallback, setRawFallback] = useState(false);
  // Dec 9 (V5 seamless fix): Hear translation / Take turns
  // entered but no turn has arrived yet — say "Listening —
  // nothing to translate yet" instead of silence. Set by the
  // 1 s call timer; cleared the moment a translated final lands.
  const [listeningEmpty, setListeningEmpty] = useState(false);
  // Dec 6 UAT: the other side's voice went quiet in Original voice
  // and nothing on screen said why — say so plainly instead of
  // leaving the user in unexplained silence. Fires in Call only /
  // Text only when remote sound was heard before and has now been
  // absent for 10 s (they stepped away, or their app went to the
  // background and its mic capture suspended). Auto-clears when
  // their sound returns.
  const [remoteQuiet, setRemoteQuiet] = useState(false);
  const remoteQuietRef = useRef(false);
  const remoteQuietDismissedRef = useRef(false);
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
  // Group calls (max 4, mesh): one record per REMOTE participant.
  // The FIRST peer connected is the "primary" — the single-peer
  // refs below (mediaConnRef, remoteStreamRef, liveRef, peerLang,
  // analyserRef, mediaPcRef) mirror it, so every 1:1 code path
  // reads the primary exactly as before. Additional peers live
  // only in this map, with their own media/data connections,
  // remote stream, audio element, analyser and translation
  // session. When the primary leaves and others remain, another
  // peer is promoted to primary (setPrimaryPeer) and the mirrors
  // re-point at it.
  type PeerRecord = {
    id: string;
    lang: Lang | null;
    /** Dec 12 hero: the peer's full catalogue code when they
     * picked a non-core language (hello/profile/presence
     * langCode). Null/absent = core pick, `lang` is the truth. */
    langCode?: string | null;
    /** Conference identity (Dec 11): chosen name + mute state,
     * learned from hello/profile/roster/metadata. */
    name: string | null;
    muted: boolean;
    /** Stable per-browser-profile id (Dec 5 — the phantom
     * third person): the same for every tab this person opens.
     * Learned from the hello / media-call metadata; the host
     * replaces a stale roster entry when a rejoin arrives with
     * the same device id under a new peer id. Null until the
     * peer's first hello/metadata arrives (old clients never
     * send one). */
    deviceId: string | null;
    mediaConn: MediaConnection | null;
    /** When the current media conn was wired (D2: a conn hanging
     * in ICE "new" past its budget is stale, not establishing). */
    mediaConnAt: number;
    dataConn: DataConnection | null;
    pc: RTCPeerConnection | null;
    iceState: string | null;
    stream: MediaStream | null;
    isFake: boolean;
    live: CallLiveSession | null;
    liveState: CallLiveState;
    /** Previous live state (per-peer Moderated handover signal:
     * speaking -> listening while waiting = turn done). */
    prevLiveState: CallLiveState;
    analyser: AnalyserNode | null;
    analyserSource: MediaStreamAudioSourceNode | null;
    /** Speaking right now (RMS over the 0.02 threshold, 3 s
     * peak-hold like the remote meter) — drives the per-peer
     * speaking dot in the roster. */
    speaking: boolean;
    /** Speaking state signaled BY this peer over the data
     * channel (their own mic level, measured on their side) +
     * when it arrived. OR'd with the local RMS meter — the
     * signal expires SPEAKING_SIGNAL_TTL_MS after the last
     * refresh, so a stale "true" can never stick the badge on.
     * (Speaking indicator, Dec 1.) */
    peerSpeaking: boolean;
    peerSpeakingAt: number;
    lastSpeechAt: number;
    lastSoundAt: number;
    mediaFlowing: boolean;
    heardAny: boolean;
    /** This peer's translation turn completed (text final +
     * voice-over drained) — the Moderated handover signal, per
     * peer (the 1:1 turnDoneRef mirrors the primary's). */
    turnDone: boolean;
    rtpStalled: boolean;
    prevBytes: number;
    rtpDelta: number;
    lastGrowthAt: number;
    /** An outbound dial to this peer is in flight (glare guard). */
    dialing: boolean;
    /** A re-call / replacement stream for this peer is expected —
     * the next stream replaces the current one (round 5). */
    expectReplacement: boolean;
    /** When this peer's translation last had activity (a turn in
     * flight — the Moderated watchdog must not fire while the
     * translation is still generating). */
    lastTurnActivityAt: number;
    /** When this peer's turn last completed (text final +
     * voice-over drained). */
    lastTurnCompletedAt: number;
    /** This peer sent a graceful bye over the data channel. */
    byeReceived: boolean;
    /** Failed re-dial attempts for this peer (bounded — a peer
     * that never comes back is dropped, not re-dialed forever). */
    redialAttempts: number;
    /** Live-session start retries for this peer (Dec 1 group
     * fix): a failed session (rate-limited / unavailable) is
     * retried on a backoff instead of leaving that peer
     * untranslated for the whole call. No-key is never retried. */
    liveRetries: number;
    liveRetryTimer: ReturnType<typeof setTimeout> | null;
    /** The live-started diagnostic for this peer was logged. */
    liveStartedLogged: boolean;
    /** V4 engine session for this peer (Dec 8, 2026 — the V4
     * branch runs V4 by default; see startV4For). Runs while Live
     * is down... no: V4 IS the engine here — Groq runs only while
     * V4 is down, and the page pre-empts it the moment V4
     * recovers. Null when V4 (or nothing) is the translator. */
    v4: CallV4Session | null;
    /** Which STT leg is live on this peer's V4 session (the pill
     * names it — QUALITY-BAR item 28). Null until the V4 session
     * reports its first leg. */
    v4SttLeg: V4SttLeg | null;
    /** Groq fallback session for this peer (Dec 3) — runs only
     * while the Live session is down; the page pre-empts it the
     * moment Live recovers. Null when Live (or nothing) is the
     * translator. */
    groq: CallGroqSession | null;
    /** Which engine is currently translating this peer's speech:
     * "v4" (the V4 engine — Live STT + B→D translate), "live"
     * (Gemini), "groq" (fallback), "webspeech" (the speaker-side
     * Web Speech fallback, whose text arrives over the data/media
     * path), or null (no translation). */
    translatorKind: "v4" | "live" | "groq" | "webspeech" | "gemini4" | null;
    /** Dec 12: Gemini 4 retry budget/timer (separate from the
     * V4/Live retry so the two chains never clear each other). */
    gemini4Retries: number;
    gemini4RetryTimer: ReturnType<typeof setTimeout> | null;
    /** Dec 20 flap budget: when the current Live/Gemini4 (and
     * V4) session entered listening. The retry budget refills
     * only after sustained health (retryCountAfterFailure) —
     * a session that establishes then dies on a 502 seconds
     * later must not refill it and pre-empt the fallback
     * forever. Null when no session is listening. */
    liveListeningSinceAt: number | null;
    v4ListeningSinceAt: number | null;
  };
  /** What the roster card renders: one row per participant. */
  type ParticipantView = {
    id: string;
    lang: Lang | null;
    /** Full catalogue code (non-core pick) — labels read this,
     * never the core fallback in `lang`. */
    langCode: string | null;
    /** Conference identity (Dec 11): name, initials, roster-slot
     * colour (same on every phone), mute state. */
    name: string | null;
    displayName: string;
    initials: string;
    color: string;
    rosterIndex: number;
    muted: boolean;
    speaking: boolean;
    /** Moderated mode: this participant holds the floor. */
    hasFloor: boolean;
    isHost: boolean;
    isMe: boolean;
    isPrimary: boolean;
    /** Dec 5: this participant backgrounded the app and is
     * inside the 3-minute grace — shown with an "Away" badge
     * on their row, distinct from a joined-and-present peer,
     * so the head count never reads as a phantom third person
     * with no visible difference. */
    isAway: boolean;
    /** Dec 5 follow-up: whether any audio ever arrived from
     * this participant (a LIVE audio track on their remote
     * stream — a bare empty MediaStream does not count). */
    hasAudio: boolean;
    /** Dec 5 follow-up: WHY they are away — "away" (stepped
     * away, media behind them) or "no-audio" (audio never
     * arrived — shown as "waiting for audio", not "stepped
     * away"); null when present. */
    awayKind: "away" | "no-audio" | null;
  };
  // One turn in the rolling transcript — see lib/transcript-turns
  // (the type lives there with the FIFO pairing rule).
  /** The transcript keeps the WHOLE session (Dec 2, user: the
   * feed was losing turns): every turn from call start until
   * the call ends, newest at the bottom. There used to be a
   * 4-turn cap here — in a 3-person call with fast
   * back-and-forth the 5th turn pushed the 1st off the feed,
   * so nobody could follow what was said. Memory-only (a few
   * hundred small rows at most in a call) and wiped when the
   * call ends, so keeping the full session costs nothing
   * persistent. */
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
  // Four call modes (user, Nov 30, confirmed; renamed Dec 3,
  // review P1-1 — default Hear translation since Dec 3):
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
  // P1-1 (Dec 3): the default room mode was Hear translation
  // ("translated") per the Dec 3 review. Reverted Dec 3, ~3:25 p.m.
  // at the user's choice — back to the Nov 30 user-confirmed
  // default (Call only). A joiner still adopts the host's mode
  // on join (P0-1).
  const [voiceMode, setVoiceModeState] = useState<VoiceMode>("call");
  // P1-1: the ref must match the state default — it is the copy
  // the engine reads (translator gating, instruction builder),
  // and only setVoiceMode writes it.
  const voiceModeRef = useRef<VoiceMode>("call");
  // P2-3 (Dec 3): the earphone nudge fires once, on the first
  // connect in a translation mode — a modal, not a footer
  // paragraph. The ref stops it re-firing within the session;
  // the localStorage flag stops it on later calls.
  useEffect(() => {
    if (callState !== "connected" || voiceMode === "call") return;
    // R10: no full-screen earphone modal over the speaker test
    // screen — it blocked the Hear/Original switch row.
    if (jtceModeRef.current === "speaker") return;
    if (earphoneNudgeShownRef.current) return;
    earphoneNudgeShownRef.current = true;
    try {
      if (!window.localStorage.getItem("bhashacall-earphone-nudge-seen")) {
        setEarphoneNudge(true);
      }
    } catch {
      /* storage unavailable — no modal */
    }
  }, [callState, voiceMode]);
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
  // Speaking indicator (Dec 1): my own speaking state + the
  // debounced data-channel signal to the peer. localSpeaking is
  // the same 0.003 threshold + 3 s peak-hold as the mic "live"
  // token in the diagnostics tick. lastSpeakingSent records the
  // last value the send path DECIDED to send (even when the
  // channel is down, like lastFloorSentRef — the suite reads it
  // to prove the tick decided to signal). The sender re-sends
  // while speaking (heartbeat) so the receiver's expiry never
  // clears a long turn mid-speech.
  const [localSpeaking, setLocalSpeaking] = useState(false);
  const localSpeakingRef = useRef(false);
  const lastSpeakingSentRef = useRef<boolean | null>(null);
  const lastSpeakingSentAtRef = useRef(0);
  // Whether the remote side has spoken at least once since the
  // current floor began — the watchdog (lost-take repair) must
  // not fire before the new holder has even started: after a
  // legitimate take the old holder would otherwise free the floor
  // 4 s later, while the new holder is still thinking, and
  // re-take it by speaking — the floor ping-pongs. Reset on every
  // floor change.
  const remoteSpokeSinceFloorRef = useRef(false);
  // Round 12 (Bug 3): consecutive SILENT 12 s fallback transfers
  // in a row. In a quiet call both sides are silent, so each
  // side's fallback hands the floor to the other every 12 s
  // forever. After 2 silent transfers the floor settles to
  // "open" instead — either side can take it by speaking. Reset
  // whenever anyone speaks, or on a legitimate take.
  const silentFallbackCountRef = useRef(0);
  // The listener's translation of the current turn completed (its
  // text is final and its voice-over drained) while I was waiting
  // — the signal that lets my side TAKE the floor. Set in the
  // Live onState callback, cleared on every floor change.
  const turnDoneRef = useRef(false);
  // Played-turn count that survives a Live session restart (an
  // ICE-flap recall ends the old session and starts a fresh one —
  // its per-session counter resets, this one does not). The suite
  // reads it to prove queued turns still play after a restart.
  // (Dec 1 missed-speech fix, drop point 7.)
  const playedTurnsTotalRef = useRef(0);
  const playedTurnTextsRef = useRef<string[]>([]);
  // Dec 9 (V5 seamless fix): voice-overs that ACTUALLY started
  // audio, counted from the engines' `voice-over-started` diag
  // events (with turn id) — the audible proof for Hear
  // translation. turnsPlayed must be > 0 in the next phone test;
  // this count is the cross-check that survives a session
  // restart, like playedTurnsTotal above.
  const voiceOverStartedTotalRef = useRef(0);
  // Dec 9: when this phone entered a spoken translation mode
  // (translated / moderated) — the "Listening — nothing to
  // translate yet" note shows when no turn has arrived N
  // seconds after entry, instead of unexplained silence.
  const translatedModeEnteredAtRef = useRef(0);
  // Silent call diagnostics (Dec 1): invisible per-call capture
  // for Muse triage — nothing in the UI (see lib/call-diag.ts).
  // Started when the call screen opens, finalised in endCall.
  const diagRef = useRef<CallDiag | null>(null);
  // When the current turn's translated text went final — the
  // voice-over delay is measured from here to the voice starting.
  const diagTranslatedFinalAtRef = useRef(0);
  // Held state a dying session hands to its replacement (an
  // ICE-flap recall): queued voice-overs + buffered remote audio,
  // keyed by the OLD peer id until the replacement call arrives
  // with the new one. (Dec 1 missed-speech fix, drop point 7.)
  const pendingHeldStateRef = useRef(new Map<string, HeldState>());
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
  // Dec 10 (phone-test-3, Item 2): every mode switch must take
  // effect — no silent veto. Two mechanisms made switches stick
  // in the old mode: (a) the stale-drop in applyModeMessage
  // compared wall-clock stamps across phones whose clocks can
  // differ by seconds, so a joiner's switch looked "old" and was
  // dropped; (b) the first-30-s host-wins roster rule rewound a
  // joiner's tap on every heartbeat. The replacement rule is
  // arrival-based: a switch counts as mine (a local tap) only if
  // I tapped within the last 1.5 s — otherwise an incoming switch
  // applies, whatever its stamp says. lastLocalTapAt records my
  // last tap (set in setVoiceMode when the call is a tap, not a
  // received switch); modeStartTimers holds the staggered
  // translator-start timeouts a switch schedules, so a rapid
  // switch back to Call only cancels them instead of letting a
  // stale timer restart a translator after endLive().
  const lastLocalTapAtRef = useRef(0);
  const modeStartTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  // R10: mode-switch re-send timers (convergence retry).
  const modeResendTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  // Dec 5 round 3 — which side authored my current mode. A
  // roster is a snapshot: it can lag a mode message that already
  // landed, and the first-30-s host-wins rule would then let an
  // older roster rewind a newer host switch (the joiner showed
  // two green buttons for ~8 s). lastHostModeAt is the stamp of
  // the most recent HOST-authored mode applied here; modeFromHost
  // says the current mode came from the host. The roster guard
  // (applyRoster) only lets a roster move a host-authored mode
  // when its stamp is at least that new — a same-or-newer roster
  // confirms, an older one is the switch's own echo arriving
  // late. A locally-tapped mode keeps the old first-30-s +
  // stamp-comparison rules exactly.
  const lastHostModeAtRef = useRef(0);
  const modeFromHostRef = useRef(false);
  // P0-1 (Dec 3): the room's mode converges on the HOST's mode.
  // joinedAtRef marks when this side entered the call; for the
  // first 30 s the host's mode wins outright — a roster carrying
  // it is applied even if this side switched mode more recently,
  // so a guest's default "Hear translation" can never stick while
  // the host is in another mode. modeSynced is false for a joiner
  // until the first roster / mode message lands (the host is the
  // authority, so it starts synced); while false the mode toggle
  // shows "Syncing the room's mode…" instead of presenting the
  // default as the room's mode.
  const joinedAtRef = useRef(0);
  const [modeSynced, setModeSynced] = useState(true);
  const modeSyncedRef = useRef(true);
  const markModeSynced = useCallback(() => {
    modeSyncedRef.current = true;
    setModeSynced(true);
  }, []);
  // The transient "They switched to …" notice (the other side's
  // mode switch), cleared after 5 s.
  const [modeNotice, setModeNotice] = useState<string | null>(null);
  const modeNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Dec 6: the transient fallback-leg notice — a cloud leg
  // failed and a later leg is serving the turn ("Groq was
  // unavailable — translating via Gemini"). Plain words, gone
  // after 8 s, cleared at once when the primary leg serves
  // again. The Dec 6 outage showed nothing on screen while
  // the chain silently died leg by leg.
  const [legNotice, setLegNotice] = useState<string | null>(null);
  const legNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showLegNotice = useCallback(
    (step: "transcribe" | "translate", leg: "groq" | "ernie" | "gemini" | "groq-b" | "openrouter-d" | "gemini-lite") => {
      if (leg === "groq" || leg === "groq-b") {
        if (legNoticeTimerRef.current) {
          clearTimeout(legNoticeTimerRef.current);
          legNoticeTimerRef.current = null;
        }
        setLegNotice(null);
        return;
      }
      // V4 (Dec 8): Arm B (groq-b) is the translation primary, so
      // it clears the notice like Groq did; Arm D (openrouter-d)
      // is the fallback — say so plainly, like the old ERNIE leg.
      const text =
        leg === "openrouter-d"
          ? "Groq translation was unavailable — translating via OpenRouter."
          : step === "transcribe"
            ? "Groq transcription was unavailable — transcribing this call via Gemini."
            : leg === "ernie"
              ? "Groq translation was unavailable — translating via ERNIE."
              : "Groq and ERNIE translation was unavailable — translating via Gemini.";
      setLegNotice(text);
      if (legNoticeTimerRef.current) clearTimeout(legNoticeTimerRef.current);
      legNoticeTimerRef.current = setTimeout(() => {
        legNoticeTimerRef.current = null;
        setLegNotice(null);
      }, 8000);
    },
    [],
  );
  // Conversation repair (Dec 2): the transient "asked you to
  // repeat that" notice — a peer asked THIS phone's user to
  // clarify a turn. Small and non-interrupting, gone after 6 s.
  // It never mutes audio, never auto-replays anything, and never
  // touches the mic. The last clarify request this phone sent is
  // STATE, not a ref — a ref would not re-render, so the test
  // hook (and any reader) would keep seeing the stale value
  // after the tap. The wire itself is untestable in the VM,
  // same pattern as lastSpeakingSent.
  const [clarifyNotice, setClarifyNotice] = useState<string | null>(null);
  const [hostNotice, setHostNotice] = useState<string | null>(null);
  // Multi-call drop (Dec 17): plain "X left — the call continues
  // with 2 people" / "X rejoined" notice for the people who
  // remain. Transient (8 s), never interrupts audio/translation.
  const [peerNotice, setPeerNotice] = useState<string | null>(null);
  const peerNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showPeerNotice = useCallback((text: string) => {
    setPeerNotice(text);
    if (peerNoticeTimerRef.current) clearTimeout(peerNoticeTimerRef.current);
    peerNoticeTimerRef.current = setTimeout(() => setPeerNotice(null), 8000);
  }, []);
  const showPeerNoticeRef = useRef(showPeerNotice);
  showPeerNoticeRef.current = showPeerNotice;
  const clarifyNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [lastClarifySent, setLastClarifySent] = useState<{ to: string; turnId?: string; at: number } | null>(null);
  // Per-turn "Original" toggles (Dec 2): the heard line is shown
  // by default, exactly as before — this set holds the turns
  // whose original the user hid, to focus on the translation.
  // Tapping "Show original" brings it back.
  const [originalHidden, setOriginalHidden] = useState<Set<string>>(new Set());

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
    // Group mode: the legacy floor protocol does not apply — the
    // host arbitrates via floor-state. Only the "open" state has a
    // group meaning (entering/leaving Moderated): the host
    // broadcasts it; a joiner does nothing (the host broadcasts
    // when it applies the mode switch).
    if (peersRef.current.size >= 2) {
      if (state === "open" && roleRef.current === "host") {
        broadcastFloorStateRef.current(null);
      }
      return;
    }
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
  // Speaking indicator (Dec 1 group fix): tell the peer(s)
  // whether I am speaking — IMMEDIATELY on change. The old
  // 150 ms trailing debounce sat on top of the 1 s meter tick,
  // so the badge lagged a full second behind the voice; the 3 s
  // peak-hold on the speaking state itself already stops mic
  // flicker from spamming the channel. A heartbeat re-send every
  // ~1.5 s while speaking keeps the receiver's 4 s expiry from
  // clearing a long turn mid-speech. Recorded even when no
  // channel is open (like sendFloor) — the suite reads
  // lastSpeakingSent to prove the tick DECIDED to signal (the
  // wire itself is untestable in the VM: the data channel never
  // opens there). Called from the 150 ms speaking tick, which
  // is the clock that reads my mic level.
  const maybeSendSpeaking = useCallback((speaking: boolean) => {
    const now = Date.now();
    const changed = lastSpeakingSentRef.current !== speaking;
    const heartbeatDue = speaking && now - lastSpeakingSentAtRef.current > 1500;
    if (!changed && !heartbeatDue) return;
    if (callStateRef.current !== "connected") return;
    lastSpeakingSentRef.current = speaking;
    lastSpeakingSentAtRef.current = now;
    // Silent diagnostics: my own speaking transitions (change
    // only — the ~1.5 s heartbeat re-send is not a new turn).
    if (changed) diagRef.current?.noteSpeaking("me", speaking);
    sendToAllDataConnsRef.current({ type: "speaking", speaking, at: now });
  }, []);
  // Minimize / background (Dec 3): tell the peer(s) I am leaving
  // the foreground, so they extend my recovery grace to 3 minutes
  // instead of ending the call at 30 s. Best-effort over the data
  // channel — sent on hide and on pagehide; if it never arrives
  // the normal 30 s grace still applies. Never ends anything
  // locally: this tab only resumes/reconnects on return.
  const sendBackgrounded = useCallback(() => {
    if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
    if (callStateRef.current !== "connected" && callStateRef.current !== "connecting") return;
    // Dec 9 (P3): the send's success is LOGGED, not ignored —
    // the Dec 9 lock drop was diagnosed as "the backgrounded
    // signal never got out", and the old code could not tell a
    // dead channel from a signal that never fired.
    const sent = sendToAllDataConnsRef.current({ type: "backgrounded", at: Date.now() });
    if (!sent) {
      // D2: media-path fallback — without it a minimised guest
      // whose data channel is down looks departed to the host's
      // presence prune instead of stepped-away (3-minute grace).
      try {
        const peer = peerRef.current;
        if (peer && !peer.destroyed) {
          for (const entry of rosterRef.current) {
            if (entry.id === myPeerIdRef.current) continue;
            const back = peer.call(entry.id, localStreamRef.current ?? new MediaStream(), {
              metadata: { lang: myLangRef.current, backgrounded: true },
            });
            back.on("error", () => {});
            setTimeout(() => { try { back.close(); } catch { /* closed */ } }, 10000);
          }
        }
      } catch {
        /* best-effort */
      }
    }
    diagRef.current?.noteEngineEvent(
      "backgrounded",
      sent ? "tab hidden — peers told" : "tab hidden — data channel dead, peers NOT told",
    );
    if (!sent) {
      // Server-side triage evidence (sendBeacon survives
      // pagehide, where fetch would be cancelled): the beacon
      // CANNOT reach the peer — there is no server relay for
      // peer signals (PeerJS brokers signalling; the app has
      // no peer-signal store) — but it leaves a server-side
      // record that this tab backgrounded with a dead channel,
      // so the next lock-drop diagnosis can tell a dead channel
      // from a signal that never fired. The survivor-side
      // recovery (track.onended → startRecovery, 3-minute
      // grace) is what actually saves the call.
      try {
        const callId = diagRef.current?.callId ?? "noroom";
        navigator.sendBeacon(
          "/api/diag",
          JSON.stringify({
            kind: "event",
            callId,
            event: "backgrounded",
            detail: "tab hidden — data channel dead, beacon sent",
            peer: shortPeerId(myPeerIdRef.current ?? ""),
            at: Date.now(),
          }),
        );
      } catch {
        /* best-effort only */
      }
    }
  }, []);
  // Ref mirror (same pattern as startRecoveryRef): the
  // visibilitychange/pagehide effects have [] deps and must reach
  // the current sender without re-subscribing.
  const sendBackgroundedRef = useRef(sendBackgrounded);
  sendBackgroundedRef.current = sendBackgrounded;
  // Return from background (Dec 5 follow-up): tell the peer(s)
  // I am back in the foreground, so a "stepped away" note left
  // by my earlier hide clears at once. Best-effort, like the
  // backgrounded signal — sent on return to visible. Without
  // it the only clears were a speaking signal (and, per the
  // comment on clearPeerBackgrounded, media/hello — which the
  // code never actually did), none of which arrive while audio
  // is blocked.
  const sendReturned = useCallback(() => {
    if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
    if (callStateRef.current !== "connected" && callStateRef.current !== "connecting") return;
    // Dec 26 join fix: iOS suspends a backgrounded host tab and
    // its PeerJS socket dies, unregistering bc-<room> — guests
    // then get peer-unavailable and cannot join. On return to
    // foreground, re-register the same peer id at once.
    try {
      const peer = peerRef.current;
      if (peer && !peer.destroyed && peer.disconnected) peer.reconnect();
    } catch { /* recovery paths still govern */ }
    sendToAllDataConnsRef.current({ type: "returned", at: Date.now() });
    diagRef.current?.noteEngineEvent("backgrounded", "tab visible again — peers told");
  }, []);
  const sendReturnedRef = useRef(sendReturned);
  sendReturnedRef.current = sendReturned;
  // Fast close (Dec 5 follow-up #3): tell the peer(s) this tab
  // is going away for real, so the survivor ends the call in
  // seconds instead of waiting out the 3-minute grace. Sent on
  // pagehide ONLY while this tab is visible — pagehide fires on
  // close, navigation AND reload, and on a background tab being
  // discarded by the OS. A visible tab going away is a real
  // close (or a reload, which the 10 s return-grace absorbs); a
  // hidden tab going away is a discard/minimise, and that peer
  // keeps the 3-minute grace via "backgrounded" instead. The
  // data channel may already be dead (best-effort — the
  // watchdog is the fallback), so "backgrounded" is still sent
  // right after this.
  const sendLeaving = useCallback(() => {
    if (document.visibilityState !== "visible") return;
    if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
    if (callStateRef.current !== "connected" && callStateRef.current !== "connecting") return;
    try {
      const sent = sendToAllDataConnsRef.current({ type: "leaving", at: Date.now() });
      if (!sent) {
        // D2 media-path fallback (see sendBackgrounded).
        const peer = peerRef.current;
        if (peer && !peer.destroyed) {
          for (const entry of rosterRef.current) {
            if (entry.id === myPeerIdRef.current) continue;
            const back = peer.call(entry.id, localStreamRef.current ?? new MediaStream(), {
              metadata: { lang: myLangRef.current, leaving: true },
            });
            back.on("error", () => {});
            setTimeout(() => { try { back.close(); } catch { /* closed */ } }, 10000);
          }
        }
      }
    } catch {
      /* best-effort only */
    }
    diagRef.current?.noteEngineEvent("backgrounded", "tab closing — peers told (leaving)");
  }, []);
  const sendLeavingRef = useRef(sendLeaving);
  sendLeavingRef.current = sendLeaving;

  // Dec 9 (P3, screen lock): keep the screen awake during a
  // call — a locked screen kills the audio track on iOS and
  // the survivor's side must recover, not end. The Wake Lock
  // API (navigator.wakeLock) is the only in-page defence; it
  // is requested when the call screen opens, re-acquired when
  // the tab returns to visible (the OS releases the lock on
  // hide), and released when the call ends. It cannot keep
  // audio running while the screen IS locked — the promise is
  // "the screen stays awake so the call is not interrupted",
  // and when the lock cannot be held the note below says so
  // plainly instead of claiming background calling works.
  // Defensive cast: the API is not in every browser's types,
  // and unsupported browsers take the note path, never a crash.
  type WakeLockSentinelLike = {
    release: () => Promise<void>;
    addEventListener?: (type: string, listener: () => void) => void;
  };
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const [wakeLockNote, setWakeLockNote] = useState<string | null>(null);
  const requestWakeLock = useCallback(async (): Promise<void> => {
    if (wakeLockRef.current) return; // already held
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
    };
    if (!nav.wakeLock?.request) {
      setWakeLockNote(
        "This browser can't keep the screen awake — if the screen locks, the call will pause and resume when you unlock.",
      );
      return;
    }
    try {
      const sentinel = await nav.wakeLock.request("screen");
      wakeLockRef.current = sentinel;
      setWakeLockNote(null);
      sentinel.addEventListener?.("release", () => {
        wakeLockRef.current = null;
      });
    } catch {
      // Refused (low battery, OS policy) — the call still
      // works; the note says so plainly.
      setWakeLockNote(
        "The screen couldn't be kept awake — if the screen locks, the call will pause and resume when you unlock.",
      );
    }
  }, []);
  const releaseWakeLock = useCallback((): void => {
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    if (sentinel) void sentinel.release().catch(() => {});
  }, []);
  // Ref mirror (same pattern as sendBackgroundedRef): the
  // visibilitychange effect has [] deps and must reach the
  // current requester without re-subscribing.
  const requestWakeLockRef = useRef(requestWakeLock);
  requestWakeLockRef.current = requestWakeLock;
  // Hold the lock while the call screen is up; release it when
  // the call ends (or the screen leaves "calling").
  useEffect(() => {
    if (screen === "calling") {
      void requestWakeLock();
    } else {
      releaseWakeLock();
      setWakeLockNote(null);
    }
  }, [screen, requestWakeLock, releaseWakeLock]);
  // A peer told us they backgrounded the app: mark them away
  // (the "stepped away" note) and remember the timestamp — the
  // recovery grace for them is 3 minutes while the flag is set.
  const markPeerBackgrounded = useCallback((id: string) => {
    backgroundedPeersRef.current.set(id, Date.now());
    setAwayPeers((prev) => (prev.includes(id) ? prev : [...prev, id]));
    syncParticipantsRef.current();
    diagRef.current?.noteEngineEvent("backgrounded", `peer ${shortPeerId(id)} stepped away`);
  }, []);
  // The peer is back: media, a speaking signal, or a fresh hello
  // clears the away flag (and the 3-minute grace with it).
  const clearPeerBackgrounded = useCallback((id: string) => {
    if (!backgroundedPeersRef.current.has(id)) return;
    backgroundedPeersRef.current.delete(id);
    setAwayPeers((prev) => prev.filter((p) => p !== id));
    syncParticipantsRef.current();
  }, []);
  // Fast close (Dec 5 follow-up #3): cancel the leaving timer —
  // the peer came back (hello, media, or "returned" after a
  // reload), so the "leaving" was a reload, not a close.
  const cancelLeavingGrace = useCallback((id: string) => {
    const t = leavingTimersRef.current.get(id);
    if (t !== undefined) {
      clearTimeout(t);
      leavingTimersRef.current.delete(id);
    }
    leavingPeersRef.current.delete(id);
  }, []);
  // Fast close (Dec 5 follow-up #3): the peer's tab is going
  // away (pagehide: close, navigation, reload) — NOT a
  // minimise (that only fires visibilitychange, never pagehide,
  // and sends "backgrounded" instead). End fast, but give a
  // reload a chance to come back: the timer fires only if no
  // hello, media or "returned" arrives from that peer inside
  // the grace. A minimise/background must NOT end the call —
  // that path never sends "leaving" and keeps the 3-minute
  // grace. The ending is the honest "didn't come back" one,
  // never a relay error — the peer is gone, the network is not
  // to blame. Mirrors the bye branch's head count: the host
  // leaving, or the last other peer leaving, ends the call; in
  // a group the peer just drops from the roster after the
  // grace. Only armed while a call is live and the peer is a
  // known participant — a stranger closing a join tab must
  // never end the host's waiting room.
  const handlePeerLeaving = useCallback(
    (id: string) => {
      if (tearingDownRef.current) return;
      if (screenRef.current !== "calling") return;
      if (id !== hostIdRef.current && !rosterRef.current.some((p) => p.id === id)) return;
      cancelLeavingGrace(id);
      leavingPeersRef.current.add(id);
      const grace =
        (
          window as unknown as {
            __BHASHACALL_TEST__?: { leavingGraceMs?: number };
          }
        ).__BHASHACALL_TEST__?.leavingGraceMs ?? LEAVING_GRACE_MS;
      const t = setTimeout(() => {
        leavingTimersRef.current.delete(id);
        leavingPeersRef.current.delete(id);
        if (tearingDownRef.current) return;
        if (screenRef.current !== "calling") return;
        // A return (hello/media/"returned") cancels the timer,
        // so reaching here means the peer really is gone.
        // Multi-call drop (Dec 17): in a 3+ call a departure —
        // host included — never ends the session for the rest.
        if (isDuplicateDeparture({ id, rosterIds: rosterRef.current.map((e) => e.id), peerIds: [...peersRef.current.keys()], hostId: hostIdRef.current })) return;
        const action = departureAction({
          participantCount: participantCount(rosterRef.current.length, peersRef.current.size),
          departingIsHost: id === hostIdRef.current,
        });
        if (action === "elect") handleHostLossRef.current(id);
        else if (action === "remove") removePeerRef.current(id, "left");
        else endCallRef.current("The call dropped — the connection didn't come back. Try again.");
      }, grace);
      leavingTimersRef.current.set(id, t);
    },
    [cancelLeavingGrace],
  );
  // Multi-call drop (Dec 17): ONE bye handler for data + media.
  // Every leaver sends both; the duplicate copy must be ignored
  // (it would recount the shrunken room as 1:1 and end the
  // survivors' session — QA C1). End-for-everyone is honoured
  // only from the current host, on either path (QA H1).
  const handlePeerBye = useCallback((fromId: string, endForAll = false) => {
    if (tearingDownRef.current) return;
    if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
    if (endForAll && fromId === hostIdRef.current) {
      byeReceivedRef.current = true;
      endCallRef.current("The host ended the call.");
      return;
    }
    if (isDuplicateDeparture({ id: fromId, rosterIds: rosterRef.current.map((e) => e.id), peerIds: [...peersRef.current.keys()], hostId: hostIdRef.current })) return;
    const action = departureAction({
      participantCount: participantCount(rosterRef.current.length, peersRef.current.size),
      departingIsHost: fromId === hostIdRef.current,
    });
    if (action === "elect") handleHostLossRef.current(fromId);
    else if (action === "remove") removePeerRef.current(fromId, "bye");
    else {
      byeReceivedRef.current = true;
      endCallRef.current("The other person left the call.");
    }
  }, []);
  const handlePeerByeRef = useRef(handlePeerBye);
  handlePeerByeRef.current = handlePeerBye;

  // Dec 5 round 3 — replaced by another tab: the host moved my
  // roster slot to a rejoin from the same browser profile and
  // told me so just before closing my connections. End QUIETLY:
  // no bye (a bye would end the host's 1:1 call — the slot is
  // still live, just under the new tab now), no recovery and no
  // re-dial (tearingDown suppresses both, and the 400 ms
  // teardown beats the 1.5 s redial timer). The ended screen
  // says plainly what happened instead of a network error.
  const handleReplaced = useCallback(() => {
    endCallRef.current("This call moved to another tab.", { quiet: true });
  }, []);
  // Mode sync (user, Nov 30): a switch on either phone applies on
  // both. sendMode is best-effort over the data channel; when the
  // channel is not open the switch is remembered as pending and
  // goes out when the channel opens (see wireDataConn) — until
  // then the other side simply stays on its mode, and the modes
  // can diverge. The receiver is applyModeMessage (defined after
  // setVoiceMode, reached here through its ref so the data
  // handler, defined earlier, can call it).
  const sendMode = useCallback((mode: VoiceMode, at: number) => {
    // Fan out to every open data conn (in 1:1 that is just the
    // one). The mode is pending only if NO conn was open — it
    // goes out when the next channel opens (see wireDataConn);
    // a peer whose channel was down during the switch converges
    // via the roster re-sync instead.
    const sent = sendToAllDataConnsRef.current({ type: "mode", mode, at });
    if (sent) {
      lastModeSentRef.current = mode;
      pendingModeRef.current = null;
      return;
    }
    pendingModeRef.current = mode;
  }, []);
  const applyModeMessageRef = useRef<
    (m: ModeMessage, opts?: { silent?: boolean; fromHost?: boolean }) => void
  >(() => {});
  // Speaking indicator (Dec 1): the receiver for a peer's
  // speaking signal. A ref (like applyModeMessageRef) so the data
  // handler, defined before applySpeakingMessage, can call it,
  // and so the test hook always reads the live function.
  const applySpeakingMessageRef = useRef<(from: string, speaking: boolean, at?: number) => void>(() => {});
  // Conversation repair (Dec 2): the receiver for a peer's
  // clarify request. A ref (like applyModeMessageRef) so the data
  // handler, defined before applyClarifyMessage, can call it,
  // and so the test hook always reads the live function.
  const applyClarifyMessageRef = useRef<(from: string, turnId?: string) => void>(() => {});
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
  // Since when has the mic read STRONG (RMS > 0.01)? The silence
  // clock resets only after ~5 s of sustained strong level — a
  // single loud flicker must not starve the watchdog.
  const micStrongSinceRef = useRef(0);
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
  // P0-2: same pattern for ensureMic — handleIncomingCall (defined
  // before ensureMic) awaits the mic before answering a real call.
  const ensureMicRef = useRef<() => Promise<MediaStream | null>>(async () => null);
  // ICE-flap recovery (round 5): the call is wobbling and we are
  // trying to bring it back — the screen stays up, the timer keeps
  // running, and the call only ends if the grace runs out.
  const [reconnecting, setReconnecting] = useState(false);
  // P0-3 (Dec 3): the joiner could not reach the room yet
  // (host's peer id not registered — the host is still creating
  // it, or the link was opened a beat early). joinRetry is the
  // current retry attempt (1..3, 0 = not retrying); the timer
  // re-joins with the same peer id on a backoff. Cleared when
  // the host is reached (first data conn opens) or on teardown.
  const [joinRetry, setJoinRetry] = useState(0);
  const joinRetryRef = useRef(0);
  const joinRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Dec 5 round 5: the join-budget watchdog. The retry loop ends
  // on the 4th peer-unavailable — but the server does not always
  // send one: the VM probe showed the first three re-dials each
  // got peer-unavailable while the fourth dial's connections were
  // created and then hung (no error, no close, no EXPIRE), so the
  // join sat on "Still finding the room…" past the whole budget.
  // The watchdog bounds the retry loop from the app side: armed
  // on the first peer-unavailable, it ends the join with the same
  // honest outcome 12 s later if the loop never closed it (the
  // normal loop finishes in ~9 s, so 12 s is backstop, not the
  // path — and the host-registering race the backoff covers is a
  // ~1–2 s window, long over by then). Cleared on teardown and
  // when a data channel opens.
  const joinBudgetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Dec 26 tester round2: cancel during rejoin backoff must not
  // resurrect old room / hijack new room. Generation increments
  // on teardown; retry timers capture and check it.
  const callGenRef = useRef(0);
  const rejoinTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const setJoinRetryBoth = useCallback((v: number) => {
    joinRetryRef.current = v;
    setJoinRetry(v);
  }, []);
  // P0-3: the primary Live session's current retry attempt
  // (1..3, 0 = not retrying) — surfaced as "Translation paused
  // — retrying (N/3)" while the backoff runs.
  const [liveRetryCount, setLiveRetryCount] = useState(0);
  // A call was live in this tab when the page went away (reload,
  // discarded background tab) — offer to rejoin it.
  const [restoreSession, setRestoreSession] = useState<SavedSession | null>(null);
  // Dec 17: previous call explicitly ended on this device —
  // fresh home with a plain note, never auto-rejoin.
  const [endedNotice, setEndedNotice] = useState(false);
  // Dec 17: auto-rejoin only for bare-URL drop returns; a URL
  // arrival (Safari handoff / tapped link) or a duplicate tab
  // shows the card and waits for a confirm tap.
  const [restoreAutoAllowed, setRestoreAutoAllowed] = useState(false);
  // Tab identity lives in sessionStorage: a reload keeps it
  // (not a duplicate), a genuinely new tab gets a fresh one.
  const tabIdRef = useRef<string>("");
  if (!tabIdRef.current) {
    try {
      tabIdRef.current =
        sessionStorage.getItem("bhashacall-tab-id") ??
        (typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `tab-${Math.random().toString(36).slice(2)}`);
      sessionStorage.setItem("bhashacall-tab-id", tabIdRef.current);
    } catch {
      tabIdRef.current = `tab-${Math.random().toString(36).slice(2)}`;
    }
  }
  // Dec 5 round 4: the saved session a rejoin is in flight for.
  // rejoinCall sets it and only clears it once the peer has
  // registered (the rejoin is past the failure point) — a failed
  // rejoin must NOT strand the user: the card comes back from
  // this ref (see failRejoin), instead of vanishing with the
  // "room code is busy" dead end.
  const pendingRejoinRef = useRef<SavedSession | null>(null);
  // Dec 5 round 4: a rejoin is retrying its peer registration
  // (the old registration has not expired on the server yet) —
  // the waiting screen says so instead of going quiet.
  const [rejoining, setRejoining] = useState(false);
  // Dec 4 — Move to Safari (joiner): ?peer= from the move link,
  // so the Safari tab re-registers as the SAME peer id (recall)
  // instead of a duplicate. Captured at mount; the joiner-question
  // tap passes it to joinCall.
  const mountPeerIdRef = useRef<string | null>(null);

  const peerRef = useRef<Peer | null>(null);
  // Multi-call drop (Dec 17): after a host drop the elected
  // survivor also registers the room's host peer id (the address
  // the join link/code dials) as an alias peer, so a dropped
  // participant can rejoin the SAME session with the same link.
  const aliasPeerRef = useRef<Peer | null>(null);
  const aliasTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const endCallRef = useRef<(reason: string, opts?: { quiet?: boolean; endForAll?: boolean }) => void>(() => {});
  const departedIdsRef = useRef<Set<string>>(new Set());
  const joinCallRef = useRef<(code?: string) => Promise<void>>(async () => {});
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
  // Group calls (max 4, mesh): every remote participant, primary
  // included. The primary is the first peer connected; the
  // single-peer refs above mirror it. `myPeerId` is this tab's own
  // PeerJS id (set when the peer opens); `hostId` is the room
  // host's id (bc-<code>). The roster is the participant list as
  // I know it — the host owns it, joiners apply what the host
  // broadcasts (versioned, so a late duplicate never rewinds it).
  const peersRef = useRef(new Map<string, PeerRecord>());
  const primaryPeerIdRef = useRef<string | null>(null);
  const myPeerIdRef = useRef<string | null>(null);
  /** Stable per-browser-profile id (Dec 5 — the phantom-third-
   * person fix): the same for every tab this person opens, so
   * the host recognises a rejoin from the same device and
   * replaces the stale roster entry instead of counting a
   * second person. Created once per browser profile
   * (localStorage), never per tab. */
  const deviceIdRef = useRef<string>("");
  if (!deviceIdRef.current) deviceIdRef.current = getOrCreateDeviceId();
  const hostIdRef = useRef<string | null>(null);
  const rosterRef = useRef<RosterPeer[]>([]);
  const rosterVersionRef = useRef(0);
  const lastRosterVersionRef = useRef(0);
  const [participants, setParticipants] = useState<ParticipantView[]>([]);
  /** Peers who told us they backgrounded the app (Dec 3
   * minimize fix) — shown as "stepped away" until they come
   * back. Ref holds the timestamps; state drives the note. */
  const backgroundedPeersRef = useRef(new Map<string, number>());
  const [awayPeers, setAwayPeers] = useState<string[]>([]);
  /** Peers who told us they are leaving (Dec 5 follow-up #3,
   * fast close) — the set feeds the pre-connect ICE effect's
   * peerGone check (a leaving peer is gone, not a relay
   * failure) and the timer map below; both are cleared when
   * the peer returns or the timer fires. */
  const leavingPeersRef = useRef(new Set<string>());
  const leavingTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  // Dec 5 follow-up: classify WHY a media connection went away,
  // so the pre-connect ICE effect can tell a silent host from a
  // genuine relay failure. PeerJS emits a typed error before it
  // closes a connection — "negotiation-failed" only when ICE
  // itself failed. A close with no preceding negotiation-failed
  // for that peer means the far side went away (tab close /
  // LEAVE), not that the transport broke; the lone-host
  // watchdog owns the honest "didn't come back" ending for
  // those. Both sets are per-peer and cleared on teardown.
  const negotiationFailedRef = useRef(new Set<string>());
  const cleanCloseRef = useRef(new Set<string>());
  // Dec 3 voice-pick fix: warm the speech-synthesis voice list
  // at app start (and again on the first gesture — see
  // createCall/joinCall), so a voice pick applies instantly
  // instead of racing iOS's async voice load.
  useEffect(() => {
    warmUpVoices();
  }, []);
  // Per-peer hidden <audio> elements (additional peers only — the
  // primary plays through remoteAudioRef above). Callback refs
  // fill this map; teardown clears it.
  const remoteAudioElsRef = useRef(new Map<string, HTMLAudioElement>());
  // Dec 23: media-connected non-primary peers who must have a
  // hidden audio element even if my roster copy has not caught
  // up — elements rendered from participants (roster only) left
  // the 3rd person with NO element to hear through on the phone
  // whose roster lagged ("only host and guest can hear").
  const [extraAudioPeerIds, setExtraAudioPeerIds] = useState<string[]>([]);
  const refreshExtraAudioPeers = useCallback(() => {
    const ids: string[] = [];
    for (const rec of peersRef.current.values()) {
      if (rec.id === primaryPeerIdRef.current) continue;
      if (!rec.mediaConn && !rec.stream) continue;
      ids.push(rec.id);
      if (ids.length >= 3) break; // room max 4 minus primary
    }
    setExtraAudioPeerIds((prev) =>
      prev.length === ids.length && prev.every((id, i) => id === ids[i]) ? prev : ids,
    );
  }, []);
  // Re-dial timers for a peer whose media conn flapped (the peer
  // is still on the roster — they may re-dial us, or we re-dial
  // them; glare is settled by peer-id order).
  const redialTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  // How many data connections are currently open (any peer).
  // setDataReady is true while at least one is open.
  const dataOpenCountRef = useRef(0);
  // "This call is full" arrived (data channel or return-call
  // metadata) — a media close after it is the full path, not a
  // flap: no recovery, just the honest message.
  const fullRef = useRef(false);
  // Host only: peer ids turned away at the cap (handleIncomingCall
  // step 3). Their data channel, if it opens, gets {type:"full"}
  // too — the media-path return call is the primary delivery, this
  // is the belt-and-braces one (a data conn can open before the
  // host has admitted a legitimate peer, so "not in the roster
  // yet" alone must never mean "rejected" — only this set does).
  const fullRejectedRef = useRef<Set<string>>(new Set());
  // Group Moderated mode — host arbitration. The host holds the
  // floor state and broadcasts it; everyone else only applies it.
  // `floorHolder` is the holding peer's id, or null = open. The
  // take queue is first-come-first-served; a take from the current
  // holder is ignored. `holderSpeechRunSince` tracks the holder's
  // continuous speech for the 60 s safeguard.
  const floorHolderRef = useRef<string | null>(null);
  const floorTakeQueueRef = useRef<string[]>([]);
  const holderSpeechRunSinceRef = useRef(0);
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
  // Dec 11 hold round: last translation FINAL landed (any peer) —
  // the truthful quiet signal. Audio-based quiet fired forever in
  // Read-translation mode, where translation never speaks.
  const lastTranslationFinalAtRef = useRef(0);
  // Dec 11 hold fix round 2 (D7): last interim heard growth — a
  // long sentence still forming is not translation-quiet.
  const lastHeardInterimAtRef = useRef(0);
  // Dec 11 hold fix round 2 (D5/D8): tombstones for terminal
  // guard drops (duplicate/quiet/bleed/no-speech removals). A
  // late interim/speculative patch for a tombstoned id must
  // never resurrect the row the guard suppressed.
  const guardDroppedTurnIdsRef = useRef(new Set<string>());
  const rawFallbackRef = useRef(false);
  // Delivered translation finals, shared by every engine (Dec 4):
  // normalised translated text -> the heard text it was delivered
  // for. A late final for DIFFERENT heard text with the same
  // translation is a re-delivery, not a new translation — the
  // turn store drops it instead of pairing it onto the next turn.
  const deliveredFinalsRef = useRef<DeliveredFinals>(new Map());
  // Dec 26 utterance registry: ONE canonical identity + ONE voice
  // claim per utterance across local/sync/fanout/rescue/late-final
  // (lib/utterance-registry). Every writer crosses
  // updateTranscriptTurn, so identity resolves there, once.
  const utteranceRegistryRef = useRef(new UtteranceRegistry());
  // JTCE vNext (Dec 30, fix round 1): ?jtce=vnext turns on
  // the single-writer ledger at the turn funnel + echo
  // pre-registration + diag line; ?jtce=0 is the kill switch.
  // Default OFF — legacy pipeline unchanged when off.
  // ALL JTCE state is scoped to ONE call session: create/join
  // starts a fresh session (host mints the room generation,
  // joiner adopts the link/host generation), teardown
  // destroys it. Call 2 can never inherit call 1's ledger.
  const [jtceMode, setJtceMode] = useState<JtceMode>("off");
  const jtceModeRef = useRef<JtceMode>("off");
  const jtceSessionRef = useRef<JtceCallSession | null>(null);
  const jtceLinkGenerationRef = useRef<string | null>(null);
  const [jtceGeneration, setJtceGeneration] = useState("");
  const [jtceDiagLine, setJtceDiagLine] = useState("");
  const [jtceHeldLines, setJtceHeldLines] = useState<string[]>([]);
  // Broadcast hook for playback-intent / jtce control
  // (assigned where sendToAllDataConns is defined, below).
  const jtceBroadcastRef = useRef<(msg: PeerMessage) => boolean>(() => false);
  // JTCE round 2 speaker-owned capture state (own mic only).
  const speakerCaptureRef = useRef<SpeakerCapture | null>(null);
  const speakerVadRef = useRef<VadSegmenter | null>(null);
  const envelopeTransportRef = useRef<EnvelopeTransport | null>(null);
  const speakerPcmRef = useRef<{
    chunks: Float32Array[]; startMs: number; endMs: number;
  }>({ chunks: [], startMs: 0, endMs: 0 });
  const speakerNodesRef = useRef<{
    source: MediaStreamAudioSourceNode | null;
    node: AudioWorkletNode | null;
  }>({ source: null, node: null });
  const speakerFailuresRef = useRef(0);
  /** Option A CAP-c: speaker1 is advertised ONLY after the
   *  worklet is proven (first PCM frame). Starts unproven =
   *  hello/roster carry jtceCaps: [] so peers run legacy
   *  engines until capture actually works — no deaf window.
   *  Failure returns to unproven; recovery re-announces. */
  const jtceCaptureFailedRef = useRef(true);
  /** True only after the first worklet PCM frame arrives. */
  const workletProvenRef = useRef(false);
  /** Cap announcement stamp (SRC-f): epoch per call session,
   *  seq bumped on every cap-state change. */
  const jtceCapsStateRef = useRef<{ withCap: boolean; seq: number; epoch: string }>({
    withCap: false, seq: 1,
    epoch: `e${Math.random().toString(36).slice(2, 10)}`,
  });
  const jtceCapsWire = useCallback(() => {
    const st = jtceCapsStateRef.current;
    return {
      jtceCaps: st.withCap ? ["speaker1"] : [] as string[],
      jtceCapsSeq: st.seq,
      jtceCapsEpoch: st.epoch,
    };
  }, []);
  const jtceSetCapsState = useCallback((withCap: boolean) => {
    const st = jtceCapsStateRef.current;
    if (st.withCap !== withCap) {
      st.withCap = withCap;
      st.seq += 1;
    }
    jtceCaptureFailedRef.current = !withCap;
  }, []);
  const [jtcePill, setJtcePill] = useState("");
  /** R5 QUOTA-e: server retry-after hint for the next retry. */
  /** R5 same-room strict toggle (explicit; no auto signal). */
  const [jtceSameRoom, setJtceSameRoom] = useState(false);
  const jtceSameRoomRef = useRef(false);
  const jtceIntentDedupeRef = useRef(new Map<string, number>());
  /** R15 bounded stamped-Hear pushes to a default-Original plain host. */
  const hearPushCountRef = useRef(0);
  const jtceApplyEnvelopeRef = useRef<
    (env: SpeakerEnvelope, senderId: string) => void
  >(() => {});
  useEffect(() => {
    try {
      const resolved = resolveJtceMode({
        search: window.location.search,
        stored: window.localStorage.getItem(JTCE_STORAGE_KEY),
      });
      if (resolved.store) window.localStorage.setItem(JTCE_STORAGE_KEY, resolved.store);
      if (resolved.clearStored) window.localStorage.removeItem(JTCE_STORAGE_KEY);
      jtceLinkGenerationRef.current = generationFromSearch(window.location.search);
      jtceModeRef.current = resolved.mode;
      setJtceMode(resolved.mode);
      // R10 (Rakesh phone bug Dec 30): ?jtce=speaker landed in
      // Original Voice with Hear translation buried+locked in
      // Settings — "No option to choose". Speaker test link now
      // DEFAULTS to Hear translation on every phone, before
      // create/join; Original is one tap away in-call.
      if (resolved.mode === "speaker" && voiceModeRef.current === "call") {
        voiceModeRef.current = "translated";
        setVoiceModeState("translated");
        translatedModeEnteredAtRef.current = Date.now();
        // R14: Hear-by-default is an explicit stamped choice.
        // Unstamped (stamp 0), a plain-link host roster in
        // Original/call silently overrode it at join (r12
        // call: both phones call mode, en->en, no translator).
        modeStampRef.current = Date.now();
      }
    } catch {
      /* storage unavailable: stay legacy */
    }
  }, []);
  const jtceSession = useCallback((): JtceCallSession => {
    if (!jtceSessionRef.current) {
      jtceSessionRef.current = new JtceCallSession({
        linkGeneration: jtceLinkGenerationRef.current,
        nowMs: Date.now(),
      });
      setJtceGeneration(jtceSessionRef.current.generation);
    }
    return jtceSessionRef.current;
  }, []);
  /** R15 generation convergence NOT data-channel-only
   * (TESTER-R14 HIGH): the host generation now arrives via
   * roster (data + media-metadata), media-call metadata
   * (dial/reply/roster-push/mode-push/envelope fallback), the
   * invite link, AND the data hello/control plane. Every path
   * funnels here; adoption resets capture/transport identity
   * immediately so the next clause/envelope already carries
   * the converged generation (effect restart also follows via
   * jtceGeneration state). */
  const jtceNegotiateGeneration = useCallback((
    announced: unknown, authoritative: boolean,
  ): string => {
    if (!jtceOn(jtceModeRef.current)) return "ignored";
    if (typeof announced !== "string" || !announced ||
        announced.length > 64) return "ignored";
    const session = jtceSession();
    const verdict = session.negotiateGeneration(
      announced, { authoritative });
    setJtceGeneration(session.generation);
    if (verdict === "adopted") {
      try { envelopeTransportRef.current?.reset(session.generation); } catch { /* restarting */ }
      try { speakerCaptureRef.current?.reset(session.generation); } catch { /* restarting */ }
    }
    if (verdict === "mismatch") {
      setError("That link is from an earlier call — ask for a fresh link and join again.");
      setJtcePill("stale link — ask for a fresh invite");
    }
    return verdict;
  }, [jtceSession]);
  const jtceNegotiateGenerationRef = useRef(jtceNegotiateGeneration);
  jtceNegotiateGenerationRef.current = jtceNegotiateGeneration;
  /** R15 media-metadata JTCE fields (generation + caps) for
   * every outbound peer.call — the signaling path that works
   * when the data channel never opens. */
  const jtceMediaMeta = useCallback(() => (
    jtceOn(jtceModeRef.current)
      ? { ...jtceCapsWire(),
          jtceGeneration: jtceSessionRef.current?.generation }
      : {}
  ), [jtceCapsWire]);
  const jtceMediaMetaRef = useRef(jtceMediaMeta);
  jtceMediaMetaRef.current = jtceMediaMeta;
  /** Fresh JTCE session for a NEW call (create/join). Host
   *  mints the generation; joiner starts from the link
   *  generation and negotiates with the host announcement. */
  const jtceStartCall = useCallback((host: boolean) => {
    if (!jtceOn(jtceModeRef.current)) return;
    jtceSessionRef.current = new JtceCallSession({
      generation: host ? mintRoomGeneration() : undefined,
      linkGeneration: host ? null : jtceLinkGenerationRef.current,
      nowMs: Date.now(),
    });
    // Consumed: a later call never reuses a stale link gen (S1).
    jtceLinkGenerationRef.current = null;
    speakerCaptureRef.current = null;
    speakerVadRef.current = null;
    envelopeTransportRef.current = null;
    speakerPcmRef.current = { chunks: [], startMs: 0, endMs: 0 };
    speakerFailuresRef.current = 0;
    hearPushCountRef.current = 0;
    jtceCapsStateRef.current = {
      withCap: false, seq: 1,
      epoch: `e${Math.random().toString(36).slice(2, 10)}`,
    };
    jtceCaptureFailedRef.current = true;
    workletProvenRef.current = false;
    setJtcePill("");
    setJtceGeneration(jtceSessionRef.current.generation);
    setJtceDiagLine("");
    setJtceHeldLines([]);
  }, []);
  /** End/teardown: JTCE state dies with the call. */
  const jtceResetCall = useCallback(() => {
    // R5 End fencing: delayed clause/interim envelopes and
    // queued broadcasts die with the call (drop != End, but
    // teardown is terminal for this session).
    try {
      jtceSessionRef.current?.receiver.markEnded();
      envelopeTransportRef.current?.markEnded();
    } catch { /* session already gone */ }
    jtceCapsStateRef.current = {
      withCap: false, seq: 1,
      epoch: `e${Math.random().toString(36).slice(2, 10)}`,
    };
    jtceCaptureFailedRef.current = true;
    workletProvenRef.current = false;
    jtceSessionRef.current = null;
    jtceLinkGenerationRef.current = null;
    speakerCaptureRef.current = null;
    speakerVadRef.current = null;
    envelopeTransportRef.current = null;
    speakerPcmRef.current = { chunks: [], startMs: 0, endMs: 0 };
    setJtcePill("");
    setJtceGeneration("");
    setJtceDiagLine("");
    setJtceHeldLines([]);
  }, []);
  /** Context for translate legs: ledger context in vNext mode
   *  (identical on every phone), legacy lines otherwise. */
  const jtceContextLines = useCallback((fallback: string[]): string[] => {
    if (!jtceOn(jtceModeRef.current)) return fallback;
    const lines = jtceSession().contextLines(myPeerIdRef.current ?? undefined);
    return lines.length > 0 ? lines : fallback;
  }, [jtceSession]);
  /** TTS serialization gate (page-controlled voice paths):
   *  returns ms to wait, or null to skip (duplicate/stale). */
  const jtceScheduleVoice = useCallback(
    (utteranceId: string, text: string, requestedAtMs: number): number | null => {
      if (!jtceOn(jtceModeRef.current)) return 0;
      const interval = jtceSession().scheduler.schedule({
        utteranceId,
        text,
        requestedAtMs,
        nowMs: Date.now(),
      });
      if (!interval) return null;
      return Math.max(0, interval.startMs - Date.now());
    },
    [jtceSession],
  );
  const jtceReleaseVoice = useCallback((utteranceId: string) => {
    if (!jtceOn(jtceModeRef.current)) return;
    jtceSessionRef.current?.scheduler.release(utteranceId);
    jtceSessionRef.current?.coordinator.releaseFloor(utteranceId);
  }, []);
  const jtceVoiceSounded = useCallback((utteranceId: string) => {
    if (!jtceOn(jtceModeRef.current)) return;
    jtceSessionRef.current?.scheduler.markSounded(utteranceId);
  }, []);
  /** Honest voice-start stamp: set only when audio actually
   *  starts (registerPlayedEchoText call sites at play time). */
  const jtceStampVoiceStart = useCallback(
    (identity?: { speakerId?: string; turnKey?: string }) => {
      if (!jtceOn(jtceModeRef.current)) return;
      const session = jtceSession();
      const key = identity?.turnKey;
      // D1: engine voice paths without identity stamp the most
      // recent unstamped timing (voice is never always "?").
      const timing = (key ? session.timing.get(key) : undefined) ??
        [...session.timing.values()].reverse()
          .find((t) => t.stages.voiceStart === undefined);
      if (timing && timing.stages.voiceStart === undefined) {
        timing.stages.voiceStart = Date.now();
        setJtceDiagLine(latencyDiagLine(timing));
      }
    },
    [jtceSession],
  );
  // JTCE fix round 1: clause segmenter LIVE on own-mic
  // analyser frames (100 ms): onset/clause/close events feed
  // session diag + onset stamps. It does not yet gate ASR
  // uploads (engines own capture — residual, named).
  useEffect(() => {
    if (!jtceOn(jtceMode) || screen !== "calling" || callState !== "connected") return;
    const id = setInterval(() => {
      const an = localAnalyserRef.current;
      if (!an || !jtceSessionRef.current) return;
      const arr = new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(arr);
      const session = jtceSessionRef.current;
      const events = session.segmenter.feed({
        atMs: Date.now(),
        frameClass: classifyFrame(frameFeatures(arr)),
        durationMs: 100,
      });
      for (const ev of events) {
        if (ev.type === "onset") {
          session.segmenterEvents.onsets += 1;
          session.segmenterEvents.lastOnsetAtMs = ev.atMs;
        } else if (ev.type === "clause-cut") {
          session.segmenterEvents.clauseCuts += 1;
        } else {
          session.segmenterEvents.closes += 1;
        }
      }
    }, 100);
    return () => clearInterval(id);
  }, [jtceMode, screen, callState]);
  // O1/O2: held strip recomputed for ALL speakers on a timer;
  // expired lines vanish without waiting for the next final.
  useEffect(() => {
    if (!jtceOn(jtceMode) || screen !== "calling") return;
    const id = setInterval(() => {
      const session = jtceSessionRef.current;
      if (!session) return;
      const nowMs = Date.now();
      session.expireSilenceHolds(nowMs);
      const lines: string[] = [];
      for (const [speakerId, hold] of session.holds) {
        for (const line of hold.visibleLines(nowMs)) {
          lines.push(`${shortPeerId(speakerId)}: ${line}`);
        }
      }
      setJtceHeldLines((prev) =>
        JSON.stringify(prev) === JSON.stringify(lines) ? prev : lines);
    }, 1000);
    return () => clearInterval(id);
  }, [jtceMode, screen]);
  // Turns already claimed by the lag rescue / catch-up (Dec 4):
  // the rescue fires from two places (the 1 s watchdog and the
  // session-end catch-up) and must never translate the same turn
  // twice. A claim is dropped again when the fetch fails, so a
  // later rescue can retry it.
  const rescueClaimedRef = useRef(new Set<string>());
  // Dec 10 (guest-stall fix): per-turn rescue attempts — the
  // rescue loop is BOUNDED, not 1/s forever. Each turn gets at
  // most RESCUE_MAX_ATTEMPTS translate attempts (the engine tail
  // is separate — this counts rescue fetches only), with
  // exponential backoff between them; a 429 parks the turn for
  // a full burst window instead of re-firing next second. When
  // the attempts run out the turn is marked FAILED (terminal)
  // instead of spinning forever. A per-turn retry or the Retry
  // button clears the entry, re-arming the turn.
  const rescueAttemptsRef = useRef(new Map<string, { attempts: number; nextAt: number }>());
  // Dec 11 fix round (D6): rescue POSTs are concurrency-capped
  // across ALL peers/invocations — parallel catch-up without a
  // cap meant N pending turns = N simultaneous POSTs against
  // the same Groq key the live finals need.
  const rescueLimiterRef = useRef(createConcurrencyLimiter(RESCUE_MAX_CONCURRENT));
  // Dec 9 (P2, turn sync): last interim sync sent per engine
  // turn id (ms epoch) — interim heard/translated sync at most
  // once per 500 ms per turn, so the receiver's interim row
  // rolls without flooding the data channel; finals always sync.
  const turnSyncThrottleRef = useRef(new Map<string, number>());
  // Dec 13: trailing-edge interim sync timers (key speaker|turn)
  // — a throttled interim is re-sent when the window passes
  // instead of dropped, so the speaker's screen catches up to
  // the latest partial even if speech pauses right there.
  const turnSyncTrailingRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  // Dec 13: final turn-syncs that could not be sent (data
  // channel down) queue here and replay on channel open/hello —
  // a final must never be lost to a channel flap, or the
  // speaker's phone keeps an orphaned half-turn forever.
  // QA D1: delivery is tracked PER PEER (lib/turn-sync-queue):
  // a final reaching 1 of 3 peers queues for the other two.
  // Teardown clears the queue + trailing timers + throttle map
  // so nothing from a dead call replays into the next room.
  const pendingFinalSyncsRef = useRef<PendingFinalSync[]>([]);
  // Per-peer final sender (declared below sendTurnSync, reached
  // via ref like sendToAllDataConnsRef): returns the peer ids
  // the message reached and the ones it still owes.
  const sendFinalSyncToPeersRef = useRef<
    (msg: TurnSyncMessage) => { delivered: string[]; undelivered: string[] }
  >(() => ({ delivered: [], undelivered: [] }));
  const sendFinalSyncToPeerRef = useRef<
    (peerId: string, msg: TurnSyncMessage) => boolean
  >(() => false);
  // Self-ref for the trailing-edge interim re-send (the
  // callback re-enters itself after the throttle window).
  const sendTurnSyncRef = useRef<
    (
      speakerPeerId: string,
      meta: EngineTurnMeta | undefined,
      patch: Pick<TranscriptTurnPatch, "heard" | "heardFinal" | "translated" | "translatedFinal" | "failed" | "remove" | "removeForce" | "patchSeq" | "guardDropped" | "clearTranslated" | "delayed">,
    ) => void
  >(() => {});
  // Dec 9 (P2, turn sync): the last turn-sync send attempt —
  // recorded even when the channel is down (same pattern as
  // lastSpeakingSent), so a harness can prove the sender built
  // the right message when the VM's data channel never opens.
  const turnSyncSendsRef = useRef<{
    count: number;
    last: TurnSyncMessage | null;
    lastSent: boolean;
    // Every message built this session (oldest first, capped
    // at 50) — the harness replays them into the other tab to
    // prove the receive path when the wire is down.
    sent: TurnSyncMessage[];
  }>({ count: 0, last: null, lastSent: false, sent: [] });
  // Voice-over sources currently playing on this phone (Dec 4):
  // "live" (the model's audio), "groq" (Groq TTS / synth), "synth"
  // (speechSynthesis voice-overs + Repeat). Sources drive
  // remote-audio ducking only — they NEVER hold the local mic
  // (overlap rule #58; QA NO SHIP d6faf61 removed the Dec 20
  // audible-TTS hold that deleted genuine remote speech).
  const voiceOverSourcesRef = useRef(new Set<string>());
  // QA Dec 13 D4: sources AUDIBLY sounding right now (first
  // audio to drain), narrower than voiceOverSourcesRef (which
  // brackets generation + queue + gate + drain for ducking).
  // Only the playback-aware local-speech bar keys off this —
  // genuine speech during generation/queue wait is judged at
  // the normal bar. Signal only; the mic is never held.
  const audibleVoiceOverSourcesRef = useRef(new Set<string>());
  // Dec 20 stale watchdog: last patch time per turn id.
  const turnActivityAtRef = useRef(new Map<string, number>());
  const voiceOverUnmuteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Dec 13 echo-hardening: registry of recently played
  // translated text (this phone's voice-overs + my turns'
  // translations played on the peer phone). Heard transcripts
  // matching it are echo coming back through a mic, not the
  // mic owner's speech — suppressed before they become a turn
  // or re-translate (lib/echo-guard). Counts surface in the diag
  // snapshot for the phone test.
  const echoGuardRef = useRef(new EchoGuardRegistry());
  const echoSuppressedRef = useRef<{
    count: number;
    interimCount: number;
    last: string | null;
  }>({ count: 0, interimCount: 0, last: null });
  const echoSuppressedTurnKeysRef = useRef(new Set<string>());
  const echoInterimCountedKeysRef = useRef(new Set<string>());
  // Which MIC_CONSTRAINT_LADDER rung granted the live mic
  // (diag: proves the AEC rung that landed, host + guest).
  const micConstraintRungRef = useRef<number | null>(null);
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
  const myLangRef = useRef<Lang>("en");
  const myLangCodeRef = useRef<string>("en");
  const theirLangCodeRef = useRef<string>("te");
  const peerLangRef = useRef<Lang | null>(null);
  // Dec 10 (phone-test-3, reference layout): the guest card's
  // language dropdown is a LOCAL override of the peer's declared
  // language — the peer's own app still declares its language,
  // but this phone may correct it mid-call (wrong auto-detect,
  // or the guest speaks another language today). The three
  // session starts below read `peerLangOverrideRef.current ??
  // rec.lang`, so an override takes effect on the next session
  // start; the language-change helper restarts the sessions.
  const peerLangOverrideRef = useRef<Lang | null>(null);
  const callStateRef = useRef<CallState>("idle");
  const liveStateRef = useRef<CallLiveState>("connecting");
  // The previous Live state, tracked in the onState callback
  // itself (rendered state can lag a drain by a render).
  const prevLiveStateRef = useRef<CallLiveState>("connecting");
  const liveFailedRef = useRef<LiveFailureKind | null>(null);
  // Dec 6: chainDead mirrored for the raw-audio fail-open (the
  // duck callback reads refs, not state).
  const chainDeadRef = useRef<"service-unavailable" | "unsupported" | "exhausted" | null>(null);
  // Dec 6 UAT: the failed step, mirrored the same way — the
  // Groq failure happens before Web Speech fails and sets the
  // banner, so the step must survive across that gap.
  const chainDeadStepRef = useRef<"transcribe" | "translate" | null>(null);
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
  // Conference (Dec 11): fan-out dedup registry, per-pair latency
  // samples, and the serial translated-voice queue for fan-out
  // turns I receive (designated-translator turns voice through the
  // engine's own queue; received fan-out turns voice through this
  // one — barge-in ordering, never dropped, never overlapping).
  const fanoutRegistryRef = useRef(new FanoutRegistry());
  const confLatencyRef = useRef(new ConferenceLatency());
  const confVoiceQueueRef = useRef(new ConferenceVoiceQueue());
  const confVoiceDrainingRef = useRef(false);
  const confTurnStartedAtRef = useRef(new Map<string, number>());
  // Conference fix round (Dec 11, QA D2/D3/D5/D6):
  // - peerLastSeenRef: last proof-of-life per peer (any data
  //   message, media call/stream, presence beat) — the host
  //   prunes a conference peer silent past the presence
  //   threshold, so a leave is seen even with the data channel
  //   down and ICE never connected.
  // - peerUnavailableRef: consecutive peer-unavailable evidence
  //   per peer (the host heartbeat dialling a departed guest).
  // - takeoverSpeakersRef: speakers I self-designated for after
  //   the designated translator stayed silent (D3).
  // - lastDesignatedFanoutRef: last fan-out patch received from
  //   the designated translator per speaker|target (D3/D4).
  // - confLatencyRecordedRef: latency stages already recorded
  //   per speaker|turn|stage — once per turn, not per patch (D6).
  // - lastOwnFanoutSentRef: my last fan-out send per speaker —
  //   a designated phone whose engine died accepts a takeover
  //   copy instead of starving with everyone else (D3).
  const peerLastSeenRef = useRef(new Map<string, number>());
  const peerUnavailableRef = useRef(new Map<string, { count: number; firstAt: number }>());
  const takeoverSpeakersRef = useRef(new Set<string>());
  const lastDesignatedFanoutRef = useRef(new Map<string, number>());
  const confLatencyRecordedRef = useRef(new Set<string>());
  const lastOwnFanoutSentRef = useRef(new Map<string, number>());
  const confSpeechRef = useRef(new Map<string, { startedAt: number; lastAt: number }>());
  const endLiveForRef = useRef<(peerId: string) => void>(() => {});
  // D1: the ONE host-control handler (wire + inject seam), taking
  // the connection sender id explicitly. Assigned after endCall.
  const applyHostControlRef = useRef<(msg: HostControlMessage, connectionSenderId?: string) => void>(() => {});
  // D2: peer-unavailable evidence handler (host prune), assigned
  // with the other group helpers below.
  const notePeerUnavailableRef = useRef<(err: unknown) => void>(() => {});
  const notePeerSeen = useCallback((id: string | null | undefined) => {
    if (!id || id === myPeerIdRef.current) return;
    peerLastSeenRef.current.set(id, Date.now());
    peerUnavailableRef.current.delete(id);
  }, []);
  /** The room as the conference router sees it: roster order
   * (shared), my entry always carrying my CURRENT lang/name/mute,
   * peer entries falling back to the peer record when the roster
   * has not caught up with a hello yet. */
  const confParticipants = useCallback((): ConfParticipant[] => {
    const myId = myPeerIdRef.current;
    const list: ConfParticipant[] = rosterRef.current.map((entry) => {
      const rec = peersRef.current.get(entry.id);
      const isMe = entry.id === myId;
      return {
        id: entry.id,
        lang: isMe ? myLangRef.current : (entry.lang ?? rec?.lang ?? null),
        langCode: isMe
          ? myLangCodeRef.current
          : (entry.langCode ?? rec?.langCode ?? null),
        name: isMe ? (myNameRef.current || null) : (entry.name ?? rec?.name ?? null),
        muted: isMe ? mutedRef.current : (entry.muted ?? rec?.muted ?? false),
        isHost: entry.id === hostIdRef.current,
        deviceId: rec?.deviceId ?? null,
        colorIndex: entry.colorIndex ?? null,
      };
    });
    if (myId && !list.some((p) => p.id === myId)) {
      list.unshift({
        id: myId, lang: myLangRef.current, langCode: myLangCodeRef.current,
        name: myNameRef.current || null,
        muted: mutedRef.current, isHost: myId === hostIdRef.current,
      });
    }
    // Dec 23 3-person test: a media-connected peer missing from
    // my roster copy (host broadcast lagged/lost) is still in
    // the room for routing — otherwise this phone reads "2
    // people", runs an engine under the 1:1 rule, and
    // sendTurnSync drops its fan-out, so the designated
    // translator never serves the room and a duplicate engine
    // self-designates. Media-connected only (a data-only record
    // for a turned-away joiner must not be elected), capped at
    // the room max inside the merge.
    const connected: ConfParticipant[] = [];
    for (const rec of peersRef.current.values()) {
      if (!rec.mediaConn && !rec.stream) continue;
      connected.push({
        id: rec.id,
        lang: rec.lang,
        langCode: rec.langCode ?? null,
        name: rec.name,
        muted: rec.muted,
        isHost: rec.id === hostIdRef.current,
        deviceId: rec.deviceId,
      });
    }
    return mergeConferenceParticipants(list, connected);
  }, []);
  const startRecoveryRef = useRef<(reason: string) => void>(() => {});
  const endRecoveryEpisodeRef = useRef<() => void>(() => {});
  // Dec 3 host-drop resilience: the room's ORIGINAL host id
  // (bc-<code>) — a promoted survivor never outranks it, so the
  // true host reclaims authority if it comes back after a flap.
  const originalHostIdRef = useRef<string | null>(null);
  // handleHostLoss (defined below removePeer, so startRecovery
  // reaches it through this ref) + its re-entry guard: the
  // election runs once per dead host, even when removePeer's
  // tail notices the same loss while handleHostLoss is mid-run.
  const handleHostLossRef = useRef<(deadId: string) => void>(() => {});
  const hostLossHandlingRef = useRef<string | null>(null);
  // Dec 3 host-drop resilience, heartbeat + silence watchdog:
  // the host re-broadcasts the roster every HOST_HEARTBEAT_MS
  // (same version — liveness, not a change); a joiner records
  // every roster receipt in lastRosterAtRef, and the watchdog
  // below treats HOST_SILENCE_MS of roster silence as a dead
  // host. This is the only signal that fires when a peer
  // vanishes before an ICE pair is ever nominated — ICE sits at
  // "checking" forever and no conn/track event ever fires (the
  // startRecovery comment says the same). Without the heartbeat
  // the watchdog would false-fire after any 15 s quiet spell, so
  // the two ship together.
  const HOST_HEARTBEAT_MS = 5000;
  const HOST_SILENCE_MS = 15000;
  const lastRosterAtRef = useRef(0);
  const lastHeartbeatAtRef = useRef(0);
  const lastPresenceSentAtRef = useRef(0);
  // Dec 3 fallback chain: the speaker-side Web Speech session
  // (one per call, not per peer) and whether it is running.
  const webSpeechRef = useRef<CallWebSpeechSession | null>(null);
  const webSpeechActiveRef = useRef(false);
  const endWebSpeechRef = useRef<() => void>(() => {});

  screenRef.current = screen;
  myLangRef.current = myLang;
  myLangCodeRef.current = myLangCode;
  theirLangCodeRef.current = theirLangCode;
  peerLangRef.current = peerLang;
  callStateRef.current = callState;
  liveStateRef.current = liveState;
  liveFailedRef.current = liveFailed;
  chainDeadRef.current = chainDead;
  chainDeadStepRef.current = chainDeadStep;
  mutedRef.current = muted;
  rawFallbackRef.current = rawFallback;

  // V5 Phase 3 (D3): the SINGLE setter for per-peer translation
  // state. Every engine onFailure — V4, Groq, Web Speech,
  // primary or not — sets state through here; the `isPrimary`
  // gate is deleted. The aggregate derives from these per-peer
  // flags via the §7.5 table, never from a primary-only flag.
  // `chainDead` / `chainDeadStep` / `liveFailed` are derived
  // mirrors only (fail-open banner + hook compat) — no engine
  // writes them directly any more.
  const setPeerTranslationState = useCallback(
    (
      peerId: string,
      state: V5TranslationState,
      cause: string | null,
      engine?: string | null,
      step?: "transcribe" | "translate",
    ): void => {
      const next: Record<string, V5PeerTranslationState> = {
        ...peerTranslationStatesRef.current,
        [peerId]: {
          state,
          cause,
          failedAt: state === "live" ? null : Date.now(),
          engine: engine ?? null,
        },
      };
      peerTranslationStatesRef.current = next;
      setPeerTranslationStates(next);
      const failedOpen = Object.values(next).find((s) => s.state === "failed-open");
      if (failedOpen) {
        setChainDead(
          failedOpen.cause === "service-unavailable"
            ? "service-unavailable"
            : failedOpen.cause === "unsupported"
              ? "unsupported"
              : "exhausted",
        );
        setChainDeadStep(step ?? chainDeadStepRef.current ?? "transcribe");
      } else {
        setChainDead(null);
        setChainDeadStep(null);
      }
      // `paused` (non-core pair, no backup serving) counts as
      // failed for the live-error banner + manual Retry — only
      // the pill/diagnostics wording differs from `failed-over`.
      const anyFailed = Object.values(next).some(
        (s) =>
          s.state === "failed-over" || s.state === "paused" || s.state === "failed-open",
      );
      setLiveFailed(anyFailed ? "unavailable" : null);
    },
    [],
  );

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
      const hostLangCode = params.get("hostLangCode");
      if (hostLangCode && isJustTalkLanguageCode(hostLangCode)) {
        setInviteHostLangCode(hostLangCode);
        if (!hostLang) setInviteHostLang(coreLangForCode(hostLangCode) ?? "en");
      }
      const guestLang = params.get("guestLang");
      if (guestLang && isJustTalkLanguageCode(guestLang)) setInviteGuestLangCode(guestLang);
    }
    // Reload restore (round 5, extended round 6, Dec 4 joiner +
    // URL restores): a call was live on this device when the
    // page went away (reload, discarded background tab, swiped-down
    // in-app sheet) — offer to rejoin it instead of silently
    // losing it. The Nov 30 rule still holds for FRESH arrivals:
    // a room link with NO saved session for that room never
    // produces a card — the stored session is the proof this
    // device was in the call.
    // - The stored session must be for the same room (or no room
    //   in the URL — this device's own session, e.g. a bare
    //   reload). Dec 4: this covers JOINERS too — the old
    //   host-only gate left a joiner whose page was destroyed
    //   with no way back (home screen, call "closed"), while
    //   rejoinCall already had a joiner branch no UI path ever
    //   reached.
    // - A room in the URL WITHOUT ?host=1 is a join-link arrival:
    //   never a restore card, whatever storage holds.
    // - ?host=1 with a matching stored host session restores as
    //   host (round 6). ?host=1 with NO stored session is the
    //   host moving browsers (Dec 4 Move to Safari — a Safari
    //   tab has a different localStorage from the in-app sheet):
    //   offer the card, never auto-rejoin — the URL alone must
    //   not claim host by itself. The share link never carries
    //   host=1, so a stranger with an invite link cannot reach
    //   this path.
    // - A stored room that differs from the URL room is stale:
    //   drop it so it can never surface a card later.
    // The localStorage mirror (round 6) still covers the host's
    // own fresh tab (share-and-return blank): the stored session
    // IS there, so the host restores from the mirror.
    const saved = readSession();
    const hostFlag = params.get("host") === "1";
    // Dec 17 session lifecycle: explicit-End tombstone wins
    // over every restore path; URL arrivals and duplicate
    // tabs confirm instead of auto-joining.
    let tombstoned = false;
    let duplicateTab = false;
    try {
      tombstoned =
        isTombstoned(localStorage, saved?.room ?? null) ||
        isTombstoned(localStorage, room || null);
      duplicateTab = otherTabHoldsCall(localStorage, tabIdRef.current);
    } catch {
      /* storage unavailable — old behaviour */
    }
    if (tombstoned && (saved || room)) {
      clearSession();
      setEndedNotice(true);
      if (room) setJoinCode(room);
      // Fall through with no restore: home (or the joiner
      // question for a join link) is the fresh start, and
      // joining again is the explicit confirm.
    }
    const isHostRestore =
      saved !== null &&
      saved.role === "host" &&
      (!room || (room === saved.room && hostFlag));
    const isJoinerRestore =
      saved !== null && saved.role === "joiner" && (!room || room === saved.room);
    const isUrlHostRestore = saved === null && room.length > 0 && hostFlag;
    if (!tombstoned && (isHostRestore || isJoinerRestore)) {
      setRestoreAutoAllowed(
        decideRestore({
          savedRoom: saved?.room ?? null,
          urlRoom: room || null,
          savedAgeMs: saved?.savedAt ? Date.now() - saved.savedAt : Number.POSITIVE_INFINITY,
          autoFreshMs: AUTO_REJOIN_FRESH_MS,
          tombstoned,
          duplicateTab,
          urlOnlyRestore: false,
          sameTabReload: saved?.source === "session",
        }) === "auto-rejoin",
      );
      if (duplicateTab && !room) {
        // A destroyed tab's lock looks identical to a live
        // duplicate for a few seconds. If the heartbeat does
        // not advance, the other tab is gone (swipe-down
        // return) and auto-rejoin proceeds; a live tab keeps
        // stamping and this tab stays on the confirm card.
        const lockAt = (() => {
          try {
            return readTabLock(localStorage)?.at ?? 0;
          } catch {
            return 0;
          }
        })();
        setTimeout(() => {
          try {
            const now = readTabLock(localStorage);
            if (!now || now.at <= lockAt) setRestoreAutoAllowed(true);
          } catch {
            /* ignore */
          }
        }, 3200);
      }
      setRestoreSession(saved);
      setJoinCode(saved.room);
      setRoomCode(saved.room);
      setMyLang(saved.myLang);
      myLangRef.current = saved.myLang;
      setMyLangCode(saved.myLang);
      myLangCodeRef.current = saved.myLang;
      if (saved.peerLang) {
        setPeerLang(saved.peerLang);
        peerLangRef.current = saved.peerLang;
      }
      // Dec 5 round 4: the saved mode rides back into the room.
      // The host re-enters with the mode it had (and the rejoin
      // carries it in the admission roster, so the joiner
      // converges on it at join); a joiner starts from its last
      // mode until the host's roster corrects it. Applied as
      // plain state here — no engine work: no peers exist yet,
      // and createCall/joinCall drive the engines from this
      // mode when the call resumes. A host restore is
      // host-authored by definition, so the roster guard treats
      // its stamp as the host's own.
      // R10: a restored speaker session with no/Original saved
      // mode defaults back to Hear translation (same bug).
      const savedMode =
        jtceModeRef.current === "speaker" && (!saved.mode || saved.mode === "call")
          ? "translated"
          : (saved.mode ?? "call");
      voiceModeRef.current = savedMode;
      setVoiceModeState(savedMode);
      // Dec 9 (V5 fix round): the restore path assigned the mode
      // directly, bypassing setVoiceMode, so
      // translatedModeEnteredAtRef stayed 0 and the
      // "Listening — nothing to translate yet" note could never
      // fire for a restored call.
      if (savedMode === "translated" || savedMode === "moderated") {
        translatedModeEnteredAtRef.current = Date.now();
      }
      modeStampRef.current = saved.modeAt ?? 0;
      if (saved.role === "host") {
        modeFromHostRef.current = true;
        lastHostModeAtRef.current = saved.modeAt ?? 0;
      }
      setInviteHostLang(null);
    } else if (!tombstoned && isUrlHostRestore) {
      // Card only (source "url" — the auto-rejoin effect skips
      // it). savedAt is now, but the card is the manual gate.
      const urlHost: SavedSession = {
        role: "host",
        room,
        myLang: hostLang ?? "te",
        peerLang: null,
        peerId: null,
        savedAt: Date.now(),
        source: "url",
      };
      setRestoreSession(urlHost);
      setJoinCode(room);
      setRoomCode(room);
      setMyLang(urlHost.myLang);
      myLangRef.current = urlHost.myLang;
      setMyLangCode(urlHost.myLang);
      myLangCodeRef.current = urlHost.myLang;
      setInviteHostLang(null);
    } else if (saved && room && room !== saved.room) {
      clearSession();
    }
    // Dec 4 — Move to Safari (joiner): the move link carries the
    // peer id as ?peer=; the joiner-question tap passes it to
    // joinCall so the Safari tab re-registers as the same peer.
    const peerParam = (params.get("peer") ?? "").trim();
    if (peerParam) mountPeerIdRef.current = peerParam;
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
  // every change while in a call; cleared by teardown. Dec 5 round
  // 4: the mode (+ its stamp) rides along, so a reload restores
  // the room's mode too — the voiceMode dep re-saves on every
  // switch while in a call. The peer ids ride along as well, so a
  // rejoining host can dial them back (see createCall) — the
  // participantIds dep re-saves on membership change only, not on
  // every speaking tick (syncParticipants builds a fresh array
  // each time, so the raw participants dep would re-save
  // constantly).
  const participantIds = participants.map((p) => p.id).sort().join(",");
  // Dec 6: the roster languages, as a cheap string — the save
  // effect re-saves when a peer's language is learned (the
  // string only changes on an id:lang change, never on a
  // speaking tick), so the stored session always carries the
  // latest known language for every peer.
  const rosterLangs = participants.map((p) => `${p.id}:${p.lang ?? ""}`).join(",");
  useEffect(() => {
    if (screen !== "waiting" && screen !== "calling") return;
    const stamp = () => {
      try {
        stampTabLock(localStorage, tabIdRef.current);
      } catch {
        /* ignore */
      }
    };
    stamp();
    const t = setInterval(stamp, 2000);
    return () => clearInterval(t);
  }, [screen]);
  useEffect(() => {
    if ((screen === "waiting" || screen === "calling") && roomCode && roleRef.current) {
      // Dec 17: never re-save a session for a room that was
      // explicitly ended (the 900 ms teardown window).
      try {
        if (isTombstoned(localStorage, roomCode)) return;
      } catch {
        /* ignore */
      }
      saveSession({
        role: roleRef.current,
        room: roomCode,
        myLang,
        peerLang,
        peerId: peerRef.current?.id ?? null,
        mode: voiceModeRef.current,
        modeAt: modeStampRef.current,
        peers: rosterRef.current
          .filter((p) => p.id !== myPeerIdRef.current)
          .map((p) => ({ id: p.id, lang: p.lang ?? null })),
      });
    }
  }, [screen, roomCode, myLang, peerLang, voiceMode, participantIds, rosterLangs]);

  // Silent call diagnostics (Dec 1): invisible capture for Muse
  // triage — nothing in the UI. Starts when the call screen opens
  // (host + joiner + rejoin alike); the peer language, which can
  // arrive after the media connects, is updated as it lands.
  // Finalised in endCall; a tab killed mid-call finalises on
  // pagehide instead (sendBeacon).
  useEffect(() => {
    // Dec 26 host-waiting/guest-alone: diag must start on the
    // WAITING screen too — host beacons said callId "noroom" and
    // a truncated peer id, hiding that host and guest were in
    // DIFFERENT rooms (host k4d7h* vs guest pzftcn).
    if ((screen === "calling" || screen === "waiting") && roomCode && !diagRef.current) {
      const d = new CallDiag();
      d.start({ room: roomCode, mode: voiceModeRef.current, myLang, peerLang });
      diagRef.current = d;
      d.noteEngineEvent("room-open", `${roleRef.current ?? "peer"} room ${roomCode}`);
    }
    if (screen === "calling" || screen === "waiting") diagRef.current?.noteMeta({ peerLang });
  }, [screen, roomCode, myLang, peerLang]);
  useEffect(() => {
    if (screen === "calling") diagRef.current?.noteMode(voiceMode);
  }, [screen, voiceMode]);
  // Dec 26: a waiting host whose PeerJS socket dies is
  // unregistered (bc-<room> gone) while the screen still says
  // "Waiting" — guests get peer-unavailable forever. Re-register
  // promptly whenever the socket is down, foreground or not.
  useEffect(() => {
    if (screen !== "waiting" && screen !== "calling") return;
    const tick = () => {
      const peer = peerRef.current;
      if (peer && !peer.destroyed && peer.disconnected && !tearingDownRef.current) {
        diagRef.current?.noteEngineEvent("peer-disconnected", `re-registering room ${roomCodeRef.current}`);
        try { peer.reconnect(); } catch { /* next tick retries */ }
      }
    };
    tick();
    const t = setInterval(tick, 5000);
    return () => clearInterval(t);
  }, [screen]);
  useEffect(() => {
    const onPageHide = (e: PageTransitionEvent) => {
      // Dec 5 follow-up #3: a visible tab going away is a real
      // close (or a reload, which the 10 s return-grace
      // absorbs) — tell the peer(s) at once so the survivor
      // ends the call in seconds, not minutes. A hidden tab
      // going away is a discard/minimise (persisted = the page
      // is entering the back/forward cache, not dying) — that
      // peer keeps the 3-minute grace via "backgrounded" only.
      // Both sends are best-effort — the channel may already
      // be dead — so "backgrounded" still goes out right after
      // "leaving": if the leaving never arrives, the watchdog
      // still ends the call exactly as today.
      try {
        if (!e.persisted) sendLeavingRef.current();
      } catch {
        /* best-effort only */
      }
      // Dec 3 minimize fix: tell the peer(s) this tab is going
      // away (best-effort — the channel may already be dead), so
      // they extend the recovery grace instead of ending the call.
      try {
        sendBackgroundedRef.current();
      } catch {
        /* best-effort only */
      }
      const d = diagRef.current;
      if (d?.active) d.finalize("pagehide", true);
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);

  // Test hook (no production effect): expose live state for Playwright.
  useEffect(() => {
    (window as unknown as { __BHASHACALL__?: unknown }).__BHASHACALL__ = {
      screen,
      callState,
      liveState,
      // Conversation repair (Dec 2): a voice-over is waiting
      // for the next pause — Repeat stays disabled while true.
      translationQueued,
      liveFailed,
      // Dec 5: every input engine is dead (the chain-exhausted
      // state) — the suite reads it to prove the modes say so in
      // plain words instead of going silently dead. Null while
      // any engine is up.
      chainDead,
      // Dec 6 UAT: which step died ("transcribe" | "translate")
      // — the suite reads it to prove the banner names the step
      // that actually failed.
      chainDeadStep,
      // V5 Phase 3: per-peer translation state (§7.5), mode
      // application read-back (D1), turn records + ledger (D2),
      // queue health (§7.8), live exhaustion (S3) and the OBS-1
      // wasted-rescue count (§7.7) — the suite reads these to
      // prove the D1/D2/D3/S1/S2/S3 gates on stubbed legs.
      v5: {
        engineFlag,
        translationStates: { ...peerTranslationStatesRef.current },
        modeApplied: modeAppliedRef.current,
        queueDepth: [...peersRef.current.values()].reduce((n, r) => {
          const d = r.v4?.debug().queueDepth;
          return n + (typeof d === "number" ? d : 0);
        }, 0),
        shedCount: [...peersRef.current.values()].reduce((n, r) => {
          const d = r.v4?.debug().queueShed;
          return n + (typeof d === "number" ? d : 0);
        }, 0),
        oldestTurnAgeMs: [...peersRef.current.values()].reduce((n, r) => {
          const d = r.v4?.debug().queueOldestTurnAgeMs;
          return Math.max(n, typeof d === "number" ? d : 0);
        }, 0),
        stageWaits: Object.fromEntries(
          [...peersRef.current.values()].map((r) => {
            const d = r.v4?.debug().stageWaitsAvgMs;
            return [
              r.id,
              d && typeof d === "object" && "sttMs" in d && "ttsMs" in d
                ? (d as { sttMs: number | null; ttsMs: number | null })
                : { sttMs: null, ttsMs: null },
            ];
          }),
        ),
        ledger: Object.fromEntries(
          [...peersRef.current.values()].map((r) => [
            r.id,
            r.v4?.getLedgerSnapshot() ?? v5LastLedgerRef.current.get(r.id) ?? null,
          ]),
        ),
        turnRecords: [...v5TurnRecordsRef.current.values()].map(({ peerId, record }) => ({
          peerId,
          ...record,
        })),
        rescueWastedPosts: rescueWastedPostsRef.current,
        liveExhausted: [...peersRef.current.values()].some(
          (r) => r.v4?.debug().liveExhausted === true,
        ),
        reProbeInSec: [...peersRef.current.values()].reduce((n, r) => {
          const d = r.v4?.debug().reProbeInSec;
          return Math.max(n, typeof d === "number" ? d : 0);
        }, 0),
      },
      // Dec 5: this browser profile's stable device id — the
      // suite reads it to prove two pages in one profile share
      // the id (and the host dedupes them into one roster entry).
      deviceId: deviceIdRef.current,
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
      // Rolling transcript (Dec 1 group fix): the last turns,
      // per peer — the suite reads these to prove a peer's turn
      // is never overwritten by another peer's.
      transcriptTurns,
      // Rolling translation feed (user, Dec 1): the feed's visible
      // turns (the whole session). The suite reads these to prove
      // the keep + wipe.
      feedTurns,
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
      // Dec 13 echo audit: the mic settings ACTUALLY applied
      // (host and guest alike) — proves echoCancellation landed,
      // or that the explicit-off rung was the one that granted.
      micSettings: (() => {
        const snap = micSettingsSnapshot(
          localStreamRef.current?.getAudioTracks()[0],
        );
        return snap
          ? { ...snap, constraintRung: micConstraintRungRef.current }
          : null;
      })(),
      // Dec 13 echo-hardening: echo rows suppressed this call
      // (final + interim), voice-overs registered, and the
      // last suppression detail — the phone-test numbers for
      // the same-room speakerphone check.
      echo: {
        suppressed: echoSuppressedRef.current.count,
        interimSuppressed: echoSuppressedRef.current.interimCount,
        registeredPlayed: echoGuardRef.current.registeredTotal,
        activePlayed: echoGuardRef.current.activeCount,
        lastSuppressed: echoSuppressedRef.current.last,
      },
      senderTrackId:
        mediaPcRef.current
          ?.getSenders()
          .find((s) => s.track?.kind === "audio")?.track?.id ?? null,
      // Translation mode for this phone (Call only / Text only /
      // Translated only / Moderated). Default "call".
      voiceMode,
      // Dec 5 round 4: the mode's switch stamp — the suite reads
      // it to prove a reloaded host carries its mode (and stamp)
      // back into the room.
      modeStamp: modeStampRef.current,
      // Dec 3 host-drop resilience: my current role (a promoted
      // survivor after a handover). The suite reads this to prove
      // the call survives a host drop and elects a new host.
      // (hostId is already exposed in the participants block
      // below.)
      role: roleRef.current,
      // Dec 3 fallback chain: which engine is translating each
      // peer right now ("live" | "groq" | "webspeech" | null),
      // and whether the speaker-side Web Speech session runs.
      translatorKinds: Object.fromEntries(
        [...peersRef.current.entries()].map(([id, r]) => [id, r.translatorKind]),
      ),
      // Dec 3 translation fix: engine attempts this call, in
      // start order — the suite reads it to prove Text only
      // starts Groq first and the spoken modes start Live first.
      engineAttempts: [...engineAttemptsRef.current],
      primaryEngine,
      engineUi,
      gemini4: gemini4InstrRef.current.snapshot(),
      webSpeechActive: webSpeechActiveRef.current,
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
      // Cumulative played-turn count + texts across Live session
      // restarts (an ICE-flap recall ends the old session and its
      // per-session counter resets — this one does not). The suite
      // reads these to prove queued turns still play, in order,
      // after a restart. (Dec 1 missed-speech fix, drop point 7.)
      playedTurnsTotal: playedTurnsTotalRef.current,
      playedTurnTexts: [...playedTurnTextsRef.current],
      // Dec 9: voice-overs that actually started audio
      // (`voice-over-started` diag events with turn id) — the
      // audible proof for Hear translation; must be > 0.
      voiceOverStartedTotal: voiceOverStartedTotalRef.current,
      // Silent diagnostics (Dec 1): the current call's log + the
      // stored last-50 logs. Test-only read path — nothing in the
      // UI. The suite reads these to prove the capture works.
      diag: () => diagRef.current?.snapshot() ?? null,
      diagLogs: () => CallDiag.readStoredLogs(),
      // Mode sync (user, Nov 30): a switch on either phone applies
      // on both. The transient notice the other side sees, the last
      // mode actually sent, and whether a switch is still waiting
      // for the data channel to open (the fallback — see sendMode).
      modeNotice,
      legNotice,
      // Conversation repair (Dec 2): the clarify notice on this
      // phone, the last clarify request this phone sent, and the
      // turns whose original is hidden. injectClarify simulates
      // receiving a peer's request through the same handler as
      // the wire (the data channel never opens in the VM).
      clarifyNotice,
      lastClarifySent,
      originalHidden: [...originalHidden],
      injectClarify: (from: string) => applyClarifyMessageRef.current(from),
      lastModeSent: lastModeSentRef.current,
      modePending: pendingModeRef.current !== null,
      // Dec 5 round 3: whether the current mode came from the
      // host (the roster guard's second source of truth).
      modeFromHost: modeFromHostRef.current,
      // Dec 10 (phone-test-3, Item 2): the audio state a mode
      // switch must land in — the Playwright transition-matrix
      // repro reads it after every switch (UI state alone does
      // not prove the defect is fixed: the Dec 10 bug was audio
      // staying in the old mode while the UI showed the new one).
      // micEnabled is the local mic track's enabled flag; the
      // remote elements are the hidden <audio> elements carrying
      // the peer's voice; policy is the recipient policy the D1
      // applicator last applied.
      audioState: () => ({
        mode: voiceModeRef.current,
        voiceOverSources: [...voiceOverSourcesRef.current],
        micEnabled:
          localStreamRef.current?.getAudioTracks().map((t) => t.enabled) ?? null,
        // The hook object is built once on mount, so state values
        // captured here would go stale — derive mute from the
        // track itself (ground truth: muted ⟺ no track enabled).
        muted:
          localStreamRef.current
            ? !localStreamRef.current.getAudioTracks().some((t) => t.enabled)
            : null,
        speakerOn: speakerOnRef.current,
        remoteAudio: allRemoteAudioEls().map((el) => ({
          muted: el.muted,
          volume: el.volume,
          paused: el.paused,
        })),
        remoteVolumeTarget: remoteVolumeTargetRef.current,
        policy: modeAppliedRef.current,
      }),
      // Test-only: simulate receiving a mode message from the other
      // side (the data channel never opens in the VM, so the wire
      // itself is untestable here — the two-phone test must confirm
      // real sync). Goes through the same receive handler as the
      // wire, including the stale-message and host-tie-break rules.
      injectMode: (mode: VoiceMode) =>
        applyModeMessageRef.current({ type: "mode", mode, at: Date.now() }),
      // Test-only (Dec 5 follow-up): simulate receiving a mode
      // message from the HOST, optionally with an old stamp
      // (clock skew / late re-delivery). Goes through the same
      // handler — the host's word applies even when the stamp
      // looks older than my latest change.
      injectHostMode: (mode: VoiceMode, at?: number) =>
        applyModeMessageRef.current(
          { type: "mode", mode, at: at ?? Date.now() },
          { fromHost: true },
        ),
      // Test-only (Dec 5 follow-up): simulate receiving a
      // backgrounded / returned message from a peer (the data
      // channel never opens in the VM). Goes through the same
      // mark/clear handlers as the wire, including the
      // participants refresh.
      injectBackgrounded: (from: string) => markPeerBackgroundedRef.current(from),
      injectReturned: (from: string) => clearPeerBackgroundedRef.current(from),
      injectLeaving: (from: string) => handlePeerLeavingRef.current(from),
      injectBye: (from: string, endForAll = false) => handlePeerByeRef.current(from, endForAll),
      // Test-only (Dec 5 round 3): simulate receiving a
      // "replaced" message from the host (the data channel never
      // opens in the VM). Goes through the same quiet-end handler
      // as the wire — no bye, no recovery.
      injectReplaced: () => handleReplacedRef.current(),
      // Test-only: simulate receiving a floor message from the other
      // side (the data channel never opens in the VM, so the wire
      // itself is untestable here — the two-phone test must confirm
      // real sync). Exposed on the state hook, not on
      // __BHASHACALL_TEST__, so the suite always reads the live
      // function instead of a stale object it replaced.
      injectFloor: applyFloorMessage,
      // Speaking indicator (Dec 1): my own speaking state (local
      // mic level) + the last speaking value the send path decided
      // to signal (recorded even when the channel is down — the
      // wire itself is untestable in the VM). injectSpeaking
      // simulates receiving a peer's signal, through the same
      // handler as the wire.
      localSpeaking,
      // Dec 12 hero: catalogue codes the dropdowns selected.
      myLangCode,
      theirLangCode,
      lastSpeakingSent: lastSpeakingSentRef.current,
      // Turn sync (Dec 9 P2): the last turn-sync send attempt
      // (message + whether any data conn was open) — recorded
      // even when the channel is down, so a harness can prove
      // the sender built the right message.
      turnSyncSends: { ...turnSyncSendsRef.current },
      injectSpeaking: (from: string, speaking: boolean) =>
        applySpeakingMessageRef.current(from, speaking, Date.now()),
      // Test-only (Dec 3 translation fix): drive one transcript
      // turn through the same updateTranscriptTurn the engines
      // use — the VM has no real speech, so a lagged heard /
      // translated sequence cannot be produced by a real call
      // here. The suite uses it to prove FIFO pairing (a
      // heard-final landing while the previous translation is
      // still open must not overwrite that turn's heard text).
      // Test-only JTCE round 2: drive a clause envelope
      // through the same receiver-ledger path the wire uses.
      injectEnvelope: (env: SpeakerEnvelope, senderId: string) => {
        jtceApplyEnvelopeRef.current(env, senderId);
      },
      injectTurn: (peerId: string, patch: TranscriptTurnPatch) => {
        const fromLang = peersRef.current.get(peerId)?.lang ?? null;
        updateTranscriptTurn(peerId, fromLang, patch);
      },
      // Test-only (Dec 4 lag rescue): run the shared rescue for
      // one peer through the same path the watchdog and the
      // session-end catch-up use — the suite intercepts
      // /api/groq-translate to prove a stalled turn is translated
      // exactly once, even when the rescue fires twice.
      rescueTurns: (peerId: string) => rescuePendingTurns(peerId, { reason: "catch-up" }),
      // Group calls (max 4, mesh): who is in the call, my id, the
      // host's id, the floor holder + take queue (Moderated), the
      // roster version, and per-peer media state (flow / stall /
      // heard / speaking / translation state).
      participants,
      // Conference (Dec 11): identity, routing election, fan-out
      // dedup counts and per-pair latency — the suite reads these
      // to prove one translation per target language, not per
      // listener, and same-language original routing.
      myName,
      conference: {
        participants: confParticipants(),
        routing: Object.fromEntries(
          participants
            .filter((p) => !p.isMe)
            .map((p) => [p.id, myRoutingAction(confParticipants(), myPeerIdRef.current, p.id)]),
        ),
        plans: Object.fromEntries(
          participants.map((p) => [p.id, routingPlan(confParticipants(), p.id)]),
        ),
        fanout: fanoutRegistryRef.current.snapshot(),
        latency: confLatencyRef.current.summary(),
        takeoverSpeakers: [...takeoverSpeakersRef.current],
        peerLastSeen: Object.fromEntries(peerLastSeenRef.current),
        utteranceRegistry: utteranceRegistryRef.current.snapshot(),
        jtce: {
          mode: jtceModeRef.current,
          generation: jtceSessionRef.current?.generation ?? "",
          session: jtceSessionRef.current?.snapshot() ?? null,
          diagLine: jtceDiagLine,
          heldLines: jtceHeldLines,
          pill: jtcePill,
          boxLines: Object.fromEntries(
            participants.map((pp) => [
              pp.id,
              jtceSessionRef.current?.receiver.boxLines(pp.id) ?? [],
            ]),
          ),
          hearingMatrix: jtceSessionRef.current?.receiver.hearingMatrix(
            participants.map((pp) => pp.id)) ?? [],
        },
        voiceQueueSize: confVoiceQueueRef.current.size,
        voiceQueueOrder: confVoiceQueueRef.current.peekOrder(),
      },
      hostNotice,
      peerNotice,
      injectProfile: (msg: ProfileMessage) => {
        const rec = peersRef.current.get(msg.from);
        if (!rec) return;
        const langChanged = rec.lang !== null && rec.lang !== msg.lang;
        rec.lang = msg.lang;
        if (msg.name !== undefined) rec.name = sanitizeDisplayName(msg.name) || null;
        if (msg.muted !== undefined) rec.muted = msg.muted;
        setRosterProfile(msg.from, {
          lang: msg.lang,
          ...(msg.name !== undefined ? { name: rec.name } : {}),
          ...(msg.muted !== undefined ? { muted: rec.muted } : {}),
        });
        if (langChanged) endLiveFor(msg.from);
        reevaluateConferenceRoutingRef.current();
        syncRemoteAudioDuck();
        syncParticipants();
      },
      // D1: the seam models the wire — connectionSenderId is the
      // data connection's peer id. Omitting it models delivery
      // from msg.from itself; a spoof passes a guest sender with
      // from=<hostId> and must be refused.
      injectHostControl: (msg: HostControlMessage, connectionSenderId?: string) =>
        applyHostControlRef.current(msg, connectionSenderId),
      peerCount: participants.length,
      myPeerId: myPeerIdRef.current,
      hostId: hostIdRef.current,
      // Dec 3 host-drop resilience: when a roster was last heard
      // from the host — the suite reads it to prove the heartbeat
      // refreshes while the host is alive.
      lastRosterAt: lastRosterAtRef.current,
      floorHolder: floorHolderRef.current,
      floorTakeQueue: [...floorTakeQueueRef.current],
      rosterVersion: rosterVersionRef.current,
      peers: [...peersRef.current.values()].map((r) => ({
        id: r.id,
        lang: r.lang,
        // Dec 5: the stable per-browser device id learned from
        // the peer's hello / media-call metadata (null until it
        // arrives) — the suite reads it to prove the phantom
        // dedupe sees the same device on a rejoin.
        deviceId: r.deviceId,
        mediaFlowing: r.mediaFlowing,
        rtpStalled: r.rtpStalled,
        rtpDelta: r.rtpDelta,
        heardAny: r.heardAny,
        speaking: r.speaking,
        peerSpeaking: r.peerSpeaking,
        liveState: r.liveState,
        // Group fix (Dec 1): the suite reads these to prove a
        // failed peer session retried (liveStarted flips true)
        // and the group queue holds more turns (queuedTurns) at
        // the group cap (queuedTurnsMax 5, maxQueueWaitMs 5000).
        liveStarted: r.liveStartedLogged,
        liveRetries: r.liveRetries,
        // V4 (Dec 8): which STT leg is live on this peer's V4
        // session — the suite reads it to prove the pill names
        // the live leg (Transcribe Live / OpenRouter / …).
        v4SttLeg: r.v4SttLeg,
        translatorKind: r.translatorKind,
        queuedTurns: r.live?.snapshot().queuedTurns ?? 0,
        queuedTexts: r.live?.snapshot().queuedTexts ?? [],
        queuedTurnsMax: r.live?.snapshot().queuedTurnsMax ?? 3,
        maxQueueWaitMs: r.live?.snapshot().maxQueueWaitMs ?? null,
        // Group 15-minute fix (Dec 1): the staggered resumption
        // offset for this peer's session (0 / 20 s / 40 s by peer
        // order) — the suite reads these to prove the timers do
        // not fire together.
        resumptionJitterMs: r.live?.snapshot().resumptionJitterMs ?? null,
        reconnectJitterMs: r.live?.snapshot().reconnectJitterMs ?? null,
        hasResumptionHandle: r.live?.snapshot().hasResumptionHandle ?? false,
      })),
      // Test-only: simulate receiving a roster from the host (the
      // data channel never opens in the VM). Goes through the same
      // applyRoster as the wire, including the version check.
      injectRoster: (msg: RosterMessage) => applyRoster(msg),
      // Test-only (Dec 9 P2): simulate receiving a turn-sync
      // message from the other phone (the data channel never
      // opens in the VM, so the wire itself is untestable here —
      // the two-phone test must confirm real sync). Goes through
      // the same applyTurnSync as the wire, including the own-side
      // mapping and the sync-<id> namespacing.
      injectTurnSync: (msg: TurnSyncMessage, connectionSenderId?: string) =>
        applyTurnSync(msg, connectionSenderId),
      // Test-only: simulate the host saying the room is full.
      injectFull: () => handleFull(),
      // Test-only (group Moderated): simulate receiving a
      // floor-state from the host, and a floor-take from a peer
      // (host-side queue). Same handlers as the wire.
      injectFloorState: (holder: string | null) => applyFloorHolder(holder),
      injectFloorTake: (from: string) => enqueueFloorTake(from),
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
      // Dec 5 round 4: a rejoin is retrying its peer registration.
      rejoining,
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
   * Play the hidden remote <audio> elements (primary + one per
   * additional peer). play() can reject on iOS (autoplay policy)
   * — never swallow that silently: flag it so the call screen
   * offers a "Tap to hear them" button that retries from a tap
   * gesture. Elements with no stream attached are skipped.
   */
  const tryPlayRemoteAudio = useCallback(() => {
    const plays: Array<Promise<void>> = [];
    for (const el of allRemoteAudioEls()) {
      if (!el.srcObject) continue;
      try {
        const p = el.play();
        if (p) plays.push(p);
      } catch {
        setRemoteAudioBlocked(true);
        return;
      }
    }
    if (plays.length === 0) return;
    // Dec 23: one element resolving must not clear the blocked
    // flag another element just raised — in a 3-person call the
    // primary resolving masked the extra peer's rejected play()
    // and the "Tap to hear them" heal never showed.
    void Promise.allSettled(plays).then((results) => {
      setRemoteAudioBlocked(results.some((r) => r.status === "rejected"));
    });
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
    // Dec 23: kick EVERY peer's element, not only the primary.
    // The wedged-silent element in the 3-person test was the
    // extra peer's — host<->guest (primary) heard fine while
    // guest<->guest (extra element) stayed silent, and the old
    // primary-only kick could never heal it.
    const els = allRemoteAudioEls().filter((el) => el.srcObject);
    if (els.length === 0) return;
    for (const el of els) {
      try {
        el.pause();
      } catch {
        /* already paused — play() below still re-primes */
      }
    }
    const plays: Array<Promise<void>> = [];
    for (const el of els) {
      try {
        const p = el.play();
        if (p) plays.push(p);
      } catch {
        setRemoteAudioBlocked(true);
      }
    }
    if (plays.length > 0) {
      void Promise.allSettled(plays).then((results) => {
        setRemoteAudioBlocked(results.some((r) => r.status === "rejected"));
      });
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
      // A graph that ends at the analyser can read flat zeros on
      // Safari even while the mic is live (same as the remote
      // analyser) — a zero-gain sink keeps it live in every browser
      // while staying silent. The Bug 7 local-speech gate and the
      // watchdog's low-RMS reading both depend on this meter.
      const sink = ctx.createGain();
      sink.gain.value = 0;
      an.connect(sink);
      sink.connect(ctx.destination);
      localAnalyserRef.current = an;
      localAnalyserSourceRef.current = src;
    } catch {
      /* analyser unavailable — the meter reads "—" */
    }
  }, []);

  /**
   * Remote-stream level meter for one peer (the speaking dot +
   * the "heard them" latch). Factored out of the stream-attach
   * path so the 150 ms speaking tick can attach it LAZILY: if the
   * stream arrived before the shared AudioContext existed (iOS
   * gesture timing), the attach path skipped the analyser and the
   * RMS leg of the speaking indicator stayed dead for that peer
   * for the whole call. The tick retries once the context exists.
   * The analyser must reach the destination to pull audio on
   * Safari — a zero-gain sink keeps it silent while making the
   * graph live (same as the local meter).
   */
  const ensureRemoteAnalyser = useCallback((rec: PeerRecord): void => {
    if (rec.analyser || !rec.stream || !sharedAudioCtxRef.current) return;
    try {
      const ctx = sharedAudioCtxRef.current;
      const src = ctx.createMediaStreamSource(rec.stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      const sink = ctx.createGain();
      sink.gain.value = 0;
      analyser.connect(sink);
      sink.connect(ctx.destination);
      rec.analyserSource = src;
      rec.analyser = analyser;
      if (rec.id === primaryPeerIdRef.current) {
        analyserSourceRef.current = src;
        analyserRef.current = analyser;
      }
    } catch {
      /* level meter is diagnostics only */
    }
  }, []);

  /**
   * Local-mic speech signal for the translation engine (Bug 7):
   * the voice-over must not start while I am speaking. Same 0.02
   * threshold as the Moderated floor tick. No analyser = not
   * speaking (the engine falls back to the remote-only pause gate).
   * Test-only: __BHASHACALL_TEST__.localSpeech forces the signal
   * (true = speaking, false = quiet) so the suite can drive the
   * gate deterministically — the VM's fake tone never stops.
   */
  const localSpeechActive = useCallback((): boolean => {
    if (typeof window !== "undefined") {
      const forced = (
        window as unknown as { __BHASHACALL_TEST__?: { localSpeech?: boolean } }
      ).__BHASHACALL_TEST__?.localSpeech;
      if (typeof forced === "boolean") return forced;
    }
    const an = localAnalyserRef.current;
    if (!an) return false;
    const arr = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(arr);
    let sum = 0;
    for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
    // Dec 13 echo-hardening (layer 3): while a voice-over
    // sounds on this phone, my mic hears my speaker — raise
    // the local-speech bar so that echo does not read as me
    // speaking and stall the pause gate. Signal only: the mic
    // track stays enabled and capture/STT are untouched, so
    // genuine overlapping speech still transcribes (overlap
    // rule). Playback stops -> bar back at 0.02 instantly.
    return (
      Math.sqrt(sum / arr.length) >
      localSpeechRmsThreshold(audibleVoiceOverSourcesRef.current.size > 0)
    );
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
  const DUCKED_VOLUME = RAW_DUCKED_VOLUME;
  const VOLUME_RAMP_STEP = 0.1;
  const VOLUME_RAMP_TICK_MS = 30;
  const remoteVolumeRef = useRef(1);
  const remoteVolumeTargetRef = useRef(1);
  const remoteVolumeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const syncRemoteAudioDuck = useCallback(() => {
    // Per-element targets (Dec 11 conference): each remote element
    // carries one participant. In translated/moderated modes a
    // SAME-LANGUAGE participant's original voice stays audible
    // (they need no translation and get no TTS — muting them like
    // everyone else would silence them entirely), ducked to a bed
    // only while a translated voice is actually speaking. Everyone
    // else follows the pre-conference rules exactly; in 1:1 the
    // primary element's target is unchanged.
    const elPeers: Array<{ el: HTMLAudioElement; peerId: string | null }> = [];
    if (remoteAudioRef.current) elPeers.push({ el: remoteAudioRef.current, peerId: primaryPeerIdRef.current });
    for (const [id, el] of remoteAudioElsRef.current) elPeers.push({ el, peerId: id });
    if (elPeers.length === 0) return;
    // D8: ANY translated-voice source ducks the original — Live,
    // v4/groq/synth voice-overs and the conference queue alike.
    // The old check counted only Live + conference, so a
    // same-language speaker stayed at volume 1 over the engine's
    // TTS for another speaker on the designated phone.
    const ttsSpeaking =
      (liveFailedRef.current === null && liveStateRef.current === "speaking") ||
      voiceOverSourcesRef.current.size > 0;
    // Dec 23: roster lag must not mute a same-language peer in
    // translated mode — media-connected peers count too.
    const isConference =
      rosterRef.current.length >= 3 || peersRef.current.size >= 2;
    const targetFor = (peerId: string | null): number => {
      if (!speakerOnRef.current) return 0;
      const rec = peerId ? peersRef.current.get(peerId) : undefined;
      const sameLanguage =
        isConference && rec?.lang != null && rec.lang === myLangRef.current;
      if (
        (voiceModeRef.current === "translated" || voiceModeRef.current === "moderated") &&
        chainDeadRef.current === null
      ) {
        if (sameLanguage) return ttsSpeaking ? DUCKED_VOLUME : 1;
        return 0;
      }
      return ttsSpeaking ? DUCKED_VOLUME : 1;
    };
    let primaryTarget = 1;
    for (const { el, peerId } of elPeers) {
      const target = targetFor(peerId);
      if (el === remoteAudioRef.current) primaryTarget = target;
      el.muted = target === 0;
      if (target === 0) el.volume = 0;
    }
    remoteVolumeTargetRef.current = primaryTarget;
    if (remoteVolumeTimerRef.current) {
      clearInterval(remoteVolumeTimerRef.current);
      remoteVolumeTimerRef.current = null;
    }
    // Ramp every element toward its own target (~200 ms, never a
    // hard cut mid-word except the muted-by-mode 0 above).
    const tick = () => {
      let settled = true;
      const current: Array<{ el: HTMLAudioElement; peerId: string | null }> = [];
      if (remoteAudioRef.current) current.push({ el: remoteAudioRef.current, peerId: primaryPeerIdRef.current });
      for (const [id, el] of remoteAudioElsRef.current) current.push({ el, peerId: id });
      for (const { el, peerId } of current) {
        const target = targetFor(peerId);
        const diff = target - el.volume;
        if (Math.abs(diff) > 0.001) {
          settled = false;
          el.volume = Math.abs(diff) <= VOLUME_RAMP_STEP
            ? target
            : el.volume + Math.sign(diff) * VOLUME_RAMP_STEP;
        }
        if (el === remoteAudioRef.current) remoteVolumeRef.current = el.volume;
      }
      if (settled && remoteVolumeTimerRef.current) {
        clearInterval(remoteVolumeTimerRef.current);
        remoteVolumeTimerRef.current = null;
      }
    };
    tick();
    if (elPeers.some(({ el, peerId }) => Math.abs(el.volume - targetFor(peerId)) > 0.001)) {
      remoteVolumeTimerRef.current = setInterval(tick, VOLUME_RAMP_TICK_MS);
    }
    if (primaryTarget === 1) tryPlayRemoteAudio();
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
    const els = allRemoteAudioEls();
    remoteVolumeTargetRef.current = 1;
    remoteVolumeRef.current = 1;
    if (remoteVolumeTimerRef.current) {
      clearInterval(remoteVolumeTimerRef.current);
      remoteVolumeTimerRef.current = null;
    }
    for (const el of els) {
      el.volume = 1;
      el.muted = false;
    }
  }, []);

  // Keep the raw-audio duck in step with the translation state.
  // chainDead is a dep: the Dec 6 fail-open un-mutes the raw
  // the moment the chain dies, and re-mutes when it recovers.
  useEffect(() => {
    syncRemoteAudioDuck();
  }, [liveState, liveFailed, chainDead, syncRemoteAudioDuck]);

  // Group calls: the ref callback for a per-peer hidden <audio>
  // element (stable identity — an inline arrow would re-fire on
  // every render and re-attach the stream). The peer id rides on
  // a data attribute. A stream that arrived before the element
  // rendered is attached on mount. Unmount cleanup is in
  // removePeer / teardown (the map entry is deleted there).
  const remoteAudioElRef = useCallback((el: HTMLAudioElement | null) => {
    if (!el) return;
    const id = el.getAttribute("data-peer-id");
    if (!id) return;
    remoteAudioElsRef.current.set(id, el);
    const rec = peersRef.current.get(id);
    if (rec?.stream && el.srcObject !== rec.stream) {
      el.srcObject = rec.stream;
      syncRemoteAudioDuck();
      tryPlayRemoteAudio();
    }
  }, [syncRemoteAudioDuck, tryPlayRemoteAudio]);

  /**
   * iOS Safari locks audio until a user gesture resumes an
   * AudioContext. Create + resume ONE context inside the Create/Join
   * tap (a gesture) and keep it for the whole call — the translation
   * session reuses it for capture and playback. Verify it is actually
   * "running" afterwards: on iOS resume() can silently fail, and a
   * suspended context means no capture frames and no playback sound.
   */
  const unlockAudio = useCallback(() => {
    // R14: prime iOS speechSynthesis inside this gesture so
    // timer-fired clause voice is honoured later.
    primeSpeechSynthesis();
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
  // Speaking tick (Dec 1 group fix): the speaking indicator runs
  // on its OWN 150 ms clock, not the 1 s diagnostics tick — the
  // old 1 Hz sampling was the "slow blink": speech starting
  // just after a tick showed up a full second later, plus the
  // 150 ms send debounce on top. At 150 ms the badge follows
  // the voice within a beat. The 3 s peak-hold still smooths
  // the off-transition (no flicker), and syncParticipants is
  // called only when a speaking boolean actually changed, so
  // the faster clock does not re-render the page 6×/s. The 1 s
  // tick below keeps the diagnostics / self-heals / kicks — it
  // no longer owns any speaking state.
  const lastSpeakingMapRef = useRef<Map<string, boolean>>(new Map());
  useEffect(() => {
    if (screen !== "calling" || callState !== "connected") return;
    lastSoundAtRef.current = 0;
    lastLocalSoundAtRef.current = 0;
    lastSpeakingMapRef.current = new Map();
    const id = setInterval(() => {
      const now = Date.now();
      let changed = false;
      const next = new Map<string, boolean>();
      // My own mic level (0.003 threshold, 3 s peak-hold — the
      // same reading as the mic "live" token). The test hook
      // localRmsOverride drives it deterministically in the suite.
      ensureLocalAnalyser();
      let localRms = 0;
      if (localAnalyserRef.current) {
        const arr = new Float32Array(localAnalyserRef.current.fftSize);
        localAnalyserRef.current.getFloatTimeDomainData(arr);
        let sum = 0;
        for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
        localRms = Math.sqrt(sum / arr.length);
      }
      const rmsOverride = (
        window as unknown as { __BHASHACALL_TEST__?: { localRmsOverride?: number } }
      ).__BHASHACALL_TEST__?.localRmsOverride;
      if (typeof rmsOverride === "number") localRms = rmsOverride;
      if (localRms > 0.003) lastLocalSoundAtRef.current = now;
      const speakingNow = now - lastLocalSoundAtRef.current < 3000;
      next.set("me", speakingNow);
      if (speakingNow !== localSpeakingRef.current) {
        localSpeakingRef.current = speakingNow;
        setLocalSpeaking(speakingNow);
      }
      maybeSendSpeaking(speakingNow);
      // The primary remote meter (the silence-fallback note reads
      // it) + the same meter per peer (their speaking dot + the
      // "heard them" latch). The test hook groupFloorSpeech can
      // drive a peer's speaking state in the suite.
      // Dec 6 UAT: __BHASHACALL_TEST__.remoteSoundOverride drives
      // the primary remote-sound reading deterministically (true
      // = sound arriving, false = silent) so the suite can prove
      // the remote-quiet note — the VM's fake tone never stops,
      // so the real meter can never go quiet here.
      const remoteSoundOverride = (
        window as unknown as { __BHASHACALL_TEST__?: { remoteSoundOverride?: boolean } }
      ).__BHASHACALL_TEST__?.remoteSoundOverride;
      if (typeof remoteSoundOverride === "boolean") {
        if (remoteSoundOverride) {
          lastSoundAtRef.current = now;
          everHeardSoundRef.current = true;
        }
        setRemoteSound(remoteSoundOverride);
      } else if (analyserRef.current) {
        const arr = new Float32Array(analyserRef.current.fftSize);
        analyserRef.current.getFloatTimeDomainData(arr);
        let sum = 0;
        for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
        if (Math.sqrt(sum / arr.length) > 0.01) {
          lastSoundAtRef.current = now;
          everHeardSoundRef.current = true;
        }
        setRemoteSound(now - lastSoundAtRef.current < 3000);
      }
      const groupSpeech = (
        window as unknown as {
          __BHASHACALL_TEST__?: {
            groupFloorSpeech?: { local?: boolean; peers?: Record<string, boolean> };
          };
        }
      ).__BHASHACALL_TEST__?.groupFloorSpeech;
      for (const rec of peersRef.current.values()) {
        let loud = false;
        // Dec 3 (host indicator): attach the RMS meter lazily —
        // a stream that arrived before the shared AudioContext
        // existed never got an analyser, and the RMS leg of the
        // speaking indicator stayed dead for that peer.
        if (!rec.analyser && rec.stream) ensureRemoteAnalyser(rec);
        if (rec.analyser) {
          const arr = new Float32Array(rec.analyser.fftSize);
          rec.analyser.getFloatTimeDomainData(arr);
          let sum = 0;
          for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
          loud = Math.sqrt(sum / arr.length) > 0.01;
        }
        if (groupSpeech?.peers && rec.id in groupSpeech.peers) {
          loud = groupSpeech.peers[rec.id] === true;
        }
        if (loud) {
          rec.lastSoundAt = now;
          rec.heardAny = true;
        }
        // 3 s peak-hold, like the primary meter.
        rec.speaking = now - rec.lastSoundAt < 3000;
        next.set(rec.id, rec.speaking);
      }
      const prev = lastSpeakingMapRef.current;
      if (next.size !== prev.size) changed = true;
      else {
        for (const [k, v] of next) {
          if (prev.get(k) !== v) {
            changed = true;
            break;
          }
        }
      }
      lastSpeakingMapRef.current = next;
      if (changed) syncParticipants();
    }, 150);
    return () => clearInterval(id);
    // syncParticipants is intentionally not in the deps: it is a
    // []-deps stable callback defined below this effect (the 1 s
    // tick reads it the same way), and listing it here would be a
    // TDZ use-before-declaration at render time.
  }, [screen, callState, ensureLocalAnalyser, ensureRemoteAnalyser, maybeSendSpeaking]);

  useEffect(() => {
    if (screen !== "calling" || callState !== "connected") return;
    lastSoundAtRef.current = 0;
    lastLocalSoundAtRef.current = 0;
    const id = setInterval(() => {
      const ctx = sharedAudioCtxRef.current;
      if (ctx) setAudioLocked(ctx.state !== "running");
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
      // Test-only: force the level reading (the suite drives the
      // gray-zone watchdog deterministically — the VM's fake tone
      // sits in the gray zone itself). Applied before the mic
      // state below so the override drives "live"/"silent" too.
      const rmsOverride = (
        window as unknown as { __BHASHACALL_TEST__?: { localRmsOverride?: number } }
      ).__BHASHACALL_TEST__?.localRmsOverride;
      if (typeof rmsOverride === "number") localRms = rmsOverride;
      // Local-mic threshold is LOWER than the remote meter's 0.01:
      // the track is also sent through the PeerConnection, whose
      // noise suppression progressively kills a steady tone — the
      // VM's fake tone decays from ~0.3 to a ~0.007 plateau (the
      // remote meter reads the peer's stream, which is not
      // suppressed the same way). Speech is 0.05+ and digital
      // silence is ~0.000, so 0.003 separates "capturing" from
      // "capturing nothing" on both. (The speaking state itself
      // is owned by the 150 ms speaking tick above — this tick
      // only reads the level for the diagnostics line.)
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
      // only rises if play() actually rejects. (All elements —
      // a backgrounded tab pauses every peer's element.)
      // Dec 23: every peer's element must carry THAT peer's
      // current stream. A glare/replacement stream swap could
      // leave the extra peer's element bound to the dead first
      // stream (or nothing) while their engine captured the new
      // one — captions without audible voice. Re-attach on
      // mismatch, then re-play anything paused.
      refreshExtraAudioPeers();
      for (const rec of peersRef.current.values()) {
        if (!rec.stream) continue;
        const elForPeer =
          rec.id === primaryPeerIdRef.current
            ? remoteAudioRef.current
            : remoteAudioElsRef.current.get(rec.id);
        if (elForPeer && elForPeer.srcObject !== rec.stream) {
          elForPeer.srcObject = rec.stream;
          syncRemoteAudioDuck();
        }
      }
      for (const el2 of allRemoteAudioEls()) {
        if (el2.srcObject && el2.paused) {
          tryPlayRemoteAudio();
          break;
        }
      }
      // Self-heal 2 — the WebKit 198545 kick: connected, RTP
      // flowing, raw audible in this mode, but no sound has EVER
      // been heard — or sound was heard and has now been absent
      // for 10 s (Dec 6 UAT: the voice stopped mid-call in
      // Original voice after the peer went quiet). The element
      // claims to be playing while silent; pause()+play()
      // re-primes it. Bounded: ≥10 s apart, max 3.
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
        (!everHeardSoundRef.current ||
          (lastSoundAtRef.current > 0 && Date.now() - lastSoundAtRef.current > 10000)) &&
        connectedAtRef.current > 0 &&
        Date.now() - connectedAtRef.current > kickMs &&
        Date.now() - lastAudioKickAtRef.current > 10000 &&
        audioKickCountRef.current < 3
      ) {
        kickRemoteAudio();
      }
      // Round 11 + 12 — silent/weak-mic watchdog: a dead capture
      // is either "silent" (no level at all) or WEAK — level
      // present but below 0.01, the level the peer can actually
      // hear (the speakerphone AEC gray zone: the phone reads
      // "Mic: live" while nothing audible leaves it). Re-acquire
      // (standard constraints first, relaxed — explicit
      // unprocessed — on the second swap of the same episode); at
      // most 2 swaps per episode, then the diagnostics line keeps
      // saying silent and the user retries by hand. Gated on the
      // peer being heard recently (or the first 30 s) so a quiet
      // listener never churns the mic — and the mic must not read
      // "off" (muted/held reads "off" by design).
      // The silence clock resets ONLY after sustained strong level
      // (~5 s above 0.01): a single loud flicker — an echo burst
      // or a half-word slipping past the AEC suppressor — must not
      // starve the watchdog by resetting the clock.
      // Test hooks: micSilentMs shortens the window;
      // forceMicWatchdog drops the peer-heard gate (the VM never
      // hears the peer — no RTP flows here); localRmsOverride
      // forces the level reading (gray-zone test).
      const micDead = mic === "silent" || (mic === "live" && localRms <= 0.01);
      if (localRms > 0.01) {
        if (!micStrongSinceRef.current) micStrongSinceRef.current = Date.now();
      } else {
        micStrongSinceRef.current = 0;
      }
      const sustainedLive =
        micStrongSinceRef.current > 0 && Date.now() - micStrongSinceRef.current > 5000;
      if (sustainedLive) {
        micSilentSinceRef.current = 0;
        silentSwapCountRef.current = 0;
      }
      if (micDead && callStateRef.current === "connected") {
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
          // P1-1: the mic reads live but nothing audible leaves
          // it — the speakerphone AEC gray zone (echo). Take turns
          // is built for exactly this: one person speaks at a
          // time, so echo cannot build. Suggest it once per call.
          // Dec 6 UAT: the suggest fires ONLY in the gray zone
          // (level present RIGHT NOW — raw RMS in (0.003, 0.01],
          // below audibility). Pure silence (RMS ≈ 0) is a
          // listener, not a broken mic — suggesting Take turns
          // to someone quietly listening was a false positive
          // (the Dec 6 call showed it while the user was simply
          // listening). The mic re-acquire above still runs on
          // silence (bounded, inaudible); only the suggestion is
          // gated. The gate reads the raw level, not the
          // peak-held mic state: the speaking dot holds "live"
          // for 3 s after the last sound, and in that window a
          // silent mic would read "live" with RMS ≈ 0 — the
          // exact false positive the suite caught (test 1ai
          // flaked on it: the 2 s silence window fired inside
          // the 3 s peak-hold).
          const grayZone = localRms > 0.003 && localRms <= 0.01;
          if (
            grayZone &&
            voiceModeRef.current !== "moderated" &&
            !echoSuggestShownRef.current
          ) {
            echoSuggestShownRef.current = true;
            setEchoSuggest(true);
          }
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
        // Group: the same RTP accounting per peer (their stall
        // signal feeds the dead-retry check + the per-peer
        // diagnostics in the state hook).
        for (const rec of peersRef.current.values()) {
          if (!rec.pc || rec.pc === mediaPcRef.current) continue;
          void getIcePairInfo(rec.pc)
            .then((info) => {
              const delta = Math.max(0, info.remoteBytesReceived - rec.prevBytes);
              rec.prevBytes = info.remoteBytesReceived;
              rec.rtpDelta = delta;
              if (delta > 0) rec.lastGrowthAt = Date.now();
              rec.rtpStalled =
                rec.lastGrowthAt > 0 &&
                info.remoteBytesReceived > 0 &&
                Date.now() - rec.lastGrowthAt > 10000;
              if (info.remoteBytesReceived > 0) rec.mediaFlowing = true;
            })
            .catch(() => undefined);
        }
      }
      // Refresh the participants card (speaking dots + peer count)
      // once a second — the tick is the only 1 s clock in a call.
      syncParticipants();
      // Dec 11 hold round + fix round 2 (D7): truthful quiet —
      // remote speech arriving but no translation FINAL for the
      // threshold (isTranslationQuiet), and a long sentence still
      // forming (interim growth) is not quiet. Recomputed EVERY
      // tick in both directions: the old code only ever SET the
      // latch, so if the peer simply stopped speaking the
      // "translation is quiet right now" banner stayed forever.
      // Now it clears the moment the signal stops being true
      // (peer silent, final landed, sentence still forming,
      // failure banner taking over, mode back to call).
      {
        const silenceMs =
          (window as unknown as { __BHASHACALL_TEST__?: { silenceMs?: number } })
            .__BHASHACALL_TEST__?.silenceMs;
        const quiet =
          !liveFailedRef.current &&
          !chainDeadRef.current &&
          !!remoteStreamRef.current &&
          voiceModeRef.current !== "call" &&
          everHeardSoundRef.current &&
          isTranslationQuiet({
            nowMs: Date.now(),
            lastTranslationFinalMs: lastTranslationFinalAtRef.current,
            lastRemoteSoundMs: lastSoundAtRef.current,
            connectedMs: connectedAtRef.current,
            quietMs: silenceMs,
            lastHeardInterimMs: lastHeardInterimAtRef.current,
          });
        if (quiet && !rawFallbackRef.current) {
          setRawFallback(true);
          const since =
            Date.now() - Math.max(lastTranslationFinalAtRef.current, connectedAtRef.current);
          diagRef.current?.noteEngineEvent(
            "quiet-note",
            `${Math.round(since / 1000)}s of remote speech without a translation final`,
            shortPeerId(primaryPeerIdRef.current ?? ""),
          );
        } else if (!quiet && rawFallbackRef.current) {
          setRawFallback(false);
        }
      }
      // (Dec 9 V5 fix round: the listening-empty check lived
      // here, inside this tick — it has moved to its own
      // interval just below, decoupled from callState.)
      // Dec 6 UAT — remote gone quiet (Call only / Text only):
      // sound was heard before, but the remote stream has produced
      // nothing audible for 10 s. The peer likely stepped away or
      // backgrounded their app (their mic capture suspends in the
      // in-app webview) — say so instead of unexplained silence.
      // Not shown while the RTP-stall note (audioStuck) covers it.
      // Clears the moment their sound returns; a dismiss lasts
      // until then.
      {
        const quietMs =
          (window as unknown as { __BHASHACALL_TEST__?: { remoteQuietMs?: number } })
            .__BHASHACALL_TEST__?.remoteQuietMs ?? 10000;
        const heardBefore = everHeardSoundRef.current && lastSoundAtRef.current > 0;
        const quietNow =
          callStateRef.current === "connected" &&
          (voiceModeRef.current === "call" || voiceModeRef.current === "text") &&
          heardBefore &&
          !rtpStalledRef.current &&
          Date.now() - lastSoundAtRef.current > quietMs;
        if (!quietNow) {
          remoteQuietDismissedRef.current = false;
          if (remoteQuietRef.current) {
            remoteQuietRef.current = false;
            setRemoteQuiet(false);
          }
        } else if (!remoteQuietRef.current && !remoteQuietDismissedRef.current) {
          remoteQuietRef.current = true;
          setRemoteQuiet(true);
        }
      }
    }, 1000);
    return () => clearInterval(id);
  }, [screen, callState, ensureLocalAnalyser, tryPlayRemoteAudio, kickRemoteAudio]);

  // Dec 9 (V5 fix round): the "Listening — nothing to translate
  // yet" check, decoupled from the 1 s diagnostics tick above.
  // The tick is gated on callState === "connected", which never
  // happens in a mic-blocked call when the data channel also
  // never opens — no remote stream, no data open — so the note
  // could never fire for exactly the call that needs it (the
  // Dec 9 phone test sat in translated mode with zero turns and
  // no signal at all). The check needs nothing from the media
  // path — only the spoken-mode entry stamp and the last
  // non-empty translated final — so it runs on its own 1 s
  // interval whenever the call screen is up, in any call state.
  // Single owner now: the tick's copy is removed. Clears the
  // moment a non-empty translated final lands (engine callbacks)
  // or the mode changes, as before.
  useEffect(() => {
    if (screen !== "calling") return;
    const id = setInterval(() => {
      const enteredAt = translatedModeEnteredAtRef.current;
      const inSpokenMode =
        voiceModeRef.current === "translated" || voiceModeRef.current === "moderated";
      const noTurnSinceEntry =
        enteredAt > 0 && diagTranslatedFinalAtRef.current < enteredAt;
      if (inSpokenMode && noTurnSinceEntry && Date.now() - enteredAt > 10000) {
        setListeningEmpty(true);
      }
    }, 1000);
    return () => clearInterval(id);
  }, [screen]);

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
    // 1:1 only: in a group call the host arbitrates the floor
    // (group tick below) and the legacy floor protocol is off.
    // participants.length is a dep so the interval tears down the
    // moment a second peer joins (the group tick takes over).
    if (
      screen !== "calling" ||
      callState !== "connected" ||
      voiceMode !== "moderated" ||
      peersRef.current.size >= 2
    )
      return;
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
            moderatedHolderSilenceMs?: number;
          };
        }
      ).__BHASHACALL_TEST__;
      const override = testHook?.floorSpeech;
      const maxTurnMs =
        typeof testHook?.moderatedMaxTurnMs === "number" && testHook.moderatedMaxTurnMs > 0
          ? testHook.moderatedMaxTurnMs
          : MODERATED_MAX_TURN_MS;
      // Test-only: shorten the 12 s holder-silence fallback (the
      // round-12 quiet-call settle test) the same way.
      const holderSilenceMs =
        typeof testHook?.moderatedHolderSilenceMs === "number" &&
        testHook.moderatedHolderSilenceMs > 0
          ? testHook.moderatedHolderSilenceMs
          : MODERATED_HOLDER_SILENCE_MS;
      const now = Date.now();
      const localSpeech = override?.local ?? rmsOf(localAnalyserRef.current) > 0.006;
      const remoteSpeech = override?.remote ?? rmsOf(analyserRef.current) > 0.006;
      if (localSpeech) lastLocalSpeechAtRef.current = now;
      if (localSpeech || remoteSpeech) silentFallbackCountRef.current = 0;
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
        // Round 12 (Bug 3): in a QUIET call the fallback fires
        // on both sides in turn, forever — so after 2 silent
        // transfers the floor settles to "open" instead of
        // handing over again. Either side takes it by speaking.
        if (now - lastLocalSpeechAtRef.current >= holderSilenceMs) {
          if (silentFallbackCountRef.current >= 1) {
            silentFallbackCountRef.current = 0;
            setFloorState("open");
            sendFloor("open");
          } else {
            silentFallbackCountRef.current += 1;
            setFloorState("theirs");
            sendFloor("yours");
            lastRemoteSpeechAtRef.current = now;
          }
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
  }, [screen, callState, voiceMode, ensureLocalAnalyser, participants.length]);

  // Group Moderated mode — the floor tick (host arbitration +
  // waiter takes), every 200 ms while the call is connected and
  // the mode is Moderated. Same turn rules as 1:1, but the HOST
  // owns the floor state and broadcasts it:
  // - floor "open": the host grants it to whoever is speaking
  //   (first speaker wins; the host's own speech counts too).
  // - holder speaking: the floor stays theirs. A waiter takes it
  //   ONLY when the holder's translation completed (their turn's
  //   text is final and its voice-over drained — turnDone on the
  //   holder's session) AND the holder has then been silent for
  //   a short gap, or when the 60 s monologue safeguard fires.
  //   Waiters ask with floor-take (first-come, first-served);
  //   the host grants the first queued take when the condition
  //   is met. The host, as a waiter, enqueues itself the same way.
  // - 12 s holder silence with no take queued: the host opens
  //   the floor (deadlock breaker — their engine produced
  //   nothing or the take was lost).
  // - the 4 s lost-take watchdog does NOT run in a group: the
  //   host's 12 s fallback is the only repair, so a floor can
  //   never be freed by a waiter's local guess.
  useEffect(() => {
    if (
      screen !== "calling" ||
      callState !== "connected" ||
      voiceMode !== "moderated" ||
      peersRef.current.size < 2
    )
      return;
    const rmsOf = (an: AnalyserNode | null): number => {
      if (!an) return 0;
      const arr = new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(arr);
      let sum = 0;
      for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
      return Math.sqrt(sum / arr.length);
    };
    const id = setInterval(() => {
      ensureLocalAnalyser();
      const testHook = (
        window as unknown as {
          __BHASHACALL_TEST__?: {
            floorSpeech?: { local?: boolean | null; remote?: boolean | null };
            groupFloorSpeech?: { local?: boolean; peers?: Record<string, boolean> };
            moderatedMaxTurnMs?: number;
          };
        }
      ).__BHASHACALL_TEST__;
      const override = testHook?.floorSpeech;
      const groupOverride = testHook?.groupFloorSpeech;
      const maxTurnMs =
        typeof testHook?.moderatedMaxTurnMs === "number" && testHook.moderatedMaxTurnMs > 0
          ? testHook.moderatedMaxTurnMs
          : MODERATED_MAX_TURN_MS;
      const now = Date.now();
      const amHost = roleRef.current === "host";
      const myId = myPeerIdRef.current ?? "";
      // Who is speaking right now (local + each peer)? The VM's
      // fake tones read as permanent speech, so the suite drives
      // these with groupFloorSpeech (per-peer) / floorSpeech.
      const localSpeaking = groupOverride?.local ?? override?.local ?? rmsOf(localAnalyserRef.current) >= 0.006;
      const peerSpeaking = new Map<string, boolean>();
      for (const rec of peersRef.current.values()) {
        const o =
          groupOverride?.peers && rec.id in groupOverride.peers
            ? groupOverride.peers[rec.id]
            : undefined;
        peerSpeaking.set(
          rec.id,
          o ?? (rec.id === primaryPeerIdRef.current ? (override?.remote ?? rmsOf(rec.analyser) >= 0.006) : rmsOf(rec.analyser) >= 0.006),
        );
      }
      const isSpeaking = (id: string) =>
        id === myId ? localSpeaking : (peerSpeaking.get(id) ?? false);
      // Track each speaker's last-speech clock (the holder's
      // silence gap + continuous run are measured from these).
      if (localSpeaking) lastLocalSpeechAtRef.current = now;
      for (const rec of peersRef.current.values()) {
        if (peerSpeaking.get(rec.id)) rec.lastSpeechAt = now;
      }
      const holder = floorHolderRef.current;
      if (holder === null) {
        // Open floor: the host grants it to the first speaker.
        // (A non-host does nothing here — the host's grant is the
        // only claim; speaking into an open floor is the claim.)
        if (!amHost) return;
        const speakers: string[] = [];
        if (localSpeaking) speakers.push(myId);
        for (const rec of peersRef.current.values()) {
          if (peerSpeaking.get(rec.id)) speakers.push(rec.id);
        }
        if (speakers.length === 0) return;
        // Prefer the host's own speech on a tie (first speaker
        // wins; the host is listed first).
        broadcastFloorStateRef.current(speakers[0]);
        holderSpeechRunSinceRef.current = now;
        return;
      }
      // A holder exists. Track their continuous speech run.
      const holderSpeaking = isSpeaking(holder);
      if (holderSpeaking) {
        if (holderSpeechRunSinceRef.current === 0) holderSpeechRunSinceRef.current = now;
      } else {
        holderSpeechRunSinceRef.current = 0;
      }
      const holderRec = holder === myId ? null : peersRef.current.get(holder);
      const holderSilentMs = now - (holder === myId ? lastLocalSpeechAtRef.current : (holderRec?.lastSpeechAt ?? 0));
      const holderRunMs =
        holderSpeechRunSinceRef.current > 0 ? now - holderSpeechRunSinceRef.current : 0;
      const turnComplete =
        holderRec != null
          ? holderRec.turnDone && holderSilentMs >= MODERATED_TAKE_SILENCE_MS
          : // The host holding the floor: my own turn completes when
            // my translation... the host has no session for itself —
            // its turn is "complete" when it has been silent for the
            // gap (the waiters' translations are what matter, and
            // they signal with takes).
            holderSilentMs >= MODERATED_TAKE_SILENCE_MS;
      const maxTurn = holderRunMs >= maxTurnMs;
      if (amHost) {
        // The host, as a waiter, joins the queue like anyone else
        // (back of the line — no jumping).
        if (holder !== myId && (turnComplete || maxTurn)) {
          enqueueFloorTake(myId);
        }
        // Host arbitration: grant the first queued take when the
        // holder's turn completed or the safeguard fired; else
        // open the floor after 12 s of holder silence.
        const queue = floorTakeQueueRef.current;
        if (queue.length > 0 && (turnComplete || maxTurn)) {
          const next = queue.shift() as string;
          broadcastFloorStateRef.current(next);
          holderSpeechRunSinceRef.current = 0;
          return;
        }
        if (queue.length === 0 && holderSilentMs >= MODERATED_HOLDER_SILENCE_MS) {
          broadcastFloorStateRef.current(null);
          floorTakeQueueRef.current = [];
          holderSpeechRunSinceRef.current = 0;
          return;
        }
        return;
      }
      // Non-host waiter: I am waiting (floor "theirs") — ask for
      // the floor when the holder's turn completed or the
      // safeguard fired. (When the floor is open or mine, nothing
      // to ask for; when the holder is me, I hold it.)
      if (floorRef.current !== "theirs") return;
      if (turnComplete || maxTurn) {
        sendFloorTake();
      }
    }, 200);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, callState, voiceMode, ensureLocalAnalyser, participants.length]);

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
  // - voice-over NEVER holds the mic (#58; QA NO SHIP d6faf61:
  //   the Dec 20 audible-TTS hold deleted genuine overlap in
  //   normal remote calls). Same-room echo is suppressed at the
  //   text layer (echo-guard), not by disabling the sender track.
  const syncModeratedGates = useCallback(() => {
    const mode = voiceModeRef.current;
    const f = floorRef.current;
    const track = localStreamRef.current?.getAudioTracks()[0];
    if (track) {
      track.enabled = micTrackEnabled({
        userMuted: mutedRef.current,
        mode,
        floor: f,
        voiceOverPlaying: audibleVoiceOverSourcesRef.current.size > 0,
      });
    }
    // Every peer's session gets the same gates (the receiver-side
    // gate drops a waiting peer's frames; the voice-over gate
    // keeps Translated/Moderated turns uninterruptible).
    const uninterruptible = mode === "translated" || mode === "moderated";
    const remoteInputAllowed = !(mode === "moderated" && f === "mine");
    for (const rec of peersRef.current.values()) {
      rec.live?.setRemoteInputAllowed(remoteInputAllowed);
      rec.live?.setUninterruptiblePlayback(uninterruptible);
      // V5 Phase 3 (D1 / F-1): moderated gates are recipient
      // state, and the V4 session is the effect — the same gates
      // target V4. The recipient record is updated too so the
      // policy and the session never disagree.
      rec.v4?.setRemoteInputAllowed(remoteInputAllowed);
      rec.v4?.setUninterruptiblePlayback(uninterruptible);
      const recipient = recipientPolicyRef.current.get(rec.id);
      if (recipient) {
        recipient.policy.remoteInputAllowed = remoteInputAllowed;
        recipient.policy.uninterruptiblePlayback = uninterruptible;
        recipient.policy.micHeld = mode === "moderated" && f === "theirs";
      }
    }
    liveRef.current?.setRemoteInputAllowed(remoteInputAllowed);
    liveRef.current?.setUninterruptiblePlayback(uninterruptible);
  }, []);

  // Voice-over source tracking: ducking + the playback-aware
  // local-speech bar. Audible state is a signal only — it never
  // holds the mic (#58).
  const setAudibleVoiceOverSource = useCallback((source: string, playing: boolean) => {
    if (playing) audibleVoiceOverSourcesRef.current.add(source);
    else audibleVoiceOverSourcesRef.current.delete(source);
  }, []);

  const setVoiceOverSource = useCallback((source: string, playing: boolean) => {
    if (voiceOverUnmuteTimerRef.current) {
      clearTimeout(voiceOverUnmuteTimerRef.current);
      voiceOverUnmuteTimerRef.current = null;
    }
    if (playing) {
      voiceOverSourcesRef.current.add(source);
      syncModeratedGates();
      // D8: every TTS source ducks the originals (incl. the
      // same-language one) from the moment it starts.
      syncRemoteAudioDuck();
      return;
    }
    voiceOverSourcesRef.current.delete(source);
    // Safety: a source that stopped brackets no audible audio.
    setAudibleVoiceOverSource(source, false);
    syncRemoteAudioDuck();
    if (voiceOverSourcesRef.current.size > 0) return;
    voiceOverUnmuteTimerRef.current = setTimeout(() => {
      voiceOverUnmuteTimerRef.current = null;
      if (voiceOverSourcesRef.current.size === 0) syncModeratedGates();
    }, 150);
  }, [setAudibleVoiceOverSource, syncModeratedGates, syncRemoteAudioDuck]);

  // Live voice-over playing (Dec 4): the aggregate liveState is
  // "speaking" while any Live session's model audio plays — that
  // is the voice-over-mute signal for the Live engine. (Groq and
  // speechSynthesis report through their own callbacks, below.)
  useEffect(() => {
    setVoiceOverSource("live", liveState === "speaking");
  }, [liveState, setVoiceOverSource]);

  // Dec 10 (phone-test-3, Item 2): clear every voice-over source
  // at once — the mic-mute bracket must not outlive a mode switch
  // into a mode where nothing may speak (Call only: sessions end;
  // Read translation: speakTranslation is off). The engines
  // release their own sources on end(), but an iOS utterance
  // whose onend never fires after cancel() would leave the source
  // set (and the mic muted) until speechSynthesis' up-to-60 s
  // safety timeout. Cancelling the synthesis here + clearing the
  // set + re-running the gates re-enables the mic synchronously
  // on the switch. Only called for switches into "call"/"text":
  // translated↔moderated keeps live sessions (and their
  // in-flight utterances) running.
  const clearVoiceOverSources = useCallback(() => {
    if (voiceOverUnmuteTimerRef.current) {
      clearTimeout(voiceOverUnmuteTimerRef.current);
      voiceOverUnmuteTimerRef.current = null;
    }
    voiceOverSourcesRef.current.clear();
    audibleVoiceOverSourcesRef.current.clear();
    try {
      window.speechSynthesis?.cancel();
    } catch {
      /* synthesis unavailable */
    }
    syncModeratedGates();
    syncRemoteAudioDuck();
  }, [syncModeratedGates, syncRemoteAudioDuck]);

  // Dec 10 (Item 2): cancel every pending staggered translator
  // start a mode switch scheduled — a rapid switch back to Call
  // only must not let an earlier switch's 800 ms timer restart a
  // translator after endLive() ended the sessions.
  const clearModeStartTimers = useCallback(() => {
    for (const t of modeStartTimersRef.current) clearTimeout(t);
    modeStartTimersRef.current = [];
  }, []);

  useEffect(() => {
    syncModeratedGates();
  }, [floor, voiceMode, muted, syncModeratedGates]);

  // The moment the translation speaks again, the raw fallback ends —
  // the user goes back to hearing the translation only.
  useEffect(() => {
    if (liveState === "speaking" && rawFallbackRef.current) setRawFallback(false);
  }, [liveState]);

  // Aggregate translation state across all peer sessions (group
  // calls): speaking if ANY session speaks, else listening if any
  // listens, else connecting if any is connecting, else ended.
  // With no sessions at all it is "connecting" (the idle state).
  // Stored in a ref so per-peer session callbacks (which close
  // over the first render's bindings) always reach the current
  // implementation.
  const aggregateLiveStateRef = useRef<() => void>(() => {});
  const aggregateLiveState = useCallback(() => {
    const states: CallLiveState[] = [];
    for (const rec of peersRef.current.values()) {
      // A peer with a Live session OR a Groq fallback session
      // contributes its (shared) liveState — the Groq engine's
      // onStateChange maintains rec.liveState the same way, so
      // the pill stays honest while the fallback is translating.
      // V4 (Dec 8): the V4 session maintains rec.liveState the
      // same way — it is the primary engine on this branch.
      if (rec.live || rec.groq || rec.v4) states.push(rec.liveState);
    }
    if (states.length === 0) {
      setLiveState("connecting");
      return;
    }
    if (states.includes("speaking")) setLiveState("speaking");
    else if (states.includes("listening")) setLiveState("listening");
    else if (states.includes("connecting")) setLiveState("connecting");
    else setLiveState("ended");
  }, []);
  aggregateLiveStateRef.current = aggregateLiveState;

  // Rolling transcript (Dec 1 group fix): update one peer's open
  // turn in place (interim chunks grow it smoothly — the text
  // stream never flickers or shrinks), or start a new entry when
  // the peer's previous turn is final. A turn from another peer
  // appends its own entry — it never overwrites this one. The
  // list is capped (oldest drops) and mirrored into the
  // single-caption states for the 1:1 paths + suite.
  //
  // Pairing is FIFO per peer (lib/transcript-turns, Dec 3
  // translation fix): a heard-final landing while the previous
  // turn's translation is still generating opens a NEW turn
  // instead of overwriting the old turn's heard text, and a
  // translation attaches to the OLDEST open turn still awaiting
  // one. The old latest-open-turn rule paired every lagged turn
  // with the next turn's original — the "jumbled" feed of the
  // Dec 3 live call (40 of 44 turns lagged). The caption mirrors
  // the turn THIS patch touched, not the latest turn — a lagged
  // translation landing on an older turn used to blank the live
  // caption with the latest turn's (still empty) text.
  // Returns true when the patch was dropped as a late duplicate
  // final (Dec 4, no repeats) — callers skip their caption/diag
  // notes for a dropped patch, so a re-delivery is never counted
  // or shown twice.
  const updateTranscriptTurn = useCallback(
    (peerId: string, fromLang: Lang | null, origPatch: TranscriptTurnPatch): boolean => {
      // Astra Dec 20 validation gateway at the store boundary —
      // every writer (V4/Groq/Live/Gemini4/sync/rescue) passes
      // the same interim+final rules: stock/loop/credit interim
      // withholds, exact x2 interim dedupes, loop/credit final
      // drops. (Script leakage + echo fingerprint are judged at
      // the engine callbacks, which know the target language /
      // registry; x2 heard finals pass here because the V4
      // confirm leg may have corroborated them — page callbacks
      // reject x2 finals on paths with no confirm leg.)
      const heardGateway =
        origPatch.heard !== undefined && origPatch.heard.trim() && !origPatch.provisional
          ? validateHeardText(origPatch.heard, {
              isFinal: origPatch.heardFinal === true,
              x2Final: "pass",
            })
          : null;
      if (heardGateway && heardGateway.action !== "pass" && origPatch.translated === undefined) {
        return true; // withheld/rejected interim/final: no row, no sync echo
      }
      const translatedGateway =
        origPatch.translated !== undefined && origPatch.translated.trim()
          ? validateTranslatedText(origPatch.translated, {
              isFinal: origPatch.translatedFinal === true,
              // Store boundary does not know a synced turn's
              // target language; script is enforced at callbacks.
              // Repetition/credit rules are language-independent:
              // enforceTargetScript against the heard script would
              // be wrong, so only non-script verdicts apply here
              // (script verdicts carry those reason names).
              targetLang: myLangRef.current,
            })
          : null;
      const translatedBlocked =
        translatedGateway !== null &&
        translatedGateway.action !== "pass" &&
        !translatedGateway.reasons.includes("script-leakage");
      if (translatedBlocked && origPatch.heard === undefined) {
        return true;
      }
      const patch: TranscriptTurnPatch = {
        ...origPatch,
        ...(heardGateway?.action === "pass" && origPatch.heard !== undefined
          ? { heard: heardGateway.text }
          : heardGateway && origPatch.heard !== undefined
            ? { heard: undefined }
            : {}),
        ...(translatedGateway?.action === "pass" &&
        origPatch.translated !== undefined &&
        !translatedGateway.reasons.includes("script-leakage-stripped")
          ? { translated: translatedGateway.text }
          : translatedBlocked
            ? { translated: undefined, translatedFinal: undefined }
            : {}),
      };
      // D5/D8 tombstone: a terminal guard drop stays dropped —
      // late patches for its id never recreate the row. (The
      // remove/guardDropped patch itself is what tombstones it,
      // so those pass through.)
      if (
        patch.turnId &&
        patch.remove !== true &&
        patch.guardDropped !== true &&
        guardDroppedTurnIdsRef.current.has(patch.turnId)
      ) {
        return true;
      }
      // Dec 26 utterance registry at the boundary: resolve this
      // patch to its canonical utterance; a duplicate final (sync
      // twin / rescue row / translated-only late final for an
      // utterance that already finalised) is dropped here, so it
      // can neither re-show nor (via callers honouring the drop)
      // re-voice. Genuine same-path repeats resolve as new.
      let canonicalId: string | undefined;
      if (
        patch.remove !== true && patch.guardDropped !== true &&
        patch.failed === undefined &&
        (patch.heard?.trim() || patch.translated?.trim())
      ) {
        const resolved = utteranceRegistryRef.current.resolve({
          speakerId: peerId,
          turnId: patch.turnId,
          heard: patch.heard,
          translated: patch.translated,
          // Per-side finals (fix round 2 P0): heard-final and
          // translated-final close independently, in either
          // order — never one conflated final flag.
          heardFinal: patch.heardFinal === true,
          translatedFinal: patch.translatedFinal === true,
          source: patch.turnId && isSyncTurnId(peerId, patch.turnId) ? "sync" : "local",
        });
        canonicalId = resolved.canonicalId;
        if (resolved.duplicateFinal) {
          diagRef.current?.noteEngineEvent(
            "quiet-note",
            `duplicate-suppressed: utterance ${resolved.canonicalId} final copy dropped (turn ${patch.turnId ?? "id-less"})`,
            shortPeerId(peerId),
          );
          return true;
        }
      }
      // JTCE vNext (Dec 30 fix round 1, ?jtce=vnext only):
      // the ledger is the single writer at this funnel and
      // its monotonic shown text REWRITES the patch, so a
      // truncated translated final or a bundled interim
      // revision can never shrink/shake the screen. Silence
      // gate judges every heard final (stock or not, RMS or
      // missing, confidence incl. NaN fail-closed); low
      // evidence is HELD pending corroboration, never
      // tombstoned. Legacy path untouched when off.
      // R3 SRC1 mixed-version: in speaker mode a speaker1
      // peer's words arrive ONLY as envelopes. Any legacy
      // engine/fan-out patch for them (designated translator
      // on an old phone) is a duplicate writer — dropped at
      // the funnel. Cap cleared (capture failure) re-allows.
      if (jtceOn(jtceModeRef.current) && !patch.jtceSpeaker &&
          peerId !== myPeerIdRef.current &&
          patch.remove !== true && patch.guardDropped !== true &&
          jtceSessionRef.current?.peerIsSpeakerOwned(peerId)) {
        return true;
      }
      if (jtceOn(jtceModeRef.current) && !patch.jtceSpeaker) {
        const nowMs = Date.now();
        const session = jtceSession();
        if (session.generationMismatch) return true; // S3: no stale rendering
        session.expireSilenceHolds(nowMs);
        if (patch.removeForce === true && patch.guardDropped === true && patch.turnId) {
          const alias = aliasKeyFor(peerId, patch.turnId);
          if (alias) session.ledger.retract(`legacy:${alias}`, "guard-force-remove", true);
        } else if (
          patch.remove !== true && patch.guardDropped !== true &&
          patch.failed === undefined &&
          (patch.heard?.trim() || patch.translated?.trim())
        ) {
          // Corroboration: an agreeing heard patch releases a
          // held low-evidence final (H4 same-turn included,
          // H5 bundled translation retained).
          let corroboratedThisTurn = false;
          if (patch.heard?.trim()) {
            const released = session.corroborate(peerId, patch.heard, nowMs);
            for (const hold of released) {
              diagRef.current?.noteEngineEvent(
                "quiet-note",
                `jtce-vnext silence hold corroborated: ${hold.reason}`,
                shortPeerId(peerId),
              );
              if (hold.turnId && hold.turnId === patch.turnId) {
                corroboratedThisTurn = true;
                if (!patch.translated && hold.translated) {
                  patch.translated = hold.translated;
                  patch.translatedFinal = hold.translatedFinal;
                }
              } else if (hold.turnId) {
                const held = hold;
                setTimeout(() => {
                  updateTranscriptTurn(peerId, fromLang, {
                    heard: held.heard, heardFinal: true,
                    translated: held.translated,
                    translatedFinal: held.translatedFinal,
                    turnId: held.turnId, jtceReplay: true,
                  });
                }, 0);
              }
            }
          }
          if (patch.heardFinal === true && patch.heard?.trim() &&
              !patch.jtceReplay && !corroboratedThisTurn) {
            const gate = session.silenceDecision({
              speakerId: peerId,
              turnId: patch.turnId,
              heard: patch.heard,
              translated: patch.translated,
              translatedFinal: patch.translatedFinal,
              turnRms: patch.turnRms,
              confidence: patch.confidence,
              secondLegText: patch.secondLegText,
              atMs: nowMs,
            });
            if (gate.action !== "deliver") {
              diagRef.current?.noteEngineEvent(
                "quiet-note",
                `jtce-vnext silence gate ${gate.action}: ${gate.reason} (held, not tombstoned)`,
                shortPeerId(peerId),
              );
              // Hold/drop this patch only. NO guardDropped
              // tombstone: a genuine repeat is judged fresh.
              return true;
            }
          }
          const verdict = session.applyPatch({
            speakerId: peerId,
            turnId: patch.turnId,
            heard: patch.heard,
            heardFinal: patch.heardFinal === true,
            translated: patch.translated,
            translatedFinal: patch.translatedFinal === true,
            speakerLang: (fromLang ?? undefined) as JtceLang | undefined,
            targetLang: myLangRef.current as JtceLang,
            servedBy: patch.servedBy,
            sameLanguage: patch.sameLanguage,
            atMs: nowMs,
          });
          if (verdict.translatedInvalidated) {
            // M5: clear stale translation, mark delayed for rescue.
            patch.translated = undefined;
            patch.translatedFinal = undefined;
            patch.clearTranslated = true;
            patch.delayed = true;
          }
          if (verdict.provisionalHeard || verdict.provisionalTranslated) {
            setJtceHeldLines((prev) => [
              ...prev.slice(-3),
              `… ${verdict.provisionalTranslated ?? verdict.provisionalHeard}`,
            ]);
          }
          if (verdict.action === "duplicate" || verdict.action === "reject") {
            diagRef.current?.noteEngineEvent(
              "quiet-note",
              `jtce-vnext ledger ${verdict.action}: ${verdict.utteranceId ?? ""} ${verdict.reason ?? ""}`,
              shortPeerId(peerId),
            );
            return true;
          }
          // Monotonic rewrite: UI receives ledger-shown text.
          if (patch.heard !== undefined && verdict.shownHeard !== undefined) {
            patch.heard = verdict.shownHeard || undefined;
          }
          if (patch.translated !== undefined && verdict.shownTranslated !== undefined) {
            patch.translated = verdict.shownTranslated || undefined;
            if (verdict.translatedWithheld && !verdict.shownTranslated) {
              patch.translatedFinal = undefined;
            }
          }
          // Honest latency diag (fix round 1): onset only from
          // a real onset stamp, clause-final only from a
          // heard-final that arrived separately, voice only
          // when audio starts, servedBy only the real engine
          // or "engine?" — unavailable is "?", never fiction.
          const timingKey = `${peerId}|${patch.turnId ?? verdict.utteranceId ?? ""}`;
          let timing = session.timing.get(timingKey);
          if (!timing) {
            timing = {
              utteranceId: verdict.utteranceId ?? timingKey,
              direction: `${fromLang ?? "?"}->${myLangRef.current}`,
              servedBy: patch.servedBy,
              stages: patch.onsetAtMs !== undefined
                ? { onset: patch.onsetAtMs }
                : peerId === myPeerIdRef.current &&
                    session.segmenterEvents.lastOnsetAtMs > 0
                  ? { onset: session.segmenterEvents.lastOnsetAtMs }
                  : {},
            };
            session.timing.set(timingKey, timing);
            if (session.timing.size > 200) {
              const keep = [...session.timing].slice(-100);
              session.timing.clear();
              for (const [k, v] of keep) session.timing.set(k, v);
            }
          }
          if (patch.servedBy && !timing.servedBy) timing.servedBy = patch.servedBy;
          if (patch.heard?.trim() && timing.stages.firstCaption === undefined) {
            timing.stages.firstCaption = nowMs;
          }
          if (
            patch.heardFinal === true &&
            patch.translatedFinal !== true &&
            timing.stages.clauseFinal === undefined
          ) {
            timing.stages.clauseFinal = nowMs;
          }
          if (patch.translatedFinal === true && patch.translated?.trim()) {
            timing.stages.translationHeld = nowMs;
            const hold = session.displayHoldFor(peerId);
            hold.show(patch.translated.trim(), nowMs);
            setJtceHeldLines(
              [...session.holds].flatMap(([sid, h]) =>
                h.visibleLines(nowMs).map((l) => `${shortPeerId(sid)}: ${l}`)));
            setJtceDiagLine(
              `${latencyDiagLine(timing)} · hold ${Math.round(readingHoldMs(patch.translated) / 100) / 10}s · gen ${generationShortHash(session.generation)}`,
            );
            // Delivery receipt for the hearing matrix.
            if (verdict.utteranceId) {
              jtceBroadcastRef.current({
                type: "jtce", kind: "receipt",
                from: myPeerIdRef.current ?? "",
                generation: session.generation,
                utteranceId: verdict.utteranceId,
                at: nowMs,
              });
            }
          }
        }
      }
      if (patch.heard !== undefined && patch.heard.trim() && patch.heardFinal !== true) {
        lastHeardInterimAtRef.current = Date.now();
      }
      const { turns, patched, dropped } = applyTranscriptTurnPatch(
        transcriptTurnsRef.current,
        peerId,
        fromLang,
        canonicalId ? { ...patch, canonicalId } : patch,
        () => `${peerId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        deliveredFinalsRef.current,
      );
      transcriptTurnsRef.current = turns;
      setTranscriptTurns(turns);
      if (dropped) return true;
      // Dec 20 stale watchdog activity + peer fingerprint: every
      // applied patch stamps the turn; a peer turn's source and
      // translated text register into the echo guard (identity-
      // scoped to this turn) so same-room cross-talk / TTS pickup
      // carrying those words on a DIFFERENT turn suppresses.
      if (patched.id && patched.id !== "none") {
        turnActivityAtRef.current.set(patched.id, Date.now());
        if (turnActivityAtRef.current.size > 500) {
          turnActivityAtRef.current = new Map(
            [...turnActivityAtRef.current].slice(-250),
          );
        }
      }
      // Only with a turn id: an id-less writer (legacy Live)
      // cannot prove a later interim is the same turn, and its
      // own growing interim must never self-suppress.
      if (
        peerId !== myPeerIdRef.current &&
        patch.turnId &&
        // Voice modes only: in Text/Call nothing sounds in the
        // room, so a fingerprint could only delete genuine
        // quoting/repeats (QA NO SHIP d6faf61).
        (voiceModeRef.current === "translated" ||
          voiceModeRef.current === "moderated")
      ) {
        const identity = { speakerId: peerId, turnKey: `${peerId}|${patch.turnId}` };
        if (patch.heard?.trim()) {
          echoGuardRef.current.recordPlayed(patch.heard.trim(), "peer-source", Date.now(), identity);
        }
        if (patch.translated?.trim()) {
          echoGuardRef.current.recordPlayed(patch.translated.trim(), "peer-translated", Date.now(), identity);
        }
      }
      // Dec 11 (E): on turn final, push the compact both-sides
      // context (last ~4 turns, speaker-tagged) to every engine
      // session — precomputed here, off the critical path, so
      // the next turn's translate (and speculative partials)
      // resolve pronouns/names/code-mix against BOTH sides with
      // zero added roundtrips.
      if (patch.translatedFinal === true && patch.translated?.trim()) {
        lastTranslationFinalAtRef.current = Date.now();
        if (rawFallbackRef.current) setRawFallback(false);
      }
      if (patch.translatedFinal === true) {
        const lines = jtceContextLines(
          buildConversationContext(turns, myPeerIdRef.current),
        );
        if (lines.length > 0) {
          for (const rec of peersRef.current.values()) {
            rec.v4?.setConversationContext(lines);
            rec.groq?.setConversationContext(lines);
          }
        }
      }
      // Mirror only the field this patch touched — a heard chunk
      // arriving before any translated chunk must not blank the
      // last translation on the legacy caption. A same-language
      // turn closes with an EMPTY translation (no translate leg
      // ran) — its caption is the heard line, never a blank.
      if (patch.translated !== undefined && (patch.translated.trim() || !patch.sameLanguage)) {
        setTranslatedCaption(patched.translated);
      }
      if (patch.heard !== undefined) setHeardCaption(patched.heard);
      return false;
    },
    [jtceSession],
  );

  // Dec 9 (P2, turn sync): send one side's turn to the speaker's
  // phone over the data channel, so both phones render both
  // sides (the host's own turns never enter the host's
  // transcript otherwise — each phone transcribes only the
  // remote peer). Called from the V4/Groq onHeardText /
  // onTranslatedText callbacks with the speaker's peer id and
  // the engine turn meta. Finals sync unthrottled; interims
  // throttle to one per 500 ms per turn id. 1:1 calls only:
  // in a group call every phone transcribes every remote peer,
  // so a sync would render each turn twice on the third phone.
  // The receiver never diag-counts or re-syncs a synced turn.
  const sendTurnSync = useCallback(
    (
      speakerPeerId: string,
      meta: EngineTurnMeta | undefined,
      patch: Pick<TranscriptTurnPatch, "heard" | "heardFinal" | "translated" | "translatedFinal" | "failed" | "remove" | "removeForce" | "patchSeq" | "guardDropped" | "clearTranslated" | "delayed">,
    ): void => {
      const turnId = meta?.turnId;
      if (!turnId) return;
      // Conference (Dec 11): with 3+ people I am the DESIGNATED
      // translator for my language (routing gate in
      // maybeStartTranslatorFor) — my turn sync becomes a fan-out
      // broadcast to the whole room, tagged with the target
      // language I translated into. Same-target listeners render
      // + voice it instead of running their own engine: one
      // translation per target language per turn, not per listener.
      const conf = confParticipants();
      const isConference = conf.length >= 3 && peersRef.current.size >= 2;
      if (!isConference && peersRef.current.size !== 1) return;
      // Speaker-scoped turn clock (D7): two phones can mint the
      // same engine turn id in the same ms.
      const turnClockKey = `${speakerPeerId}|${turnId}`;
      if (patch.heard !== undefined && patch.heard.trim() && !confTurnStartedAtRef.current.has(turnClockKey)) {
        confTurnStartedAtRef.current.set(turnClockKey, Date.now());
        if (confTurnStartedAtRef.current.size > 500) {
          confTurnStartedAtRef.current = new Map([...confTurnStartedAtRef.current].slice(-250));
        }
      }
      if (isConference && patch.translated !== undefined && patch.translated.trim()) {
        // Dedup claim: first claim per (speaker, turn, target)
        // counts the translation; a duplicate claim (roster
        // divergence electing two translators) is counted as
        // refused in diagnostics but the turn still syncs — hold /
        // no-drop outranks dedup purity in a divergence. D5: my
        // own interim patches of the same turn are NOT duplicates
        // (claimant-scoped claim), so the refused count stays
        // honest in a healthy call.
        fanoutRegistryRef.current.claim(speakerPeerId, turnId, myLangRef.current, myPeerIdRef.current);
        lastOwnFanoutSentRef.current.set(speakerPeerId, Date.now());
        // D6: latency once per turn per stage (first interim,
        // final) — never per patch. Start = first heard interim
        // seen on THIS (designated) phone; the diag labels say so.
        const stage: LatencyStage = patch.translatedFinal ? "final" : "partial";
        const latKey = `${speakerPeerId}|${turnId}|${stage}`;
        const started = confTurnStartedAtRef.current.get(turnClockKey);
        if (started && !confLatencyRecordedRef.current.has(latKey)) {
          confLatencyRecordedRef.current.add(latKey);
          if (confLatencyRecordedRef.current.size > 2000) {
            confLatencyRecordedRef.current = new Set([...confLatencyRecordedRef.current].slice(-1000));
          }
          confLatencyRef.current.record(
            speakerPeerId, myLangRef.current, stage, Date.now() - started,
          );
        }
      }
      // Dec 10: a failed turn is terminal, like a final — it
      // always syncs (never throttled as an interim).
      const isFinal =
        patch.heardFinal === true ||
        patch.translatedFinal === true ||
        patch.failed === true ||
        patch.remove === true ||
        patch.guardDropped === true ||
        // D5: abandoning an invented stream is terminal for
        // that interim — sync at once, never throttled behind it.
        patch.clearTranslated === true ||
        patch.delayed !== undefined;
      if (!isFinal) {
        const throttleKey = `${speakerPeerId}|${turnId}`;
        const last = turnSyncThrottleRef.current.get(throttleKey) ?? 0;
        // Interim sync throttle 150 ms in every topology (Dec 12
        // STT fix). Dec 13: trailing edge — an interim inside
        // the window is re-sent when it passes (latest patch
        // wins), never dropped: if the speaker pauses there,
        // the speaker's screen still catches up to the partial.
        const throttleMs = 350; // Dec 26: coalesce interim sync/display (was 60ms — words shook/swapped); finals sync immediately
        const waitMs = throttleMs - (Date.now() - last);
        if (waitMs > 0) {
          const existing = turnSyncTrailingRef.current.get(throttleKey);
          if (existing) clearTimeout(existing);
          turnSyncTrailingRef.current.set(
            throttleKey,
            setTimeout(() => {
              turnSyncTrailingRef.current.delete(throttleKey);
              sendTurnSyncRef.current(speakerPeerId, meta, patch);
            }, waitMs),
          );
          return;
        }
        turnSyncThrottleRef.current.set(throttleKey, Date.now());
      } else {
        // Dec 13: a final carries BOTH sides from the store, so
        // a throttled/lost heard sync cannot orphan the
        // translation on the speaker's phone (and vice versa).
        patch = enrichSyncPatch(transcriptTurnsRef.current, speakerPeerId, turnId, patch);
      }
      const msg: TurnSyncMessage = {
        type: "turn-sync",
        from: myPeerIdRef.current ?? "",
        speaker: speakerPeerId,
        turnId,
        at: Date.now(),
        ...(patch.heard !== undefined ? { heard: patch.heard, heardFinal: patch.heardFinal === true } : {}),
        ...(patch.translated !== undefined
          ? { translated: patch.translated, translatedFinal: patch.translatedFinal === true }
          : {}),
        ...(patch.failed !== undefined ? { failed: patch.failed } : {}),
        ...(patch.remove !== undefined ? { remove: patch.remove } : {}),
        ...(patch.removeForce !== undefined ? { removeForce: patch.removeForce } : {}),
        ...((patch.patchSeq ?? meta?.patchSeq) !== undefined
          ? { patchSeq: patch.patchSeq ?? meta?.patchSeq }
          : {}),
        ...(patch.guardDropped !== undefined ? { guardDropped: patch.guardDropped } : {}),
        ...(patch.clearTranslated !== undefined ? { clearTranslated: patch.clearTranslated } : {}),
        ...(patch.delayed !== undefined ? { delayed: patch.delayed } : {}),
        ...(meta?.detectedLang !== undefined ? { detectedLang: meta.detectedLang } : {}),
        ...(meta?.turnRms !== undefined ? { turnRms: meta.turnRms } : {}),
        ...(meta?.sameLanguage !== undefined ? { sameLanguage: meta.sameLanguage } : {}),
        ...(isConference
          ? {
              fanout: true,
              // D3: I self-designated for this speaker after the
              // designated translator went silent — receivers
              // accept this copy only while that silence holds.
              ...(takeoverSpeakersRef.current.has(speakerPeerId) ? { takeover: true } : {}),
              targetLang: myLangRef.current,
              sourceLang:
                conf.find((p) => p.id === speakerPeerId)?.lang ??
                peersRef.current.get(speakerPeerId)?.lang ??
                null,
            }
          : {}),
        // JTCE vNext additive identity (old clients ignore).
        ...(jtceOn(jtceModeRef.current)
          ? {
              jtce: {
                generation: jtceSession().generation,
                ledgerId: aliasKeyFor(speakerPeerId, turnId) ?? undefined,
                servedBy: meta?.servedBy,
              },
            }
          : {}),
      };
      // Via the ref (same pattern as sendBackgrounded): the
      // real sender is declared below this callback, and the
      // ref is assigned it at render. Recorded even when the
      // channel is down (see turnSyncSendsRef) — the harness
      // reads it to prove the message was built right.
      // QA D1: a FINAL is delivered per peer — reaching one
      // open connection no longer counts as delivered to the
      // room. Peers it did not reach stay queued for replay on
      // their channel open/hello (latest final per turn wins,
      // capped — lib/turn-sync-queue). Interims keep the
      // broadcast path (a lost interim is superseded by the
      // next partial / the final).
      let sent: boolean;
      if (isFinal) {
        const { delivered, undelivered } =
          sendFinalSyncToPeersRef.current(msg);
        sent = delivered.length > 0;
        pendingFinalSyncsRef.current = queuePendingFinalSync(
          pendingFinalSyncsRef.current,
          msg,
          undelivered,
        );
      } else {
        sent = sendToAllDataConnsRef.current(msg);
      }
      const sentList = [...turnSyncSendsRef.current.sent, msg].slice(-50);
      turnSyncSendsRef.current = {
        count: turnSyncSendsRef.current.count + 1,
        last: msg,
        lastSent: sent,
        sent: sentList,
      };
    },
    [confParticipants],
  );
  sendTurnSyncRef.current = sendTurnSync;

  // Dec 13: replay queued final turn-syncs (data channel was
  // down when they finalised). Called on channel open and on
  // hello (QA D1 — the report claimed hello replay; now it
  // actually happens). Per peer: only finals still owed to
  // that peer are sent, only to that peer, and a peer is
  // struck off only when its own connection accepted the
  // message. Unsent ones stay queued for the next opening.
  const replayPendingFinalSyncs = useCallback((peerId?: string): void => {
    for (const entry of pendingFinalSyncsForPeer(
      pendingFinalSyncsRef.current,
      peerId,
    )) {
      const targets = peerId ? [peerId] : [...entry.pendingTargets];
      for (const target of targets) {
        if (sendFinalSyncToPeerRef.current(target, entry.msg)) {
          pendingFinalSyncsRef.current = markFinalSyncDelivered(
            pendingFinalSyncsRef.current,
            entry.msg,
            target,
          );
        }
      }
    }
  }, []);

  // Dec 13 echo-hardening (user: "Have [a fix] for echo"):
  // the text layer. Every translated voice-over that sounds —
  // on this phone (engine onTurnPlayed, conference drain,
  // Repeat, Web Speech synth) or on the peer phone for MY
  // turns (synced translated final) — registers its text.
  // A heard transcript that is that played text coming back
  // through a mic (same-room speakerphone) is suppressed
  // BEFORE it becomes a turn, syncs, or re-translates; its
  // translated side is dropped with it and any interim row
  // already shown is force-removed on both phones. Genuine
  // speech — overlapping, code-mixed, quoting a few words —
  // sits below the proportion thresholds and is retained
  // whole (lib/echo-guard; overlap rule QUALITY-BAR #58).
  // The mic is never held for echo.
  const registerPlayedEchoText = useCallback(
    (
      text: string,
      source: EchoPlayedSource,
      identity?: { speakerId?: string; turnKey?: string },
    ) => {
      echoGuardRef.current.recordPlayed(text, source, Date.now(), identity);
      // JTCE vNext fix round 1: pre-register playback intent
      // locally; BROADCAST only when THIS phone is actually
      // playing (local/conference/repeat/ws TTS). Peer
      // fingerprints (peer-source/peer-translated/peer-tts)
      // register locally only — broadcasting them claimed
      // "I play peer text" and poisoned other phones' gates.
      // Mic is never held; subtractive fingerprinting only.
      if (jtceOn(jtceModeRef.current) && text.trim()) {
        const nowMs = Date.now();
        const session = jtceSession();
        // E4: pre-register + onStart must not duplicate the
        // intent (window extension). Same text+source <2.5s once.
        const dedupeKey = `${source}|${text.trim()}`;
        const lastIntentAt = jtceIntentDedupeRef.current.get(dedupeKey) ?? 0;
        if (nowMs - lastIntentAt < 2500) return;
        jtceIntentDedupeRef.current.set(dedupeKey, nowMs);
        const ownPlayback =
          source === "local-tts" || source === "conference-tts" ||
          source === "repeat" || source === "ws-tts";
        const intent = {
          kind: "playback-intent" as const,
          roomGeneration: session.generation,
          participantId: myPeerIdRef.current ?? "me",
          utteranceId: identity?.turnKey ?? `played-${nowMs}`,
          clauseSeq: 0,
          text: text.trim(),
          lang: myLangRef.current as JtceLang,
          startsAtMs: nowMs + 50,
          estimatedDurationMs: 0,
          atMs: nowMs,
        };
        session.intents.register(intent, nowMs);
        if (ownPlayback) {
          jtceStampVoiceStart(identity);
          jtceBroadcastRef.current({
            type: "playback-intent",
            from: myPeerIdRef.current ?? "",
            generation: session.generation,
            utteranceId: intent.utteranceId,
            text: intent.text,
            lang: myLangRef.current,
            startsAtMs: intent.startsAtMs,
            startsInMs: 50,
            estimatedDurationMs: 0,
            at: nowMs,
          });
        }
      }
    },
    [jtceSession, jtceStampVoiceStart],
  );
  // Dec 20 fingerprint registry: peer source + peer translated
  // text from a synced turn (applyTurnSync), identity-scoped so
  // the turn itself never self-suppresses. My own turns are not
  // peer fingerprints (their peer-tts registration covers them).
  const registerPeerFingerprint = useCallback(
    (
      speakerId: string,
      heard: string | undefined,
      translated: string | undefined,
      syncId: string,
    ) => {
      if (speakerId === myPeerIdRef.current) return;
      if (
        voiceModeRef.current !== "translated" &&
        voiceModeRef.current !== "moderated"
      )
        return;
      const identity = { speakerId, turnKey: `${speakerId}|${syncId}` };
      if (heard?.trim()) registerPlayedEchoText(heard.trim(), "peer-source", identity);
      if (translated?.trim()) {
        registerPlayedEchoText(translated.trim(), "peer-translated", identity);
      }
    },
    [registerPlayedEchoText],
  );
  /* ---- JTCE round 2 speaker-owned adapter (?jtce=speaker) ----
   * Own mic → VAD onset identity → clause WAV → ASR leg pool
   * (Gemini primary, Groq fallback only) → translate multi
   * (one call, leg-pool rotation server-side) → clause
   * envelope broadcast + local ReceiverLedger render. Peers
   * with speaker1 cap are never receiver-transcribed here
   * (maybeStartTranslatorFor suppression); legacy peers keep
   * today's engines. iOS recognition is push-to-talk interim
   * only — never the ear; PCM clause ASR is authoritative.
   * Mic is never muted for playback (overlap capture kept);
   * TTS serializes + ducks original (half-duplex playback). */
  const jtceApplySpeakerEnvelope = useCallback(
    (env: SpeakerEnvelope, senderId: string) => {
      // Option A SRC-c: envelope apply keys on the PEER's
      // speaker1 cap, not my mode — a vnext receiver renders a
      // speaker peer's envelopes instead of dropping them while
      // also running receiver engines. Off (kill switch) stays
      // legacy: envelopes dropped, engines run.
      if (!jtceOn(jtceModeRef.current)) return;
      const session = jtceSession();
      // R5 B5 + R6 complete: cap known-CLEARED peer (capture-
      // failure fallback, legacy receiver engines resumed)
      // must not write via ANY speaker-owned kind — clause,
      // interim, interim-clear, retract, utterance-final
      // (r5 gated clause only). Unknown cap accepts.
      if (shouldDropClearedCapEnvelope({
        kind: env.kind,
        participantId: "participantId" in env ? env.participantId : undefined,
        myId: myPeerIdRef.current ?? undefined,
        peerState: "participantId" in env
          ? session.peerSpeakerState(env.participantId) : "unknown",
      })) {
        diagRef.current?.noteEngineEvent(
          "quiet-note",
          "jtce-speaker envelope dropped: peer cap cleared, legacy engines own this speaker",
          shortPeerId(senderId),
        );
        return;
      }
      session.myId = myPeerIdRef.current ?? "";
      session.myLang = myLangRef.current as JtceLang;
      session.receiver.setMyLang(myLangRef.current as JtceLang);
      session.receiver.participantId = myPeerIdRef.current ?? "";
      const nowMs = Date.now();
      if (env.kind === "playback-intent") {
        // R6: page intent path validates like the transport —
        // sender, generation, shape (duration <=60 s) — and
        // own intents never register as peer voice. (Direct
        // apply when transport is absent bypassed all three.)
        const check = validateSpeakerEnvelope(env, {
          generation: session.generation, senderId,
        });
        if (!check.ok || env.from === myPeerIdRef.current) {
          diagRef.current?.noteEngineEvent(
            "quiet-note",
            `jtce playback-intent dropped: ${check.errors.join(",") || "own-intent"}`,
            shortPeerId(senderId),
          );
          return;
        }
        session.speakerIntents.register(env, nowMs);
        echoGuardRef.current.recordPlayed(env.text, "peer-tts", nowMs);
        return;
      }
      const verdict = session.applySpeakerEnvelope(env, senderId, nowMs);
      if (verdict.action === "duplicate" || verdict.action === "reject") {
        diagRef.current?.noteEngineEvent(
          "quiet-note",
          `jtce-speaker ledger ${verdict.action}: ${verdict.reason ?? ""}`,
          shortPeerId(senderId),
        );
        return;
      }
      if (env.kind === "interim") {
        // Provisional caption only: never translated/voiced,
        // monotonic prefix from the receiver ledger.
        updateTranscriptTurn(env.participantId, env.speakerLang, {
          heard: verdict.displayText ?? env.heard,
          heardFinal: false,
          translated: env.translations?.[myLangRef.current as JtceLang],
          translatedFinal: false,
          provisional: true,
          turnId: `${env.id}#${env.clauseSeq}`,
          jtceSpeaker: true,
        });
        return;
      }
      if (env.kind === "interim-clear") {
        // PROV-c + R5 C5: ellipsis row leaves the box UNLESS
        // the clause already committed (clear reordered after
        // it) — then the committed translation stays.
        if (!verdict.interimClearedCommitted) {
          updateTranscriptTurn(env.participantId, null, {
            remove: true, removeForce: true,
            turnId: `${env.id}#${env.clauseSeq}`, jtceSpeaker: true,
          });
        }
        return;
      }
      if (env.kind === "retract") {
        // R3 RECV2: retracted row leaves the screen.
        updateTranscriptTurn(env.participantId, null, {
          remove: true, removeForce: true,
          turnId: `${env.id}#0`, jtceSpeaker: true,
        });
        return;
      }
      if (env.kind !== "clause") return;
      const mine = env.participantId === myPeerIdRef.current;
      // R5 C4: render the LEDGER-GUARDED envelope (monotonic
      // shown text), never the raw wire envelope — an older
      // sender's erasing revision cannot shrink the box.
      const shownEnv = verdict.envelope ?? env;
      const translated = shownEnv.translations[myLangRef.current as JtceLang];
      const sameLang = env.speakerLang === myLangRef.current;
      // Caption-first: text renders (and holds) before voice.
      updateTranscriptTurn(env.participantId, env.speakerLang, {
        heard: verdict.envelope?.heard ?? env.heard,
        heardFinal: true,
        translated: sameLang ? undefined : translated,
        translatedFinal: sameLang ? undefined : Boolean(translated),
        sameLanguage: sameLang || undefined,
        delayed: shownEnv.translationState === "delayed" || undefined,
        turnId: `${env.id}#${env.clauseSeq}`,
        servedBy: env.servedBy[`translate:${myLangRef.current}`] ?? env.servedBy.asr,
        onsetAtMs: env.onsetAtMs,
        jtceSpeaker: true,
      });
      const hold = session.displayHoldFor(env.participantId);
      const displayText = translated ?? shownEnv.heard;
      hold.show(displayText, nowMs);
      // R5 HOLD-b: held-lines strip bounded (latest 4 shown).
      setJtceHeldLines(
        [...session.holds].flatMap(([sid, h]) =>
          h.visibleLines(nowMs).map((l) => `${shortPeerId(sid)}: ${l}`))
          .slice(-4));
      setJtceDiagLine(
        `speaker ${env.speakerLang}->${myLangRef.current} · ` +
        `onset→commit ${env.onsetToCommitMs ?? "?"}ms · ` +
        `hold ${Math.round(speakerReadingHoldMs(displayText) / 100) / 10}s · ` +
        `${env.translationState} · gen ${generationShortHash(session.generation)}`,
      );
      if (env.translationState === "delayed" || env.translationState === "partial") {
        // R3 SRC13/CAPT: partial AND delayed retry with
        // backoff (quota window moves / target learned).
        setJtcePill("translation delayed — original shown, retrying");
        if (mine && speakerCaptureRef.current) {
          const capture = speakerCaptureRef.current;
          const attempt = env.revision;
          // R5 C7: timer bound = module bound (6), so the
          // pending-expired pill actually fires instead of
          // retry stopping silently under a "retrying" pill.
          // R5 QUOTA-e: server retryAfterMs floors the delay.
          if (attempt <= PENDING_RETRY_MAX_ATTEMPTS) {
            // R6: faster first retry; server hint floors THIS
            // clause only (per-clause map in the capture).
            const delay = Math.max(
              pendingRetryDelayMs(attempt),
              capture.retryAfterFor(`${env.id}#${env.clauseSeq}`));
            window.setTimeout(() => {
              void capture.retryPending().catch(() => {});
            }, delay);
          }
        }
      }
      // Voice: committed text exactly as displayed, serialized
      // by the receiver scheduler (dedupe/stale/adaptive rate).
      const voice = verdict.voice;
      const sendReceipt = (voiced: boolean, reason?: string) => {
        if (mine) return;
        jtceBroadcastRef.current({
          type: "jtce-envelope",
          from: myPeerIdRef.current ?? "",
          envelope: {
            v: 1, kind: "receipt", generation: session.generation,
            from: myPeerIdRef.current ?? "",
            utteranceId: env.id, clauseSeq: env.clauseSeq,
            rendered: true, voiced,
            ...(reason ? { voiceSkippedReason: reason } : {}),
          },
          at: Date.now(),
        });
      };
      if (!translated || sameLang || mine) {
        sendReceipt(false, sameLang ? "same-language" : "no-translation");
        return;
      }
      if (voiceModeRef.current === "text" || voiceModeRef.current === "call") {
        sendReceipt(false, "text-mode");
        return;
      }
      // R3 SRC7: critical correction after voicing re-voices
      // even if the scheduler calls it stale/duplicate.
      if ((!voice || voice.action !== "schedule") && !verdict.needsRevoice) {
        sendReceipt(false, voice?.action === "stale" ? "stale" : "duplicate");
        session.coordinator.dequeue(session.myId || senderId);
        return;
      }
      const scheduled = voice && voice.action === "schedule" ? voice : null;
      // R5 COORD: floor holder is THIS clause, not always "me"
      // (same-holder always granted = decorative lease). A
      // second clause now genuinely waits. Same-room strict
      // (explicit toggle) adds the 400 ms tail and waits past
      // any peer playback intent so two phones in one room
      // never sound together. Capture never gated.
      const floorHolder = `${env.id}#${env.clauseSeq}`;
      const roomMode = jtceSameRoomRef.current ? "same-room" : "remote";
      session.roomMode = roomMode;
      const floor = session.coordinator.acquireFloor({
        holder: floorHolder, nowMs: Date.now(),
        durationMs: estimateSpeechMs(translated), roomMode,
      });
      const peerVoiceWait = roomMode === "same-room"
        ? Math.max(0, session.speakerIntents.activeUntilMs(Date.now(), {
            excludeFrom: myPeerIdRef.current ?? undefined,
          }) - Date.now())
        : 0;
      const waitMs = Math.max(
        scheduled ? scheduled.startMs - Date.now() : 0,
        floor.waitMs, peerVoiceWait);
      const rate = scheduled?.rate ?? 1.1;
      window.setTimeout(() => {
        if (screenRef.current !== "calling") return;
        // Intent BEFORE first audio (receiver-relative).
        const intent: SpeakerEnvelope = {
          v: 1, kind: "playback-intent", generation: session.generation,
          from: myPeerIdRef.current ?? "", utteranceId: env.id,
          text: translated, lang: myLangRef.current as JtceLang,
          startsInMs: 50,
          estimatedDurationMs: estimateSpeechMs(translated),
        };
        session.speakerIntents.register(intent, Date.now());
        jtceBroadcastRef.current({
          type: "jtce-envelope",
          from: myPeerIdRef.current ?? "",
          envelope: intent,
          at: Date.now(),
        });
        registerPlayedEchoText(translated, "conference-tts", {
          speakerId: env.participantId,
          turnKey: `${env.participantId}|${env.id}#${env.clauseSeq}`,
        });
        setVoiceOverSource("conference", true);
        syncRemoteAudioDuck();
        // R5 COORD: playback registry keyed per clause+lang,
        // not per utterance (clause 2 overwrote clause 1).
        const playbackKey = `${env.id}#${env.clauseSeq}:${myLangRef.current}`;
        session.coordinator.registerPlayback(
          playbackKey, floorHolder,
          Date.now() + estimateSpeechMs(translated) / rate);
        setJtceTtsProtected(true);
        // R5 TTS: onError+onEnd both fire on some browsers —
        // release floor/playback/protection/dequeue ONCE.
        let released = false;
        const releaseOnce = () => {
          if (released) return;
          released = true;
          session.coordinator.releasePlayback(playbackKey);
          session.coordinator.releaseFloor(floorHolder);
          session.coordinator.dequeue(session.myId || senderId);
          setJtceTtsProtected(false);
        };
        void speakWithSpeechSynthesis(translated, myLangRef.current, {
          pitch: pitchForSpeaker(env.participantId),
          rate,
          // R3 SRC12: queue — no synth.cancel between clauses.
          queue: true,
          onStart: () => {
            setAudibleVoiceOverSource("conference", true);
            sendReceipt(true);
          },
          onError: () => {
            // Scheduler claim released so the clause can
            // re-voice; floor/playback/protection once.
            if (scheduled) session.receiver.scheduler.release(scheduled.key);
            releaseOnce();
          },
          onEnd: () => {
            setVoiceOverSource("conference", false);
            setAudibleVoiceOverSource("conference", false);
            syncRemoteAudioDuck();
            releaseOnce();
          },
        });
      }, waitMs);
    },
    [jtceSession, registerPlayedEchoText, setAudibleVoiceOverSource,
     setVoiceOverSource, syncRemoteAudioDuck, updateTranscriptTurn],
  );
  jtceApplyEnvelopeRef.current = jtceApplySpeakerEnvelope;

  // Speaker capture lifecycle: start when connected in speaker
  // mode, stop on teardown/mode change. Failure budget: after
  // 3 consecutive clause ASR failures, fall back per-speaker
  // to legacy receiver engines (pill names it, never silent).
  useEffect(() => {
    if (jtceMode !== "speaker" || screen !== "calling" ||
        callState !== "connected") return;
    const plan = capturePlan({
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      maxTouchPoints: navigator.maxTouchPoints,
    });
    if (plan.adviseRealSafari) {
      setJtcePill("Open in real Safari for speaker capture");
    }
    // Engine A/B LIVE call site (R3 wire-or-remove): flag is
    // parsed + labelled; Live Translate does NOT serve the
    // committed path (TE/GU unverified) — Gemini primary stands.
    if (resolveEngineAB(window.location.search) === "live-translate-ab") {
      setJtcePill("Live Translate A/B requested — TE/GU unverified, Gemini primary retained");
    }
    let cancelled = false;
    const session = jtceSession();
    const myId = myPeerIdRef.current ?? "";
    if (!myId) return;
    session.myId = myId;
    session.myLang = myLangRef.current as JtceLang;
    session.receiver.setMyLang(myLangRef.current as JtceLang);
    session.receiver.participantId = myId;

    const transport = new EnvelopeTransport({
      generation: session.generation,
      participantId: myId,
      ledger: session.receiver,
      wrap: (env) => ({
        type: "jtce-envelope", from: myId, envelope: env, at: Date.now(),
      }),
      onEnvelope: (env, senderId) => {
        jtceApplyEnvelopeRef.current(env, senderId);
        return { action: "commit" as const };
      },
      onIntent: (env, nowMs) => {
        session.speakerIntents.register(env, nowMs);
        echoGuardRef.current.recordPlayed(env.text, "peer-tts", nowMs);
      },
    });
    envelopeTransportRef.current = transport;
    // Stable conn wrappers: re-adding the SAME wrapper every
    // 2 s preserves queues and does not re-request sync;
    // a genuinely new conn does (transport.addConn).
    const connWrappers = new Map<string, { open: boolean; send: (obj: unknown) => void }>();
    // R15 envelope media fallback: committed clauses must not
    // queue forever behind a data channel that never opens
    // (TESTER-R14 synthetic E2E: translate 200s, guest box/TTS
    // never received). Data channel first; else the clause
    // rides signaling metadata on a short return call (the
    // roster/wsText dual transport). Interims/intents/sync
    // stay data-only (signaling spam bound); receiver dedupe
    // (seenKeys + ledger revision) makes dual delivery safe.
    const interimMediaAt = new Map<string, number>();
    const mediaSendEnvelope = (peerId: string, obj: unknown): boolean => {
      const kind = (obj as { envelope?: { kind?: string } })
        ?.envelope?.kind;
      if (kind !== "clause" && kind !== "utterance-final" &&
          kind !== "retract" && kind !== "interim" &&
          kind !== "interim-clear" && kind !== "sync-request") return false;
      if (kind === "interim") {
        const nowMs = Date.now();
        const last = interimMediaAt.get(peerId) ?? 0;
        if (nowMs - last < 700) return true; // coalesced, latest final follows
        interimMediaAt.set(peerId, nowMs);
      }
      const peer = peerRef.current;
      if (!peer || peer.destroyed) return false;
      try {
        const back = peer.call(
          peerId, localStreamRef.current ?? new MediaStream(), {
            metadata: {
              lang: myLangRef.current,
              langCode: myLangCodeRef.current,
              returnCall: true,
              jtceEnvelope: obj,
              ...jtceMediaMetaRef.current(),
            },
          });
        back.on("error", () => {});
        setTimeout(() => { try { back.close(); } catch { /* gone */ } }, 10000);
        return true;
      } catch { return false; }
    };
    const syncConns = () => {
      for (const rec of peersRef.current.values()) {
        let wrapper = connWrappers.get(rec.id);
        if (!wrapper) {
          const peerId = rec.id;
          wrapper = {
            // Open when EITHER transport can carry a clause:
            // data channel, or signaling media fallback.
            get open() {
              return Boolean(
                peersRef.current.get(peerId)?.dataConn?.open) ||
                Boolean(peerRef.current && !peerRef.current.destroyed);
            },
            send: (obj: unknown) => {
              const dc = peersRef.current.get(peerId)?.dataConn;
              if (dc?.open) {
                try { dc.send(obj as PeerMessage); return; }
                catch { /* fall through to media */ }
              }
              mediaSendEnvelope(peerId, obj);
            },
          };
          connWrappers.set(rec.id, wrapper);
        }
        transport.addConn(rec.id, wrapper);
      }
    };
    syncConns();
    const connTick = window.setInterval(syncConns, 2000);

    // Cap announce (CAP-c/SRC-f): state change bumps seq;
    // hello carries the stamp so delayed copies cannot rewind.
    const announceCaps = (withCap: boolean) => {
      jtceSetCapsState(withCap);
      for (const rec of peersRef.current.values()) {
        let sent = false;
        try {
          if (rec.dataConn?.open) {
            rec.dataConn.send({
              type: "hello", lang: myLangRef.current,
              langCode: myLangCodeRef.current,
              name: myNameRef.current || undefined,
              muted: mutedRef.current, deviceId: deviceIdRef.current,
              ...jtceCapsWire(), jtceGeneration: session.generation,
            });
            sent = true;
          }
        } catch { /* closing */ }
        // R15: caps + generation also ride signaling metadata
        // when the data channel is down, so the peer stops
        // legacy engines for me instead of double-translating.
        if (!sent && peerRef.current && !peerRef.current.destroyed) {
          try {
            const back = peerRef.current.call(
              rec.id, localStreamRef.current ?? new MediaStream(), {
                metadata: {
                  lang: myLangRef.current,
                  langCode: myLangCodeRef.current,
                  name: myNameRef.current || undefined,
                  muted: mutedRef.current,
                  deviceId: deviceIdRef.current,
                  returnCall: true,
                  ...jtceCapsWire(),
                  jtceGeneration: session.generation,
                },
              });
            back.on("error", () => {});
            setTimeout(() => { try { back.close(); } catch { /* gone */ } }, 10000);
          } catch { /* data channel is the other path */ }
        }
      }
    };
    const peerLangs = (): Array<JtceLang | null> =>
      confParticipants()
        .filter((p) => p.id !== myId)
        .map((p) => (p.lang as JtceLang | null) ?? null);
    // R15: targets EXCLUDE my own language (was unfiltered —
    // en/en returned ["en"], so the same-language pill's
    // length===0 test could never fire; TESTER-R14 HIGH).
    const targetLangs = (): JtceLang[] =>
      filterTargetLangs(peerLangs(), myLangRef.current as JtceLang);

    const asrLeg = async (input: {
      audio: unknown; speakerLang: JtceLang; clause: ClauseVadEvent;
      signal?: AbortSignal;
    }) => {
      const wav = input.audio as Blob;
      const started = Date.now();
      // Gemini primary, Groq fallback only (Boost B). Stall
      // watchdog: ASR >1.5 s reroutes, pill names the leg.
      const legs: Array<{ url: string; name: string; form: () => FormData }> = [
        {
          url: "/api/gemini-transcribe", name: "gemini-transcribe",
          form: () => buildSttFormData("gemini-transcribe", wav, undefined, input.speakerLang),
        },
        {
          url: "/api/groq-transcribe", name: "groq-whisper",
          form: () => buildSttFormData("groq-whisper", wav, undefined, input.speakerLang),
        },
      ];
      // R3 SRC10/QUOTA: ASR buckets are SPENT (dispatch picks
      // + spends Gemini primary; Groq reserve spent only when
      // it actually starts). Empty buckets = explicit degrade.
      const dispatch = session.asrPool.dispatch({ speakerId: myId, nowMs: Date.now() });
      if (!dispatch) {
        setJtcePill("ASR quota — clause held, retrying");
        throw new Error("asr-quota-capped");
      }
      const orderedLegs = [...legs].sort(
        (a, b) => dispatch.order.indexOf(a.name) - dispatch.order.indexOf(b.name));
      // R6 latency tail: hedged race — alternate leg starts on
      // failure OR after 900 ms of primary silence (slow tail
      // only; normal path spends one leg). First success is
      // the only text; loser aborted. Spend/cooldown checked
      // inside each starter, at actual start.
      const starters = orderedLegs.map((leg) => async (hedgeSignal: AbortSignal) => {
        if (input.signal?.aborted) throw new Error("asr-aborted");
        if (session.asrPool.isCooled(leg.name, Date.now())) {
          throw new Error(`asr-cooled:${leg.name}`);
        }
        if (leg.name !== dispatch.leg &&
            !session.asrPool.spendLeg(leg.name, Date.now())) {
          throw new Error(`asr-quota:${leg.name}`);
        }
        const combined = combineAbortSignals(
          [input.signal, hedgeSignal], ASR_LEG_TIMEOUT_MS);
        try {
          const res = await fetch(leg.url, {
            method: "POST", body: leg.form(),
            signal: combined.signal,
          });
          if (res.status === 429) {
            session.asrPool.recordFailure(leg.name, Date.now(), { status: 429 });
            setJtcePill(`ASR ${leg.name} rate-limited — alternate leg`);
            throw new Error(`asr-429:${leg.name}`);
          }
          if (!res.ok) {
            // R14/R15: a 400/415 is our audio shape
            // (empty/too-short/container), not provider health
            // — cooling the leg for it starved every later
            // clause in the r12 call.
            if (res.status !== 400 && res.status !== 415) {
              session.asrPool.recordFailure(leg.name, Date.now(), { status: res.status });
            }
            throw new Error(`asr-${res.status}:${leg.name}`);
          }
          const data = (await res.json()) as {
            text?: string; detectedLanguage?: string; confidence?: number;
          };
          return { leg, data };
        } catch (err) {
          // Hedge-loser abort is not a leg failure (no cooldown
          // poison); module-deadline abort likewise.
          if (!hedgeSignal.aborted && !input.signal?.aborted &&
              !(err instanceof Error && /^asr-(429|\d+):/.test(err.message))) {
            session.asrPool.recordFailure(leg.name, Date.now(), { timeout: true });
          }
          throw err;
        } finally {
          combined.cleanup();
        }
      });
      try {
        const { value } = await hedgedRace(starters, { hedgeMs: 900 });
        session.asrPool.recordSuccess(value.leg.name);
        speakerFailuresRef.current = 0;
        if (jtceCaptureFailedRef.current && workletProvenRef.current) {
          announceCaps(true);
        }
        const stall = stallVerdict({ stage: "asr", elapsedMs: Date.now() - started });
        if (stall.stalled && stall.pill) setJtcePill(stall.pill);
        return {
          text: value.data.text ?? "",
          lang: value.data.detectedLanguage ?? input.speakerLang,
          confidence: typeof value.data.confidence === "number"
            ? value.data.confidence : null,
          servedBy: value.leg.name,
        };
      } catch (err) {
        if (input.signal?.aborted) throw new Error("asr-aborted");
        // R15: deterministic shape 400/415 never counts toward
        // the capture-failure budget (3x 400 used to kill
        // speaker capture into legacy fallback) and the clause
        // is terminal in SpeakerCapture (no held retry burn).
        if (isDeterministicAsrShapeError(err)) throw err;
        speakerFailuresRef.current += 1;
        if (speakerFailuresRef.current >= 3) {
          setJtcePill("speaker capture unavailable — legacy engines resumed");
          diagRef.current?.noteEngineEvent(
            "quiet-note",
            "jtce-speaker capture failure budget hit; per-speaker legacy fallback",
            shortPeerId(myId),
          );
          // Seamless fallback: stamped no-cap hello now, so peers
          // resume receiver engines for me immediately.
          announceCaps(false);
        }
        throw err instanceof Error ? err : new Error("asr unavailable");
      }
    };

    const capture = new SpeakerCapture({
      generation: session.generation,
      participantId: myId,
      speakerLang: myLangRef.current as JtceLang,
      targetLangs: targetLangs(),
      transport,
      onLocalEnvelope: (env, senderId) =>
        jtceApplyEnvelopeRef.current(env, senderId),
      asr: asrLeg,
      translate: async ({ text, from, to, context, signal }) => {
        const res = await fetch("/api/groq-translate", {
          method: "POST", signal: signal ?? AbortSignal.timeout(TRANSLATE_LEG_TIMEOUT_MS),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text, from, to, context, speakerLang: from,
            jtce: "speaker", speakerId: myId,
          }),
        });
        if (!res.ok) throw new Error(`translate ${res.status}`);
        const data = (await res.json()) as { translated?: string; via?: string };
        return { text: data.translated ?? "", servedBy: data.via ?? "translate" };
      },
      translateMulti: async ({ text, from, tos, context, signal }) => {
        const started = Date.now();
        const combined = combineAbortSignals([signal], TRANSLATE_LEG_TIMEOUT_MS);
        try {
          const res = await fetch("/api/groq-translate", {
            method: "POST", signal: combined.signal,
            headers: { "Content-Type": "application/json" },
            // Shared page↔route contract (TESTER-R3 §5.1): the
            // contract E2E drives this exact body shape against
            // the actual route handler for tos=1 and tos=2.
            body: JSON.stringify(buildTranslateMultiBody({
              text, from, tos, context, speakerId: myId,
            })),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            // R5 QUOTA-e + R6 per-clause: hint rides the throw
            // into the capture's per-clause map.
            const hint = (data as { retryAfterMs?: unknown }).retryAfterMs;
            throw Object.assign(
              new Error(`translate-multi ${res.status}`),
              typeof hint === "number" && hint > 0
                ? { retryAfterMs: Math.min(hint, 300_000) } : {});
          }
          const parsed = parseTranslateMultiResponse(data, tos);
          const stall = stallVerdict({ stage: "held", elapsedMs: Date.now() - started });
          if (stall.stalled && stall.pill) setJtcePill(stall.pill);
          if (parsed.missing.length && Object.keys(parsed.translations).length) {
            setJtcePill("translation partial — retrying missing language");
          }
          return { translations: parsed.translations, servedBy: parsed.servedBy,
            retryAfterMs: parsed.retryAfterMs };
        } finally {
          combined.cleanup();
        }
      },
      onHeldEvent: (ev) => {
        if (ev.type === "held") {
          setJtcePill("clause held — will retry");
          // R6: don't wait for the 4 s tick — first transient
          // retry is due ~1.2 s (capture single-flight + due
          // check make extra calls harmless).
          window.setTimeout(() => {
            void speakerCaptureRef.current?.retryHeld().catch(() => {});
          }, 1300);
        } else if (ev.type === "expired") {
          setJtcePill("a clause could not be confirmed — please repeat it");
        } else {
          setJtcePill("translation delayed — original shown");
        }
      },
      contextLines: () => session.contextLines(myId),
      echoCheck: (heard, clause) => session.speakerIntents.check({
        text: heard, nowMs: Date.now(),
        candidateOnsetMs: clause?.onsetMs,
        candidateUtteranceId: clause?.id,
      }),
      // D3/H6: dedicated second ASR leg corroborates held
      // low-evidence clauses (Groq fallback leg).
      secondLegAsr: async ({ audio, speakerLang, signal, primaryServedBy }) => {
        // R5 C8: abort checked BEFORE spending reserve.
        if (signal?.aborted) throw new Error("second-leg-aborted");
        // R15: corroborate with the OTHER provider — Groq
        // primary + Groq second leg double-spent the primary
        // bucket for same-model agreement (TESTER-R14).
        const leg = chooseSecondLeg(primaryServedBy);
        if (!session.asrPool.spendLeg(leg, Date.now())) {
          throw new Error("second-leg-reserve-exhausted");
        }
        const combined = combineAbortSignals([signal], ASR_LEG_TIMEOUT_MS);
        try {
          const res = await fetch(
            leg === "groq-whisper"
              ? "/api/groq-transcribe" : "/api/gemini-transcribe", {
            method: "POST", signal: combined.signal,
            body: buildSttFormData(leg, audio as Blob, undefined, speakerLang),
          });
          if (!res.ok) return { text: "", servedBy: leg };
          const data = (await res.json()) as { text?: string; confidence?: number };
          return {
            text: data.text ?? "",
            confidence: typeof data.confidence === "number" ? data.confidence : null,
            servedBy: leg,
          };
        } finally {
          combined.cleanup();
        }
      },
    });
    speakerCaptureRef.current = capture;
    const vad = new VadSegmenter({
      generation: session.generation, participantId: myId,
    });
    speakerVadRef.current = vad;
    capture.setParticipants(Math.max(1, confParticipants().length));
    const checkSameLanguage = () => {
      // R15: both phones same language = nothing to translate
      // (r12 en->en silently; r14 pill was dead code). Fires
      // on BOTH phones: each sees the other's lang == its own.
      if (isSameLanguageRoom(peerLangs(), myLangRef.current as JtceLang)) {
        setJtcePill(
          `Both phones are set to ${LANG_NAME[myLangRef.current]} — change one phone's language to translate`);
      } else {
        setJtcePill((v) => v.startsWith("Both phones are set to") ? "" : v);
      }
    };
    checkSameLanguage();
    const langTick = window.setInterval(() => {
      checkSameLanguage();
      capture.setTargetLangs(targetLangs());
      capture.setParticipants(Math.max(1, confParticipants().length));
      if (capture.heldCount) void capture.retryHeld().catch(() => {});
    }, 2000);

    const sliceWav = (fromMs: number, toMs: number):
      { blob: Blob; samples: number } => {
      const ring = speakerPcmRef.current;
      // R14 end-anchored slice (see slicePcmRing): the old
      // start-anchored clock desynced after any frame stall
      // and sliced every later clause to a 44-byte empty WAV.
      const all = slicePcmRing({
        chunks: ring.chunks, ringEndMs: ring.endMs, fromMs, toMs,
      });
      // R3 SRC11: quiet-speech gain — lift RMS toward 0.05
      // (cap 8x, peak-safe) so quiet iOS speech reaches ASR.
      const pcm = new Float32Array(all);
      let sum = 0, peak = 0;
      for (const v of pcm) { sum += v * v; peak = Math.max(peak, Math.abs(v)); }
      const rms = Math.sqrt(sum / Math.max(1, pcm.length));
      if (rms > 0.0005 && rms < 0.05 && peak > 0) {
        const gain = Math.min(8, 0.05 / rms, 0.95 / peak);
        if (gain > 1) for (let i = 0; i < pcm.length; i++) pcm[i] *= gain;
      }
      return { blob: encodeWav16kMono(pcm), samples: pcm.length };
    };

    // R5 PROV-e + R6 binding: onset/clauseSeq binding with
    // expiry (stale onset never receives interim; buffered
    // pre-onset words expire in 2.5 s; clauseSeq advances so
    // interim targets the next clause row, not clause 0).
    const interimBinding = new InterimOnsetBinding();
    const handleVadEvents = (events: ReturnType<VadSegmenter["pushFrame"]>) => {
      for (const ev of events) {
        if (ev.type === "onset") {
          const buffered = interimBinding.bindOnset(ev.id, ev.seq, Date.now());
          // Provisional caption at onset: recognition interim
          // words if already heard (labelled provisional),
          // else ellipsis only — never invented words.
          capture.publishInterim({
            id: ev.id, seq: ev.seq, clauseSeq: 0, interimSeq: 1,
            heard: buffered || "…",
          });
          // R16 live provisional: partial-PCM speculative ASR+translate
          // ~1.4s into speech (iOS no-tap route), separate budget.
          const onsetEv = ev;
          window.setTimeout(() => {
            if (cancelled) return;
            const wav = sliceWav(onsetEv.onsetMs - 200, Date.now());
            if (wav.samples < MIN_CLAUSE_SAMPLES) return;
            const fakeClause = { type: "clause" as const, id: onsetEv.id, seq: onsetEv.seq,
              clauseSeq: 0, clauseStartMs: onsetEv.onsetMs, clauseEndMs: Date.now(),
              audioStartMs: onsetEv.onsetMs - 200, onsetMs: onsetEv.onsetMs,
              reason: "speculative", evidence: { voicedMs: 1000, meanRms: 0.01, peakRms: 0.05 } };
            void capture.speculativeFromAudio(wav.blob, fakeClause as never).then((r) => {
              if (r && !cancelled) capture.publishInterim({
                id: onsetEv.id, seq: onsetEv.seq, clauseSeq: 0, interimSeq: 3,
                heard: r.heard, translations: r.translations,
              });
            }).catch(() => {});
          }, 1400);
        } else if (ev.type === "clause") {
          interimBinding.advanceClause(ev.id, ev.clauseSeq + 1, Date.now());
          const wav = sliceWav(ev.audioStartMs, ev.clauseEndMs + 120);
          if (wav.samples < MIN_CLAUSE_SAMPLES) {
            // R14 audio gap: never upload header-only WAV,
            // never burn ASR quota/cooldown/failure budget.
            capture.publishInterimClear(ev, "audio-gap");
            setJtcePill("audio gap — please repeat that");
            continue;
          }
          void capture.handleClause(ev, wav.blob, {
            kind: "own-mic", participantId: myId,
          }).catch(() => {
            setJtcePill("clause held — will retry");
          });
        } else if (ev.type === "utterance-final") {
          interimBinding.clear(ev.id);
          void capture.handleUtteranceFinal(ev);
        }
      }
    };

    // R5 PROV-e: iOS recognition interim accelerator.
    // Push-to-talk from a real tap (iOS gesture-only start;
    // timer restart refused and never reported as mic-blocked),
    // interim words publish as provisional row for the current
    // onset, final ignored (PCM clause ASR authoritative),
    // 15 s watchdog, plain-language errors. Desktop continuous
    // + auto-restart. Recognition never commits/translates.
    const accelerator = new InterimAccelerator({ isIOS: plan.isIOS });
    type RecogLike = {
      lang: string; interimResults: boolean; continuous: boolean;
      onresult: ((e: unknown) => void) | null;
      onerror: ((e: unknown) => void) | null;
      onend: (() => void) | null;
      start: () => void; stop: () => void;
    };
    let recog: RecogLike | null = null;
    let recogFromGesture = false;
    const startRecognition = (fromGesture: boolean) => {
      if (cancelled || voiceModeRef.current === "call") return;
      const decision = accelerator.requestStart({
        fromGesture, nowMs: Date.now(),
      });
      if (!decision.ok) return;
      const w = window as unknown as {
        SpeechRecognition?: new () => RecogLike;
        webkitSpeechRecognition?: new () => RecogLike;
      };
      const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
      if (!Ctor) { accelerator.stop(); return; }
      try {
        recog = new Ctor();
        recogFromGesture = fromGesture;
        recog.lang = LANG_BCP47[myLangRef.current];
        recog.interimResults = true;
        recog.continuous = !plan.isIOS;
        recog.onresult = (e: unknown) => {
          const ev = e as {
            resultIndex?: number;
            results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
          };
          let interim = "", finalSeen = false;
          for (let i = ev.resultIndex ?? 0; i < ev.results.length; i++) {
            const r = ev.results[i];
            if (r.isFinal) finalSeen = true;
            // R6: interim AFTER a final in the same event is
            // stale on iOS (one utterance per tap) — never
            // collected; desktop continuous keeps it as the
            // next utterance's first words.
            else if (!finalSeen || !plan.isIOS) interim += r[0]?.transcript ?? "";
          }
          if (finalSeen && plan.isIOS) {
            accelerator.onFinal();
            interimBinding.clear();
          }
          if (interim.trim()) {
            const out = accelerator.onInterim(interim);
            if (out.publish) {
              const bound = interimBinding.current(Date.now());
              if (bound) {
                capture.publishInterim({
                  id: bound.id, seq: bound.seq,
                  clauseSeq: bound.clauseSeq, interimSeq: 2, heard: out.heard,
                });
                const b2 = bound, h2 = out.heard;
                void capture.speculativeTranslate(h2).then((tr) => {
                  if (Object.keys(tr).length) capture.publishInterim({
                    id: b2.id, seq: b2.seq, clauseSeq: b2.clauseSeq,
                    interimSeq: 3, heard: h2, translations: tr,
                  });
                }).catch(() => {});
              } else {
                interimBinding.buffer(out.heard, Date.now());
              }
            }
          }
          if (finalSeen && !plan.isIOS) {
            accelerator.onFinal();
            interimBinding.clear();
          }
        };
        recog.onerror = (e: unknown) => {
          const code = (e as { error?: string }).error ?? "unknown";
          interimBinding.clear();
          const mapped = accelerator.onError(code, recogFromGesture);
          if (mapped.userMessage) setJtcePill(mapped.userMessage);
        };
        recog.onend = () => {
          interimBinding.clear();
          const end = accelerator.onEnd(Date.now());
          recog = null;
          if (end.restart && !cancelled) {
            window.setTimeout(() => startRecognition(false), 300);
          }
        };
        recog.start();
      } catch {
        accelerator.stop();
        recog = null;
      }
    };
    // R6: tap-to-talk only on the talk surface (person boxes /
    // transcript / marker pill) — mute, End, same-room toggle
    // and every other control never start recognition.
    const onTapForInterim = (e: PointerEvent) => {
      if (isTalkSurfaceTap(e.target as { closest?: (s: string) => unknown })) {
        startRecognition(true);
      }
    };
    window.addEventListener("pointerdown", onTapForInterim);
    if (!plan.isIOS) startRecognition(false);
    else setJtcePill("Tap your box, then speak — live first words");
    const recogWatchdog = window.setInterval(() => {
      if (accelerator.tick(Date.now()).stop) {
        try { recog?.stop(); } catch { /* gone */ }
        recog = null;
      }
    }, 1000);

    let workletStarted = false;
    let workletCtorFailures = 0;
    let workletAnnouncedDown = false;
    // CAP-c: entering capture (re)start unproven — peers keep
    // legacy engines until first PCM frame proves the worklet.
    workletProvenRef.current = false;
    if (jtceCapsStateRef.current.withCap) announceCaps(false);
    else jtceSetCapsState(false);
    const startWorklet = async (): Promise<boolean> => {
      if (workletStarted) return true;
      const stream = localStreamRef.current;
      const ctx = sharedAudioCtxRef.current;
      // R3 SRC3: missing stream/ctx is a visible degrade with
      // retry (tick below), never silent speaker1 deafness.
      if (!stream || !ctx || cancelled) return false;
      try {
        await ctx.audioWorklet.addModule(
          URL.createObjectURL(new Blob(
            [captureWorkletSource("jtce-speaker-capture")],
            { type: "application/javascript" },
          )),
        );
      } catch { /* may already be registered; node ctor decides */ }
      if (cancelled) return false;
      let source: MediaStreamAudioSourceNode | null = null;
      let node: AudioWorkletNode;
      try {
        source = ctx.createMediaStreamSource(stream);
        node = new AudioWorkletNode(ctx, "jtce-speaker-capture");
      } catch {
        // CAP-d: bounded ctor retry (3), source disconnected,
        // no-cap announced once — no 1 s leak/hello spam loop.
        workletCtorFailures++;
        try { source?.disconnect(); } catch { /* gone */ }
        if (!workletAnnouncedDown) {
          workletAnnouncedDown = true;
          setJtcePill("speaker capture unavailable — legacy engines resumed");
          announceCaps(false);
        }
        return false;
      }
      const provenSource = source;
      speakerNodesRef.current = { source: provenSource, node };
      speakerPcmRef.current = { chunks: [], startMs: Date.now(), endMs: Date.now() };
      node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
        if (cancelled) return;
        if (voiceModeRef.current === "call") {
          // R5 B7 (packet-critical): Original Voice mode does
          // not process speaker clauses — never announce
          // speaker1 (peers would suppress engines and nobody
          // translates). Pill names the fix plainly.
          if (jtceCapsStateRef.current.withCap) announceCaps(false);
          setJtcePill("Original Voice is on — tap Hear translation above to translate");
          return;
        }
        if (!workletProvenRef.current) {
          // CAP-c: first PCM frame = worklet proven; only now
          // advertise speaker1 (peers end receiver engines).
          workletProvenRef.current = true;
          workletAnnouncedDown = false;
          announceCaps(true);
        }
        const int16 = new Int16Array(event.data);
        const pcm = new Float32Array(int16.length);
        for (let i = 0; i < int16.length; i++) pcm[i] = int16[i] / 32768;
        const ring = speakerPcmRef.current;
        const nowMs = Date.now();
        // R14: a >1 s frame gap (backgrounding/interruption)
        // invalidates pre-gap PCM timing — drop it so slices
        // anchor to fresh frames only.
        if (ring.endMs && nowMs - ring.endMs > 1000) ring.chunks = [];
        ring.chunks.push(pcm);
        ring.endMs = nowMs;
        // Keep ~30 s of PCM (clause slices + prefix).
        let total = ring.chunks.reduce((n, c) => n + c.length, 0);
        while (total > 16000 * 30 && ring.chunks.length > 1) {
          const dropped = ring.chunks.shift()!;
          total -= dropped.length;
        }
        ring.startMs = ring.endMs - (total / 16000) * 1000;
        const features = speakerFrameFeatures(pcm);
        // Echo residual proxy: while TTS plays, frames that
        // classify as ambient/transient never mint (VAD gate);
        // genuine overlap speech still classifies speech.
        const events = vad.pushFrame({
          ...features, tMs: nowMs - 20,
        });
        void classifySpeakerFrame;
        handleVadEvents(events);
      };
      provenSource.connect(node);
      // Worklet needs a destination pull on some browsers;
      // zero-gain so nothing is audible.
      const mute = ctx.createGain();
      mute.gain.value = 0;
      node.connect(mute).connect(ctx.destination);
      handleVadEvents(vad.setMuted(mutedRef.current));
      workletStarted = true;
      // NOT proven yet: speaker1 announces on first PCM frame.
      return true;
    };
    void startWorklet();
    // Retry when stream/ctx arrive late; visible degrade if
    // capture never starts (peers resume legacy engines).
    let workletWaitTicks = 0;
    const workletTick = window.setInterval(() => {
      if (cancelled || workletStarted || workletCtorFailures >= 3) return;
      workletWaitTicks++;
      void startWorklet().then((ok) => {
        if (!ok && workletWaitTicks === 3 && !workletAnnouncedDown) {
          workletAnnouncedDown = true;
          setJtcePill("speaker capture starting — legacy engines until ready");
          announceCaps(false);
        }
      });
    }, 1000);
    // R3 SRC8: mute events are HANDLED (closing clause kept),
    // checked at 250 ms so unmute does not lag a second.
    const muteTick = window.setInterval(
      () => handleVadEvents(vad.setMuted(mutedRef.current)), 250);
    transport.requestSync();
    const syncTick = window.setInterval(() => transport.requestSync(), 15000);

    return () => {
      cancelled = true;
      window.clearInterval(connTick);
      window.clearInterval(langTick);
      window.clearInterval(muteTick);
      window.clearInterval(workletTick);
      window.clearInterval(syncTick);
      window.clearInterval(recogWatchdog);
      window.removeEventListener("pointerdown", onTapForInterim);
      accelerator.stop();
      try { recog?.stop(); } catch { /* gone */ }
      try { speakerNodesRef.current.source?.disconnect(); } catch { /* gone */ }
      try { speakerNodesRef.current.node?.disconnect(); } catch { /* gone */ }
      speakerNodesRef.current = { source: null, node: null };
      if (speakerCaptureRef.current === capture) speakerCaptureRef.current = null;
      if (envelopeTransportRef.current === transport) envelopeTransportRef.current = null;
    };
    // R3 SRC15: generation adoption / own-language change
    // restarts capture+transport+VAD with fresh identity/lang.
  }, [jtceMode, screen, callState, jtceSession, confParticipants, jtceGeneration, myLang, jtceCapsWire, jtceSetCapsState]);
  const heardIsEcho = useCallback(
    (
      peerId: string,
      text: string,
      isFinal: boolean,
      meta: EngineTurnMeta | undefined,
      opts?: { syncRemove?: boolean },
    ): boolean => {
      if (!text.trim()) return false;
      const turnKey = meta?.turnId ? `${peerId}|${meta.turnId}` : null;
      if (turnKey && echoSuppressedTurnKeysRef.current.has(turnKey)) return true;
      const verdict = echoGuardRef.current.check(text, {
        isFinal,
        speakerId: peerId,
        turnKey: meta?.turnId ? `${peerId}|${meta.turnId}` : undefined,
      });
      // JTCE vNext: pre-registered playback intents (own +
      // room-broadcast) judge echo with the fingerprint that
      // existed BEFORE the audio. Genuine repeat/quote after
      // the tail is kept by the registry's window rules.
      const jtceVerdict =
        jtceOn(jtceModeRef.current)
          ? jtceSession().intents.check(text, Date.now(), {
              isFinal,
              candidateUtteranceId: turnKey ?? undefined,
              candidateOnsetAtMs: meta?.onsetAtMs,
            })
          : null;
      if (!verdict.suppress && !jtceVerdict?.suppress) {
        // Arrival-race net: remember delivered finals so a
        // playback intent arriving AFTER this candidate can
        // retroactively retract it if it proves echo.
        if (jtceOn(jtceModeRef.current) && isFinal && turnKey) {
          jtceSession().intents.noteCandidate({
            candidateId: turnKey,
            speakerId: peerId,
            text,
            atMs: Date.now(),
            isFinal,
            onsetAtMs: meta?.onsetAtMs,
          });
        }
        return false;
      }
      const detail =
        `echo suppressed (${verdict.source ?? "played"}, ` +
        `containment ${verdict.containment.toFixed(2)}, ` +
        `coverage ${verdict.coverage.toFixed(2)}, ` +
        `${verdict.matchedTokens}/${verdict.candidateTokens} tokens` +
        `${jtceVerdict?.suppress ? `, jtce:${jtceVerdict.reason}` : ""}` +
        `${isFinal ? "" : ", interim"}) — "${text.trim().slice(0, 60)}"`;
      if (!isFinal) {
        // Interim: caption withheld only; the final is judged
        // again on full text (a genuine reply that grows past
        // the quote still lands whole).
        if (!turnKey || !echoInterimCountedKeysRef.current.has(turnKey)) {
          if (turnKey) echoInterimCountedKeysRef.current.add(turnKey);
          echoSuppressedRef.current.interimCount += 1;
          diagRef.current?.noteEngineEvent("quiet-note", detail, shortPeerId(peerId));
        }
        return true;
      }
      echoSuppressedRef.current.count += 1;
      echoSuppressedRef.current.last = detail;
      diagRef.current?.noteEngineEvent("quiet-note", detail, shortPeerId(peerId));
      if (turnKey && meta?.turnId) {
        echoSuppressedTurnKeysRef.current.add(turnKey);
        if (echoSuppressedTurnKeysRef.current.size > 200) {
          echoSuppressedTurnKeysRef.current = new Set(
            [...echoSuppressedTurnKeysRef.current].slice(-100),
          );
        }
        guardDroppedTurnIdsRef.current.add(meta.turnId);
        // Remove any interim row already shown, here and on
        // the speaker's phone (force: even a closed echo row
        // must not hold — it was never their turn).
        updateTranscriptTurn(peerId, null, {
          remove: true,
          removeForce: true,
          guardDropped: true,
          turnId: meta.turnId,
        });
        if (opts?.syncRemove !== false) {
          sendTurnSync(peerId, meta, {
            remove: true,
            removeForce: true,
            guardDropped: true,
          });
        }
      }
      return true;
    },
    [sendTurnSync, updateTranscriptTurn],
  );
  /** The translated side of a turn whose heard side was echo:
   * dropped with it, never shown, synced or voiced as a turn. */
  const translatedIsEchoTurn = useCallback(
    (peerId: string, meta: EngineTurnMeta | undefined): boolean =>
      !!meta?.turnId &&
      echoSuppressedTurnKeysRef.current.has(`${peerId}|${meta.turnId}`),
    [],
  );

  // Dec 9 (P2, turn sync): apply a synced turn from the other
  // phone. The speaker is the peer whose speech it is — when it
  // is me, the turn renders on MY side (peer id = my own id, so
  // the role label reads HOST/GUEST for me, never "Peer"). The
  // stored turn id is namespaced `sync:<engine turn id>` so it
  // can never collide with a turn my own engine creates for a
  // different peer (both sides number turns v4-1, v4-2, …). The
  // patch rides updateTranscriptTurn, so by-id pairing, the
  // 2-line contract and the delivered-finals dedup all apply —
  // and the diag is never touched (the transcriber counted it).
  // Conference voice drain (Dec 11): fan-out finals I receive voice
  // serially through the conference queue — active speaker barges
  // ahead of queued turns, nothing drops, and the drain waits for
  // an engine voice-over already playing on this phone (I may be
  // designated translator for another speaker) instead of talking
  // over it. Full TTS volume; raw audio ducks via the same
  // voice-over source signal the engines use.
  const drainConfVoiceQueue = useCallback(async (): Promise<void> => {
    if (confVoiceDrainingRef.current) return;
    confVoiceDrainingRef.current = true;
    try {
      while (confVoiceQueueRef.current.size > 0) {
        // Delay budget: cancel stale queued voice, never speak it
        // minutes later over fresh turns.
        const pruned = confVoiceQueueRef.current.pruneStale(Date.now(), VOICE_QUEUE_MAX_AGE_MS);
        if (pruned > 0) {
          diagRef.current?.noteEngineEvent("queue-drop", `voice queue: ${pruned} stale item(s) cancelled (>${VOICE_QUEUE_MAX_AGE_MS / 1000}s old)`, "—");
        }
        let waited = 0;
        while (
          [...voiceOverSourcesRef.current].some((src) => src !== "conference") &&
          waited < 20000
        ) {
          await new Promise((r) => setTimeout(r, 200));
          waited += 200;
        }
        const active = [...peersRef.current.values()].find(
          (r) => r.speaking || (r.peerSpeaking && Date.now() - r.peerSpeakingAt < SPEAKING_SIGNAL_TTL_MS),
        );
        confVoiceQueueRef.current.setActiveSpeaker(active?.id ?? null);
        // D7 no-drop: peek first — a turn is dequeued only when
        // it can actually voice. Text/Call mode or speaker-off
        // HOLDS the queue (poll until the mode/speaker returns
        // or the call ends); the old dequeue-then-continue
        // dropped the turn forever (seen-set blocked re-queue).
        if (
          voiceModeRef.current === "text" ||
          voiceModeRef.current === "call" ||
          !speakerOnRef.current
        ) {
          if (tearingDownRef.current || screenRef.current !== "calling") break;
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        // Prune AGAIN after the voice-over/mode waits (fix
        // round 2): an item that went stale while waiting for
        // the local voice-over must not speak over fresh turns.
        const prunedAfterWait = confVoiceQueueRef.current.pruneStale(Date.now(), VOICE_QUEUE_MAX_AGE_MS);
        if (prunedAfterWait > 0) {
          diagRef.current?.noteEngineEvent("queue-drop", `voice queue: ${prunedAfterWait} stale item(s) cancelled after voice-over wait (>${VOICE_QUEUE_MAX_AGE_MS / 1000}s old)`, "—");
        }
        const item = confVoiceQueueRef.current.next();
        if (!item) break;
        // One voice claim per utterance: if the local engine (or
        // another path) already voiced this utterance/text, the
        // queued fan-out copy stands down.
        if (!utteranceRegistryRef.current.claimVoice({
          speakerId: item.speakerId,
          canonicalId: item.canonicalId,
          turnId: item.turnId,
          text: item.text,
          source: "fanout",
        })) {
          diagRef.current?.noteEngineEvent("quiet-note", `voice-claim suppressed: fanout copy of ${item.canonicalId ?? item.turnId} already voiced`, shortPeerId(item.speakerId));
          continue;
        }
        // JTCE fix round 1: playback scheduler serializes
        // page-controlled TTS (dedupe + stale + gap). Engine-
        // internal voice-over remains legacy-queued (residual).
        const jtceWaitMs = jtceScheduleVoice(
          item.canonicalId ?? item.turnId, item.text, item.at,
        );
        if (jtceWaitMs === null) {
          diagRef.current?.noteEngineEvent("quiet-note", "jtce-vnext voice schedule deduped/stale", shortPeerId(item.speakerId));
          continue;
        }
        if (jtceWaitMs > 0) await new Promise((r) => setTimeout(r, jtceWaitMs));
        setVoiceOverSource("conference", true);
        syncRemoteAudioDuck();
        const queuedAt = item.at;
        let fanoutStarted = false;
        const fanoutSpeakAt = Date.now();
        try {
          await speakWithSpeechSynthesis(item.text, item.lang, {
            // Distinct preset pitch per speaker on fan-out TTS.
            pitch: pitchForSpeaker(item.speakerId),
            onStart: () => {
              fanoutStarted = true;
              confLatencyRef.current.record(item.speakerId, item.lang, "voice", Date.now() - queuedAt);
              voiceOverStartedTotalRef.current += 1;
              // Dec 26: fan-out TTS was audible but turnsPlayed
              // stayed 0 — count it like every other voice path.
              diagRef.current?.noteTurnPlayed(item.text, Date.now() - queuedAt);
              registerPlayedEchoText(item.text, "conference-tts", {
                speakerId: item.speakerId,
                turnKey: `${item.speakerId}|${item.turnId}`,
              });
              jtceVoiceSounded(item.canonicalId ?? item.turnId);
              setAudibleVoiceOverSource("conference", true);
            },
          });
        } finally {
          // TTS failure releases the claim (fix round 2): a
          // fan-out copy that never sounded must not consume
          // the utterance's one voice permanently.
          if (!fanoutStarted && Date.now() - fanoutSpeakAt < 1000) {
            jtceReleaseVoice(item.canonicalId ?? item.turnId);
            utteranceRegistryRef.current.releaseVoiceClaim({
              speakerId: item.speakerId,
              canonicalId: item.canonicalId,
              turnId: item.turnId,
              source: "fanout",
            });
          }
          setVoiceOverSource("conference", false);
          syncRemoteAudioDuck();
        }
      }
    } finally {
      confVoiceDrainingRef.current = false;
    }
  }, [registerPlayedEchoText, setAudibleVoiceOverSource, setVoiceOverSource, syncRemoteAudioDuck]);

  const applyTurnSync = useCallback(
    (msg: TurnSyncMessage, connectionSenderId?: string): void => {
      // JTCE fix round 1: a turn from a stale room generation
      // (previous call, same code) never renders in this call.
      if (
        jtceOn(jtceModeRef.current) &&
        msg.jtce?.generation &&
        jtceSessionRef.current &&
        (msg.jtce.generation !== jtceSessionRef.current.generation ||
          jtceSessionRef.current.generationMismatch)
      ) {
        diagRef.current?.noteEngineEvent(
          "quiet-note",
          "jtce-vnext stale-generation turn-sync dropped",
          shortPeerId(msg.speaker),
        );
        return;
      }
      // D7: speaker-scoped sync id — identical engine turn ids
      // minted by two phones in the same ms can never merge into
      // one transcript row or dedupe each other away.
      const syncId = `sync-${msg.speaker}-${msg.turnId}`;
      // Conference fan-out receive (Dec 11): route by language.
      if (msg.fanout === true && msg.targetLang) {
        const conf = confParticipants();
        const plan = routingPlan(conf, msg.speaker);
        const iAmSpeaker = msg.speaker === myPeerIdRef.current;
        // Roster language is authoritative; the message's claimed
        // sourceLang must match it (verifyFanoutSender, D4).
        const sourceLang = plan.speakerLang ?? msg.sourceLang ?? null;
        const iHearOriginal = !iAmSpeaker && sourceLang !== null && myLangRef.current === sourceLang;
        const forMe = !iAmSpeaker && msg.targetLang === myLangRef.current && !iHearOriginal;
        // D4 sender verification: the connection's sender id
        // (PeerJS conn.peer, set by signalling) must be the
        // designated translator for this target — or a D3
        // takeover listener while the designated is silent.
        // msg.from alone is self-asserted and never suffices.
        // The inject seam passes the simulated connection sender
        // explicitly; without one it models a wire delivery from
        // msg.from itself.
        const senderId = connectionSenderId ?? msg.from;
        const verdict = verifyFanoutSender({
          participants: conf,
          connectionSenderId: senderId,
          claimedFrom: msg.from,
          speakerId: msg.speaker,
          targetLang: msg.targetLang,
          sourceLang: msg.sourceLang ?? null,
          takeover: msg.takeover === true,
          lastDesignatedFanoutAt:
            lastDesignatedFanoutRef.current.get(`${msg.speaker}|${msg.targetLang}`) ?? 0,
        });
        if (!verdict.ok) return;
        if (verdict.via === "designated") {
          lastDesignatedFanoutRef.current.set(`${msg.speaker}|${msg.targetLang}`, Date.now());
          // D3: the designated translator is delivering again —
          // my takeover for this speaker stands down.
          if (takeoverSpeakersRef.current.delete(msg.speaker)) {
            endLiveForRef.current(msg.speaker);
          }
        }
        // D6: fan-out hop, once per turn, plausible values only
        // (sender wall clock — skew shows as dropped, labelled).
        const hopKey = `${msg.speaker}|${msg.turnId}|fanout`;
        if (!confLatencyRecordedRef.current.has(hopKey)) {
          confLatencyRecordedRef.current.add(hopKey);
          confLatencyRef.current.record(msg.speaker, msg.targetLang, "fanout", Date.now() - msg.at);
        }
        // Roster divergence elected two translators for my target:
        // if I am designated, my own engine owns this turn — a
        // second fan-out copy would render it twice. D3 exception:
        // a takeover copy while MY engine has sent nothing for
        // this speaker recently (my chain is the dead one) is
        // accepted instead of starving with everyone else.
        if (
          forMe &&
          senderId !== myPeerIdRef.current &&
          myRoutingAction(conf, myPeerIdRef.current, msg.speaker).action === "translate"
        ) {
          const lastOwn = lastOwnFanoutSentRef.current.get(msg.speaker) ?? 0;
          const acceptTakeover =
            verdict.via === "takeover" && Date.now() - lastOwn >= 6000;
          if (!acceptTakeover) return;
        }
        if (!forMe) {
          // Speaker + same-language listeners render the HEARD line
          // from exactly one fan-out (the first target language in
          // the plan) — accepting every target's copy would render
          // the same speech once per target language. Other-target
          // listeners ignore this copy entirely; their designated
          // translator serves them. Original voice is never muted
          // for same-language listeners (per-element duck) and no
          // TTS ever voices for them.
          const heardSource = plan.targetLangs[0];
          if ((!iAmSpeaker && !iHearOriginal) || msg.targetLang !== heardSource) return;
          if (msg.removeForce === true || msg.guardDropped === true) {
            guardDroppedTurnIdsRef.current.add(syncId);
          }
          // Dec 13 echo-hardening: an echo row fanned out by
          // the designated translator never renders here.
          if (
            msg.heard?.trim() &&
            heardIsEcho(msg.speaker, msg.heard, msg.heardFinal === true, { turnId: syncId }, { syncRemove: false })
          ) {
            return;
          }
          // Dec 16 hold: EVERY phone holds original + translation
          // in a 3-person call — the speaker (and same-language
          // listener) gets a DISPLAY copy of the translation.
          // No voice duplicate: this branch never enqueues TTS,
          // and the original voice stays unmuted for them.
          registerPeerFingerprint(msg.speaker, msg.heard, msg.translated, syncId);
          updateTranscriptTurn(msg.speaker, sourceLang, {
            heard: msg.heard,
            heardFinal: msg.heardFinal,
            translated: msg.translated,
            translatedFinal: msg.translatedFinal,
            ...(msg.translatedFinal === true && !msg.translated?.trim()
              ? { sameLanguage: true }
              : {}),
            patchSeq: msg.patchSeq,
            guardDropped: msg.guardDropped,
            turnId: syncId,
            detectedLang: msg.detectedLang,
            turnRms: msg.turnRms,
            failed: msg.failed,
            remove: msg.remove,
            removeForce: msg.removeForce,
            clearTranslated: msg.clearTranslated,
            delayed: msg.delayed,
          });
          return;
        }
        // For me: render heard + translated, voice the final.
        // D5: received counts TURNS, not patches.
        fanoutRegistryRef.current.noteReceived(msg.speaker, msg.turnId, msg.targetLang);
        if (msg.removeForce === true || msg.guardDropped === true) {
          guardDroppedTurnIdsRef.current.add(syncId);
        }
        if (
          msg.heard?.trim() &&
          heardIsEcho(msg.speaker, msg.heard, msg.heardFinal === true, { turnId: syncId }, { syncRemove: false })
        ) {
          return;
        }
        registerPeerFingerprint(msg.speaker, msg.heard, msg.translated, syncId);
        const fanoutDropped = updateTranscriptTurn(msg.speaker, sourceLang, {
          heard: msg.heard,
          heardFinal: msg.heardFinal,
          translated: msg.translated,
          translatedFinal: msg.translatedFinal,
          patchSeq: msg.patchSeq,
          guardDropped: msg.guardDropped,
          turnId: syncId,
          detectedLang: msg.detectedLang,
          turnRms: msg.turnRms,
          sameLanguage: msg.sameLanguage,
          failed: msg.failed,
          remove: msg.remove,
          removeForce: msg.removeForce,
            clearTranslated: msg.clearTranslated,
            delayed: msg.delayed,
        });
        if (
          !fanoutDropped &&
          msg.translatedFinal === true &&
          msg.translated?.trim() &&
          msg.sameLanguage !== true &&
          (voiceModeRef.current === "translated" || voiceModeRef.current === "moderated")
        ) {
          registerPlayedEchoText(msg.translated.trim(), "conference-tts");
          confVoiceQueueRef.current.enqueue({
            turnId: syncId,
            canonicalId: `${msg.speaker}|${msg.turnId}`,
            speakerId: msg.speaker,
            text: msg.translated.trim(),
            lang: myLangRef.current,
            at: Date.now(),
          });
          void drainConfVoiceQueue();
        }
        return;
      }
      // Sender verification (D4 pattern, 1:1 too): a synced turn
      // whose claimed sender is not the connection sender is
      // refused, never rendered as the other person's speech.
      if (connectionSenderId && msg.from !== connectionSenderId) return;
      const localPeerId =
        msg.speaker === myPeerIdRef.current ? (myPeerIdRef.current ?? msg.speaker) : msg.speaker;
      // The speaker's language: my own language when the turn
      // is mine (the roster never lists me in peersRef), the
      // peer record's language otherwise. The detected language
      // on the patch is what the feed label reads first anyway.
      const fromLang =
        msg.speaker === myPeerIdRef.current
          ? myLangRef.current
          : (peersRef.current.get(msg.speaker)?.lang ?? null);
      // D5/D8: a synced terminal removal tombstones the local
      // sync id so a late throttled interim sync cannot
      // resurrect the guard-dropped row on this phone either.
      if (msg.removeForce === true || msg.guardDropped === true) {
        guardDroppedTurnIdsRef.current.add(syncId);
      }
      // Dec 13 echo-hardening, defence in depth: an echo row
      // the other phone generated (my voice-over picked up by
      // their mic, attributed to them; or their voice-over
      // picked up by mine, attributed to me) never renders
      // here. Checked BEFORE registering this message's
      // translation, so a turn never matches itself.
      if (
        msg.heard?.trim() &&
        msg.remove !== true &&
        heardIsEcho(localPeerId, msg.heard, msg.heardFinal === true, { turnId: syncId }, { syncRemove: false })
      ) {
        return;
      }
      // My turn's translation is played on the PEER phone —
      // register it so its echo back through either mic is
      // recognised here (the peer registers its own playback
      // locally). QA Dec 13 D1: register on the translated
      // INTERIM syncs too, not only the final — streamed
      // playback on the peer starts before the final exists,
      // and an echo final during that voice-over escaped.
      // Growing registrations dedupe idempotently. Only in a
      // voice mode: in Text/Call mode nothing sounds on the
      // peer, so registering would only risk genuine quoting.
      if (
        msg.speaker === myPeerIdRef.current &&
        msg.translated?.trim() &&
        (voiceModeRef.current === "translated" ||
          voiceModeRef.current === "moderated")
      ) {
        registerPlayedEchoText(msg.translated.trim(), "peer-tts");
      }
      registerPeerFingerprint(msg.speaker, msg.heard, msg.translated, syncId);
      updateTranscriptTurn(localPeerId, fromLang, {
        heard: msg.heard,
        heardFinal: msg.heardFinal,
        translated: msg.translated,
        translatedFinal: msg.translatedFinal,
        patchSeq: msg.patchSeq,
        guardDropped: msg.guardDropped,
        turnId: syncId,
        detectedLang: msg.detectedLang,
        turnRms: msg.turnRms,
        sameLanguage: msg.sameLanguage,
        // Dec 10: a synced failure marks the receiver's copy
        // failed (terminal). A failed patch for a turn the
        // receiver never got (heard sync lost) is dropped in
        // applyTranscriptTurnPatch — never a phantom turn.
        failed: msg.failed,
        remove: msg.remove,
        removeForce: msg.removeForce,
            clearTranslated: msg.clearTranslated,
            delayed: msg.delayed,
      });
    },
    [updateTranscriptTurn, confParticipants, drainConfVoiceQueue, heardIsEcho, registerPlayedEchoText, registerPeerFingerprint],
  );

  // Missed-turn rescue (Dec 3 catch-up, Dec 4 lag watchdog): an
  // open (heard but untranslated) turn must not be silently
  // dropped. Two triggers share this one function, so a turn is
  // translated at most once no matter how many times either fires:
  // - session end (Dec 3): a mode switch or a failure that falls
  //   back to Groq — the Dec 3 test call lost 7 turns in one
  //   burst at a restart.
  // - lag (Dec 4): the 1 s watchdog calls with onlyStaleMs while
  //   the Live session is STILL UP — the Dec 4 call's Live session
  //   transcribed for ~175 s without ever completing a turn, and
  //   no fallback engaged because the session never failed. The
  //   rescue translates the stalled turn through Groq (meaning-
  //   first, whole sentences, last two turns as context) WITHOUT
  //   tearing Live down: Live keeps running, and if its own late
  //   final arrives afterwards the turn store drops it as a
  //   duplicate. That is the seamless switch — no dropped turns,
  //   no restart gap, no user-visible break.
  // Best-effort and sequential: a Groq failure leaves the turn
  // exactly as it is today (missed), never worse; a failed claim
  // is released so a later rescue can retry it.
  const rescuePendingTurns = useCallback(
    async (peerId: string, opts?: { onlyStaleMs?: number; reason?: DiagEngineEventKind }): Promise<void> => {
      // Dec 11 hold fix round 2 (D3): NEVER rescue my own synced
      // turns. Their peerId is my own id (not in peersRef), so
      // the gone-peer sweep used to pick them up and translate
      // them into my OWN language, then sync that wrong result
      // back. The listener's phone owns the rescue for my speech
      // and syncs the final here (success sync below).
      if (peerId === myPeerIdRef.current) return;
      // Dec 12 hero fix: the rescue POST targets my CORE language
      // (myLang). When I picked a non-core language that is the
      // English fallback — rescuing would caption the turn in the
      // wrong language. Skip; the Gemini 4 retry is the recovery
      // path and the turn stays pending, never wrongly translated.
      if (!isCoreLanguageCode(myLangCodeRef.current)) return;
      const from = peersRef.current.get(peerId)?.lang ?? null;
      const to = myLangRef.current;
      // Dec 11 fix round (D2a): NO declared-language early
      // return. The old `from === to` bail meant a code-mixed
      // turn with both sides declared the same language (peer
      // speaks Hinglish, both declared English) could never be
      // rescued after an engine failure — indefinite
      // "Translating…", no failed UI, no retry. A pending
      // heard-final turn was being translated by definition,
      // whatever pair was declared; the rescue POST already
      // runs from:"auto". A missing peer record (peer left)
      // likewise still rescues — the label falls back to the
      // turn's own detected/declared language below.
      const now = Date.now();
      const staleMs = opts?.onlyStaleMs;
      const pending = transcriptTurnsRef.current.filter((t) => {
        // Stale-work cancellation: a copy of this utterance
        // already finalised (sync twin / late final) — spending a
        // provider call here only queues delay + a duplicate.
        // Per-side final (fix round 2): skip when this copy's
        // translated side already closed OR its twin finalised
        // (non-final copy, twin-finalised) — the old
        // `alreadyFinal && t.final` was dead code, since a
        // final turn is never rescuable anyway. A genuine
        // repeat's progression starts after the twin's speech
        // ended and is never skipped.
        if (utteranceRegistryRef.current.alreadyFinalForTurn(peerId, t.id, t.heard)) return false;
        if (!isRescuableHeardFinal(t, peerId, now, staleMs)) return false;
        // Dec 5: a turn whose TRANSLATED side already carries
        // interim text is still rescuable — only a FINAL
        // translation closes a turn. Before this, any non-empty
        // translated text skipped the rescue, so a turn whose
        // output transcription never carried `finished` sat
        // forever with a stale interim translation (Dec 5 call:
        // 5 heard / 2 translated) and the rescue could never
        // finish it.
        // A rescue only ever translates a COMPLETE sentence: the
        // heard side must have finalised (a pause does not split
        // a sentence — the turn stays open until its meaning
        // resolves). Staleness is measured from the heard-final,
        // not from turn creation, so a long sentence is never
        // rescued while it is still being spoken.
        return true;
      });
      // Dec 11 (E): both-sides context (last ~4 turns,
      // speaker-tagged) — a fragment resolves against the whole
      // conversation, never alone, and never only one side.
      const context = jtceContextLines(buildConversationContext(transcriptTurnsRef.current, myPeerIdRef.current));
      // Dec 11 (F) catch-up: pending rescues run in PARALLEL —
      // the old sequential for-loop made turn N's rescue wait
      // for every earlier stuck turn's fetch. The claim guard is
      // unchanged: each map callback claims its turn
      // synchronously before its first await, so the watchdog /
      // catch-up race still translates a turn at most once.
      await Promise.all(pending.map(async (turn) => {
        const labelLang = from ?? turn.detectedLang ?? turn.fromLang ?? to;
        // Dec 10 (guest-stall fix): BOUNDED rescue. A turn gets
        // at most RESCUE_MAX_ATTEMPTS rescue attempts with
        // backoff between them; a 429 parks it for a full burst
        // window. When the attempts run out the turn is marked
        // FAILED (terminal) — the old loop re-fired ~1/s per
        // stuck turn forever, tripping the guarded route's own
        // 10/min burst cap and rate-limiting itself (and the
        // engine) into 429s. A turn that already exhausted its
        // attempts is marked failed here (safety net — the
        // normal path marks it at the failing attempt itself);
        // a parked/backed-off turn is skipped until its nextAt.
        const attemptState = rescueAttemptsRef.current.get(turn.id);
        if (attemptState && attemptState.attempts >= RESCUE_MAX_ATTEMPTS) {
          updateTranscriptTurn(peerId, labelLang, { failed: true, turnId: turn.id });
          sendTurnSync(peerId, { turnId: turn.id }, { failed: true });
          rescueAttemptsRef.current.delete(turn.id);
          rescueClaimedRef.current.delete(turn.id);
          return;
        }
        if (attemptState && now < attemptState.nextAt) return;
        // First-wins claim: the watchdog and the catch-up race
        // each other (and the watchdog re-fires every second) —
        // only the first caller translates a given turn.
        if (rescueClaimedRef.current.has(turn.id)) return;
        rescueClaimedRef.current.add(turn.id);
        // This fetch is rescue attempt N for the turn (the
        // engine tail is separate and not counted here).
        const attempts = (attemptState?.attempts ?? 0) + 1;
        rescueAttemptsRef.current.set(turn.id, { attempts, nextAt: 0 });
        // Record a failed rescue attempt: backoff (or a 429
        // park), release the claim, and mark the turn FAILED
        // when the attempts run out — the terminal state that
        // ends the loop instead of spinning forever.
        const recordFailure = (status?: number, retryAfterMs?: number): void => {
          const parked = status === 429;
          if (attempts >= RESCUE_MAX_ATTEMPTS) {
            rescueAttemptsRef.current.delete(turn.id);
            rescueClaimedRef.current.delete(turn.id);
            updateTranscriptTurn(peerId, labelLang, { failed: true, turnId: turn.id });
            sendTurnSync(peerId, { turnId: turn.id }, { failed: true });
            diagRef.current?.noteEngineEvent(
              opts?.reason ?? "catch-up",
              `rescue exhausted ${attempts} attempts — turn ${turn.id} marked failed`,
              shortPeerId(peerId),
            );
          } else {
            // Astra Dec 20: visible Delayed while parked/backed
            // off; a 429 park respects retry-after (capped),
            // never re-fires into the throttled window.
            const parkMs = parked
              ? Math.min(Math.max(retryAfterMs ?? RESCUE_429_PARK_MS, 1000), 30_000)
              : RESCUE_BACKOFF_BASE_MS * 2 ** (attempts - 1);
            rescueAttemptsRef.current.set(turn.id, {
              attempts,
              nextAt: Date.now() + parkMs,
            });
            rescueClaimedRef.current.delete(turn.id);
            updateTranscriptTurn(peerId, labelLang, { delayed: true, turnId: turn.id });
            sendTurnSync(peerId, { turnId: turn.id }, { delayed: true });
            if (parked) {
              diagRef.current?.noteEngineEvent(
                opts?.reason ?? "catch-up",
                `rescue 429 — turn ${turn.id} delayed, parked ${Math.round(parkMs / 1000)}s (attempt ${attempts}/${RESCUE_MAX_ATTEMPTS})`,
                shortPeerId(peerId),
              );
            }
          }
        };
        // D6: at most RESCUE_MAX_CONCURRENT rescue POSTs in
        // flight across every peer/invocation; the claim above
        // is held while waiting, so duplicates still no-op.
        await rescueLimiterRef.current.acquire();
        // Twin may have finalised while queued on the limiter:
        // stale work is cancelled before spending the POST.
        if (utteranceRegistryRef.current.alreadyFinalForTurn(peerId, turn.id, turn.heard)) {
          rescueClaimedRef.current.delete(turn.id);
          rescueAttemptsRef.current.delete(turn.id);
          rescueLimiterRef.current.release();
          return;
        }
        // Dec 24: abort timer stays armed until the body is
        // fully read (finally below) — clearing it on headers
        // left res.json() unbounded while holding the claim +
        // a limiter slot; 3 stalled bodies leaked every rescue.
        // 14s > server worst case (3 legs x 4s) so a late
        // fallback answer is not aborted before it can land.
        const rescueCtrl = new AbortController();
        const rescueTimer = setTimeout(() => rescueCtrl.abort(), 14_000);
        try {
          let res: Response;
          try {
            // JTCE fix round 1: shared-cap quota bucket gates
            // page-originated translate spend (participants-
            // divided; speculation is permanently 0 in v4).
            if (jtceOn(jtceModeRef.current)) {
              const session = jtceSession();
              session.quota.setParticipants(Math.max(1, peersRef.current.size + 1), Date.now());
              const auth = session.quota.authorize("translate", Date.now());
              if (!auth.allowed && auth.waitMs <= 2000) {
                rescueAttemptsRef.current.set(turn.id, {
                  attempts: Math.max(0, attempts - 1),
                  nextAt: Date.now() + auth.waitMs,
                });
                rescueClaimedRef.current.delete(turn.id);
                updateTranscriptTurn(peerId, labelLang, { delayed: true, turnId: turn.id });
                diagRef.current?.noteEngineEvent("quiet-note", "jtce-vnext quota deferred rescue (bounded)", shortPeerId(peerId));
                return;
              }
              if (!auth.allowed) {
                // Q2: never park a finished turn 30 s — fall to
                // the alternate leg now (explicit degrade).
                setJtcePill("quota pressure — alternate translation leg");
                diagRef.current?.noteEngineEvent("quiet-note", "jtce-vnext quota pressure: alternate-leg rescue, no long park", shortPeerId(peerId));
              }
            }
            // Astra Dec 20 scheduler: rescue first attempt draws
            // the finals budget, retries the retry budget —
            // finals elsewhere keep priority, no speculation.
            // Dec 24: rescue goes alternate-leg FIRST
            // (OpenRouter/Gemini, probed ~1-2s both EN<->TE)
            // and bypasses the Groq scheduler — rescue queued
            // behind the 2/min retry budget was the Delayed
            // TE->EN stall. Concurrency limiter above remains.
            res = await fetch("/api/v4/translate", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              signal: rescueCtrl.signal,
              body: JSON.stringify({
                text: turn.heard, from: "auto",
                speakerLang: turn.fromLang ?? undefined, to, context,
                ...(jtceOn(jtceModeRef.current)
                  ? { jtce: jtceModeRef.current, speakerId: peerId }
                  : {}),
                alternateLeg: true, // Dec 26: rescue = Groq already failed/slow; never re-park on its 429
              }),
            });
          } catch (err) {
            // Scheduler/fetch throw = failed attempt (bound below
            // via the outer catch's recordFailure path is not
            // reachable from here, so record and return).
            diagRef.current?.noteEngineEvent(
              opts?.reason ?? "catch-up",
              `rescue fetch threw — turn ${turn.id} (${err instanceof Error && err.name === "AbortError" ? "aborted after 14s" : "network"})`,
              shortPeerId(peerId),
            );
            recordFailure();
            return;
          }
          if (!res.ok) {
            // Dec 9 (phone-test #2, P0): a dead rescue is
            // diagnosable, not silent — the Dec 9 call showed
            // zero lag-rescue/catch-up successes with 8 lags and
            // no trace of any attempt. The claim is still
            // released so a later rescue can retry — within the
            // bound (recordFailure), never 1/s forever.
            diagRef.current?.noteEngineEvent(
              opts?.reason ?? "catch-up",
              `rescue fetch failed — turn ${turn.id} via /api/v4/translate HTTP ${res.status}`,
              shortPeerId(peerId),
            );
            const retryAfterMs =
              parseRetryAfterMs(res.headers?.get?.("retry-after")) ??
              parseRetryAfterMs(
                await res.clone().json().catch(() => null),
              ) ??
              undefined;
            recordFailure(res.status, retryAfterMs);
            return;
          }
          const data = (await res.json()) as { translated?: unknown; via?: string };
          const translated = typeof data?.translated === "string" ? data.translated.trim() : "";
          // Dec 6: the route reports which leg served the rescue
          // — a fallback leg is said plainly, like everywhere else.
          // V4 (Dec 8): the B→D chain reports "groq-b" (primary —
          // clears the notice) or "openrouter-d" (fallback).
          if (data.via === "groq-b" || data.via === "openrouter-d" || data.via === "gemini-lite") {
            showLegNotice("translate", data.via);
          }
          if (!translated) {
            diagRef.current?.noteEngineEvent(
              opts?.reason ?? "catch-up",
              `rescue empty translation — turn ${turn.id} via /api/v4/translate`,
              shortPeerId(peerId),
            );
            // Dec 10: an empty rescue answer is a failed
            // attempt (same bound as an HTTP failure), not a
            // free retry next second.
            recordFailure();
            return;
          }
          // Dec 5: the turn may have closed via Live while the
          // fetch was in flight (its own late final arrived) —
          // re-check the live turn BY ID before writing, so the
          // rescue result never lands on the NEXT open turn as a
          // mis-pairing (FIFO pairing keys on the open turn, and
          // the open turn is now a different sentence).
          const rescueGateway = validateTranslatedText(translated, {
            isFinal: true,
            targetLang: to,
          });
          if (rescueGateway.action !== "pass") {
            diagRef.current?.noteEngineEvent(
              opts?.reason ?? "catch-up",
              `rescue final rejected by validation gateway (${rescueGateway.reasons.join(",")}) — turn ${turn.id}`,
              shortPeerId(peerId),
            );
            recordFailure();
            return;
          }
          const liveTurn = transcriptTurnsRef.current.find((t) => t.id === turn.id);
          // Astra Dec 20: a rescue final reconciles a row the
          // watchdog already marked failed — late final wins,
          // idempotently (store drops exact re-deliveries).
          if (!liveTurn || (liveTurn.final && !liveTurn.failed)) {
            // V5 Phase 3 (§7.7 OBS-1): the rescue POST was
            // wasted — the engine's own translation landed while
            // the fetch was in flight. Counted, never hidden;
            // visible in diagnostics via the hook (`v5.
            // rescueWastedPosts`) and this engine event.
            rescueWastedPostsRef.current += 1;
            diagRef.current?.noteEngineEvent(
              opts?.reason ?? "catch-up",
              `wasted rescue POST — turn ${turn.id} already final (${rescueWastedPostsRef.current} total)`,
              shortPeerId(peerId),
            );
            // Dec 10: the turn closed — its rescue state is
            // moot. Release the claim and clear the attempts so
            // a later reopen (per-turn retry) starts clean.
            rescueAttemptsRef.current.delete(turn.id);
            rescueClaimedRef.current.delete(turn.id);
            // D3: re-sync the terminal state — the speaker's
            // copy may still be stuck "Translating…" if the
            // original final sync was lost. Idempotent by id.
            if (liveTurn && liveTurn.translated.trim()) {
              sendTurnSync(peerId, { turnId: turn.id }, {
                heard: liveTurn.heard,
                heardFinal: true,
                translated: liveTurn.translated,
                translatedFinal: true,
              });
            } else if (liveTurn && liveTurn.failed) {
              sendTurnSync(peerId, { turnId: turn.id }, { failed: true });
            }
            return;
          }
          const dropped = updateTranscriptTurn(peerId, labelLang, {
            translated,
            translatedFinal: true,
            servedBy: typeof data.via === "string" ? data.via : "rescue",
            // Dec 9: write BY TURN ID — the re-check above proved
            // this turn is still open, and the id pins the result
            // to it instead of FIFO (which would mis-pair it onto
            // the oldest open turn if another turn opened while
            // the fetch was in flight).
            turnId: turn.id,
          });
          if (!dropped) {
            // Dec 11 hold fix round 2 (D3): rescue SUCCESS syncs
            // to the speaker's phone, like failure always did —
            // without this the speaker's copy stayed
            // "Translating…" forever (or got wrong-direction
            // rescued by the gone-peer sweep). Heard rides along
            // so the speaker copy is complete even if the heard
            // sync was throttled/lost.
            sendTurnSync(peerId, { turnId: turn.id }, {
              heard: turn.heard,
              heardFinal: true,
              translated,
              translatedFinal: true,
            });
            diagRef.current?.noteTranslated(translated, true, shortPeerId(peerId), turn.id);
            diagRef.current?.noteEngineEvent(
              opts?.reason ?? "catch-up",
              turn.heard.slice(0, 60),
              shortPeerId(peerId),
            );
          }
          // Dec 10: the turn closed — release the claim and
          // clear the attempts (same as the wasted-POST path).
          rescueAttemptsRef.current.delete(turn.id);
          rescueClaimedRef.current.delete(turn.id);
        } catch (err) {
          /* Dec 9 (P0): a rescue that throws (abort, network)
             is logged, not swallowed — a hung route releases
             the claim for a later retry, but the attempt must
             leave a trace or the next diagnosis cannot tell a
             dead rescue from a rescue that never ran. */
          diagRef.current?.noteEngineEvent(
            opts?.reason ?? "catch-up",
            `rescue fetch threw — turn ${turn.id} via /api/v4/translate (${err instanceof Error && err.name === "AbortError" ? "aborted after 14s" : "network"})`,
            shortPeerId(peerId),
          );
          // Dec 10: a throw is a failed attempt (same bound as
          // an HTTP failure), not a free retry next second.
          recordFailure();
        } finally {
          clearTimeout(rescueTimer);
          rescueLimiterRef.current.release();
        }
      }));
    },
    [sendTurnSync, showLegNotice, updateTranscriptTurn],
  );

  // Missed-turn catch-up (Dec 3): when a Live session ends — a
  // mode switch across the text/spoken boundary, or a failure
  // that falls back to Groq — its open turns are rescued through
  // the shared path above (same claim guard, same context).
  const catchUpPendingTurns = useCallback(
    async (peerId: string): Promise<void> => {
      await rescuePendingTurns(peerId, { reason: "catch-up" });
    },
    [rescuePendingTurns],
  );

  // Lag watchdog (Dec 4): runs on the 1 s call timer. A Live
  // session that is alive but stalled — transcribing without ever
  // completing a turn — never trips the stall watchdog (ANY server
  // message resets it) and never fires onFailure, so the Groq
  // fallback never engages. This is the seamless switch: stale
  // heard-final turns are rescued through Groq while Live keeps
  // running. Only peers whose Live session is up are rescued
  // (Groq-active peers translate their own turns in ~1–2 s and
  // fail fast on their own budget; Call only has no session to
  // stall — Text only does, under V4; see below).
  // V4 (Dec 8, QA BUG-1): V4 peers carry rec.v4, never rec.live
  // (only the undispatched startLiveFor sets it), so the loop
  // above skipped every V4 peer and a stalled V4 translation was
  // never rescued in-call. A V4 session is a live session for
  // this purpose — include it, with the same 6 s rescue.
  // V4 (Dec 8, QA BUG-1, mode gate): the old gate also excluded
  // Text-only because it had no Live session to stall. Under V4
  // it does — maybeStartTranslatorFor starts a V4 session in
  // Text-only too (translation on, speakTranslation off), and a
  // stalled text-mode turn is the same dropped turn as in
  // Translated mode, so the watchdog now runs there as well.
  // Call-only starts no translator session at all
  // (maybeStartTranslatorFor / startV4For both return early in
  // "call") — but Dec 11 fix round (D2b): the rescue sweep
  // itself is ENGINE- and MODE-INDEPENDENT. A heard-final turn
  // left pending by a mode switch / fail-over / 429 park must
  // reach translation, failed UI, or retry in bounded time
  // whatever engine (or none) is currently up; the old
  // `rec.live || rec.v4` gate meant a parked rescue never
  // re-fired after fail-over to Groq (rec.v4 = null) and the
  // turn spun in "Translating…" indefinitely. The sweep only
  // POSTs when a stale heard-final turn actually exists, so
  // running it in call mode costs nothing when there is
  // nothing pending.
  useEffect(() => {
    if (screen !== "calling" || callState !== "connected") {
      // Reset the once-per-call skip log when not in a call.
      watchdogCallModeLoggedRef.current = false;
      return;
    }
    // V5 Phase 3 (§7.7): in Call only there is no translator —
    // logged once per call. D2b: the rescue sweep below still
    // runs (pending heard-finals only; no pending = no POST).
    if (voiceModeRef.current === "call" && !watchdogCallModeLoggedRef.current) {
      watchdogCallModeLoggedRef.current = true;
      diagRef.current?.noteEngineEvent(
        "lag-rescue",
        "watchdog: call mode, no translator — rescue sweep for pending turns only",
        "—",
      );
    }
    // Dec 20 stale-"Translating…" watchdog: interim/heard-final
    // turns with no patch activity reach a bounded terminal
    // state (promote+rescue, close on shown text, or failed) —
    // never infinite, on either phone (own synced copies too).
    {
      const nowMs = Date.now();
      for (const t of [...transcriptTurnsRef.current]) {
        // One utterance, one watchdog owner: a sync copy whose
        // canonical utterance already finalised locally needs no
        // stale action (the feed merges it into the local row).
        if (
          t.id.startsWith("sync-") && t.canonicalId &&
          transcriptTurnsRef.current.some(
            (o) => o !== t && o.peerId === t.peerId && o.canonicalId === t.canonicalId && o.final,
          )
        ) continue;
        const ownsRescue =
          t.peerId !== myPeerIdRef.current && !t.id.startsWith("sync-");
        const action = staleTurnAction(t, {
          nowMs,
          lastActivityAt: turnActivityAtRef.current.get(t.id) ?? t.at,
          ownsRescue,
        });
        if (action === "none") continue;
        diagRef.current?.noteEngineEvent(
          "lag-rescue",
          `stale watchdog: turn ${t.id} ${action} (heardFinal=${t.heardFinal === true}, idle ${Math.round((nowMs - (turnActivityAtRef.current.get(t.id) ?? t.at)) / 1000)}s)`,
          shortPeerId(t.peerId),
        );
        if (action === "delayed") {
          updateTranscriptTurn(t.peerId, t.fromLang, { delayed: true, turnId: t.id });
          if (ownsRescue) sendTurnSync(t.peerId, { turnId: t.id }, { delayed: true });
        } else if (action === "promote-and-rescue") {
          updateTranscriptTurn(t.peerId, t.fromLang, {
            heard: t.heard, heardFinal: true, turnId: t.id,
          });
          sendTurnSync(t.peerId, { turnId: t.id }, { heard: t.heard, heardFinal: true });
          void rescuePendingTurns(t.peerId, { reason: "lag-rescue" });
        } else if (action === "close-shown") {
          updateTranscriptTurn(t.peerId, t.fromLang, {
            translated: t.translated, translatedFinal: true, turnId: t.id,
          });
          if (ownsRescue) {
            sendTurnSync(t.peerId, { turnId: t.id }, {
              heard: t.heard, heardFinal: true,
              translated: t.translated, translatedFinal: true,
            });
          }
        } else {
          rescueAttemptsRef.current.delete(t.id);
          rescueClaimedRef.current.delete(t.id);
          updateTranscriptTurn(t.peerId, t.fromLang, { failed: true, turnId: t.id });
          if (ownsRescue) sendTurnSync(t.peerId, { turnId: t.id }, { failed: true });
        }
      }
    }
    for (const rec of peersRef.current.values()) {
      if (!rec.live && !rec.v4) {
        // §7.7: a session that is GONE while one of its turn
        // records is still open past the 6 s stall threshold is
        // an escalation, not a silent skip — the session died
        // without terminating its turn (end() terminates open
        // records as dropped-stale, so a stale open record with
        // no session means the session vanished mid-turn).
        for (const { peerId, record } of v5TurnRecordsRef.current.values()) {
          if (peerId !== rec.id || record.outcome) continue;
          if (Date.now() - record.createdAt <= LAG_RESCUE_MS) continue;
          if (watchdogStaleTurnsNotedRef.current.has(record.turnId)) continue;
          watchdogStaleTurnsNotedRef.current.add(record.turnId);
          setPeerTranslationState(rec.id, "degraded", "session-lost", "v4");
          diagRef.current?.noteEngineEvent(
            "lag-rescue",
            `watchdog: turn ${record.turnId} stale ${Math.floor((Date.now() - record.createdAt) / 1000)}s with no session — escalated`,
            shortPeerId(rec.id),
          );
        }
      }
      // D2b: rescue regardless of which engine is up (live /
      // v4 / groq / none) — a parked/backed-off rescue re-fires
      // here when its park expires, bounded by attempts.
      void rescuePendingTurns(rec.id, { onlyStaleMs: LAG_RESCUE_MS, reason: "lag-rescue" });
    }
    // D2b: pending turns whose peer record is already gone
    // (peer left mid-rescue) are swept too.
    {
      const swept = new Set<string>();
      for (const t of transcriptTurnsRef.current) {
        // D3: my own synced turns are never swept (wrong
        // direction) — the listener rescues and syncs back.
        if (t.peerId === myPeerIdRef.current) continue;
        if (peersRef.current.has(t.peerId) || swept.has(t.peerId)) continue;
        if (!isRescuableHeardFinal(t, t.peerId, Date.now(), LAG_RESCUE_MS)) continue;
        swept.add(t.peerId);
        void rescuePendingTurns(t.peerId, { onlyStaleMs: LAG_RESCUE_MS, reason: "lag-rescue" });
      }
    }
    // V5 Phase 3 (§7.7): the watchdog watches TURN RECORDS too,
    // not only heard-finals — a record with no terminal outcome
    // for 6 s is a stall even when no transcript turn exists for
    // it yet (the turn never produced heard text). Diagnosed
    // once per turn; the rescue above still fires for the
    // transcript turns that do exist.
    for (const { peerId, record } of v5TurnRecordsRef.current.values()) {
      if (record.outcome) continue;
      if (Date.now() - record.createdAt <= LAG_RESCUE_MS) continue;
      if (watchdogStaleTurnsNotedRef.current.has(record.turnId)) continue;
      watchdogStaleTurnsNotedRef.current.add(record.turnId);
      diagRef.current?.noteEngineEvent(
        "lag-rescue",
        `watchdog: turn ${record.turnId} no terminal event in ${Math.floor((Date.now() - record.createdAt) / 1000)}s`,
        shortPeerId(peerId),
      );
    }
    // Runs once a second on the call timer; rescuePendingTurns
    // claims each turn, so re-fires are no-ops.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [elapsed]);

  // Speaker label for one participant id — the same Host /
  // Guest 1 / Guest 2 names as the participants card.
  const peerLabel = useCallback(
    (peerId: string): string => {
      const p = participants.find((q) => q.id === peerId);
      if (!p) return "Peer";
      if (p.isMe) return "You";
      if (p.name) return p.displayName;
      if (p.isHost) return "Host";
      const guests = participants.filter((q) => !q.isMe && !q.isHost);
      return `Guest ${guests.findIndex((q) => q.id === p.id) + 1}`;
    },
    [participants],
  );

  // Speaker label for one transcript turn — the same Host / Guest 1
  // / Guest 2 names as the participants card. Shared by the
  // translation card and the feed, so the two never disagree.
  const turnLabel = useCallback(
    (t: TranscriptTurn): string => {
      const p = participants.find((q) => q.id === t.peerId);
      // Dec 9: the label falls back to the DETECTED language
      // (what was actually spoken), never the declared one.
      if (!p) {
        const lang = t.detectedLang ?? t.fromLang;
        return lang ? LANG_NAME[lang] : "Peer";
      }
      return peerLabel(t.peerId);
    },
    [participants, peerLabel],
  );

  // Dec 9 (P2, side-by-side): the transcript's own guest
  // numbering — ALL non-host participants in roster order,
  // INCLUDING me when I am a guest. The participants card
  // numbers guests excluding me (peerLabel), so in a group call
  // the transcript's GUEST N can differ from the roster card's
  // by the me-offset; in a 1:1 call they are identical (the
  // non-host side is always GUEST 1). The transcript numbering
  // is the one that matters here: a turn's chip must say which
  // SIDE spoke, and "You" alone does not say whether I am the
  // host or a guest.
  const transcriptGuests = useMemo(
    () => participants.filter((p) => !p.isHost),
    [participants],
  );
  /** Role name for a turn's chip / lane — HOST, GUEST 1… —
   * never bare "You". A turn whose peer left the roster reads
   * PEER (honest, not a guessed name). */
  const turnRoleLabel = useCallback(
    (t: TranscriptTurn): string => {
      const p = participants.find((q) => q.id === t.peerId);
      if (!p) return "PEER";
      if (p.isHost) return "HOST";
      const idx = transcriptGuests.findIndex((q) => q.id === p.id);
      return `GUEST ${idx + 1}`;
    },
    [participants, transcriptGuests],
  );
  /** Which lane a turn belongs to: the host's lane (right) or
   * the guests' lane (left). */
  const turnLane = useCallback(
    (t: TranscriptTurn): "host" | "guest" => {
      const p = participants.find((q) => q.id === t.peerId);
      return p?.isHost ? "host" : "guest";
    },
    [participants],
  );

  // Time a turn was spoken (Dec 2, user: track who spoke what,
  // and when): the phone's local time, e.g. 11:24 AM. Shown on
  // every feed row beside the speaker label.
  const formatTurnTime = (at: number): string =>
    new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

  // P1-4 (Dec 3): numbers, amounts, dates and times stand out
  // in translated text — a price, a date or a time is the part
  // of a sentence you must not misread. One capturing group, so
  // String.split returns [plain, match, plain, match, …] and the
  // odd segments are bolded. Alternation order matters: times
  // before plain numbers ("3:00 p.m." must match whole, not as
  // a bare "3"), amounts before numbers ("$5,000" whole).
  const RICH_TEXT_RE =
    /([$₹€£]\s?\d[\d,]*(?:\.\d+)?|\d{1,2}:\d{2}\s*(?:a\.?m\.?|p\.?m\.?)?|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\d[\d,]*(?:\.\d+)?)/gi;
  const renderRichText = (text: string): React.ReactNode =>
    text.split(RICH_TEXT_RE).map((part, i) =>
      i % 2 === 1 ? <strong key={i}>{part}</strong> : part,
    );

  // Feed view toggle (Dec 2): All (the whole session) vs Last 5
  // minutes (the quick view). Shared by the side panel and the
  // phone slide-over, so the two can never drift apart. Switching
  // the view refreshes the clock, so "Last 5 minutes" is always
  // measured from now, not from the last 30 s tick.
  const renderFeedFilterToggle = () => (
    <div className="btn-group btn-group-sm" role="group" aria-label="Feed view">
      <button
        type="button"
        data-testid="feed-filter-all"
        className={`btn ${feedFilter === "all" ? "btn-success" : "btn-outline-secondary"}`}
        aria-pressed={feedFilter === "all"}
        onClick={() => { setFeedFilter("all"); setFeedNow(Date.now()); }}
      >
        All
      </button>
      <button
        type="button"
        data-testid="feed-filter-recent"
        className={`btn ${feedFilter === "recent" ? "btn-success" : "btn-outline-secondary"}`}
        aria-pressed={feedFilter === "recent"}
        onClick={() => { setFeedFilter("recent"); setFeedNow(Date.now()); }}
      >
        Last 5 minutes
      </button>
    </div>
  );

  // Conversation repair (Dec 2, portfolio review §A): three
  // small controls per finished turn — Repeat, Original, Ask to
  // clarify. No new screen, no new mode, no history. They live
  // on each feed row and on the live caption's latest turn.
  // A Live voice-over playing or waiting (any session — the
  // aggregate liveState covers group calls) disables Repeat, so
  // a repeat can never talk over or cut off a newer turn.
  const voiceOverBusy = liveState === "speaking" || translationQueued;

  const repeatTurn = useCallback(
    (turn: TranscriptTurn) => {
      // Repeat is a LOCAL re-speak of the translated text via
      // speechSynthesis — it never enters the Live FIFO queue
      // (cap 3), so it cannot overflow it. A Live voice-over
      // starting cancels any repeat in progress (see
      // onTurnPlayed), so the two never overlap.
      if (liveState === "speaking" || translationQueued) return;
      if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
      const text = turn.translated.trim();
      if (!text) return;
      try {
        const synth = window.speechSynthesis;
        // T2: JTCE mode never cancels another voice; legacy
        // second-tap restart unchanged when JTCE off.
        if (!jtceOn(jtceModeRef.current)) synth.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = LANG_BCP47[myLang];
        u.volume = TRANSLATION_TTS_VOLUME;
        u.rate = 1;
        u.pitch = 1;
        const repeatId = `repeat-${turn.id}-${Date.now()}`;
        registerPlayedEchoText(text, "repeat", {
          speakerId: turn.peerId, turnKey: `${turn.peerId}|${turn.id}`,
        });
        const waitMs = jtceScheduleVoice(repeatId, text, Date.now());
        if (waitMs === null) return;
        let repeatStarted = false;
        u.onstart = () => {
          repeatStarted = true;
          jtceVoiceSounded(repeatId);
          setVoiceOverSource("synth", true);
          setAudibleVoiceOverSource("synth", true);
        };
        u.onend = () => setVoiceOverSource("synth", false);
        u.onerror = () => {
          if (!repeatStarted) jtceReleaseVoice(repeatId);
          setVoiceOverSource("synth", false);
        };
        // T1/T2: actually await the scheduler wait.
        window.setTimeout(() => synth.speak(u), waitMs);
      } catch {
        /* repeat is a nicety, never a blocker */
      }
      diagRef.current?.noteRepair("repeat", shortPeerId(turn.peerId));
    },
    [liveState, myLang, registerPlayedEchoText, setAudibleVoiceOverSource, setVoiceOverSource, translationQueued, jtceScheduleVoice, jtceReleaseVoice, jtceVoiceSounded],
  );

  const toggleOriginal = useCallback(
    (turn: TranscriptTurn) => {
      // The heard line is already visible on every row and on
      // the caption — this toggle lets the recipient hide it to
      // focus on the translation, or bring it back to compare
      // word-for-word when the translation is unclear.
      const wasHidden = originalHidden.has(turn.id);
      setOriginalHidden((prev) => {
        const next = new Set(prev);
        if (next.has(turn.id)) next.delete(turn.id);
        else next.add(turn.id);
        return next;
      });
      if (wasHidden) diagRef.current?.noteRepair("show-original", shortPeerId(turn.peerId));
    },
    [originalHidden],
  );

  const askClarify = useCallback((turn: TranscriptTurn) => {
    // To THAT peer only — in a group call the other peers never
    // see it. Best-effort: if their data channel is down the
    // request cannot be delivered, but the attempt is still
    // recorded (the wire itself is untestable in the VM).
    const rec = peersRef.current.get(turn.peerId);
    const msg: ClarifyMessage = {
      type: "clarify",
      from: myPeerIdRef.current ?? "",
      turnId: turn.id,
    };
    try {
      if (rec?.dataConn?.open) rec.dataConn.send(msg);
    } catch {
      /* closed mid-send */
    }
    setLastClarifySent({ to: turn.peerId, turnId: turn.id, at: Date.now() });
    diagRef.current?.noteRepair("ask-clarify", shortPeerId(turn.peerId));
  }, []);

  // The feed keeps the WHOLE session (Dec 2, user: the feed was
  // losing turns): every turn from call start until the call
  // ends. There used to be a 5-minute trim here (a finished line
  // vanished 5 minutes after it was spoken) — in a real
  // conversation that cut the history mid-call, so nobody could
  // follow what was said before. The transcript is memory-only
  // and wiped when the call ends, so keeping the full session
  // costs nothing persistent. Call only has no translation, so
  // the feed is empty there.
  // "Last 5 minutes" is a VIEW, not a trim (Dec 2, user): the
  // feed keeps everything, and the filter shows only what was
  // said in the last 5 minutes — the quick view for tracking
  // what was just said, timestamps included. An unfinished turn
  // always shows (its speaker hasn't finished yet) — Dec 9
  // (P2) it renders in-lane as the interim row, and the live
  // caption is retired, so the same turn never shows twice.
  const FEED_RECENT_MS = 5 * 60 * 1000;
  const [feedFilter, setFeedFilter] = useState<"all" | "recent">("all");
  const [feedNow, setFeedNow] = useState(() => Date.now());
  const feedTurns = useMemo(() => {
    // Dec 16: switching to Original voice must NOT clear or hide
    // the held transcript — turns already read stay on screen in
    // every mode; Original only stops new translation.
    // Dec 9 (P2, side-by-side): the P1-5 exclusion is GONE —
    // the latest open turn no longer lives in the live caption
    // only; it renders in-lane as the interim row (§4.4), and
    // when it finalises it stays in place as a finalised turn
    // (same node, same key — never rendered twice). The
    // "both lines or translating spinner" gating stays.
    const turns = transcriptTurns;
    // Dec 9 (V5 seamless fix): a turn is not shown until BOTH
    // lines exist (or the heard line with a translating spinner)
    // — a final turn with no translation and no same-language
    // flag is hidden, never paired with another turn's text.
    // Dec 20: split-utterance final+LIVE duplicates merge to
    // one card (dedupeFeedTurns) — never two cards, one still
    // Translating, for the same overlapping speech.
    const ready = dedupeFeedTurns(turns.filter((t) => turnFeedState(t) !== "hidden"));
    if (feedFilter === "all") return ready;
    const recentMs =
      (window as unknown as { __BHASHACALL_TEST__?: { feedRecentMs?: number } })
        .__BHASHACALL_TEST__?.feedRecentMs ?? FEED_RECENT_MS;
    // An open turn is never filtered out (the interim row is
    // always live); a finalised turn leaves the recent view
    // after 5 minutes.
    return ready.filter((t) => !t.final || feedNow - t.at < recentMs);
  }, [transcriptTurns, feedNow, voiceMode, feedFilter]);

  // The "Last 5 minutes" view ages turns out on its own: a 30 s
  // tick re-renders so a line that crossed the 5-minute mark
  // leaves the filtered view even while nobody speaks. (The full
  // session is never trimmed — only this view is time-filtered.)
  useEffect(() => {
    if (screen !== "calling") return;
    const id = window.setInterval(() => setFeedNow(Date.now()), 30000);
    return () => window.clearInterval(id);
  }, [screen]);

  // Dec 10 (phone-test-3, Item 3): the follow rule is "the user
  // hasn't scrolled away", not "within 120px of the bottom".
  // The 120px window was smaller than one turn (~140px), so a
  // user who NEVER scrolled fell behind on the first overflowing
  // turn and never recovered — the effect itself set behind=true
  // because the new turn had pushed the bottom 139px away, and
  // every later turn only pushed it further. The newest turn sat
  // below the fold behind the pill, which is exactly the user's
  // "latest timestamp rolling up" complaint. Now the effect
  // scrolls whenever transcriptBehind is false, and behind is
  // owned only by the user's own scrolling (onScroll below) and
  // the pill tap — a deliberate scroll-up still holds the feed
  // still, but merely watching never falls behind.
  const transcriptScrollRef = useRef<HTMLDivElement | null>(null);
  // Dec 26 person boxes: one rolling scroll area per assigned
  // person — a turn only ever scrolls its speaker's own box.
  const personScrollRefs = useRef(new Map<string, HTMLDivElement>());
  const transcriptRafRef = useRef<number | null>(null);
  const [transcriptBehind, setTranscriptBehind] = useState(false);
  const isTranscriptNearBottom = useCallback((): boolean => {
    const els = [...personScrollRefs.current.values()];
    if (els.length === 0) {
      const el = transcriptScrollRef.current;
      if (!el) return true;
      return el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    }
    return els.every((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 120);
  }, []);
  const scrollTranscriptToLive = useCallback((): void => {
    const els = [...personScrollRefs.current.values()];
    const targets = els.length > 0 ? els : transcriptScrollRef.current ? [transcriptScrollRef.current] : [];
    // Smooth rolling only when already near the bottom; a new
    // final pins instantly so the latest turn is never below fold.
    const near = isTranscriptNearBottom();
    for (const el of targets) {
      if (near) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      else el.scrollTop = el.scrollHeight;
    }
    setTranscriptBehind(false);
  }, [isTranscriptNearBottom]);
  const prevFeedCountsRef = useRef({ finalCount: 0, turnCount: 0 });
  useEffect(() => {
    if (transcriptRafRef.current !== null) {
      cancelAnimationFrame(transcriptRafRef.current);
    }
    transcriptRafRef.current = requestAnimationFrame(() => {
      transcriptRafRef.current = null;
      // Dec 11 hold round: a new final/turn always pins to live
      // (latest never left below the fold behind an old card);
      // interim growth respects a deliberate scroll-up.
      const finalCount = transcriptTurns.filter((t) => t.final).length;
      const should = shouldAutoScrollFeed({
        behind: transcriptBehind,
        prevFinalCount: prevFeedCountsRef.current.finalCount,
        finalCount,
        prevTurnCount: prevFeedCountsRef.current.turnCount,
        turnCount: transcriptTurns.length,
      });
      prevFeedCountsRef.current = { finalCount, turnCount: transcriptTurns.length };
      if (should) {
        scrollTranscriptToLive();
      }
    });
    return () => {
      if (transcriptRafRef.current !== null) {
        cancelAnimationFrame(transcriptRafRef.current);
        transcriptRafRef.current = null;
      }
    };
  }, [transcriptTurns, transcriptBehind, scrollTranscriptToLive]);

  // The repair controls for one finished turn (Dec 2) — shared
  // by the feed rows and the live caption's latest turn, so the
  // two can never drift apart. Repeat is a LOCAL re-speak via
  // speechSynthesis (not the Live voice-over), so P2-1 (Dec 3)
  // shows it in every translation mode — Read translation
  // included, where hearing the line again is just as useful.
  // Original and Ask to clarify in every mode with translation.
  const renderRepairButtons = (turn: TranscriptTurn, prefix: string) => {
    if (!turn.final) return null;
    return (
      <div className="d-flex gap-1 mt-1 flex-wrap">
        {voiceMode !== "call" && turn.translated && (
          <button
            type="button"
            className="btn btn-sm btn-outline-secondary py-0 px-1"
            data-testid={`${prefix}-repeat-btn`}
            data-turn-id={turn.id}
            disabled={voiceOverBusy}
            onClick={() => repeatTurn(turn)}
          >
            ↻ Repeat
          </button>
        )}
        {turn.heard && (
          <button
            type="button"
            className="btn btn-sm btn-outline-secondary py-0 px-1"
            data-testid={`${prefix}-original-btn`}
            data-turn-id={turn.id}
            aria-pressed={!originalHidden.has(turn.id)}
            onClick={() => toggleOriginal(turn)}
          >
            {originalHidden.has(turn.id) ? "Show original" : "Original"}
          </button>
        )}
        <button
          type="button"
          className="btn btn-sm btn-outline-secondary py-0 px-1"
          data-testid={`${prefix}-clarify-btn`}
          data-turn-id={turn.id}
          onClick={() => askClarify(turn)}
        >
          Ask to clarify
        </button>
      </div>
    );
  };

  // Dec 9 (P2, side-by-side): THE transcript panel — the
  // call's dominant region, replacing the translation card
  // (big caption + 240px history strip), the desktop side
  // panel and the phone slide-over drawer. One rendering, one
  // store, never two surfaces that can drift. Dec 10
  // (reference layout): the turns render as chat cards —
  // guest left / host right, each with its own speaker chip
  // ("Guest 1 · 9:14 AM" + language badge) instead of the
  // retired pinned lane header; bottom-append + auto-scroll
  // (the rAF follow effect below) is what "rolling" means.
  // An open turn renders as the interim row (dashed, ● LIVE,
  // same node/key as the final turn it becomes — no remount,
  // no duplicate). Exactly 2 lines per turn via
  // twoLineFeedLines. `translated-caption` lives on exactly
  // ONE node: the latest open turn's live line when one
  // exists, else the zero-turn listening placeholder (the old
  // fallback chain) — the suite tests that read it
  // (session.spec.ts 4, 6) keep passing.
  const renderTranscriptPanel = () => {
    const host = participants.find((p) => p.isHost) ?? null;
    const openTurns = feedTurns.filter((t) => !t.final);
    const liveInterim = openTurns.length > 0 ? openTurns[openTurns.length - 1] : null;
    const listeningLine =
      translatedCaption ||
      (speakingLabel
        ? `Listening to ${speakingLabel}…`
        : audioConnected && mediaFlowing
          ? "Listening…"
          : "Waiting for audio…");
    // Dec 26 (user screenshot): ONE BIG BOX PER ASSIGNED PERSON.
    // Each box holds ONLY that person's voice/text — their turns
    // roll inside their own box and never appear in anyone
    // else's. The old layout (tiny participant tiles + one mixed
    // feed sliver + banner + invite card) left the conversation
    // a strip; now the boxes ARE the window. A turn whose
    // speaker left the roster gets its own honest "Peer" box,
    // never folded into another person's box.
    type PersonBox = {
      id: string;
      label: string;
      initials: string;
      color: string;
      langName: string | null;
      speaking: boolean;
      muted: boolean;
      isMe: boolean;
      isHost: boolean;
      awayKind: "away" | "no-audio" | null;
      turns: TranscriptTurn[];
    };
    const boxes: PersonBox[] = participants.map((p) => ({
      id: p.id,
      label: p.name ? p.displayName : p.isMe ? (p.isHost ? "You (Host)" : "You") : peerLabel(p.id),
      initials: p.initials,
      color: p.color,
      langName: participantLanguageName(p.langCode, p.lang),
      speaking: p.speaking,
      muted: p.muted,
      isMe: p.isMe,
      isHost: p.isHost,
      awayKind: p.awayKind,
      turns: feedTurns.filter((t) => t.peerId === p.id),
    }));
    const orphanTurns = feedTurns.filter((t) => !participants.some((p) => p.id === t.peerId));
    if (orphanTurns.length > 0) {
      boxes.push({
        id: "__peer__",
        label: "Peer",
        initials: "P",
        color: "#64748b",
        langName: null,
        speaking: false,
        muted: false,
        isMe: false,
        isHost: false,
        awayKind: null,
        turns: orphanTurns,
      });
    }
    // The listening placeholder lives in the first other
    // person's box (never mine) so `translated-caption` stays
    // exactly one node and the empty state reads where their
    // words will land.
    const listeningBoxId = (boxes.find((b) => !b.isMe) ?? boxes[0])?.id;

    const renderTurn = (t: TranscriptTurn) => {
      const heardLang = turnBadgeLang(t);
      const lines = twoLineFeedLines(t, heardLang ? LANG_NAME[heardLang] : "");
      const translating = turnFeedState(t) === "translating";
      const delayed = turnFeedState(t) === "delayed";
      const failed = turnFeedState(t) === "failed";
      const lane = turnLane(t);
      const isInterim = !t.final;
      const isLiveLine = liveInterim !== null && t.id === liveInterim.id;
      const showHeard = showOriginal && !originalHidden.has(t.id);
      const role = turnRoleLabel(t);
      const speakerParticipant = participants.find((q) => q.id === t.peerId) ?? null;
      const cardLabel = speakerParticipant?.name
        ? speakerParticipant.displayName
        : lane === "host"
          ? host?.isMe
            ? "You (Host)"
            : "Host"
          : role === "PEER"
            ? "Guest"
            : role.charAt(0) + role.slice(1).toLowerCase();
      return (
        <article
          key={t.id}
          className={`ref-turn ref-turn-${lane}${isInterim ? " ref-turn-live" : ""}`}
          data-testid={isInterim ? "feed-turn-interim" : "feed-turn"}
          data-turn-id={t.id}
          data-speaker={lane}
          data-speaker-id={t.peerId}
        >
          <div className="ref-turn-body">
            <div className="ref-turn-head">
              <span data-testid="feed-turn-label">
                {cardLabel} · {formatTurnTime(t.at)}
                {isInterim && <span className="live-badge"> ● LIVE</span>}
                {translating ? " …" : ""}
              </span>
              <span className="ref-lang-badge">{heardLang ? heardLang.toUpperCase() : "—"}</span>
            </div>
            {lines[0] && showHeard && (
              <div
                className="ref-bubble ref-bubble-heard"
                data-testid={isLiveLine ? "heard-caption" : "feed-turn-heard"}
              >
                {lines[0]}
              </div>
            )}
            {lines[1] ? (
              <div
                className="ref-bubble ref-bubble-translated"
                data-testid={isLiveLine ? "translated-caption" : "feed-turn-text"}
              >
                <span className="ref-bubble-translate-icon" aria-hidden="true">
                  A अ
                </span>
                <span>{renderRichText(lines[1])}</span>
              </div>
            ) : translating || delayed ? (
              <div
                className="ref-bubble ref-bubble-translated"
                data-testid={delayed ? "feed-turn-delayed" : isLiveLine ? "translated-caption" : "feed-turn-text"}
              >
                {delayed ? "Delayed — retrying…" : "Translating…"}
                <span role="status" aria-label={delayed ? "Translation delayed, retrying" : "Still translating"} />
              </div>
            ) : null}
            {failed && (
              <div
                className="ref-bubble ref-bubble-translated ref-bubble-failed"
                data-testid="feed-turn-failed"
                data-turn-id={t.id}
              >
                {lines[1]
                  ? "Translation may be incomplete — tap to retry"
                  : "Translation unavailable — tap to retry"}
                {t.peerId !== myPeerIdRef.current && !t.id.startsWith("sync-") && (
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-secondary ms-2 py-0 px-1"
                    data-testid="retry-turn-btn"
                    data-turn-id={t.id}
                    onClick={() => retryTurn(t.id)}
                  >
                    Try again
                  </button>
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            className="ref-play-btn"
            aria-label={`Hear this turn again (${cardLabel})`}
            disabled={voiceOverBusy || !t.final || !t.translated}
            onClick={() => repeatTurn(t)}
          >
            🔊
          </button>
        </article>
      );
    };

    return (
      <section className="transcript-panel ref-feed jt-person-window" data-testid="transcript-panel" data-jtce-talk-surface="true" aria-label="Live transcript">
        <div
          className="jt-person-boxes"
          data-testid="conference-stage"
          data-count={boxes.length}
          role="group"
          aria-label="People in this call — one box each"
        >
          {boxes.map((b) => {
            const translating = b.turns.some((t) => turnFeedState(t) === "translating");
            return (
              <div
                key={b.id}
                className={`jt-person-box${b.speaking ? " jt-person-speaking" : ""}${b.isMe ? " jt-person-me" : ""}`}
                data-testid="conference-tile"
                data-participant-id={b.id}
                data-speaking={b.speaking ? "true" : "false"}
                style={{ ["--person-color" as string]: b.color }}
              >
                <div className="jt-person-head">
                  <ParticipantAvatar
                    initials={b.initials}
                    color={b.color}
                    speaking={b.speaking}
                    size={30}
                    testId="conference-avatar"
                  />
                  <span className="jt-person-name" data-testid="conference-tile-name">
                    {b.label}
                  </span>
                  <span className="jt-person-chip" data-testid="conference-tile-chip">
                    {b.langName ?? "…"}
                    {b.isHost && !b.label.includes("Host") ? " · Host" : ""}
                    {b.muted ? " · Muted" : ""}
                    {b.awayKind === "away" ? " · Away" : b.awayKind === "no-audio" ? " · Waiting for audio" : ""}
                  </span>
                  {(b.speaking || translating) && (
                    <span className="jt-person-status" data-testid="conference-tile-status">
                      {translating ? "Translating…" : "Speaking…"}
                    </span>
                  )}
                </div>
                <div
                  ref={(el) => {
                    if (el) personScrollRefs.current.set(b.id, el);
                    else personScrollRefs.current.delete(b.id);
                  }}
                  className="jt-person-body"
                  data-testid="person-box-body"
                  data-participant-id={b.id}
                  onScroll={(e) => {
                    const el = e.currentTarget;
                    setTranscriptBehind(el.scrollHeight - el.scrollTop - el.clientHeight >= 120);
                  }}
                >
                  {b.turns.length === 0 && b.id === listeningBoxId && feedTurns.length === 0 && (
                    <>
                      {transcriptTurns.length === 0 && (
                        <p className="transcript-listening" data-testid="translated-caption">
                          {listeningLine}
                        </p>
                      )}
                      <p className="jt-person-empty" data-testid="feed-empty">
                        {voiceMode === "call"
                          ? "No translations in Original voice mode."
                          : feedFilter === "recent" && transcriptTurns.length > 0
                            ? "Nothing in the last 5 minutes — switch to All to see the whole call."
                            : "Their words land here as they speak."}
                      </p>
                    </>
                  )}
                  {b.turns.length === 0 && b.id !== listeningBoxId && (
                    <p className="jt-person-empty">
                      {b.isMe ? "Your words land here as you speak." : "Their words land here as they speak."}
                    </p>
                  )}
                  {b.turns.map(renderTurn)}
                </div>
              </div>
            );
          })}
        </div>
        {/* Legacy single-feed anchor kept for scroll helpers/tests
            that read feed-list presence; the person boxes above
            are the one visible rolling surface. */}
        <div ref={transcriptScrollRef} className="jt-feed-anchor" data-testid="feed-list" aria-hidden="true" />
        {transcriptBehind && (
          <button
            type="button"
            className="new-turns-pill"
            data-testid="new-turns-pill"
            onClick={scrollTranscriptToLive}
          >
            ↓ {liveInterim ? "Live" : "New turns"}
          </button>
        )}
      </section>
    );
  };

  // End one peer's translation session (their record is cleared;
  // the aggregate state is recomputed from the survivors). Ends
  // the Groq fallback too — a mode switch to Call only (or a
  // peer leaving) must not leave a fallback session recording.
  const endLiveFor = useCallback((peerId: string) => {
    const rec = peersRef.current.get(peerId);
    if (rec?.liveRetryTimer) {
      clearTimeout(rec.liveRetryTimer);
      rec.liveRetryTimer = null;
    }
    if (rec?.gemini4RetryTimer) {
      clearTimeout(rec.gemini4RetryTimer);
      rec.gemini4RetryTimer = null;
    }
    if (rec?.live) {
      rec.live.end("user");
      rec.live = null;
      rec.liveState = "ended";
    }
    // V4 (Dec 8): the V4 session ends with the call too — it is
    // the primary engine on this branch, and leaving it running
    // would double-translate after a restart.
    if (rec?.v4) {
      rec.v4.end("user");
      rec.v4 = null;
      rec.v4SttLeg = null;
    }
    if (rec?.groq) {
      rec.groq.end("user");
      rec.groq = null;
    }
    if (rec) rec.translatorKind = null;
    if (peerId === primaryPeerIdRef.current && liveRef.current) {
      liveRef.current.end("user");
      liveRef.current = null;
    }
    aggregateLiveStateRef.current();
  }, []);
  endLiveForRef.current = endLiveFor;

  const endLive = useCallback(() => {
    // Dec 10 (Item 2): ending the sessions cancels every pending
    // staggered translator start too — a timer scheduled by an
    // earlier switch must not restart a translator after this.
    clearModeStartTimers();
    for (const rec of peersRef.current.values()) {
      if (rec.gemini4RetryTimer) {
        clearTimeout(rec.gemini4RetryTimer);
        rec.gemini4RetryTimer = null;
      }
      if (rec.live) {
        rec.live.end("user");
        rec.live = null;
        rec.liveState = "ended";
      }
      if (rec.v4) {
        rec.v4.end("user");
        rec.v4 = null;
        rec.v4SttLeg = null;
      }
      if (rec.groq) {
        rec.groq.end("user");
        rec.groq = null;
      }
      rec.translatorKind = null;
    }
    if (liveRef.current) {
      liveRef.current.end("user");
      liveRef.current = null;
    }
    // The speaker-side Web Speech fallback ends with the call's
    // translation (see endWebSpeech below — defined after the
    // fallback chain; called here through its ref).
    endWebSpeechRef.current();
    // D3: ending translation clears every peer's state to
    // `unknown` through the single setter — fresh sessions set
    // `live` on listening.
    for (const id of peersRef.current.keys()) {
      setPeerTranslationState(id, "unknown", null, null);
    }
    setLiveState("connecting");
  }, [setPeerTranslationState, clearModeStartTimers]);

  // --- Dec 3 fallback chain: Live -> Groq -> Web Speech ------
  // Gemini Live is primary. When a Live session fails with
  // quota/rate-limit (1011) or a session error, the page starts
  // the Groq cascaded fallback for that peer IN PARALLEL with
  // Live's own retry timer — translation resumes in seconds via
  // Groq instead of after 15 s+ of retries. The moment a Live
  // session recovers, maybeStartTranslatorFor pre-empts the
  // fallback (endGroqFor) — Live always wins when it is back.
  // If Groq fails too (no key, rate-limited, unavailable), the
  // chain advances to the speaker-side Web Speech fallback (one
  // session per call, not per peer), whose translated text rides
  // the data channel / media path to each peer.
  const endGroqFor = useCallback((peerId: string) => {
    const rec = peersRef.current.get(peerId);
    if (rec?.groq) {
      rec.groq.end("user");
      rec.groq = null;
    }
    if (rec && rec.translatorKind === "groq") rec.translatorKind = null;
    aggregateLiveStateRef.current();
  }, []);

  // Deliver one Web Speech turn to ONE peer: the data channel
  // when it is open, else a short return call carrying it in
  // metadata (the roster-push dual transport). Best-effort — a
  // turn that cannot be delivered is dropped, never queued.
  const sendWsText = useCallback((peerId: string, text: string, translated: boolean) => {
    const rec = peersRef.current.get(peerId);
    if (!rec) return;
    const msg: WsTextMessage = {
      type: "ws-text",
      from: myPeerIdRef.current ?? "",
      text,
      translated,
      at: Date.now(),
    };
    let sent = false;
    try {
      if (rec.dataConn?.open) {
        rec.dataConn.send(msg);
        sent = true;
      }
    } catch {
      /* closed mid-send */
    }
    if (sent) return;
    try {
      const peer = peerRef.current;
      const liveStream = localStreamRef.current;
      if (!peer || !liveStream) return;
      const back = peer.call(peerId, liveStream, {
        metadata: { lang: myLangRef.current, returnCall: true, wsText: true, wsTextMsg: msg, ...jtceMediaMetaRef.current() },
      });
      back.on("error", () => {});
      setTimeout(() => {
        try {
          back.close();
        } catch {
          /* already closed */
        }
      }, 10000);
    } catch {
      /* media path is best-effort */
    }
  }, []);

  // Apply a Web Speech turn FROM a peer: their speech, already
  // translated into my language (or the original, when their
  // keyless MT failed — shown as the heard line, never as a
  // translation). In Translated only / Moderated it is voiced
  // with my phone's own voices.
  const applyWsText = useCallback(
    (msg: WsTextMessage, connectionSenderId?: string) => {
      // Sender verification (D4 pattern): the connection sender
      // is authoritative; a mismatched self-asserted from is
      // refused, never rendered/voiced as someone else.
      if (connectionSenderId && msg.from !== connectionSenderId) return;
      const fromId = connectionSenderId ?? msg.from;
      const rec = peersRef.current.get(fromId);
      const fromLang = rec?.lang ?? null;
      if (msg.translated) {
        diagRef.current?.noteTranslated(msg.text, true, shortPeerId(fromId));
        const wsDropped = updateTranscriptTurn(fromId, fromLang, { translated: msg.text, translatedFinal: true });
        if (!wsDropped && (voiceModeRef.current === "translated" || voiceModeRef.current === "moderated") &&
            utteranceRegistryRef.current.claimVoice({ speakerId: fromId, text: msg.text, source: "ws" })) {
          // Echo registration BEFORE speaking, not only onStart.
          // T3: utterance-scoped id (genuine repeat voices again).
          const wsVoiceId = `ws-${fromId}-${msg.at}-${Date.now()}`;
          registerPlayedEchoText(msg.text, "ws-tts", {
            speakerId: fromId, turnKey: wsVoiceId,
          });
          const jtceWsWait = jtceScheduleVoice(wsVoiceId, msg.text, Date.now());
          if (jtceWsWait === null) return;
          // Dec 4: the peer-side voice-over mutes the local mic
          // while it plays — same feedback-loop guard as Live
          // and Groq (the app's own TTS must never re-enter the
          // pipeline).
          let wsStarted = false;
          const wsSpeakAt = Date.now() + jtceWsWait;
          // T1: await scheduler wait before speaking.
          window.setTimeout(() => {
          void speakWithSpeechSynthesis(msg.text, myLangRef.current, {
            onStart: () => {
              wsStarted = true;
              jtceVoiceSounded(wsVoiceId);
              setVoiceOverSource("synth", true);
              setAudibleVoiceOverSource("synth", true);
            },
            onEnd: () => {
              setVoiceOverSource("synth", false);
              if (!wsStarted && Date.now() - wsSpeakAt < 1000) {
                jtceReleaseVoice(wsVoiceId);
                utteranceRegistryRef.current.releaseVoiceClaim({
                  speakerId: fromId,
                  text: msg.text,
                  source: "ws",
                });
              }
            },
          });
          }, jtceWsWait);
        }
      } else {
        // Dec 6 UAT: a heard text of "." / "00" is no speech, not
        // a turn — drop it before the diag counts it or the
        // transcript shows it (the engine guards too; this is
        // the second net for peer-sent Web Speech text).
        if (msg.text.trim() && !hasSpeechText(msg.text)) return;
        // Dec 13 echo-hardening: peer Web Speech transcribing
        // my played translation back is echo, not their turn.
        if (heardIsEcho(fromId, msg.text, true, undefined, { syncRemove: false })) return;
        diagRef.current?.noteHeard(msg.text, true, shortPeerId(fromId));
        updateTranscriptTurn(fromId, fromLang, { heard: msg.text, heardFinal: true });
      }
      if (rec) rec.lastTurnActivityAt = Date.now();
    },
    [heardIsEcho, registerPlayedEchoText, setAudibleVoiceOverSource, setVoiceOverSource, updateTranscriptTurn, jtceScheduleVoice, jtceReleaseVoice, jtceVoiceSounded],
  );

  const endWebSpeech = useCallback(() => {
    if (webSpeechRef.current) {
      webSpeechRef.current.end("user");
      webSpeechRef.current = null;
    }
    webSpeechActiveRef.current = false;
    for (const rec of peersRef.current.values()) {
      if (rec.translatorKind === "webspeech") rec.translatorKind = null;
    }
  }, []);
  endWebSpeechRef.current = endWebSpeech;

  // The Web Speech session runs while at least one peer's
  // translator is "webspeech"; it ends the moment none needs it
  // (Live/Groq recovered for every peer, or the mode went to
  // Call only). Called after every chain transition.
  const updateWebSpeechSession = useCallback(() => {
    const needed = [...peersRef.current.values()].some((r) => r.translatorKind === "webspeech");
    if (!needed && webSpeechRef.current) endWebSpeech();
  }, [endWebSpeech]);

  // Start the speaker-side Web Speech fallback (once per call):
  // my speech is recognised on this phone, translated into each
  // peer's language, and fanned out to the peers that need it
  // (translatorKind "webspeech"). A peer whose Live/Groq
  // recovers stops receiving it (its kind moves on).
  const startWebSpeechFor = useCallback(() => {
    if (webSpeechRef.current) return;
    if (voiceModeRef.current === "call") return;
    const targets = [...peersRef.current.values()]
      .filter((r) => r.translatorKind === "webspeech" && (peerLangOverrideRef.current ?? r.lang))
      .map((r) => (peerLangOverrideRef.current ?? r.lang) as Lang);
    if (targets.length === 0) return;
    const session = new CallWebSpeechSession({
      myLang: myLangRef.current,
      targetLangs: targets,
      callbacks: {
        onMyTranslatedText: (text, targetLang, translated) => {
          for (const rec of peersRef.current.values()) {
            if (rec.translatorKind === "webspeech" && (peerLangOverrideRef.current ?? rec.lang) === targetLang) {
              sendWsText(rec.id, text, translated);
            }
          }
        },
        onFailure: (kind) => {
          // Dec 5: the chain is exhausted — no engine is left.
          // Say so IN THE UI (chainDead), not only in a quiet
          // diag note: before this the modes went silently dead
          // (Dec 5 call: Groq 502 x3, then Web Speech
          // "service-not-allowed", and nothing on screen said
          // the modes had stopped listening). The kind is the
          // plain-words cause: "service-unavailable" (the
          // browser's speech service refused the session) or
          // "unsupported" (no speech recognition in this
          // browser) — "unavailable" (the 3-error budget) is
          // just exhausted. The Live retry timer (if any) keeps
          // running, but the Live card alone is NOT the signal:
          // in Text only Live never runs, so no card shows.
          webSpeechRef.current = null;
          webSpeechActiveRef.current = false;
          const webspeechPeers: string[] = [];
          for (const rec of peersRef.current.values()) {
            if (rec.translatorKind === "webspeech") {
              webspeechPeers.push(rec.id);
              rec.translatorKind = null;
            }
          }
          // V5 Phase 3 (D3): the chain is exhausted — no engine
          // is left. Every webspeech peer gets `failed-open`
          // through the single setter (primary or not — the
          // `isPrimary` gate is deleted); the pill reads
          // "Original audio only — translation unavailable"
          // (§7.5 row 3), never the "Translation off" fallthrough.
          for (const id of webspeechPeers) {
            setPeerTranslationState(id, "failed-open", kind, "webspeech", "transcribe");
          }
          // Dec 6 UAT: the step that died is "transcribe" (Web
          // Speech is recognition) — the setter records it via
          // the step argument above; the Groq step recorded
          // earlier survives in chainDeadStepRef as the fallback.
        },
        onStateChange: (state) => {
          /* the session is speaker-side — no peer pill to move.
           * But a session that is LISTENING is a live engine
           * again: clear the failed-open state for the peers
           * whose failure WAS Web Speech (cause is a webspeech
           * kind), through the single setter. */
          if (state === "listening") {
            for (const [id, s] of Object.entries(peerTranslationStatesRef.current)) {
              if (
                s.state === "failed-open" &&
                (s.cause === "service-unavailable" || s.cause === "unsupported" || s.cause === "exhausted")
              ) {
                setPeerTranslationState(id, "live", null, "webspeech");
              }
            }
          }
        },
        onDiagEvent: (kind, detail) => {
          diagRef.current?.noteEngineEvent(kind, detail);
        },
        // Dec 6: a fallback leg served a translation — say so
        // plainly (the outage died silently leg by leg).
        onLegUsed: (step, leg) => {
          showLegNotice(step, leg);
        },
      },
    });
    webSpeechRef.current = session;
    webSpeechActiveRef.current = true;
    session.start();
  }, [sendWsText, setPeerTranslationState, showLegNotice]);

  // Advance one peer's chain past Groq: mark it "webspeech" and
  // make sure the speaker-side session is running. Called when
  // the Groq session fails (any kind — the engine already
  // budgets its own consecutive-turn failures) or cannot start.
  const advanceFallbackFor = useCallback(
    (peerId: string) => {
      const rec = peersRef.current.get(peerId);
      if (!rec) return;
      if (voiceModeRef.current === "call") return;
      if (rec.live) return; // Live is back — no fallback needed
      if (rec.v4) return; // V4 is back — no fallback needed
      if (rec.translatorKind === "webspeech") return;
      // Dec 13 parity: WebSpeech disabled where unsupported
      // (iOS in-call / persisted refusal) — honest failed-open
      // at once, no session mint + not-allowed churn x4.
      if (!webSpeechSupported()) {
        rec.translatorKind = null;
        setPeerTranslationState(peerId, "failed-open", "unsupported", "webspeech", "transcribe");
        diagRef.current?.noteEngineEvent(
          "quiet-note",
          "webspeech disabled on this device — translation failed-open (original audio)",
          shortPeerId(peerId),
        );
        return;
      }
      rec.translatorKind = "webspeech";
      engineAttemptsRef.current.push("webspeech");
      while (engineAttemptsRef.current.length > 20) engineAttemptsRef.current.shift();
      startWebSpeechFor();
    },
    [startWebSpeechFor, setPeerTranslationState],
  );

  const startGroqFor = useCallback(
    (peerId: string) => {
      if (voiceModeRef.current === "call") return;
      // JTCE round 2 inversion seam: a speaker1 peer transcribes
      // its OWN mic and publishes clause envelopes — start NO
      // receiver engine for them. Legacy peers (no cap) keep
      // today's engines: mixed-version rooms degrade per-speaker.
      if (jtceOn(jtceModeRef.current) &&
          jtceSessionRef.current?.peerIsSpeakerOwned(peerId)) {
        const rec = peersRef.current.get(peerId);
        if (rec?.v4 || rec?.groq || rec?.live) endLiveFor(peerId);
        return;
      }
      const rec = peersRef.current.get(peerId);
      // V4 (Dec 8): never run Groq in parallel with a live V4
      // session — Groq is the fallback, and V4 pre-empts it on
      // (re)start (see startV4For).
      if (!rec || rec.live || rec.groq || rec.v4) return;
      const remote = rec.stream;
      const from = peerLangOverrideRef.current ?? rec.lang;
      if (!remote || !from) return;
      const audioCtx = sharedAudioCtxRef.current;
      if (!audioCtx) {
        // No AudioContext yet (the call has not unlocked audio)
        // — Groq cannot capture; advance the chain.
        advanceFallbackFor(peerId);
        return;
      }
      const to = myLangRef.current;
      const session = new CallGroqSession({
        inputStream: remote,
        audioCtx,
        sourceLang: from,
        targetLang: to,
        speakTranslation: voiceModeRef.current !== "text",
        callbacks: {
          onHeardText: (text, isFinal, meta) => {
            if (from && heardTextDroppedByScriptGuard(text, { engine: "groq" })) return;
            // Dec 6 UAT: "." / "00" is no speech, not a turn —
            // drop it before the diag counts it or the transcript
            // shows it (the engine guards too; this is the
            // second net). The script guard above passes
            // letter-less text by design, so this check is separate.
            if (text.trim() && !hasSpeechText(text)) return;
            // Dec 13 echo-hardening: played translation coming
            // back through a mic is not the peer's speech.
            if (heardIsEcho(peerId, text, isFinal === true, meta)) return;
            if (isFinal === true && (isRepetitionLoop(text) || isExactRepetitionX2(text) || isCreditPhrase(text))) {
              diagRef.current?.noteEngineEvent("quiet-note", "invented final retracted at page (repetition/credit)", shortPeerId(peerId));
              return;
            }
            diagRef.current?.noteHeard(text, isFinal === true, shortPeerId(peerId), meta?.turnId);
            if (text.trim() && isFinal === true) {
              setHeardAny(true);
              rec.lastTurnActivityAt = Date.now();
              if (peerId === primaryPeerIdRef.current) lastTurnActivityAtRef.current = Date.now();
            }
            // Dec 9: carry the engine turn id (+ LID language)
            // through, so the patch attaches BY ID, never FIFO.
            updateTranscriptTurn(peerId, from, {
              heard: text,
              heardFinal: isFinal === true,
              patchSeq: meta?.patchSeq,
              turnId: meta?.turnId,
              detectedLang: meta?.detectedLang,
              turnRms: meta?.turnRms,
              sameLanguage: meta?.sameLanguage,
            });
            // Dec 9 (P2): sync this turn to the speaker's phone
            // (finals unthrottled, interims 500 ms) — both
            // phones render both sides.
            sendTurnSync(peerId, meta, { heard: text, heardFinal: isFinal === true });
          },
          onTranslatedText: (text, isFinal, meta) => {
            if (translatedIsEchoTurn(peerId, meta)) return;
            // Astra Dec 20: Delayed job state from the engine's
            // 429 retry — visible, synced, never Translating…
            if (meta?.delayed !== undefined && meta?.turnId) {
              updateTranscriptTurn(peerId, from, { delayed: meta.delayed, turnId: meta.turnId });
              sendTurnSync(peerId, meta, { delayed: meta.delayed });
              return;
            }
            // Astra validation gateway (interim+final, script
            // leakage / repetition / credit) before display/sync.
            const gateway = text.trim()
              ? validateTranslatedText(text, {
                  isFinal: isFinal === true,
                  targetLang: myLangRef.current,
                })
              : null;
            if (gateway && gateway.action !== "pass") {
              diagRef.current?.noteEngineEvent(
                "quiet-note",
                `translated ${isFinal ? "final" : "interim"} withheld by validation gateway (${gateway.reasons.join(",")})`,
                shortPeerId(peerId),
              );
              if (isFinal === true && meta?.turnId) {
                updateTranscriptTurn(peerId, from, { delayed: true, turnId: meta.turnId });
              }
              return;
            }
            const displayText = gateway ? gateway.text : text;
            if (text.trim() && isFinal === true) setSpokeAny(true);
            if (text.trim()) {
              lastSpokeAtRef.current = Date.now();
              rec.lastTurnActivityAt = Date.now();
              if (peerId === primaryPeerIdRef.current) lastTurnActivityAtRef.current = Date.now();
            }
            if (isFinal === true && text.trim()) diagTranslatedFinalAtRef.current = Date.now();
            if (text.trim()) diagRef.current?.noteTranslated(text, isFinal === true, shortPeerId(peerId), meta?.turnId);
            // Dec 9: a translated final arrived — the
            // "Listening — nothing to translate yet" note clears.
            if (isFinal === true && text.trim()) setListeningEmpty(false);
            updateTranscriptTurn(peerId, from, {
              translated: displayText,
              translatedFinal: isFinal === true,
              patchSeq: meta?.patchSeq,
              turnId: meta?.turnId,
              detectedLang: meta?.detectedLang,
              turnRms: meta?.turnRms,
              sameLanguage: meta?.sameLanguage,
              clearTranslated: meta?.clearTranslated,
            });
            // Dec 9 (P2): sync this turn to the speaker's phone
            // — see the heard half above. D5 clear syncs too, so
            // the speaker's phone drops the abandoned stream.
            sendTurnSync(peerId, meta, {
              translated: displayText,
              translatedFinal: isFinal === true,
              clearTranslated: meta?.clearTranslated,
            });
          },
          onFailure: (kind, step) => {
            rec.groq = null;
            if (rec.translatorKind === "groq") rec.translatorKind = null;
            rec.liveState = "ended";
            // Dec 6 UAT: remember which step died — the
            // dead-chain banner names it when Web Speech fails
            // next and sets the banner.
            if (step) chainDeadStepRef.current = step;
            // V5 Phase 3 (D3): a Groq death sets the per-peer
            // state through the single setter — `failed-over`
            // (the chain advances to Web Speech), primary or not.
            setPeerTranslationState(peerId, "failed-over", "groq-failed", "groq", step);
            aggregateLiveStateRef.current();
            advanceFallbackFor(peerId);
          },
          onStateChange: (state) => {
            // Feed the shared pill: the aggregate reads
            // rec.liveState for any peer with a live OR groq
            // session (see aggregateLiveState). A Groq session
            // that is LISTENING is a live engine again — set the
            // per-peer state through the single setter (D3).
            if (state === "listening") {
              setPeerTranslationState(peerId, "live", null, "groq");
            }
            rec.liveState = state === "listening" ? "listening" : state === "connecting" ? "connecting" : "ended";
            aggregateLiveStateRef.current();
          },
          onDiagEvent: (kind, detail) => {
            // Dec 9: audible proof — a voice-over that actually
            // started audio counts here (turnsPlayed must be > 0).
            if (kind === "voice-over-started") voiceOverStartedTotalRef.current += 1;
            diagRef.current?.noteEngineEvent(kind, detail, shortPeerId(peerId));
          },
          // Dec 6: a fallback leg served a turn — say so plainly
          // (the outage died silently leg by leg).
          onLegUsed: (step, leg) => {
            showLegNotice(step, leg);
          },
          onTurnPlayed: (text) => {
            try {
              window.speechSynthesis?.cancel();
            } catch {
              /* ignore */
            }
            playedTurnsTotalRef.current += 1;
            utteranceRegistryRef.current.claimVoice({ speakerId: peerId, text, source: "local", registerOnly: true });
            registerPlayedEchoText(text, "local-tts");
            playedTurnTextsRef.current.push(text);
            while (playedTurnTextsRef.current.length > 50) playedTurnTextsRef.current.shift();
            diagRef.current?.noteTurnPlayed(text);
          },
          // Dec 4: Groq's voice-over (Orpheus / speechSynthesis)
          // mutes the local mic while it plays — the app's own
          // TTS must never re-enter the pipeline.
          // Dec 26 fix round 2: speak-gate claim — first path
          // to speak owns the utterance's one voice; fan-out
          // copy stands down (and vice versa). TTS failure
          // releases the claim.
          onVoiceClaim: (text, turnId) =>
            utteranceRegistryRef.current.claimVoice({ speakerId: peerId, turnId, text, source: "local" }),
          onVoiceClaimRelease: (text, turnId) => {
            utteranceRegistryRef.current.releaseVoiceClaim({ speakerId: peerId, turnId, text, source: "local" });
          },
          onVoiceOverPlaying: (playing) => setVoiceOverSource("groq", playing),
          // QA D1/D4: early echo registration + audible signal.
          onVoiceOverText: (text) => registerPlayedEchoText(text, "local-tts"),
          onAudiblePlayback: (playing) => setAudibleVoiceOverSource("groq", playing),
        },
      });
      rec.groq = session;
      // Dec 11 (E): seed both-sides context from turns already
      // final (a restarted/fallback session keeps the thread).
      session.setConversationContext(
        jtceContextLines(buildConversationContext(transcriptTurnsRef.current, myPeerIdRef.current)),
      );
      rec.translatorKind = "groq";
      engineAttemptsRef.current.push("groq");
      while (engineAttemptsRef.current.length > 20) engineAttemptsRef.current.shift();
      rec.liveState = "connecting";
      aggregateLiveStateRef.current();
      void session.start();
    },
    [advanceFallbackFor, heardIsEcho, registerPlayedEchoText, setAudibleVoiceOverSource, setPeerTranslationState, setVoiceOverSource, showLegNotice, translatedIsEchoTurn, updateTranscriptTurn, sendTurnSync],
  );

  // V4 engine (Dec 8, 2026) — one CallV4Session per remote peer:
  // Gemini 3.5 Transcribe Live streaming STT (OpenRouter te
  // primary/failover behind the silence gate) + B→D translation,
  // whole-turn state machine, device speechSynthesis voice-over.
  // This is the PRIMARY engine on this branch (justalk-v4-trial):
  // maybeStartTranslatorFor routes every translation mode here.
  // On failure the chain advances to Groq (the Dec 3 fallback),
  // then Web Speech — exactly as Live's failure used to.
  const startV4For = useCallback(
    (peerId: string) => {
      if (voiceModeRef.current === "call") return;
      // R3 SRC1: speaker1 peer = NO receiver engine (V4 incl).
      if (jtceOn(jtceModeRef.current) &&
          jtceSessionRef.current?.peerIsSpeakerOwned(peerId)) {
        const rec0 = peersRef.current.get(peerId);
        if (rec0?.v4 || rec0?.groq || rec0?.live) endLiveFor(peerId);
        return;
      }
      const rec = peersRef.current.get(peerId);
      if (!rec || rec.v4) return;
      const remote = rec.stream;
      const from = peerLangOverrideRef.current ?? rec.lang;
      if (!remote || !from) return;
      const audioCtx = sharedAudioCtxRef.current;
      if (!audioCtx) {
        // No AudioContext yet (the call has not unlocked audio)
        // — V4 cannot capture; advance the chain.
        advanceFallbackFor(peerId);
        return;
      }
      const to = myLangRef.current;
      const isPrimary = peerId === primaryPeerIdRef.current;
      const session = new CallV4Session({
        inputStream: remote,
        audioCtx,
        sourceLang: from,
        targetLang: to,
        speakTranslation: voiceModeRef.current !== "text",
        // V5 Phase 3 (§1.3): one flag, two engines. `v5Mode`
        // enables the V5 coordinator behaviours (bounded queue +
        // shedding, live-exhausted re-probe, registry dedup,
        // turn records + ledger per turn). V4 mode keeps the V4
        // path plus the fix-first patches (F-2/F-3/F-4, S2).
        v5Mode: engineFlag === "v5",
        participantCount: () => confParticipants().length,
        callbacks: {
          onHeardText: (text, isFinal, meta) => {
            if (from && heardTextDroppedByScriptGuard(text, { engine: "v4" })) return;
            // Dec 16 language lock: dominant script outside the
            // selected pair (Gujarati on silence in EN<->TE)
            // never becomes a transcript row.
            if (from && languageLockViolation(text, [from, to])) return;
            // Dec 6 UAT: "." / "00" is no speech, not a turn —
            // drop it before the diag counts it or the transcript
            // shows it (the engine guards too; this is the
            // second net). The script guard above passes
            // letter-less text by design, so this check is separate.
            if (text.trim() && !hasSpeechText(text)) return;
            // Dec 13 echo-hardening: played translation coming
            // back through a mic is not the peer's speech.
            if (heardIsEcho(peerId, text, isFinal === true, meta)) return;
            if (isFinal === true && (isRepetitionLoop(text) || isCreditPhrase(text))) {
              diagRef.current?.noteEngineEvent("quiet-note", "invented final retracted at page (repetition/credit)", shortPeerId(peerId));
              return;
            }
            diagRef.current?.noteHeard(text, isFinal === true, shortPeerId(peerId), meta?.turnId);
            if (text.trim() && isFinal === true) {
              setHeardAny(true);
              rec.lastTurnActivityAt = Date.now();
              if (peerId === primaryPeerIdRef.current) lastTurnActivityAtRef.current = Date.now();
            }
            // Dec 9: carry the engine turn id (+ LID language)
            // through, so the patch attaches BY ID, never FIFO.
            updateTranscriptTurn(peerId, from, {
              heard: text,
              heardFinal: isFinal === true,
              patchSeq: meta?.patchSeq,
              turnId: meta?.turnId,
              detectedLang: meta?.detectedLang,
              turnRms: meta?.turnRms,
              sameLanguage: meta?.sameLanguage,
            });
            // Dec 9 (P2): sync this turn to the speaker's phone
            // (finals unthrottled, interims 500 ms) — both
            // phones render both sides.
            sendTurnSync(peerId, meta, { heard: text, heardFinal: isFinal === true });
          },
          onTranslatedText: (text, isFinal, meta) => {
            if (translatedIsEchoTurn(peerId, meta)) return;
            // Astra Dec 20: Delayed job state from the engine's
            // 429 retry — visible, synced, never Translating…
            if (meta?.delayed !== undefined && meta?.turnId) {
              updateTranscriptTurn(peerId, from, { delayed: meta.delayed, turnId: meta.turnId });
              sendTurnSync(peerId, meta, { delayed: meta.delayed });
              return;
            }
            // Astra validation gateway (interim+final, script
            // leakage / repetition / credit) before display/sync.
            const gateway = text.trim()
              ? validateTranslatedText(text, {
                  isFinal: isFinal === true,
                  targetLang: myLangRef.current,
                })
              : null;
            if (gateway && gateway.action !== "pass") {
              diagRef.current?.noteEngineEvent(
                "quiet-note",
                `translated ${isFinal ? "final" : "interim"} withheld by validation gateway (${gateway.reasons.join(",")})`,
                shortPeerId(peerId),
              );
              if (isFinal === true && meta?.turnId) {
                updateTranscriptTurn(peerId, from, { delayed: true, turnId: meta.turnId });
              }
              return;
            }
            const displayText = gateway ? gateway.text : text;
            if (text.trim() && isFinal === true) setSpokeAny(true);
            if (text.trim()) {
              lastSpokeAtRef.current = Date.now();
              rec.lastTurnActivityAt = Date.now();
              if (peerId === primaryPeerIdRef.current) lastTurnActivityAtRef.current = Date.now();
            }
            if (isFinal === true && text.trim()) diagTranslatedFinalAtRef.current = Date.now();
            if (text.trim()) diagRef.current?.noteTranslated(text, isFinal === true, shortPeerId(peerId), meta?.turnId);
            // Dec 9: a translated final arrived — the
            // "Listening — nothing to translate yet" note clears.
            if (isFinal === true && text.trim()) setListeningEmpty(false);
            updateTranscriptTurn(peerId, from, {
              translated: displayText,
              translatedFinal: isFinal === true,
              patchSeq: meta?.patchSeq,
              turnId: meta?.turnId,
              detectedLang: meta?.detectedLang,
              turnRms: meta?.turnRms,
              sameLanguage: meta?.sameLanguage,
              clearTranslated: meta?.clearTranslated,
            });
            // Dec 9 (P2): sync this turn to the speaker's phone
            // — see the heard half above. D5 clear syncs too, so
            // the speaker's phone drops the abandoned stream.
            sendTurnSync(peerId, meta, {
              translated: displayText,
              translatedFinal: isFinal === true,
              clearTranslated: meta?.clearTranslated,
            });
          },
          onFailure: (kind, step) => {
            // V5 Phase 3 (D2): stash the dead session's ledger
            // before the record is cleared — it is the
            // budget-exhaustion evidence (see v5LastLedgerRef).
            const lastLedger = rec.v4?.getLedgerSnapshot();
            if (lastLedger) v5LastLedgerRef.current.set(peerId, lastLedger);
            // Dec 9: read BEFORE the record is cleared — when
            // the session died while the chunked legs were
            // cooling down after all-502, the retry below is
            // floored at 60 s instead of minting again at once.
            const failedAll502 = rec.v4?.wasLastFailureAll502() === true;
            rec.v4 = null;
            rec.v4SttLeg = null;
            if (rec.translatorKind === "v4") rec.translatorKind = null;
            rec.liveState = "ended";
            // Dec 6 UAT: remember which step died — the
            // dead-chain banner names it when Web Speech fails
            // next and sets the banner.
            if (step) chainDeadStepRef.current = step;
            // V5 Phase 3 (D3/F-4): a V4 death sets the per-peer
            // translation state through the single setter —
            // `failed-over` (it starts the Groq fallback — that
            // is fail-over, audit §5.1 row 12), never leaves the
            // flag null. The `isPrimary` gate on setting the
            // failure flag is DELETED: a non-primary peer's V4
            // death is a per-peer failure with a per-peer flag,
            // and the aggregate derives from per-peer flags.
            // (The engine itself also sets `failed-over` in its
            // fail() path — the two agree by construction.)
            setPeerTranslationState(peerId, "failed-over", "v4-failed", "v4", step);
            aggregateLiveStateRef.current();
            // Dec 3 missed-turn fix: translate the open heard turns
            // before they are orphaned with the dead session.
            void catchUpPendingTurns(peerId);
            // Retry rate-limited / unavailable failures on a
            // backoff (max 3 attempts, mirroring the old Live
            // retry); no-key / unsupported never retry. The Groq
            // fallback below starts in parallel, so translation
            // resumes in seconds via Groq and the V4 retry
            // pre-empts it when it recovers.
            // Dec 20 flap budget: refill only on sustained health.
            rec.liveRetries = retryCountAfterFailure(rec.liveRetries, rec.v4ListeningSinceAt, Date.now());
            rec.v4ListeningSinceAt = null;
            if (
              (kind === "rate-limited" || kind === "unavailable") &&
              rec.liveRetries < LIVE_RETRY_MAX
            ) {
              rec.liveRetries++;
              if (isPrimary) setLiveRetryCount(rec.liveRetries);
              const baseDelay =
                kind === "rate-limited"
                  ? Math.max(liveRetryDelayMs(rec.liveRetries, peerId), 15000)
                  : liveRetryDelayMs(rec.liveRetries, peerId);
              // Dec 9: the session died while all STT legs were
              // 502 — floor the retry at 60 s (the chunked
              // cooldown window) instead of minting a fresh
              // token on the normal backoff. Re-probe only; the
              // upstream 502s are not fixed by code.
              const delay = failedAll502 ? Math.max(baseDelay, 60000) : baseDelay;
              diagRef.current?.noteSessionRetry(shortPeerId(peerId), rec.liveRetries, kind);
              if (rec.liveRetryTimer) clearTimeout(rec.liveRetryTimer);
              rec.liveRetryTimer = setTimeout(() => {
                rec.liveRetryTimer = null;
                maybeStartTranslatorFor(peerId);
              }, delay);
            } else if (isPrimary) {
              setLiveRetryCount(0);
            }
            // Dec 3 fallback chain: start the Groq fallback for
            // this peer NOW — in parallel with the retry timer
            // above, not after it. (Not during teardown.)
            if (!tearingDownRef.current && screenRef.current === "calling") {
              startGroqFor(peerId);
            }
          },
          onStateChange: (state) => {
            // Feed the shared pill: the aggregate reads
            // rec.liveState for any peer with a live OR groq OR
            // v4 session. A V4 session that is LISTENING is a
            // live engine again — set the per-peer state through
            // the single setter (D3).
            if (state === "listening") {
              setPeerTranslationState(peerId, "live", null, "v4");
              // Dec 20: do NOT refill the retry budget on a
              // brief establishment (flap loop) — stamp the
              // healthy-since clock; failure decides refill.
              if (rec.liveState !== "listening" && rec.liveState !== "speaking") {
                rec.v4ListeningSinceAt = Date.now();
              }
              if (isPrimary) setLiveRetryCount(0);
              if (!rec.liveStartedLogged) {
                rec.liveStartedLogged = true;
                diagRef.current?.noteSessionStart(shortPeerId(peerId), from, to);
              }
            }
            rec.liveState = state === "listening" ? "listening" : state === "connecting" ? "connecting" : state === "speaking" ? "speaking" : "ended";
            aggregateLiveStateRef.current();
          },
          onDiagEvent: (kind, detail) => {
            // Dec 9: audible proof — a voice-over that actually
            // started audio counts here (turnsPlayed must be > 0).
            if (kind === "voice-over-started") voiceOverStartedTotalRef.current += 1;
            diagRef.current?.noteEngineEvent(kind, detail, shortPeerId(peerId));
          },
          // Dec 6: a fallback leg served a turn — say so plainly.
          // V4 reports "groq-b" (primary, clears the notice) and
          // "openrouter-d" (fallback, named); the transcribe leg
          // is named by the pill itself, not a notice.
          onLegUsed: (step, leg) => {
            if (step === "translate" && (leg === "groq-b" || leg === "openrouter-d" || leg === "gemini-lite")) {
              showLegNotice(step, leg);
            }
          },
          // Which STT leg is live — the pill names it
          // (QUALITY-BAR item 28): "Listening via V4 ·
          // Transcribe Live / OpenRouter / …".
          onSttLeg: (leg) => {
            rec.v4SttLeg = leg;
          },
          onTurnPlayed: (text) => {
            try {
              window.speechSynthesis?.cancel();
            } catch {
              /* ignore */
            }
            playedTurnsTotalRef.current += 1;
            utteranceRegistryRef.current.claimVoice({ speakerId: peerId, text, source: "local", registerOnly: true });
            registerPlayedEchoText(text, "local-tts");
            playedTurnTextsRef.current.push(text);
            while (playedTurnTextsRef.current.length > 50) playedTurnTextsRef.current.shift();
            diagRef.current?.noteTurnPlayed(
              text,
              diagTranslatedFinalAtRef.current > 0
                ? Date.now() - diagTranslatedFinalAtRef.current
                : undefined,
            );
          },
          // Dec 4: the V4 voice-over (speechSynthesis) mutes the
          // local mic while it plays — the app's own TTS must
          // never re-enter the pipeline.
          // Dec 26 fix round 2: speak-gate claim — first path
          // to speak owns the utterance's one voice; fan-out
          // copy stands down (and vice versa). TTS failure
          // releases the claim.
          onVoiceClaim: (text, turnId) =>
            utteranceRegistryRef.current.claimVoice({ speakerId: peerId, turnId, text, source: "local" }),
          onVoiceClaimRelease: (text, turnId) => {
            utteranceRegistryRef.current.releaseVoiceClaim({ speakerId: peerId, turnId, text, source: "local" });
          },
          onVoiceOverPlaying: (playing) => setVoiceOverSource("v4", playing),
          // QA D1/D4: early echo registration + audible signal.
          onVoiceOverText: (text) => registerPlayedEchoText(text, "local-tts"),
          onAudiblePlayback: (playing) => setAudibleVoiceOverSource("v4", playing),
          // V5 Phase 3 (D2/D3): turn records at segmentation +
          // terminal outcomes through the ledger, and the
          // per-peer translation state through the single setter.
          onTurnRecord: (record) => {
            v5TurnRecordsRef.current.set(record.turnId, { peerId, record });
          },
          onTurnOutcome: (turnId, outcome, detail) => {
            v5TurnOutcomesRef.current.set(turnId, { outcome, at: Date.now() });
            const entry = v5TurnRecordsRef.current.get(turnId);
            if (entry) {
              entry.record.outcome = outcome;
              entry.record.outcomeAtMs = Date.now();
              // Dec 10 (guest-stall fix): the terminal detail
              // ("filler-only heard text", "v4 translate failed")
              // belongs on the record too — the creation-time
              // copy stored here never gets it otherwise, so a
              // harness reading turnRecords could not tell WHY a
              // turn dropped.
              entry.record.outcomeDetail = detail ?? null;
            }
            // Dec 10 (guest-stall fix): a failed translate gets a
            // TERMINAL UI state — the transcript turn is marked
            // failed instead of sitting on "Translating…" forever.
            // Only translate failures mark the turn: no-speech /
            // dedup / bleed turns never entered the feed, and an
            // STT failure has no heard text to show (there is no
            // turn with that id, so the patch is dropped — see
            // applyTranscriptTurnPatch). The failure also syncs
            // to the other phone, so its copy of the turn fails
            // instead of spinning too.
            if (outcome === "dropped-translate-failed" || outcome === "dropped-empty-translation") {
              const turn = transcriptTurnsRef.current.find((t) => t.id === turnId);
              if (turn && !turn.final) {
                // Dec 11 (latency round, V4-5 race): do NOT
                // terminal-fail the turn the instant the engine
                // leg fails — a lag-watchdog rescue may already
                // be in flight for it (or can start now), and
                // marking failed first makes the rescue result
                // land on a closed turn and get dropped as
                // "wasted" (observed under VM load: engine 10 s
                // timeout beat the in-flight rescue, turn failed
                // despite the rescue succeeding). Rescue first
                // (bounded attempts/backoff); the rescue path
                // marks the turn failed itself when its attempts
                // exhaust. Only a turn the rescue cannot take
                // (heard not final) fails here at once.
                if (turn.heardFinal) {
                  void catchUpPendingTurns(peerId);
                } else {
                  updateTranscriptTurn(turn.peerId, turn.fromLang, { failed: true, turnId });
                  sendTurnSync(turn.peerId, { turnId }, { failed: true });
                }
              }
            } else if (outcome.startsWith("dropped-")) {
              // Dec 11 hold round + fix round 2 (D5/D8): per-class
              // policy for a dropped turn with a row in the feed.
              // - duplicate/quiet: Dec 13 holding round — a row
              //   with a shown speculative translation PROMOTES
              //   to a held final (user already read it; the
              //   guard must never erase it), heard-only holds
              //   for rescue, only a text-less row guard-drops.
              // - bleed/language-lock: never the speaker's turn
              //   — a shown speculative RETRACTS at any energy
              //   (fix round 2 D4), never promotes. Other
              //   no-speech: a shown translation holds
              //   (promote-final); no shown translation removes
              //   cleanly, heard-final or not (never stuck
              //   "Translating…" forever).
              // - everything else (queue-shed, STT failure,
              //   stale/session-end, decode timeout): shown
              //   speculative promotes; heard-only is
              //   heard-finalised and rescued (bounded;
              //   exhaustion marks failed+retry).
              // Every branch syncs so the speaker's phone holds
              // the same terminal state.
              const turn = transcriptTurnsRef.current.find((t) => t.id === turnId);
              if (turn && !turn.final) {
                const action = holdActionForDroppedTurn(turn, outcome, detail);
                if (action === "retract" || action === "guard-drop" || action === "remove") {
                  guardDroppedTurnIdsRef.current.add(turnId);
                  updateTranscriptTurn(turn.peerId, turn.fromLang, { remove: true, removeForce: true, turnId });
                  sendTurnSync(turn.peerId, { turnId }, { remove: true, removeForce: true });
                } else if (action === "promote-final") {
                  updateTranscriptTurn(turn.peerId, turn.fromLang, {
                    heard: turn.heard,
                    heardFinal: true,
                    translated: turn.translated,
                    translatedFinal: true,
                    turnId,
                  });
                  sendTurnSync(turn.peerId, { turnId }, {
                    heard: turn.heard,
                    heardFinal: true,
                    translated: turn.translated,
                    translatedFinal: true,
                  });
                } else {
                  updateTranscriptTurn(turn.peerId, turn.fromLang, {
                    heard: turn.heard,
                    heardFinal: true,
                    turnId,
                  });
                  sendTurnSync(turn.peerId, { turnId }, { heard: turn.heard, heardFinal: true });
                  void catchUpPendingTurns(peerId);
                }
              } else if (!turn) {
                // No row (yet): tombstone guard drops so a late
                // interim cannot create the suppressed row.
                const action = holdActionForDroppedTurn(
                  { heard: "", translated: "", final: false },
                  outcome,
                  detail,
                );
                if (action === "retract" || action === "guard-drop" || action === "remove") {
                  guardDroppedTurnIdsRef.current.add(turnId);
                }
              }
            }
          },
          onTranslationState: (state) => {
            // The engine's own fail() path sets `failed-over`
            // here; the page's onFailure handler sets the same
            // state — both go through the single setter, so they
            // agree by construction. Only mirror the state when
            // it is a failure (live is set by onStateChange).
            if (state.state === "failed-over" || state.state === "failed-open") {
              setPeerTranslationState(peerId, state.state, state.cause, state.engine);
            }
          },
        },
      });
      // V4 is primary and always wins when it (re)starts — pre-empt
      // any Groq fallback still translating for this peer, or two
      // engines would double-translate the same speech. The Web
      // Speech session ends too if no peer needs it anymore.
      endGroqFor(peerId);
      rec.v4 = session;
      // Dec 11 (E): seed both-sides context from turns already
      // final (a restarted/fallback session keeps the thread).
      session.setConversationContext(
        jtceContextLines(buildConversationContext(transcriptTurnsRef.current, myPeerIdRef.current)),
      );
      rec.translatorKind = "v4";
      rec.v4SttLeg = "live";
      // V5 Phase 3 (§7.5 rows 10/11): the "starting" clock runs
      // from this session's start, not from page mount.
      sessionStartedAtRef.current = Date.now();
      // V5 Phase 3 (§7.8): bounded turn queue per peer — 3 in
      // 1:1, 5 in group. The cap is set at session start (and
      // again on every mode switch) so a session started after
      // the mode is already set still has its cap.
      session.setQueueCap(isGroupCall() ? V4_QUEUE_CAP_GROUP : V4_QUEUE_CAP_1V1);
      // A fresh session inherits the recipient's policy by
      // construction (D1): apply the current mode to this
      // recipient so the policy record exists before the first
      // turn, and the engine's speakTranslation matches it.
      {
        const recipient =
          recipientPolicyRef.current.get(peerId) ??
          newRecipientState(peerId, voiceModeRef.current as V5VoiceMode, floorRef.current as V5Floor);
        recipientPolicyRef.current.set(peerId, recipient);
        const applied = applyModePolicy(
          recipient,
          voiceModeRef.current as V5VoiceMode,
          floorRef.current as V5Floor,
          (policy) => {
            session.setSpeakTranslation(policy.speakTranslation);
            // Dec 9: the FULL voice policy at construction — a
            // session built in a spoken mode must speak at once,
            // not wait up to 8 s for peer silence that never
            // comes in a same-room test (voiceOverGated).
            session.setUninterruptiblePlayback(policy.uninterruptiblePlayback);
          },
        );
        modeAppliedRef.current = applied;
      }
      engineAttemptsRef.current.push("v4");
      while (engineAttemptsRef.current.length > 20) engineAttemptsRef.current.shift();
      updateWebSpeechSession();
      rec.liveState = "connecting";
      aggregateLiveStateRef.current();
      // M7: held input rescued from a failed Gemini 4 session
      // seeds this fallback BEFORE it starts, so words spoken
      // during the dead session's playback are translated.
      const rescuedHeld = pendingHeldStateRef.current.get(peerId);
      if (rescuedHeld && rescuedHeld.input.length > 0) {
        // Consume only the input; any queued voice-overs stay
        // pending for a Live session seed (their text is shown).
        if (rescuedHeld.queue.length > 0)
          pendingHeldStateRef.current.set(peerId, { queue: rescuedHeld.queue, input: [] });
        else pendingHeldStateRef.current.delete(peerId);
        session.seedHeldInput(rescuedHeld.input);
        diagRef.current?.noteEngineEvent(
          "quiet-note",
          `held input seeded into speculative fallback (${rescuedHeld.input.length} pieces)`,
          shortPeerId(peerId),
        );
      }
      void session.start();
    },
    [
      advanceFallbackFor,
      catchUpPendingTurns,
      heardIsEcho,
      registerPlayedEchoText,
      setAudibleVoiceOverSource,
      translatedIsEchoTurn,
      endGroqFor,
      engineFlag,
      sendTurnSync,
      setPeerTranslationState,
      setVoiceOverSource,
      showLegNotice,
      startGroqFor,
      updateTranscriptTurn,
      updateWebSpeechSession,
      confParticipants,
    ],
  );

  // One Live session per remote peer: each incoming stream feeds
  // its own Gemini Live session (receiver-side translation, as in
  // 1:1), so a group call is N independent pipelines. `liveState`
  // is the aggregate: speaking if ANY session speaks, else
  // listening if any listens, else connecting if any is
  // connecting. The primary peer's session is mirrored into
  // liveRef / remoteStreamRef / peerLangRef, so every 1:1 code
  // path reads it exactly as before. This is the SPOKEN-mode
  // engine; Text only goes through Groq (see
  // maybeStartTranslatorFor below).
  const startLiveFor = useCallback((peerId: string, variant: "live" | "gemini4" = "live") => {
    // R3 SRC1: speaker1 peer = NO Gemini Live / V4 receiver.
    if (jtceOn(jtceModeRef.current) &&
        jtceSessionRef.current?.peerIsSpeakerOwned(peerId)) {
      const rec0 = peersRef.current.get(peerId);
      if (rec0?.v4 || rec0?.groq || rec0?.live) endLiveFor(peerId);
      return;
    }
    // Call only: a plain voice call — no Live session at all, no
    // text, no translation. Every call site funnels through the
    // dispatcher below, so the mode check belongs there, not here.
    if (voiceModeRef.current === "call") return;
    const rec = peersRef.current.get(peerId);
    if (!rec || rec.live) return;
    const remote = rec.stream;
    const from = peerLangOverrideRef.current ?? rec.lang;
    if (!remote || !from) return;
    // ROUND 2 (Dec 2, call mu6tvh): the live-started diagnostic
    // fired once per peer per call and never reset, so sessions
    // #2+ reaching listening were invisible in the log — the
    // outage read as "one session ever started" when sessions
    // kept starting and dying. A new engine is a new session:
    // its first listening logs again.
    rec.liveStartedLogged = false;
    const to = myLangRef.current;
    // Dec 12 hero: catalogue codes. My pick is the Gemini 4
    // target; the peer's pick (hello langCode) is the source
    // hint. Core picks keep the exact legacy values.
    const myCode = myLangCodeRef.current;
    const peerCode = rec.langCode ?? null;
    const isPrimary = peerId === primaryPeerIdRef.current;
    // Held state from the session this one replaces (an ICE-flap
    // recall ended it mid-queue): consume it here, once — the new
    // session seeds it, so the restart loses nothing the old
    // session had already captured.
    const seedHeldState = pendingHeldStateRef.current.get(peerId);
    if (seedHeldState) pendingHeldStateRef.current.delete(peerId);
    const session = new CallLiveSession({
      fetchToken: async () => {
        // F-5: the legacy prefetch is removed — the token is
        // minted here, at session start, only. AUDIO only
        // (Round 3): the engine always asks for AUDIO, and the
        // route mints AUDIO whatever is asked — the modality
        // argument is ignored.
        const r = await fetchLiveToken(variant === "gemini4" ? GEMINI4_TOKEN_ROUTE : "/api/live-token");
        if (r.token) return { token: r.token };
        return { error: mapTokenError(r.error) };
      },
      systemInstruction: buildInstruction(from, to, voiceModeRef.current === "text"),
      // Dec 12: Gemini 4 Live Translate variant — same session
      // mechanics, translate model + streaming playback.
      ...(variant === "gemini4"
        ? {
            translationTargetLang: to,
            // Non-core Your-language: the real catalogue code is
            // the translationConfig target. Core = no override,
            // byte-identical legacy config.
            ...(isCoreLanguageCode(myCode)
              ? {}
              : { translationTargetCodeOverride: myCode }),
            streamPlayback: true,
            // Dec 13: compact glossary — participant names ride
            // the setup instruction so they stay exact across
            // scripts (sanitised/capped in the builder).
            glossaryTerms: [myNameRef.current, rec.name ?? ""].filter(Boolean),
            // Dec 13: preset voice per speaker (no cloning) —
            // same speaker, same voice all call; different
            // speakers/directions sound different.
            presetVoiceName: presetVoiceForSpeaker(peerId),
          }
        : {}),
      // H2: streamed voice must not start over another
      // voice-over sounding on this phone (conference fan-out
      // TTS, repeat, fallback engines). This engine's own
      // aggregate source ("live") is excluded.
      isOtherVoiceOverPlaying: () =>
        [...voiceOverSourcesRef.current].some((src) => src !== "live"),
      seedHeldState,
      // Mixed speech (Dec 1, 2026): the peer's words arrive in
      // several languages at once, so the session gets the full
      // candidate list, their chosen language first — not one
      // pinned code, and never empty-list auto-detect (the
      // "debería" case). The engine drops transcribed chunks in
      // scripts outside the app's world.
      sourceLanguageCodes:
        peerCode && !isCoreLanguageCode(peerCode)
          ? [justTalkLanguage(peerCode)?.bcp47 ?? peerCode]
          : asrLanguageCodes(from, [from, myLangRef.current]),
      targetLanguageCode: isCoreLanguageCode(myCode)
        ? LANG_BCP47[to]
        : (justTalkLanguage(myCode)?.bcp47 ?? myCode),
      // Bug 7: the voice-over must not start while I am speaking —
      // the engine reads my local-mic meter through this callback.
      isLocalSpeaking: localSpeechActive,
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
      // Group lag fix (Dec 1), extended to 1:1 (Dec 3 + Dec 4):
      // more queued turns before the oldest drops (three peers'
      // turns interleave), and a max wait for a pause in
      // Translated / Moderated calls — a queued voice-over plays
      // after 5 s even without a pause. In 1:1 the polite cap
      // still waits for MY side to be quiet (the voice-over
      // speaks in my ear); the absolute ceiling (Dec 4) plays it
      // after 10 s no matter what — in a two-phones-in-one-room
      // test the local mic hears the other phone's speaker, so
      // "my side quiet" never happens and the polite cap alone
      // never fires (Dec 4 call: 53–185 s voice-over delays).
      // Set here at session start, not only in the mode effect:
      // a session started after the mode is already set (a
      // joiner) would otherwise run with no caps at all.
      queuedTurnsMax: isGroupCall() ? 5 : 3,
      maxQueueWaitMs:
        voiceModeRef.current === "translated" || voiceModeRef.current === "moderated"
          ? GROUP_MAX_QUEUE_WAIT_MS
          : null,
      maxQueueWaitAbsoluteMs:
        voiceModeRef.current === "translated" || voiceModeRef.current === "moderated"
          ? VOICE_OVER_MAX_WAIT_ABSOLUTE_MS
          : null,
      maxQueueWaitNeedsLocalQuiet: !isGroupCall(),
      // Group 15-minute fix (Dec 1): stagger the proactive
      // resumption timers — 0 / 20 s / 40 s by peer order — so
      // three sessions' 9-minute timers do not fire together and
      // 429 the token endpoint at once. 1:1 (one peer) gets 0.
      resumptionJitterMs: isGroupCall()
        ? [...peersRef.current.keys()].indexOf(peerId) * 20000
        : 0,
      // Dec 2: the same peer-order stagger (0 / 800 / 1600 ms)
      // for reconnects — three peers dropping at once used to
      // fetch tokens at the same instant and 429 the free tier.
      reconnectJitterMs: isGroupCall()
        ? [...peersRef.current.keys()].indexOf(peerId) * 800
        : 0,
      // The gesture-created AudioContext — the session reuses it for
      // capture and playback (see unlockAudio). Never let the session
      // create a second context later: on iOS it would stay suspended
      // and the call would be silent while the pill says live.
      audioCtx: sharedAudioCtxRef.current ?? undefined,
      // Silent diagnostics: pipeline events the page cannot see
      // (queue/buffer drops, stale flush, reconnect, live failure)
      // — attributed to this peer, so a group call's log can say
      // WHICH peer's pipeline dropped something.
      onDiagEvent: (kind, detail) =>
        diagRef.current?.noteEngineEvent(kind, detail, shortPeerId(peerId)),
      callbacks: {
        onState: (s) => {
          // Moderated handover signal: a turn's voice-over just
          // drained while I was waiting — the speaker's turn is
          // fully translated and heard, so my side may TAKE the
          // floor once they have then been silent for a short gap.
          // (The transition is tracked here, not from rendered
          // state — the engine can drain between renders.)
          const prev = rec.prevLiveState;
          rec.prevLiveState = s;
          rec.liveState = s;
          // Group fix (Dec 1): the session is ALIVE — log it per
          // peer (a peer with no live-started event is the
          // "translation never happened" signature) and clear the
          // retry counter, so a later failure retries fresh.
          if (s === "listening") {
            // Dec 20 flap budget: a brief establishment does
            // not refill retries (Gemini 502 flap loop pre-
            // empting the held fallback). Stamp healthy-since
            // on entry (not on speaking→listening drains);
            // the failure path refills only after sustained
            // health. The banner still clears — translation
            // IS back right now.
            if (prev !== "listening" && prev !== "speaking") {
              rec.liveListeningSinceAt = Date.now();
            }
            if (isPrimary) setLiveRetryCount(0);
            // Dec 5: a Live session that is LISTENING is a live
            // engine again — set the per-peer state through the
            // single setter (D3).
            setPeerTranslationState(peerId, "live", null, variant);
            if (variant === "gemini4") {
              // M5: "started" counts ESTABLISHED sessions
              // (setupComplete → listening, incl. resumptions);
              // attempts are counted at dispatch, separately.
              // (prev is "ended"/"connecting" on establishment —
              // the session's initial "connecting" setState is a
              // no-op, so prev never reads "connecting" first;
              // speaking→listening drains must not count.)
              if (prev !== "speaking") gemini4InstrRef.current.sessionsStarted++;
              setEngineUi("gemini4");
            }
            if (!rec.liveStartedLogged) {
              rec.liveStartedLogged = true;
              diagRef.current?.noteSessionStart(shortPeerId(peerId), from, to);
            }
          }
          if (prev === "speaking" && s === "listening") {
            // Group: only the floor HOLDER's session draining is a
            // completed turn (another peer's drain is not their
            // turn). 1:1: floorHolderRef is never set (the group
            // arbitrator owns it), and the only remote session IS
            // the holder's — so the latch fires whenever I wait.
            const holderMatches =
              peersRef.current.size >= 2 ? floorHolderRef.current === peerId : true;
            if (
              voiceModeRef.current === "moderated" &&
              floorRef.current === "theirs" &&
              holderMatches
            ) {
              rec.turnDone = true;
              rec.lastTurnCompletedAt = Date.now();
              if (isPrimary) {
                turnDoneRef.current = true;
                lastTurnCompletedAtRef.current = Date.now();
              }
            }
          }
          if (s === "speaking") {
            lastSpokeAtRef.current = Date.now();
            // No setSpokeAny here (Dec 2 round 3): "speaking"
            // is a state, not a turn — the engine enters it on
            // interim output too, which flipped "Translation
            // spoke: yes" with zero translated turns (room
            // 73Y6SM). Only a FINAL translated turn flips it
            // (see onTranslatedText).
          }
          if (isPrimary) prevLiveStateRef.current = s;
          aggregateLiveStateRef.current();
        },
        onHeardText: (text, isFinal, meta) => {
          const fromLang = rec.lang;
          // Dec 12 hero: a non-core peer speaks a script outside
          // the core four by definition — the guard below would
          // drop every heard caption. Voice is unaffected either
          // way; captions for non-core peers pass through.
          const peerNonCore = !!rec.langCode && !isCoreLanguageCode(rec.langCode);
          // QA D3: ONE script-guard rule (lib/peer.ts), shared
          // with the engine. Gemini 4 heard text is NEVER
          // dropped here — the old page guard re-imposed the
          // core-four script check the engine had deliberately
          // bypassed, so a wrong-script Gemini 4 heard final
          // vanished before the store + sendTurnSync below,
          // leaving a translation-only row enrichment could not
          // repair. The original must show and sync as heard
          // (73 languages; translation is audio-derived).
          // Legacy Live keeps the second net: text in no
          // supported script is not shown as the peer's words.
          if (
            fromLang &&
            heardTextDroppedByScriptGuard(text, {
              engine: variant === "gemini4" ? "gemini4" : "live",
              peerNonCore,
            })
          )
            return;
          // Dec 16 language lock (core pair only; non-core peers
          // exempt): Gujarati/other dominant script in an
          // EN<->TE call is a silence hallucination, not a row.
          if (
            fromLang && !peerNonCore &&
            languageLockViolation(text, [fromLang, myLangRef.current])
          )
            return;
          // Dec 6 UAT: "." / "00" is no speech, not a turn —
          // drop it before the diag counts it or the transcript
          // shows it. The script guard above passes letter-less
          // text by design, so this check is separate.
          if (text.trim() && !hasSpeechText(text)) return;
          // Dec 13 echo-hardening: played translation coming
          // back through a mic is not the peer's speech.
          if (heardIsEcho(peerId, text, isFinal === true, meta)) return;
          // Dec 20 hardening: repetition-loop / subtitle-credit
          // finals retract on the Live/Gemini4 path too — Groq
          // and V4 already had this page net, the PRIMARY
          // engine did not, so its silence inventions showed
          // and synced as turns.
          if (isFinal === true && (isRepetitionLoop(text) || isExactRepetitionX2(text) || isCreditPhrase(text))) {
            diagRef.current?.noteEngineEvent("quiet-note", "invented final retracted at page (repetition/credit, live)", shortPeerId(peerId));
            return;
          }
          // Silent diagnostics: final heard turns only (interim
          // updates are cumulative repeats of the same turn) —
          // attributed to this peer, so a group call's log can
          // pair each heard turn with its own translation.
          // Dec 9 (P0): the legacy Live writer carries no engine
          // turn id, so the diag keeps the FIFO fallback for it.
          diagRef.current?.noteHeard(text, isFinal === true, shortPeerId(peerId));
          // Dec 2 round 3: "Heard them" flips ONLY on a FINAL
          // heard turn. Interim text (a fragment like "mo")
          // flipped it to "yes" with zero translated turns
          // (room 73Y6SM) — the indicator lied.
          if (text.trim() && isFinal === true) {
            setHeardAny(true);
            // A turn is in flight — the Moderated watchdog must not
            // fire while the translation is still generating.
            rec.lastTurnActivityAt = Date.now();
            if (isPrimary) lastTurnActivityAtRef.current = Date.now();
          }
          // Rolling transcript (Dec 1 group fix): this peer's
          // turn grows in place — another peer's turn appends
          // its own entry instead of overwriting this one, so a
          // translation is never wiped mid-sentence. The latest
          // turn is mirrored into the legacy caption states.
          updateTranscriptTurn(peerId, fromLang, {
            heard: text,
            heardFinal: isFinal === true,
            turnId: meta?.turnId,
            patchSeq: meta?.patchSeq,
          });
          // Dec 12: fan-out / turn-sync exactly like V4 — the
          // designated listener's turn reaches same-target
          // listeners and the speaker's phone (dedup by turn id).
          if (variant === "gemini4") {
            sendTurnSync(peerId, meta, { heard: text, heardFinal: isFinal === true });
            if (meta?.turnId && text.trim()) {
              const started = claimGemini4TurnStart(peerId, meta.turnId);
              // Dec 13: caption latency measured separately from
              // voice — first heard interim on screen per turn,
              // once (target 400–700 ms; first-audio target
              // 800 ms–1.5 s, both from speech onset).
              if (!gemini4CaptionRecordedRef.current.has(meta.turnId)) {
                gemini4CaptionRecordedRef.current.add(meta.turnId);
                if (gemini4CaptionRecordedRef.current.size > 200) {
                  gemini4CaptionRecordedRef.current = new Set(
                    [...gemini4CaptionRecordedRef.current].slice(-100),
                  );
                }
                gemini4InstrRef.current.record(
                  `${from}->${to}`,
                  "first-caption",
                  Date.now() - started,
                );
              }
              if (isFinal === true) {
                gemini4InstrRef.current.record(`${from}->${to}`, "heard-final", Date.now() - started);
              }
            }
          }
        },
        onTranslatedText: (text, isFinal, meta) => {
          if (translatedIsEchoTurn(peerId, meta)) return;
          if (isFinal === true && text.trim() && (isRepetitionLoop(text) || isExactRepetitionX2(text) || isCreditPhrase(text))) {
            diagRef.current?.noteEngineEvent("quiet-note", "invented translated final retracted at page (repetition/credit, live)", shortPeerId(peerId));
            return;
          }
          // Dec 16 Gemini 4 parity: coverage/transliteration
          // guard on the FINAL (invented number/name/negation,
          // romanised pass-through). A violating final is not
          // delivered or synced; the heard-final rescue
          // re-translates through the guarded route instead.
          // Full coverage only against a FINAL heard line (a
          // partial heard would false-reject); transliteration
          // is source-independent and always checked.
          if (isFinal === true && text.trim()) {
            const turn = meta?.turnId
              ? transcriptTurnsRef.current.find((t) => t.peerId === peerId && t.id === meta.turnId)
              : undefined;
            const violations =
              turn?.heardFinal && turn.heard.trim()
                ? translationCoverageViolations(text, turn.heard, to, from)
                : transliterationViolation(text, to)
                  ? [{ kind: "transliteration" as const, detail: transliterationViolation(text, to) as string }]
                  : [];
            if (violations.length > 0) {
              diagRef.current?.noteEngineEvent(
                "quiet-note",
                `gemini4 coverage guard rejected final (${violations.map((v) => v.kind).join(",")}) — rescue re-translates`,
                shortPeerId(peerId),
              );
              void catchUpPendingTurns(peerId);
              return;
            }
          }
          // Dec 20 realtime: interim Live output fused partial
          // English with the untranslated Gujarati tail in one
          // bubble. Interim display/sync is pure target script
          // (source-script tokens stripped); the FINAL above is
          // coverage-checked on the RAW text, so a leaking final
          // rejects and rescue re-translates the whole code-mix
          // instead of delivering the stripped fragment as done.
          // Astra validation gateway, interim+final same rules:
          // interim pure target script / loop / credit withheld,
          // x2 deduped; all-foreign final rejects to rescue.
          const gateway = text.trim()
            ? validateTranslatedText(text, { isFinal: isFinal === true, targetLang: to })
            : null;
          if (gateway && gateway.action !== "pass") {
            diagRef.current?.noteEngineEvent(
              "quiet-note",
              `live translated ${isFinal ? "final" : "interim"} withheld by validation gateway (${gateway.reasons.join(",")})`,
              shortPeerId(peerId),
            );
            if (isFinal === true) void catchUpPendingTurns(peerId);
            return;
          }
          const displayText = gateway ? gateway.text : text;
          // Dec 2 round 3: "Translation spoke" flips ONLY on a
          // FINAL translated turn, in every mode. Interim text
          // (a fragment, or the model's "<no speech detected>"
          // on a noise blip) flipped it to "yes" with zero
          // translated turns (room 73Y6SM) — the indicator
          // lied. In Text only the translation is displayed,
          // not spoken, but a final translated turn is still
          // the proof translation is flowing.
          if (text.trim() && isFinal === true) {
            setSpokeAny(true);
          }
          if (text.trim()) {
            lastSpokeAtRef.current = Date.now();
            // A turn is in flight — the Moderated watchdog must not
            // fire while the translation is still generating.
            rec.lastTurnActivityAt = Date.now();
            if (isPrimary) lastTurnActivityAtRef.current = Date.now();
          }
          // Silent diagnostics: the translated-final timestamp is
          // the start of the voice-over delay measurement.
          if (isFinal === true && text.trim()) diagTranslatedFinalAtRef.current = Date.now();
          diagRef.current?.noteTranslated(displayText, isFinal === true, shortPeerId(peerId));
          updateTranscriptTurn(peerId, from, {
            translated: displayText,
            translatedFinal: isFinal === true,
            turnId: meta?.turnId,
            patchSeq: meta?.patchSeq,
          });
          if (variant === "gemini4") {
            sendTurnSync(peerId, meta, { translated: displayText, translatedFinal: isFinal === true });
            if (meta?.turnId && isFinal === true && text.trim()) {
              const started = claimGemini4TurnStart(peerId, meta.turnId);
              gemini4InstrRef.current.record(`${from}->${to}`, "translated-final", Date.now() - started);
              gemini4TurnStartedAtRef.current.delete(meta.turnId);
            }
          }
        },
        onUsage: (usage) => {
          if (variant === "gemini4")
            gemini4InstrRef.current.recordUsage(
              usage.totalTokens,
              Date.now(),
              `${peerId}:${usage.sessionKey ?? "session"}`,
            );
        },
        onSpeechOnset: (atMs) => {
          if (variant === "gemini4") gemini4OnsetRef.current.set(peerId, atMs);
        },
        onHeldInputLost: (lostMs) => {
          if (variant !== "gemini4") return;
          gemini4InstrRef.current.heldInputLostMs += lostMs;
          diagRef.current?.noteEngineEvent(
            "buffer-drop",
            `gemini4 held input lost at cap (${lostMs}ms, ${gemini4InstrRef.current.heldInputLostMs}ms this call)`,
            shortPeerId(peerId),
          );
        },
        onHeldInputRescue: (input) => {
          if (variant !== "gemini4" || input.length === 0) return;
          const rescuedMs = Math.round(
            (input.reduce((n, c) => n + c.length, 0) / 16000) * 1000,
          );
          gemini4InstrRef.current.heldInputRescuedMs += rescuedMs;
          const existing = pendingHeldStateRef.current.get(peerId);
          pendingHeldStateRef.current.set(peerId, {
            queue: existing?.queue ?? [],
            input: [...(existing?.input ?? []), ...input],
          });
        },
        onGoAway: () => {
          if (variant === "gemini4") {
            gemini4InstrRef.current.goAways++;
            diagRef.current?.noteEngineEvent("quiet-note", "gemini4 goAway — resuming session", shortPeerId(peerId));
          }
        },
        onResumed: () => {
          if (variant === "gemini4") gemini4InstrRef.current.resumptions++;
        },
        onFirstAudio: (meta, firstAudioAt) => {
          if (variant !== "gemini4" || !meta?.turnId) return;
          // M5: clock from speech onset (claimed here if audio
          // beat the heard interim — fastest turns are sampled,
          // not missing); stamp includes playback lead + gate.
          const started = claimGemini4TurnStart(peerId, meta.turnId);
          gemini4InstrRef.current.record(
            `${from}->${to}`,
            "first-audio",
            (firstAudioAt ?? Date.now()) - started,
          );
        },
        onFailure: (kind) => {
          // The ended session must be cleared from the record —
          // maybeStartTranslatorFor refuses to start while
          // rec.live is set (the round-12 Bug-5 retry-button
          // trap), and the retry below re-enters it.
          rec.live = null;
          rec.liveState = "ended";
          if (isPrimary) liveRef.current = null;
          // Dec 3 missed-turn fix: translate the open heard turns
          // before they are orphaned with the dead session (the
          // 7-turn burst in the Dec 3 test call). The retry /
          // fallback below then only has to handle FUTURE turns.
          void catchUpPendingTurns(peerId);
          if (variant === "gemini4") {
            // Dec 12: seamless fallback — the speculative
            // pipeline (V4: transcribe + translate + TTS, then
            // Groq, then Web Speech) starts NOW, open heard
            // turns were just rescued above, and the label
            // honestly switches to the backup engine. A bounded
            // Gemini 4 retry later pre-empts the fallback; a
            // tier refusal (model-unavailable / no-key) never
            // retries inside the call.
            gemini4InstrRef.current.sessionsFailed++;
            if (kind === "rate-limited") gemini4InstrRef.current.rateLimited++;
            if (rec.translatorKind === "gemini4") rec.translatorKind = null;
            // Dec 12 hero fix (QA MEDIUM): the speculative backup
            // only covers hi/te/gu/en. For a non-core pair no
            // backup is started below, so the label must say
            // paused/retrying — never "Backup engine …".
            // Re-QA residual: the per-peer state must say so too.
            // `failed-over` derives pill/diagnostics "Translation
            // via fallback" (§7.5 row 4) — false when nothing was
            // started. Non-core gets the distinct `paused` state
            // (row 4a: "Translation paused — retrying"); core
            // pairs keep `failed-over` and the fallback pill,
            // because the backup really serves them below.
            const nonCorePair =
              !isCoreLanguageCode(myLangCodeRef.current) ||
              (!!rec.langCode && !isCoreLanguageCode(rec.langCode));
            setPeerTranslationState(
              peerId,
              nonCorePair ? "paused" : "failed-over",
              kind,
              "gemini4",
              "transcribe",
            );
            setEngineUi(nonCorePair ? "paused" : "fallback");
            diagRef.current?.noteEngineEvent(
              "quiet-note",
              nonCorePair
                ? `gemini4 failed (${kind}) — non-core pair, translation paused, retrying`
                : `gemini4 failed (${kind}) — speculative fallback serving`,
              shortPeerId(peerId),
            );
            rec.gemini4Retries = retryCountAfterFailure(rec.gemini4Retries, rec.liveListeningSinceAt, Date.now());
            rec.liveListeningSinceAt = null;
            const decision = fallbackDecision(kind as Gemini4FailureKind, rec.gemini4Retries);
            if (decision.retryGemini4 && !tearingDownRef.current) {
              rec.gemini4Retries++;
              if (rec.gemini4RetryTimer) clearTimeout(rec.gemini4RetryTimer);
              rec.gemini4RetryTimer = setTimeout(() => {
                rec.gemini4RetryTimer = null;
                // M2 recheck: the world may have changed in
                // 15/30/60 s (peer left, mode switched, another
                // path already recovered Gemini 4). Never start
                // directly — rescue open heard turns, then
                // re-enter through the routing dispatcher, which
                // re-derives conference designation (no duplicate
                // session / double fan-out), same-language (no
                // echo-off session) and Read mode (speculative
                // keeps serving, H3).
                const action = () =>
                  gemini4RetryAction({
                    peerPresent: peersRef.current.get(peerId) === rec,
                    tearingDown: tearingDownRef.current,
                    inCall: screenRef.current === "calling",
                    mode: voiceModeRef.current,
                    alreadyGemini4:
                      rec.translatorKind === "gemini4" && rec.live !== null,
                  });
                if (action() !== "redispatch") return;
                void (async () => {
                  await catchUpPendingTurns(peerId);
                  // Recheck again after the rescue await.
                  if (action() !== "redispatch") return;
                  maybeStartTranslatorForRef.current(peerId);
                })();
              }, decision.retryDelayMs);
            }
            // For a non-core pair the backup would translate
            // into the core fallback language — wrong words in
            // the wrong language. Pause honestly instead; the
            // Gemini 4 retry timer above is the recovery path.
            if (!nonCorePair && !tearingDownRef.current && screenRef.current === "calling") {
              startV4For(peerId);
            }
            aggregateLiveStateRef.current();
            return;
          }
          // The failure card is primary-scoped (as in 1:1): a
          // non-primary session failing just ends that pipeline —
          // the other peers' translations keep going. D3: the
          // per-peer state is set for EVERY peer (no `isPrimary`
          // gate on the failure flag itself) — the pill names the
          // failure per peer; the aggregate live-state mirror
          // stays primary-scoped.
          setPeerTranslationState(peerId, "failed-over", kind, "live", "transcribe");
          if (isPrimary) {
            setLiveState("ended");
          }
          // Group fix (Dec 1): a failed session used to stay dead
          // for the whole call — one rate-limited token fetch at
          // call start silenced that peer's translation with no
          // retry and (non-primary) no banner at all. Retry
          // rate-limited / unavailable failures on a backoff
          // (max 3 attempts); no-key never retries (the key is
          // missing, so a retry cannot help).
          rec.liveRetries = retryCountAfterFailure(rec.liveRetries, rec.liveListeningSinceAt, Date.now());
          rec.liveListeningSinceAt = null;
          if (
            (kind === "rate-limited" || kind === "unavailable") &&
            rec.liveRetries < LIVE_RETRY_MAX
          ) {
            rec.liveRetries++;
            // P0-3: surface the retry on screen — "Translation
            // paused — retrying (N/3)".
            if (isPrimary) setLiveRetryCount(rec.liveRetries);
            // Rate-limited: the free tier needs real time to
            // recover — retrying after 5 s just 429s again (Dec
            // 2: a rate-limited failure was retried 0.1 s
            // later). Floor the first retry at 15 s.
            const delay =
              kind === "rate-limited"
                ? Math.max(liveRetryDelayMs(rec.liveRetries, peerId), 15000)
                : liveRetryDelayMs(rec.liveRetries, peerId);
            diagRef.current?.noteSessionRetry(shortPeerId(peerId), rec.liveRetries, kind);
            if (rec.liveRetryTimer) clearTimeout(rec.liveRetryTimer);
            rec.liveRetryTimer = setTimeout(() => {
              rec.liveRetryTimer = null;
              maybeStartTranslatorFor(peerId);
            }, delay);
          } else if (isPrimary) {
            // P0-3: no retry is coming (max reached, or no-key) —
            // the retry banner must not linger.
            setLiveRetryCount(0);
          }
          // Dec 3 fallback chain: start the Groq fallback for
          // this peer NOW — in parallel with the retry timer
          // above, not after it. A rate-limited Live session
          // waits 15 s+ per retry (x3); translation resumes in
          // seconds via Groq, and the Live retry pre-empts it
          // when it recovers. No-key / session-unavailable never
          // retry, so the fallback is the only path. (Not during
          // teardown — a deliberate end must not start a session.)
          if (!tearingDownRef.current && screenRef.current === "calling") {
            startGroqFor(peerId);
          }
          aggregateLiveStateRef.current();
        },
        onInterrupted: () => {
          // Silent diagnostics: the peer talked over a spoken turn.
          diagRef.current?.noteInterrupt();
          snapRemoteVolumeFull();
        },
        // A turn's voice-over just started playing — count it
        // here, not on the session, so the count survives a
        // session restart (an ICE-flap recall ends the old
        // session and its per-session counter resets with it).
        onTurnPlayed: (text) => {
          // Conversation repair (Dec 2): a Live voice-over
          // always wins over a local repeat — cancel any repeat
          // in progress so the two never talk over each other.
          try {
            window.speechSynthesis?.cancel();
          } catch {
            /* ignore */
          }
          playedTurnsTotalRef.current += 1;
          utteranceRegistryRef.current.claimVoice({ speakerId: peerId, text, source: "local", registerOnly: true });
          registerPlayedEchoText(text, "local-tts");
          playedTurnTextsRef.current.push(text);
          while (playedTurnTextsRef.current.length > 50) playedTurnTextsRef.current.shift();
          // Silent diagnostics: voice-over delay = translated-final
          // to speaking. (A queued turn's delay includes its wait
          // for the next pause — that IS the delay the user feels.)
          diagRef.current?.noteTurnPlayed(
            text,
            diagTranslatedFinalAtRef.current > 0
              ? Date.now() - diagTranslatedFinalAtRef.current
              : undefined,
          );
        },
        // QA D1/D4: streamed first-audio echo registration +
        // audible-playback signal for the local-speech bar.
        onVoiceOverText: (text, turnId) => {
          registerPlayedEchoText(text, "local-tts");
          // Streamed audio cannot be pre-claimed, but register
          // the claim at FIRST AUDIO (owner = turn id) so a
          // fan-out copy queued behind it stands down.
          utteranceRegistryRef.current.claimVoice({
            speakerId: peerId, turnId, text, source: "local", registerOnly: true,
          });
        },
        onAudiblePlayback: (playing) => setAudibleVoiceOverSource("live", playing),
        // Item 5 — the pill reads the primary session's queued
        // state ("Translation queued — speaks at the next pause").
        onQueuedChange: (queued) => {
          // Silent diagnostics: a voice-over held for the next pause.
          diagRef.current?.noteQueued(queued);
          if (isPrimary) setTranslationQueued(queued);
        },
      },
    });
    // Dec 3 fallback chain: Live is back (fresh start or retry)
    // — pre-empt any Groq fallback still translating for this
    // peer, or two engines would double-translate the same
    // speech. Live is primary and always wins when it recovers.
    // The Web Speech session ends too if no peer needs it
    // anymore (this peer's kind just moved back to "live").
    endGroqFor(peerId);
    if (variant === "gemini4") {
      // Primary (re)starting pre-empts the speculative fallback.
      if (rec.v4) { rec.v4.end("user"); rec.v4 = null; rec.v4SttLeg = null; }
      // M5: dispatch is an ATTEMPT; the label flips to Gemini 4
      // only when the session is established (listening).
      gemini4InstrRef.current.sessionsAttempted++;
    }
    rec.translatorKind = variant;
    engineAttemptsRef.current.push(variant);
    while (engineAttemptsRef.current.length > 20) engineAttemptsRef.current.shift();
    updateWebSpeechSession();
    rec.live = session;
    rec.liveState = "connecting";
    if (isPrimary) {
      liveRef.current = session;
    }
    // D3: a fresh session resets this peer's state to `unknown`
    // through the single setter — `live` arrives on listening.
    setPeerTranslationState(peerId, "unknown", null, variant);
    aggregateLiveStateRef.current();
    void session.start(remote).catch(() => {
      /* onFailure handles it */
    });
  }, [catchUpPendingTurns, claimGemini4TurnStart, endGroqFor, heardIsEcho, localSpeechActive, registerPlayedEchoText, setAudibleVoiceOverSource, setPeerTranslationState, startGroqFor, startV4For, sendTurnSync, translatedIsEchoTurn, updateTranscriptTurn, updateWebSpeechSession]);

  // Dec 12: primary dispatch — Gemini 4 Live Translate first
  // (one session per speaker→my-language; conference routing
  // above already dedups to one designated listener per target
  // language, same-language listeners hear the original).
  // Same-language 1:1 and explicit ?engine=v4|v5|speculative run
  // the speculative pipeline primary. Gemini 4 failure falls
  // back to that same pipeline (see onFailure above).
  const startPrimaryFor = useCallback(
    (peerId: string) => {
      // R3 SRC1 PRIMARY dispatch suppression: a speaker-owned
      // (speaker1) peer transcribes its own mic; Gemini 4
      // Live / V4 receiver engines NEVER start for them, and
      // a running one ends when the cap arrives. Legacy peers
      // (no cap) keep today's engines — mixed-version rooms
      // degrade per-speaker, never duplicate.
      if (jtceOn(jtceModeRef.current) &&
          jtceSessionRef.current?.peerIsSpeakerOwned(peerId)) {
        const rec0 = peersRef.current.get(peerId);
        if (rec0?.v4 || rec0?.groq || rec0?.live) endLiveFor(peerId);
        return;
      }
      const rec = peersRef.current.get(peerId);
      if (!rec) return;
      const from = peerLangOverrideRef.current ?? rec.lang;
      // Dec 12 hero: a non-core language on either side can only
      // run on Gemini 4 Live Translate (the speculative backup
      // covers hi/te/gu/en only). Force the Gemini 4 dispatch
      // even when the core fallbacks look same-language (e.g. I
      // picked French, core fallback "en", peer speaks English).
      // Read/text included (QA MEDIUM fix): the session is built
      // with the real catalogue target code and
      // speakTranslation=false in Read mode, so captions land in
      // my real language with no voice-over — never the
      // speculative pipeline's English fallback. The hero/joiner
      // notes say exactly this.
      const nonCorePair =
        !isCoreLanguageCode(myLangCodeRef.current) ||
        (!!rec.langCode && !isCoreLanguageCode(rec.langCode));
      if (nonCorePair && voiceModeRef.current !== "call") {
        if (myLangCodeRef.current === (rec.langCode ?? from)) {
          // Same real language both sides: nothing to translate.
          // Never start the speculative pipeline — it would
          // target the core fallback. Original voice + heard
          // captions are the truth here.
          setEngineUi("paused");
          return;
        }
        if (primaryEngine !== "gemini4") {
          // Pinned speculative engine cannot serve a non-core
          // pair; say paused instead of translating into the
          // English fallback.
          setEngineUi("paused");
          return;
        }
        if (rec.live && rec.translatorKind === "gemini4") return;
        startLiveFor(peerId, "gemini4");
        return;
      }
      // H3 (core pairs): Gemini 4 only in voice modes —
      // Read/text restores speculative-first (no AUDIO session,
      // no token burn). Non-core pairs returned above: their
      // Read captions run on Gemini 4 with the real target.
      if (
        shouldUseGemini4({
          primary: primaryEngine,
          sourceLang: from,
          targetLang: myLangRef.current,
          mode: voiceModeRef.current,
        })
      ) {
        if (rec.live && rec.translatorKind === "gemini4") return;
        startLiveFor(peerId, "gemini4");
        return;
      }
      // Speculative is serving (pinned, Read mode, or
      // same-language): the label says so, never Gemini 4.
      setEngineUi("speculative");
      startV4For(peerId);
    },
    [primaryEngine, startLiveFor, startV4For, endLiveFor],
  );

  // Engine dispatch (Dec 3 translation fix, re-pointed Dec 8 for
  // V4) — WHICH engine translates a peer depends on the mode, because
  // the engines have different shapes. Every call site funnels
  // through here.
  //
  // V4 (Dec 8, 2026 — this branch IS V4): the V4 engine runs in
  // EVERY translation mode — Text only AND the spoken modes. Text
  // only is a whole-turn text pipeline (streaming STT + B→D
  // translate, ~1 s/turn), so the old Dec 3 reason for keeping
  // Live out of Text only (Live-as-text finalises at p50 13 s)
  // does not apply: V4 never runs Live-as-text. The spoken modes
  // get the same engine plus the device voice-over. On V4 failure
  // the chain falls back to Groq, then Web Speech (see
  // startV4For's onFailure). startLiveFor is retained on this
  // branch but is no longer dispatched to — V1/V2/V3 keep it on
  // their branches.
  const maybeStartTranslatorFor = useCallback(
    (peerId: string) => {
      if (voiceModeRef.current === "call") return;
      // R3 SRC1: speaker1 suppression at PRIMARY dispatch —
      // before routing, takeover and fan-out paths. No
      // receiver engine for a speaker-owned peer, ever;
      // running engines end when the cap arrives.
      if (jtceOn(jtceModeRef.current) &&
          jtceSessionRef.current?.peerIsSpeakerOwned(peerId)) {
        const rec0 = peersRef.current.get(peerId);
        if (rec0?.v4 || rec0?.groq || rec0?.live) endLiveFor(peerId);
        takeoverSpeakersRef.current.delete(peerId);
        return;
      }
      // Conference routing gate (Dec 11): in a 3–4 person room only
      // the designated listener per (speaker, target language) runs
      // an engine. Same-language listeners hear the original;
      // same-target listeners receive the fan-out. 1:1 is untouched
      // (myRoutingAction returns "translate" below 3 people). If a
      // session is already running for a peer I no longer serve
      // (roster/language change re-elected), end it — the new
      // designated listener's fan-out takes over, and open heard
      // turns are rescued before the session dies (catch-up inside
      // endLiveFor callers / rescue watchdog).
      const conf = confParticipants();
      const routing = myRoutingAction(conf, myPeerIdRef.current, peerId);
      // D9: speaker language unknown in a conference — wait for
      // it instead of every listener starting an engine (dedup
      // broken at join). 1:1 keeps the legacy start (the engine
      // detects the language itself).
      if (routing.action === "none" && conf.length >= 3) return;
      // D3: I self-designated for this speaker (designated
      // translator silent past the timeout) — my engine runs
      // even though routing says receive-fanout, until the
      // designated delivers again (applyTurnSync stands me down).
      if (routing.action === "receive-fanout" && takeoverSpeakersRef.current.has(peerId)) {
        startPrimaryFor(peerId);
        return;
      }
      if (routing.action === "receive-fanout" || routing.action === "original") {
        const rec = peersRef.current.get(peerId);
        if (rec?.v4 || rec?.groq || rec?.live) {
          void catchUpPendingTurns(peerId);
          endLiveFor(peerId);
        }
        return;
      }
      startPrimaryFor(peerId);
    },
    [startPrimaryFor, confParticipants, catchUpPendingTurns, endLiveFor],
  );

  maybeStartTranslatorForRef.current = maybeStartTranslatorFor;

  // Conference re-evaluation (Dec 11): roster / language / profile
  // changes can re-elect designated translators. Re-run the routing
  // gate for every peer: newly-designated listeners start engines,
  // newly-redundant ones stop (inside maybeStartTranslatorFor).
  // This is also the takeover path when a designated translator
  // leaves — the next-lowest same-language listener is designated
  // by the same deterministic rule on every phone.
  const reevaluateConferenceRouting = useCallback(() => {
    if (voiceModeRef.current === "call") return;
    for (const id of [...peersRef.current.keys()]) maybeStartTranslatorFor(id);
  }, [maybeStartTranslatorFor]);
  const reevaluateConferenceRoutingRef = useRef(reevaluateConferenceRouting);
  reevaluateConferenceRoutingRef.current = reevaluateConferenceRouting;

  // D3 designated-failure takeover tick (1 s, conference only):
  // track each speaker's speech (RMS / speaking signal); if they
  // spoke and no fan-out patch arrived during that speech past
  // the timeout, the designated translator's engine/data path is
  // dead — self-designate and start my engine for that speaker.
  // The missed sentence itself may already be gone (capture
  // starts now); every following turn is saved, and my fan-out
  // is tagged takeover so same-target listeners accept it while
  // the designated stays silent on their side too.
  useEffect(() => {
    if (screen !== "calling") return;
    const id = setInterval(() => {
      if (tearingDownRef.current) return;
      if (voiceModeRef.current === "call") return;
      const conf = confParticipants();
      if (conf.length < 3) return;
      const now = Date.now();
      for (const rec of peersRef.current.values()) {
        const speaking =
          rec.speaking ||
          (rec.peerSpeaking && now - rec.peerSpeakingAt < SPEAKING_SIGNAL_TTL_MS);
        const tracked = confSpeechRef.current.get(rec.id);
        if (speaking) {
          if (!tracked || now - tracked.lastAt > 3000) {
            confSpeechRef.current.set(rec.id, { startedAt: now, lastAt: now });
            continue;
          }
          tracked.lastAt = now;
          // Fall through: continuous speech past the cap with no
          // fan-out is also a dead designated path (D3).
          if (now - tracked.startedAt < 15000) continue;
        }
        if (!tracked) continue;
        const routing = myRoutingAction(conf, myPeerIdRef.current, rec.id);
        if (routing.action !== "receive-fanout") {
          takeoverSpeakersRef.current.delete(rec.id);
          continue;
        }
        if (takeoverSpeakersRef.current.has(rec.id)) continue;
        const lastFanout =
          lastDesignatedFanoutRef.current.get(`${rec.id}|${myLangRef.current}`) ?? 0;
        if (
          shouldTakeoverDesignated({
            now,
            speechStartedAt: tracked.startedAt,
            lastSpeechAt: tracked.lastAt,
            lastFanoutAt: lastFanout,
          })
        ) {
          takeoverSpeakersRef.current.add(rec.id);
          diagRef.current?.noteEngineEvent(
            "conference-takeover",
            `designated silent for ${shortPeerId(rec.id)} — self-designated`,
          );
          maybeStartTranslatorFor(rec.id);
        }
      }
    }, 1000);
    return () => clearInterval(id);
  }, [screen, confParticipants, maybeStartTranslatorFor]);

  const maybeStartTranslator = useCallback(() => {
    const pid = primaryPeerIdRef.current;
    if (pid) maybeStartTranslatorFor(pid);
  }, [maybeStartTranslatorFor]);

  // Dec 10 (guest-stall fix): re-translate ONE failed turn.
  // The turn is reopened (failed cleared), its bounded-rescue
  // state is reset, and the rescue re-issues translate for it
  // at once. Works for a turn this phone transcribed AND for a
  // synced copy (the rescue is just an HTTP translate of the
  // heard text — it needs no engine session). A turn that is
  // not failed is a no-op: only failed turns have a retry.
  const retryTurn = useCallback(
    (turnId: string): void => {
      const turn = transcriptTurnsRef.current.find((t) => t.id === turnId);
      if (!turn || !turn.failed) return;
      // D3: my own synced turn is retried on the listener's
      // phone (it owns the rescue direction); retrying here
      // would translate into my own language. The button is
      // hidden for own turns — this is the belt to that brace.
      if (turn.peerId === myPeerIdRef.current || turn.id.startsWith("sync-")) return;
      updateTranscriptTurn(turn.peerId, turn.fromLang, { failed: false, turnId });
      rescueAttemptsRef.current.delete(turnId);
      rescueClaimedRef.current.delete(turnId);
      void rescuePendingTurns(turn.peerId, { reason: "catch-up" });
    },
    [rescuePendingTurns, updateTranscriptTurn],
  );

  const retryTranslation = useCallback(() => {
    // Clear the primary peer's record too — maybeStartTranslatorFor
    // refuses to start a session while rec.live is set, so leaving
    // the ended session there made the retry button a no-op (the UI
    // sat on "connecting" forever after a failure). Found by the
    // round-12 Bug-5 suite check.
    const pid = primaryPeerIdRef.current;
    if (pid) {
      const rec = peersRef.current.get(pid);
      if (rec?.liveRetryTimer) {
        clearTimeout(rec.liveRetryTimer);
        rec.liveRetryTimer = null;
      }
      // A manual retry re-arms the auto-retry budget — the new
      // session gets its own 3 attempts instead of inheriting
      // the exhausted one from the failed session.
      if (rec) rec.liveRetries = 0;
      if (rec?.gemini4RetryTimer) {
        clearTimeout(rec.gemini4RetryTimer);
        rec.gemini4RetryTimer = null;
      }
      if (rec) rec.gemini4Retries = 0;
      if (rec?.live) {
        rec.live.end("user");
        rec.live = null;
        rec.liveState = "ended";
      }
      // V4 (Dec 8): the retry restarts the V4 engine too — it is
      // the primary on this branch, and leaving the ended session
      // there made the retry button a no-op (the round-12 Bug-5
      // trap, same shape as Live's).
      if (rec?.v4) {
        rec.v4.end("user");
        rec.v4 = null;
        rec.v4SttLeg = null;
      }
    }
    if (liveRef.current) {
      liveRef.current.end("user");
      liveRef.current = null;
    }
    // Dec 5: a retry also restarts the dead chain — end the
    // failed Web Speech session (it clears the stale
    // "webspeech" translatorKind on every peer) and clear every
    // peer's translation state to `unknown` through the single
    // setter (D3), so maybeStartTranslator can re-run the full
    // chain (Groq first in Text only, Live first in the spoken
    // modes) from a clean slate.
    endWebSpeech();
    for (const id of peersRef.current.keys()) {
      setPeerTranslationState(id, "unknown", null, null);
    }
    setLiveState("connecting");
    setTranslationQueued(false);
    // Re-arm the silence clock for the fresh session.
    setRawFallback(false);
    setSpokeAny(false);
    lastSpokeAtRef.current = 0;
    connectedAtRef.current = Date.now();
    maybeStartTranslator();
    // Dec 10 (guest-stall fix): the button used to restart the
    // SESSION only — the stuck turns stayed stuck (repro S3:
    // 10 s after Retry, all 3 turns still untranslated). A retry
    // now also rescues the stuck turns: every FAILED turn is
    // reopened (failed cleared, rescue attempts reset) and the
    // catch-up re-translates the open turns for EVERY peer.
    // The rescue is session-independent (an HTTP translate of
    // the heard text), so it runs as soon as the session
    // restart is dispatched — it does not wait for the new
    // session to reach listening.
    for (const peerId of peersRef.current.keys()) {
      for (const t of transcriptTurnsRef.current) {
        if (t.peerId !== peerId || !t.failed) continue;
        updateTranscriptTurn(peerId, t.fromLang, { failed: false, turnId: t.id });
        rescueAttemptsRef.current.delete(t.id);
        rescueClaimedRef.current.delete(t.id);
      }
      void catchUpPendingTurns(peerId);
    }
  }, [catchUpPendingTurns, endWebSpeech, maybeStartTranslator, setPeerTranslationState, updateTranscriptTurn]);

  // ------------------------------------------------------------------
  // Group calls (max 4, mesh). Forward refs for the media/data
  // wiring callbacks, which are defined below this block but are
  // needed by dialPeer (the roster drives outbound dials).
  // ------------------------------------------------------------------
  const wireMediaConnRef = useRef<(conn: MediaConnection, peerId?: string) => void>(() => {});
  const wireDataConnRef = useRef<(conn: DataConnection, peerId?: string) => void>(() => {});
  const handleIncomingCallRef = useRef<(incoming: MediaConnection, stream: MediaStream | null) => void>(() => {});
  const dialPeerRef = useRef<(id: string, lang?: Lang | null) => void>(() => {});
  const removePeerRef = useRef<(id: string, reason: "bye" | "flap" | "left") => void>(() => {});
  const teardownRef = useRef<() => void>(() => {});
  // sendMode / sendFloor are defined before the group helpers, so
  // they reach the fan-out through these refs.
  const sendToAllDataConnsRef = useRef<(msg: PeerMessage) => boolean>(() => false);
  const broadcastFloorStateRef = useRef<(holder: string | null) => void>(() => {});

  // Group = 2 or more remote peers (3+ people in the call).
  const isGroupCall = useCallback(() => peersRef.current.size >= 2, []);

  // Every hidden <audio> element carrying a remote stream: the
  // always-mounted primary element plus one per additional peer.
  const allRemoteAudioEls = useCallback(() => {
    const els: HTMLAudioElement[] = [];
    if (remoteAudioRef.current) els.push(remoteAudioRef.current);
    for (const el of remoteAudioElsRef.current.values()) els.push(el);
    return els;
  }, []);

  // Get-or-create a peer's record. The primary is NOT set here —
  // wireMediaConn owns it (first wired media conn), so the
  // primary is always a peer with a live media path.
  const ensurePeerRecord = useCallback((id: string, lang?: Lang | null): PeerRecord => {
    let rec = peersRef.current.get(id);
    if (!rec) {
      rec = {
        id,
        lang: lang ?? null,
        name: null,
        muted: false,
        deviceId: null,
        mediaConn: null,
        mediaConnAt: 0,
        dataConn: null,
        pc: null,
        iceState: null,
        stream: null,
        isFake: false,
        live: null,
        liveState: "ended",
        prevLiveState: "ended",
        analyser: null,
        analyserSource: null,
        speaking: false,
        peerSpeaking: false,
        peerSpeakingAt: 0,
        lastSpeechAt: 0,
        lastSoundAt: 0,
        mediaFlowing: false,
        heardAny: false,
        turnDone: false,
        rtpStalled: false,
        prevBytes: 0,
        rtpDelta: 0,
        lastGrowthAt: 0,
        dialing: false,
        expectReplacement: false,
        lastTurnActivityAt: 0,
        lastTurnCompletedAt: 0,
        byeReceived: false,
        redialAttempts: 0,
        liveRetries: 0,
        liveRetryTimer: null,
        gemini4Retries: 0,
        gemini4RetryTimer: null,
        liveListeningSinceAt: null,
        v4ListeningSinceAt: null,
        liveStartedLogged: false,
        v4: null,
        v4SttLeg: null,
        groq: null,
        translatorKind: null,
      };
      peersRef.current.set(id, rec);
    } else if (lang && !rec.lang) {
      rec.lang = lang;
    }
    return rec;
  }, []);

  // Rebuild the "who is in this call" list from the roster +
  // the peers actually connected. Order: me, host, then roster
  // order. Called on join/leave/roster change and on the 1 s
  // diagnostics tick (which refreshes the speaking dots).
  const syncParticipants = useCallback(() => {
    const myId = myPeerIdRef.current;
    const hostId = hostIdRef.current;
    const primaryId = primaryPeerIdRef.current;
    const roster = rosterRef.current;
    // Membership comes from the ROSTER only — the peer-record map
    // is connection state, not membership. A record for someone
    // turned away at the cap (or a stale record for someone who
    // left) must not make them a "participant" (Dec 1: the 5th
    // joiner's record inflated peerCount to 5 while the roster
    // was still 4).
    const ids = new Set<string>();
    for (const p of roster) ids.add(p.id);
    if (myId) ids.add(myId);
    const rank = (id: string) => (id === myId ? 0 : id === hostId ? 1 : 2);
    const rosterIdx = (id: string) => {
      const i = roster.findIndex((p) => p.id === id);
      return i === -1 ? 999 : i;
    };
    const list: ParticipantView[] = [...ids]
      .sort((a, b) => rank(a) - rank(b) || rosterIdx(a) - rosterIdx(b))
      .map((id) => {
        const rec = peersRef.current.get(id);
        const entry = roster.find((p) => p.id === id);
        // Speaking indicator (Dec 1): a peer shows as speaking
        // when the local RMS meter on their stream says so, OR
        // when they signaled it themselves over the data channel
        // within the last 4 s. My own row uses my mic level.
        const speaking =
          id === myId
            ? localSpeakingRef.current
            : rec
              ? rec.speaking ||
                (rec.peerSpeaking && Date.now() - rec.peerSpeakingAt < SPEAKING_SIGNAL_TTL_MS)
              : false;
        // Moderated mode: who holds the floor — 1:1 from the
        // floor state, group from the host's floor-state
        // broadcast. The speaking indicator reflects the holder
        // (only the holder's mic is live), and their tile also
        // carries a "Has the floor" badge.
        const floorHolderId =
          voiceModeRef.current === "moderated"
            ? peersRef.current.size >= 2
              ? floorHolderRef.current
              : floorRef.current === "mine"
                ? myId
                : floorRef.current === "theirs"
                  ? primaryId
                  : null
            : null;
        // Dec 5 follow-up: WHY they are away. A peer whose
        // audio never arrived is "waiting for audio", not
        // "stepped away" — the banner must not claim they left
        // when they were never heard. Only a peer with media
        // behind them reads as stepped away. "Audio" means a
        // LIVE audio track — a bare MediaStream object (the
        // empty stream the mic-blocked path places) carries no
        // audio and must not count. The flag itself (isAway) is
        // unchanged, so the 3-minute grace and the watchdog keep
        // working off it.
        const isAway = backgroundedPeersRef.current.has(id);
        const hasAudio =
          id === myId
            ? (localStreamRef.current?.getAudioTracks().some((t) => t.readyState === "live") ??
              false)
            : (rec?.stream?.getAudioTracks().some((t) => t.readyState === "live") ?? false);
        const confName =
          id === myId ? (myNameRef.current || null) : (entry?.name ?? rec?.name ?? null);
        const guestIdx = roster.filter((q) => q.id !== hostId).findIndex((q) => q.id === id);
        const roleLabel =
          id === myId ? "You" : id === hostId ? "Host" : `Guest ${guestIdx + 1}`;
        const rIdx = rosterIdx(id);
        return {
          id,
          lang: entry?.lang ?? rec?.lang ?? (id === myId ? myLangRef.current : null),
          langCode:
            id === myId
              ? myLangCodeRef.current
              : (entry?.langCode ?? rec?.langCode ?? null),
          name: confName,
          displayName: displayNameFor(
            { id, lang: entry?.lang ?? rec?.lang ?? null, name: confName, isHost: id === hostId },
            roleLabel,
          ),
          initials: initialsFor(confName, roleLabel),
          // D9: the host-assigned colour slot from the roster —
          // stable when someone ahead leaves. Roster index only
          // as the old-client fallback.
          color: avatarColorFor(
            entry?.colorIndex ?? (rIdx === 999 ? -1 : rIdx),
            id,
          ),
          rosterIndex: rIdx === 999 ? -1 : rIdx,
          muted:
            id === myId ? mutedRef.current : (entry?.muted ?? rec?.muted ?? false),
          speaking,
          hasFloor: id === floorHolderId,
          isHost: id === hostId,
          isMe: id === myId,
          isPrimary: id === primaryId,
          isAway,
          hasAudio,
          awayKind: isAway ? (hasAudio ? "away" : "no-audio") : null,
        };
      });
    setParticipants(list);
  }, []);

  // Speaking indicator (Dec 1): apply a peer's speaking signal
  // (their own mic level, sent over the data channel). The signal
  // only ORs in — the local RMS meter on their stream is the
  // primary source, and the signal expires 4 s after the last
  // refresh, so a lost "false" can never stick the badge on.
  // Unknown peer id (a stale message after they left) is ignored.
  const applySpeakingMessage = useCallback((from: string, speaking: boolean, at?: number) => {
    const rec = peersRef.current.get(from);
    if (!rec) return;
    rec.peerSpeaking = speaking;
    rec.peerSpeakingAt = Date.now();
    // Silent diagnostics: the peer's speaking transitions, with
    // the receiver-measured signal latency (sender's `at` to
    // arrival) — the indicator-lag evidence for the next real
    // call. A missing `at` (old clients, test hook) logs no
    // latency rather than a bogus one.
    const latencyMs = typeof at === "number" && at > 0 ? Date.now() - at : undefined;
    diagRef.current?.noteSpeaking(from, speaking, latencyMs);
    syncParticipants();
  }, [syncParticipants]);
  applySpeakingMessageRef.current = applySpeakingMessage;
  // Dec 3 minimize fix: ref mirrors so the data handler (defined
  // later, in wireDataConn) can mark/clear the away flag without
  // dragging the callbacks into its dependency list.
  const markPeerBackgroundedRef = useRef(markPeerBackgrounded);
  markPeerBackgroundedRef.current = markPeerBackgrounded;
  const clearPeerBackgroundedRef = useRef(clearPeerBackgrounded);
  clearPeerBackgroundedRef.current = clearPeerBackgrounded;
  // Dec 5 follow-up #3: ref mirrors so the data handler (and
  // removePeer / onRemoteStream, defined later) can arm/cancel
  // the fast-close timer without dragging the callbacks into
  // their dependency lists.
  const cancelLeavingGraceRef = useRef(cancelLeavingGrace);
  cancelLeavingGraceRef.current = cancelLeavingGrace;
  const handlePeerLeavingRef = useRef(handlePeerLeaving);
  handlePeerLeavingRef.current = handlePeerLeaving;
  const handleReplacedRef = useRef(handleReplaced);
  handleReplacedRef.current = handleReplaced;
  // Dec 5 follow-up: the away banner + badges now derive from
  // the participants list, so marking/clearing must refresh it
  // at once — the old banner read the awayPeers state directly,
  // and nothing else re-ran syncParticipants on a backgrounded
  // message (the next roster beat could lag it 5 s).
  const syncParticipantsRef = useRef(syncParticipants);
  syncParticipantsRef.current = syncParticipants;

  // Promote a peer to primary: every single-peer mirror (media
  // conn, pc, stream, lang, session, analyser) moves to them,
  // and their audio moves onto the always-mounted element (never
  // two elements on one stream — that would double the audio).
  // Passing null clears the mirrors (no peers left).
  const setPrimaryPeer = useCallback((id: string | null) => {
    if (id === null) {
      primaryPeerIdRef.current = null;
      mediaConnRef.current = null;
      mediaPcRef.current = null;
      remoteStreamRef.current = null;
      peerLangRef.current = null;
      liveRef.current = null;
      analyserRef.current = null;
      analyserSourceRef.current = null;
      return;
    }
    const rec = peersRef.current.get(id);
    if (!rec) return;
    primaryPeerIdRef.current = id;
    mediaConnRef.current = rec.mediaConn;
    mediaPcRef.current = rec.pc;
    remoteStreamRef.current = rec.stream;
    peerLangRef.current = rec.lang;
    liveRef.current = rec.live;
    analyserRef.current = rec.analyser;
    analyserSourceRef.current = rec.analyserSource;
    const el = remoteAudioElsRef.current.get(id);
    if (el) el.srcObject = null;
    const primaryEl = remoteAudioRef.current;
    if (primaryEl && rec.stream) {
      primaryEl.srcObject = rec.stream;
      syncRemoteAudioDuck();
      tryPlayRemoteAudio();
    }
    if (rec.lang) setPeerLang(rec.lang);
    syncParticipants();
  }, [syncParticipants]);

  // The host's roster message (current version + current mode).
  const currentRosterMessage = useCallback((): RosterMessage => {
    const peers: RosterPeer[] =
      rosterRef.current.length > 0
        ? rosterRef.current.map((entry) =>
            entry.id === myPeerIdRef.current
              ? { ...entry, lang: myLangRef.current, langCode: myLangCodeRef.current, name: myNameRef.current || null, muted: mutedRef.current, ...jtceCapsWire() }
              : entry,
          )
        : [
            {
              id: hostIdRef.current ?? myPeerIdRef.current ?? "",
              lang: myLangRef.current,
              langCode: myLangCodeRef.current,
              name: myNameRef.current || null,
              muted: mutedRef.current,
            },
          ];
    return {
      type: "roster",
      v: rosterVersionRef.current,
      peers,
      mode: voiceModeRef.current,
      modeAt: modeStampRef.current,
      // Dec 3 host-drop resilience: who the room's host is now
      // (the original host, or a promoted survivor after a
      // handover) — joiners converge on it without a vote.
      host: hostIdRef.current ?? myPeerIdRef.current ?? "",
      // R15: generation rides the roster on BOTH transports
      // (data + media-metadata roster push), not hello-only.
      ...(jtceOn(jtceModeRef.current) &&
          jtceSessionRef.current?.generation
        ? { jtceGeneration: jtceSessionRef.current.generation }
        : {}),
    };
  }, [jtceCapsWire]);

  // Send one message to every open data connection (primary +
  // per-peer). Returns true if it reached at least one.
  const sendToAllDataConns = useCallback((msg: PeerMessage) => {
    const seen = new Set<DataConnection>();
    const conns: DataConnection[] = [];
    const push = (c: DataConnection | null) => {
      if (c && !seen.has(c)) {
        seen.add(c);
        conns.push(c);
      }
    };
    push(dataConnRef.current);
    for (const rec of peersRef.current.values()) push(rec.dataConn);
    let sent = false;
    for (const c of conns) {
      if (c.open) {
        try {
          c.send(msg);
          sent = true;
        } catch {
          /* closed mid-send */
        }
      }
    }
    return sent;
  }, []);

  // QA D1: send one final turn-sync to ONE peer's data
  // connection. True only when that peer's own connection was
  // open and accepted it — delivery to a different peer never
  // counts for this one. The primary's connection may live in
  // dataConnRef before its record catches up (joiner wiring).
  const sendFinalSyncToPeer = useCallback(
    (peerId: string, msg: TurnSyncMessage): boolean => {
      const rec = peersRef.current.get(peerId);
      const conn =
        rec?.dataConn ??
        (peerId === primaryPeerIdRef.current ? dataConnRef.current : null);
      if (!conn?.open) return false;
      try {
        conn.send(msg);
        return true;
      } catch {
        return false; /* closed mid-send */
      }
    },
    [],
  );
  sendFinalSyncToPeerRef.current = sendFinalSyncToPeer;

  // QA D1: a final turn-sync goes to every peer in the room
  // (1:1 the speaker; conference fan-out the whole room), and
  // the caller queues exactly the peers it did not reach.
  const sendFinalSyncToPeers = useCallback(
    (msg: TurnSyncMessage): { delivered: string[]; undelivered: string[] } => {
      const delivered: string[] = [];
      const undelivered: string[] = [];
      for (const peerId of peersRef.current.keys()) {
        if (sendFinalSyncToPeer(peerId, msg)) delivered.push(peerId);
        else undelivered.push(peerId);
      }
      return { delivered, undelivered };
    },
    [sendFinalSyncToPeer],
  );
  sendFinalSyncToPeersRef.current = sendFinalSyncToPeers;

  // Host only: push the roster to every peer — on the data
  // channel when it is open, and on the media path (a short
  // return call carrying it in metadata) when it is not. The
  // data channel is the flakiest part of WebRTC, and a joiner
  // that never learns the roster can never mesh.
  const broadcastRoster = useCallback(() => {
    if (roleRef.current !== "host") return;
    const msg = currentRosterMessage();
    sendToAllDataConns(msg);
    const peer = peerRef.current;
    // Dec 5: the return-call fallback must work with no mic too
    // (empty stream — see dialPeer) — otherwise a data-down peer
    // never gets roster refreshes from a mic-less host and its
    // silence watchdog fires on a healthy call.
    const liveStream = localStreamRef.current ?? new MediaStream();
    if (!peer) return;
    for (const rec of peersRef.current.values()) {
      if (rec.dataConn?.open) continue;
      try {
        const back = peer.call(rec.id, liveStream, {
          metadata: {
            lang: myLangRef.current,
            langCode: myLangCodeRef.current,
            name: myNameRef.current || undefined,
            muted: mutedRef.current,
            returnCall: true,
            rosterPush: true,
            roster: msg,
            ...jtceMediaMetaRef.current(),
          },
        });
        back.on("error", () => {});
        setTimeout(() => {
          try {
            back.close();
          } catch {
            /* already closed */
          }
        }, 10000);
      } catch {
        /* peer unreachable — the data channel is the other path */
      }
    }
  }, [currentRosterMessage, sendToAllDataConns]);

  // Conference profile broadcast (Dec 11): my name/language/mute
  // changed — tell every peer at once; as host also fold it into
  // my roster entry and re-broadcast the roster (the convergence
  // backstop for a peer whose data channel is down).
  const broadcastProfile = useCallback(() => {
    sendToAllDataConns({
      type: "profile",
      from: myPeerIdRef.current ?? "",
      lang: myLangRef.current,
      langCode: myLangCodeRef.current,
      name: myNameRef.current || undefined,
      muted: mutedRef.current,
      at: Date.now(),
    });
    if (roleRef.current === "host") {
      rosterRef.current = rosterRef.current.map((entry) =>
        entry.id === myPeerIdRef.current
          ? { ...entry, lang: myLangRef.current, langCode: myLangCodeRef.current, name: myNameRef.current || null, muted: mutedRef.current }
          : entry,
      );
      rosterVersionRef.current += 1;
      broadcastRoster();
    }
    syncParticipants();
  }, [sendToAllDataConns, broadcastRoster, syncParticipants]);
  const broadcastProfileRef = useRef(broadcastProfile);
  broadcastProfileRef.current = broadcastProfile;

  // Multi-call drop (Dec 17): register the room's host peer id
  // as an alias peer on the elected survivor. Incoming data/media
  // on the alias wire exactly like the main peer, so a rejoin via
  // the original link/code lands in this live session. The old
  // host's registration may linger on the signaling server, so
  // unavailable-id retries on a short backoff; if the original
  // host itself rejoins and reclaims the id, the alias simply
  // never registers and the original-host authority rule wins.
  const startRoomAlias = useCallback((aliasId: string, attempt = 0) => {
    if (aliasPeerRef.current || tearingDownRef.current) return;
    if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
    // Only the current elected host of THIS room holds the alias
    // (QA M3/M4: a stepped-down host or a stale retry into the
    // next call must never register the old room address).
    if (roleRef.current !== "host" || originalHostIdRef.current !== aliasId) return;
    const cfg = peerConfigRef.current;
    if (!cfg) return;
    void createPeer(aliasId, cfg).then((alias) => {
      if (tearingDownRef.current || aliasPeerRef.current || roleRef.current !== "host" || originalHostIdRef.current !== aliasId || (screenRef.current !== "calling" && screenRef.current !== "waiting")) { try { alias.destroy(); } catch { /* ignore */ } return; }
      aliasPeerRef.current = alias;
      alias.on("connection", (conn) => wireDataConnRef.current(conn, conn.peer));
      alias.on("call", (incoming) => handleIncomingCallRef.current(incoming, localStreamRef.current));
      alias.on("error", (err: unknown) => {
        const type = (err as { type?: string })?.type ?? "";
        if (aliasPeerRef.current === alias) aliasPeerRef.current = null;
        try { alias.destroy(); } catch { /* ignore */ }
        if (type === "unavailable-id" && attempt < 24 && !tearingDownRef.current) {
          aliasTimerRef.current = setTimeout(() => startRoomAliasRef.current(aliasId, attempt + 1), 5000);
        }
      });
    }).catch(() => { /* alias is best-effort; mesh rejoin still works */ });
  }, []);
  const startRoomAliasRef = useRef(startRoomAlias);
  startRoomAliasRef.current = startRoomAlias;

  // Dec 3 host-drop resilience: the host is gone (flap grace
  // expired, or its track ended with healthy ICE) and other
  // peers are still live — the call survives. The dead peer is
  // dropped; if it was the host, the survivors elect a new one
  // deterministically (the original host id always wins if it is
  // a survivor — it never is here, it just died — otherwise the
  // lowest peer id), so every survivor computes the same winner
  // from the same roster and no split-brain needs a vote. The
  // winner becomes host (role, roster, broadcast); a loser just
  // retargets hostIdRef at the new host (floor-take + bye-host
  // checks follow it). A non-host loss just drops the peer.
  // Guarded by hostLossHandlingRef so removePeer's tail (which
  // calls this when it notices the host is gone) cannot re-run
  // the election while this run is mid-flight.
  const handleHostLoss = useCallback((deadId: string) => {
    if (tearingDownRef.current) return;
    if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
    if (hostLossHandlingRef.current === deadId) return;
    const wasHost = deadId === hostIdRef.current;
    // Already handled: a second path noticed the same loss after
    // the election moved hostIdRef on (the dead id is nowhere
    // left — not in the peers, not in the roster).
    if (
      wasHost &&
      !peersRef.current.has(deadId) &&
      !rosterRef.current.some((p) => p.id === deadId)
    )
      return;
    hostLossHandlingRef.current = deadId;
    try {
      // 1. Drop the dead peer's session + conns (removePeer's
      // tail may call back into here — the guard above stops it).
      removePeerRef.current(deadId, "flap");
      // 2. A non-host loss: the call simply goes on with the
      // survivors (removePeer already promoted the next primary).
      if (!wasHost) return;
      // 3. It was the host: prune the roster and elect.
      rosterVersionRef.current += 1;
      rosterRef.current = rosterRef.current.filter((p) => p.id !== deadId);
      const survivors = [myPeerIdRef.current, ...peersRef.current.keys()].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      );
      if (survivors.length === 0) return;
      const winner = electHost(survivors, originalHostIdRef.current) ?? survivors[0];
      hostIdRef.current = winner;
      if (winner === myPeerIdRef.current) {
        roleRef.current = "host";
        rosterRef.current = survivors.map((id) => {
          const existing = rosterRef.current.find((p) => p.id === id);
          const rec = peersRef.current.get(id);
          return {
            id,
            lang: existing?.lang ?? rec?.lang ?? (id === myPeerIdRef.current ? myLangRef.current : null),
            langCode: existing?.langCode ?? rec?.langCode ?? (id === myPeerIdRef.current ? myLangCodeRef.current : null),
            name: existing?.name ?? rec?.name ?? (id === myPeerIdRef.current ? myNameRef.current || null : null),
            muted: existing?.muted ?? rec?.muted ?? (id === myPeerIdRef.current ? mutedRef.current : false),
            colorIndex: existing?.colorIndex ?? null,
          };
        });
        broadcastRoster();
      }
      diagRef.current?.noteEngineEvent("host-handover", winner, shortPeerId(winner));
      // Multi-call drop (Dec 17): the elected host takes over the
      // room address so the dropped person can rejoin this same
      // session with the same link/code.
      if (shouldTakeRoomAlias({ deadHostId: deadId, myPeerId: myPeerIdRef.current, winnerId: winner, originalHostId: originalHostIdRef.current, survivors })) {
        startRoomAliasRef.current(deadId);
      }
      syncParticipants();
    } finally {
      hostLossHandlingRef.current = null;
    }
  }, [broadcastRoster, syncParticipants]);
  handleHostLossRef.current = handleHostLoss;

  // Host only: roster membership changes (each bumps the
  // version, so a late duplicate delivery can never rewind it).
  const addToRoster = useCallback((id: string, lang?: Lang | null) => {
    if (roleRef.current !== "host") return;
    if (rosterRef.current.some((p) => p.id === id)) return;
    // Safety net: never grow the roster past the cap, whatever path
    // called this — the caller is responsible for telling the peer
    // they were turned away (see rejectFull in handleIncomingCall).
    if (rosterRef.current.length >= MAX_PARTICIPANTS) return;
    rosterVersionRef.current += 1;
    const recForRoster = peersRef.current.get(id);
    // D9 stable colour slot + D2 liveness clock start at admission.
    if (!peerLastSeenRef.current.has(id)) peerLastSeenRef.current.set(id, Date.now());
    rosterRef.current = [
      ...rosterRef.current,
      {
        id,
        lang: lang ?? recForRoster?.lang ?? null,
        langCode: recForRoster?.langCode ?? null,
        name: recForRoster?.name ?? null,
        muted: recForRoster?.muted ?? false,
        colorIndex: assignColorIndex(rosterRef.current.map((p) => p.colorIndex)),
      },
    ];
    broadcastRoster();
    syncParticipants();
    // Multi-call drop (Dec 17): plain joined/rejoined notice once
    // the call is a group (the first guest joining is the call
    // starting, not news).
    if (rosterRef.current.length >= 3 && screenRef.current === "calling") {
      showPeerNoticeRef.current(presenceNotice({ name: recForRoster?.name ?? null, kind: "joined", remainingCount: rosterRef.current.length }));
    }
    // Dec 5 UAT: the host leaves "Waiting…" the moment the first
    // peer is admitted — not only when the first media stream
    // arrives. With both mics blocked no track ever arrives, so
    // the stream-gated flip left the host on "Waiting…" forever
    // while the joiner was already on the call screen. The timer
    // now starts on admission too (see below), not only on the
    // first stream; the call screen shows the mic/audio state
    // honestly until then.
    if (screenRef.current === "waiting") setScreen("calling");
    // Dec 9 (V5 fix round): admission IS the connection proof
    // the data-channel-open handler (Fix A) was meant to give —
    // an incoming media call arrived via signaling, so the peer
    // is live even though no remote stream (mic blocked) and no
    // data channel (never opens at all in the VM; flaky in
    // production) will ever confirm it. Without this, callState
    // stays "connecting" mic-blocked and the diagnostics tick,
    // media diagnostics, lag watchdog and timer never start.
    // Same audit as Fix A (see FIX-REPORT-2026-12-09-UAT-FAILS.md):
    // mic-dead / remote-quiet watchdogs stay inert without a live
    // track or heard sound, the lag watchdog stays inert without
    // sessions/turns, the floor ticks cannot take without mic
    // level, and media-ICE failures go through the recovery
    // effect instead of the 5 s pre-connect end. everConnectedRef
    // is deliberately NOT set here — only a real remote stream
    // sets it — so the media-down / dropped-call labels keep
    // their stream-based meaning.
    if (callStateRef.current !== "connected") {
      setCallState("connected");
      startTimer();
    }
    // Conference: a new member can re-elect designated translators.
    reevaluateConferenceRoutingRef.current();
  }, [broadcastRoster, syncParticipants, startTimer]);

  const removeFromRoster = useCallback((id: string) => {
    if (roleRef.current !== "host") return;
    if (!rosterRef.current.some((p) => p.id === id)) return;
    rosterVersionRef.current += 1;
    rosterRef.current = rosterRef.current.filter((p) => p.id !== id);
    broadcastRoster();
    syncParticipants();
  }, [broadcastRoster, syncParticipants]);

  // Host only: a peer's language was learned AFTER admission
  // (hello / call metadata arriving after the roster entry was
  // created with a null language) — write it into the roster
  // entry too, so the roster (and the saved session derived
  // from it) stays authoritative, not just the peer record.
  // The display already falls back to rec.lang, but a null
  // roster entry would re-save as unknown language and the
  // NEXT reload would lose it again. Bumps the version +
  // broadcasts so joiners' copies update as well. No-op when
  // the entry is missing or already carries the language.
  const setRosterProfile = useCallback(
    (id: string, profile: { lang?: Lang; langCode?: string | null; name?: string | null; muted?: boolean; jtceCaps?: string[] | null; jtceCapsSeq?: number | null; jtceCapsEpoch?: string | null }) => {
      if (roleRef.current !== "host") return;
      const entry = rosterRef.current.find((p) => p.id === id);
      if (!entry) return;
      const next: RosterPeer = {
        ...entry,
        ...(profile.lang !== undefined ? { lang: profile.lang } : {}),
        ...(profile.langCode !== undefined ? { langCode: profile.langCode } : {}),
        ...(profile.name !== undefined ? { name: profile.name } : {}),
        ...(profile.muted !== undefined ? { muted: profile.muted } : {}),
        ...(profile.jtceCaps !== undefined ? { jtceCaps: profile.jtceCaps } : {}),
        ...(profile.jtceCapsSeq !== undefined ? { jtceCapsSeq: profile.jtceCapsSeq } : {}),
        ...(profile.jtceCapsEpoch !== undefined ? { jtceCapsEpoch: profile.jtceCapsEpoch } : {}),
      };
      if (next.lang === entry.lang && (next.langCode ?? null) === (entry.langCode ?? null) && next.name === entry.name && next.muted === entry.muted && JSON.stringify(next.jtceCaps ?? null) === JSON.stringify(entry.jtceCaps ?? null) && (next.jtceCapsSeq ?? null) === (entry.jtceCapsSeq ?? null) && (next.jtceCapsEpoch ?? null) === (entry.jtceCapsEpoch ?? null)) return;
      rosterVersionRef.current += 1;
      rosterRef.current = rosterRef.current.map((p) => (p.id === id ? next : p));
      broadcastRoster();
      syncParticipants();
    },
    [broadcastRoster, syncParticipants],
  );
  const setRosterLang = useCallback(
    (id: string, lang: Lang) => setRosterProfile(id, { lang }),
    [setRosterProfile],
  );

  // Open a media + data connection to a peer (mesh formation).
  // The roster rides in the call metadata so the callee can
  // mesh without waiting for a data channel. A no-op when a
  // live media conn to them already exists.
  const dialPeer = useCallback((id: string, lang?: Lang | null) => {
    const peer = peerRef.current;
    if (!peer) return;
    // Dec 5 UAT: a mic-less side must still be diallable. PeerJS
    // needs a stream object to call, but it only iterates its
    // tracks (empty stream → no tracks, no throw) — so a host
    // with no mic dials with an empty stream and the callee
    // answers receive-only. Without this the host could never
    // reach a mic-less joiner and the call never existed.
    const liveStream = localStreamRef.current ?? new MediaStream();
    if (id === myPeerIdRef.current) return;
    const existing = peersRef.current.get(id);
    // A conn object exists ⟺ a call to this peer is live or still
    // establishing (the close handler nulls it when it dies). The
    // old `.open` test re-dialed a conn that was merely not open
    // yet — the joiner dialed the host twice on every 1:1 join
    // (the roster arrived before its outbound call opened), wiring
    // a second pc that reset mediaIce to "new" and swallowed the
    // recovery flap (Dec 1, section 25).
    if (existing?.mediaConn) return;
    const rec = ensurePeerRecord(id, lang);
    rec.dialing = true;
    try {
      const call = peer.call(id, liveStream, {
        // The metadata carries this device's stable id (Dec 5):
        // the host recognises a rejoin from the same browser
        // profile and replaces the stale roster entry instead of
        // counting a second person.
        metadata: { lang: myLangRef.current, langCode: myLangCodeRef.current, name: myNameRef.current || undefined, muted: mutedRef.current, roster: currentRosterMessage(), deviceId: deviceIdRef.current, ...jtceMediaMetaRef.current() },
      });
      wireMediaConnRef.current(call, id);
    } catch {
      rec.dialing = false;
      return;
    }
    try {
      const conn = peer.connect(id, { reliable: true });
      wireDataConnRef.current(conn, id);
    } catch {
      /* media-only is fine — the peer may dial back */
    }
    syncParticipants();
  }, [ensurePeerRecord, currentRosterMessage, syncParticipants]);

  // A peer's media conn flapped and they are still on the
  // roster: re-dial after a short pause. They may re-dial us
  // first — glare (both dialing at once) is settled by peer-id
  // order in handleIncomingCall. Bounded: after 10 failed
  // re-dials (~15 s) the peer is dropped — a departed peer must
  // not be re-dialed forever. (A stream arriving resets the
  // count, so a genuinely flapping peer is not dropped while
  // they keep coming back.)
  const scheduleRedial = useCallback((id: string) => {
    if (redialTimersRef.current.has(id)) return;
    const t = setTimeout(() => {
      redialTimersRef.current.delete(id);
      // Dec 5 round 3: a stale timer must never re-dial after the
      // call ended (a replaced tab's timer would otherwise fight
      // the tab that took over its slot).
      if (tearingDownRef.current) return;
      if (!rosterRef.current.some((p) => p.id === id)) return;
      const rec = peersRef.current.get(id);
      if (!rec) return;
      const now = Date.now();
      // Proven alive recently (presence/hello/media/data): the
      // flap is over — reset the budget and stop.
      const mediaAlive =
        rec.iceState === "connected" || rec.iceState === "completed" || !!rec.stream;
      if (mediaAlive) {
        // ICE connected/completed or a live stream IS proof of
        // life (consent freshness kills it within ~15 s of a
        // real departure) — never budget-prune a live peer just
        // because no message stamped lastSeen lately.
        rec.redialAttempts = 0;
        return;
      }
      // D2: a conn object hanging in ICE "new"/"checking" with no
      // stream is NOT "establishing forever" — the old early
      // return here meant the redial budget never exhausted for
      // a departed peer whose conn never closed (QA D2: roster
      // stuck at 4 for 60 s+). A young conn gets its chance; a
      // stale hanging conn is closed and re-dialled, and the
      // check re-arms until the peer proves alive or the budget
      // (10 attempts) prunes them.
      if (rec.mediaConn && !mediaAlive && now - rec.mediaConnAt < 4000) {
        scheduleRedial(id);
        return;
      }
      if (rec.redialAttempts >= 10) {
        // Give up on this peer: drop them (the host also takes
        // them off the roster). If they come back they rejoin
        // as a new peer.
        if (roleRef.current === "host") removeFromRoster(id);
        removePeerRef.current(id, "left");
        return;
      }
      rec.redialAttempts += 1;
      if (rec.mediaConn && !mediaAlive) {
        try {
          rec.mediaConn.close();
        } catch {
          /* already closed */
        }
        rec.mediaConn = null;
      }
      dialPeerRef.current(id);
      scheduleRedial(id);
    }, 1500);
    redialTimersRef.current.set(id, t);
  }, [removeFromRoster]);

  // Drop one peer completely: stop their translation pipeline,
  // close both conns, stop their tracks, free their analyser
  // and audio element, and (host) remove them from the roster.
  // If they were the primary, the next peer is promoted.
  // NOTE: this does NOT end the call — the caller decides
  // (a bye / track-end from the last peer ends it; a re-dial
  // give-up for a peer that never connected does not).
  const removePeer = useCallback((id: string, _reason: "bye" | "flap" | "left") => {
    const rec = peersRef.current.get(id);
    // Multi-call drop (Dec 17): remember who left + head count so
    // the survivors get a plain notice. The held translation feed
    // is deliberately untouched — removal never clears it.
    const departedName = rec?.name ?? rosterRef.current.find((e) => e.id === id)?.name ?? null;
    const countBefore = participantCount(rosterRef.current.length, peersRef.current.size);
    if (rec || rosterRef.current.some((e) => e.id === id)) departedIdsRef.current.add(id);
    const wasPresent = !!rec || rosterRef.current.some((e) => e.id === id);
    peerLastSeenRef.current.delete(id);
    peerUnavailableRef.current.delete(id);
    takeoverSpeakersRef.current.delete(id);
    confSpeechRef.current.delete(id);
    if (!rec) {
      // D2: roster entry without a peer record (prune path) —
      // still take them off the roster so peerCount converges.
      if (roleRef.current === "host") removeFromRoster(id);
      syncParticipants();
      reevaluateConferenceRoutingRef.current();
      if (wasPresent && countBefore >= 3 && screenRef.current === "calling" && !tearingDownRef.current) {
        showPeerNoticeRef.current(presenceNotice({ name: departedName, kind: "left", remainingCount: Math.max(2, countBefore - 1) }));
      }
      return;
    }
    // Dec 5: a removed peer is gone, not away — clear the
    // backgrounded timestamp and the away note with them, so
    // the "stepped away" note never lingers for someone who
    // has already been pruned (and the prune sweep below does
    // not have to re-find them).
    if (backgroundedPeersRef.current.delete(id)) {
      setAwayPeers((prev) => (prev.includes(id) ? prev.filter((p) => p !== id) : prev));
    }
    // Dec 5 follow-up #3: a removed peer is gone — no
    // fast-close timer may linger for them.
    cancelLeavingGraceRef.current(id);
    endLiveFor(id);
    try {
      rec.mediaConn?.close();
    } catch {
      /* already closed */
    }
    try {
      rec.dataConn?.close();
    } catch {
      /* already closed */
    }
    try {
      rec.stream?.getTracks().forEach((t) => t.stop());
    } catch {
      /* already stopped */
    }
    try {
      rec.analyserSource?.disconnect();
    } catch {
      /* already disconnected */
    }
    const t = redialTimersRef.current.get(id);
    if (t) {
      clearTimeout(t);
      redialTimersRef.current.delete(id);
    }
    const el = remoteAudioElsRef.current.get(id);
    if (el) el.srcObject = null;
    remoteAudioElsRef.current.delete(id);
    const wasPrimary = primaryPeerIdRef.current === id;
    peersRef.current.delete(id);
    if (wasPrimary) {
      const next = peersRef.current.keys().next().value as string | undefined;
      if (next) setPrimaryPeer(next);
      else setPrimaryPeer(null);
    }
    if (roleRef.current === "host") removeFromRoster(id);
    aggregateLiveStateRef.current();
    syncParticipants();
    // Conference takeover: if the departed peer was a designated
    // translator, the next same-language listener is designated by
    // the same deterministic rule — start their engine now.
    reevaluateConferenceRoutingRef.current();
    // Dec 3 host-drop resilience: the host is gone (track ended
    // with healthy ICE, or a re-dial give-up) and others remain
    // — elect a survivor instead of leaving the call hostless.
    // The guard inside handleHostLoss stops a re-run when this
    // removal was itself triggered by the election.
    if (
      id === hostIdRef.current &&
      roleRef.current === "joiner" &&
      peersRef.current.size > 0 &&
      hostLossHandlingRef.current !== id
    ) {
      handleHostLoss(id);
    }
    if (wasPresent && countBefore >= 3 && peersRef.current.size >= 1 && screenRef.current === "calling" && !tearingDownRef.current) {
      showPeerNoticeRef.current(presenceNotice({ name: departedName, kind: "left", remainingCount: peersRef.current.size + 1 }));
    }
  }, [endLiveFor, handleHostLoss, setPrimaryPeer, removeFromRoster, syncParticipants]);

  // A peer rejoined with a NEW id (recallFrom = old id): the old
  // record is stale — drop it and move the roster slot to the
  // new id, keeping the language. The new peer wires as a
  // participant below (handleIncomingCall step 4) — this only
  // clears the stale slot so the cap does not count them twice.
  // The old peer was NOT leaving, so this never ends the call.
  const replacePeerId = useCallback((oldId: string, newId: string, lang?: Lang | null) => {
    const oldRec = peersRef.current.get(oldId);
    if (!oldRec) return;
    // QA D1: finals owed to the old id are owed to the new one
    // (same person, fresh PeerJS id) — retarget, never strand.
    pendingFinalSyncsRef.current = retargetPendingFinalSyncs(
      pendingFinalSyncsRef.current,
      oldId,
      newId,
    );
    // Dec 5 round 3: tell the replaced peer FIRST — its tab is
    // still alive, and without this it recovers and re-dials,
    // swapping the slot back (the two tabs fight until the
    // recall/redial budgets run out). The message goes out on
    // the old data connection while it is still open; if the
    // channel is down the send fails silently and the budgets
    // bound the fight instead.
    try {
      if (oldRec.dataConn?.open) oldRec.dataConn.send({ type: "replaced", at: Date.now() });
    } catch {
      /* channel already dead — the budgets bound the fight */
    }
    // Dec 5 round 3: the same signal on the media path — a short
    // return call carrying {replaced:true}. The data channel is
    // the flakiest part of WebRTC and never opens at all in the
    // VM; a "replaced" that only rides it never reaches a
    // data-down peer, which then recovers and re-dials, swapping
    // the slot back. The receiver's return-call branch ends
    // quietly on it, exactly like the data-channel message. Safe
    // for a flap recall too: the old peer object was destroyed
    // when the tab re-registered (unavailable-id retry), so the
    // call can only land on a genuinely separate live tab.
    if (!oldRec.dataConn?.open) {
      try {
        const peer = peerRef.current;
        const liveStream = localStreamRef.current ?? new MediaStream();
        if (peer) {
          const back = peer.call(oldId, liveStream, {
            metadata: { replaced: true },
          });
          back.on("error", () => {});
          setTimeout(() => {
            try {
              back.close();
            } catch {
              /* already closed */
            }
          }, 10000);
        }
      } catch {
        /* peer unreachable — the budgets bound the fight */
      }
    }
    try {
      oldRec.mediaConn?.close();
    } catch {
      /* already closed */
    }
    try {
      oldRec.dataConn?.close();
    } catch {
      /* already closed */
    }
    try {
      oldRec.stream?.getTracks().forEach((t) => t.stop());
    } catch {
      /* already stopped */
    }
    if (oldRec.live) {
      // Hand the dying session's held state to its replacement
      // (an ICE-flap recall): the queued voice-overs + buffered
      // remote audio survive the restart instead of being lost
      // with the session. Stashed under the OLD id — the recall
      // branch moves it to the new id when the replacement call
      // arrives. (Dec 1 missed-speech fix, drop point 7.)
      const held = oldRec.live.takeHeldState();
      if (held.queue.length > 0 || held.input.length > 0) {
        pendingHeldStateRef.current.set(oldId, held);
      }
      oldRec.live.end("user");
      oldRec.live = null;
      oldRec.liveState = "ended";
    }
    const t = redialTimersRef.current.get(oldId);
    if (t) {
      clearTimeout(t);
      redialTimersRef.current.delete(oldId);
    }
    const wasPrimary = primaryPeerIdRef.current === oldId;
    peersRef.current.delete(oldId);
    peerLastSeenRef.current.set(newId, Date.now());
    peerLastSeenRef.current.delete(oldId);
    if (roleRef.current === "host") {
      const entry = rosterRef.current.find((p) => p.id === oldId);
      if (entry) {
        rosterVersionRef.current += 1;
        rosterRef.current = rosterRef.current.map((p) =>
          // Preserve name/muted/colour slot across the rejoin —
          // identity must not reset because the peer id changed.
          p.id === oldId ? { ...p, id: newId, lang: lang ?? p.lang } : p,
        );
        broadcastRoster();
      }
    }
    if (wasPrimary) {
      // The primary mirrors point at the stale conn — clear them;
      // the incoming call wires below and re-establishes them.
      primaryPeerIdRef.current = null;
      mediaConnRef.current = null;
      mediaPcRef.current = null;
      remoteStreamRef.current = null;
      peerLangRef.current = null;
      liveRef.current = null;
      analyserRef.current = null;
      analyserSourceRef.current = null;
    }
    aggregateLiveStateRef.current();
    syncParticipants();
  }, [broadcastRoster, syncParticipants]);

  // Joiner only: apply the host's roster (versioned — a stale
  // delivery never rewinds it), dial any peer I am not already
  // connected to, and drop anyone who left the roster.
  const applyRoster = useCallback((msg: RosterMessage, senderId?: string) => {
    // Any roster receipt is proof the host is alive — record it
    // BEFORE the stale-version / membership guards below, so the
    // periodic heartbeat (same version, no state change) still
    // refreshes liveness for the watchdog.
    lastRosterAtRef.current = Date.now();
    if (roleRef.current === "host") return; // the host owns the roster
    // Dec 5 round 5: the FIRST roster a joiner hears is v=0 —
    // the host's version starts at 0 and the joiner's
    // lastRosterVersion starts at 0 — so `<=` dropped the
    // admission roster as "stale" and the joiner only converged
    // when a LATER roster carried a bumped version (the media
    // return call after admission: a second, serial ICE setup in
    // production — the "many seconds" of the Dec 5 UAT, vs
    // <2 s in the loopback harness). Strictly-older versions
    // are still dropped; a same-version delivery is a harmless
    // re-apply (applyRoster is idempotent for one version).
    // Dec 5 round 5 follow-up: this guard MUST stay ahead of
    // the mode block below. The mode block moved before the
    // membership guard (the pre-admission roster does not list
    // the joiner yet), but a STALE roster must never move the
    // mode — a delayed v=0 roster carrying the host's old mode
    // rewound a host-adopted mode with a newer stamp (1q: the
    // joiner went back to "call" after adopting the host's
    // "moderated"). The round-3 anti-rewind rule stands: only
    // a roster at least as new as the last one heard may move
    // the mode.
    if (msg.v < lastRosterVersionRef.current) return; // stale
    // R15: host generation from the roster itself (media path
    // included). Authoritative only when the sender is the
    // roster's named host (or the known host / test seam).
    if (msg.jtceGeneration) {
      const authoritative = !senderId ||
        senderId === msg.host || senderId === hostIdRef.current;
      jtceNegotiateGenerationRef.current(
        msg.jtceGeneration, authoritative);
    }
    // Option A SRC-c/d/e: host-relayed speaker1 caps keyed on
    // the PEER cap in any JTCE mode. Absent caps field (legacy
    // host) is unknown — never clears hello-learned caps.
    // maybeStartTranslatorFor both ends engines when a cap
    // arrives and restarts them when it clears.
    if (jtceOn(jtceModeRef.current)) {
      for (const peer of msg.peers) {
        if (peer.id === myPeerIdRef.current) continue;
        if (peer.jtceCaps === undefined || peer.jtceCaps === null) continue;
        jtceSession().notePeerCaps(peer.id, peer.jtceCaps, {
          seq: peer.jtceCapsSeq ?? undefined,
          epoch: peer.jtceCapsEpoch ?? undefined,
        });
        maybeStartTranslatorForRef.current(peer.id);
      }
    }
    // Dec 5 round 5: the host's mode rides in EVERY roster —
    // including the pre-admission v=0 one, which does not list
    // this joiner yet — so the mode is applied BEFORE the
    // membership guard below (but AFTER the version guard
    // above). Applying a mode never
    // meshes anything (no dialing), so a not-yet-member may
    // still learn the room's mode from it; the guards still
    // gate the roster adoption, dialing and pruning. The
    // rosterWins comparison is the anti-rewind protection (a
    // stale roster's older stamp cannot move a mode that came
    // from the host). P0-1: for the first 30 s after joining,
    // the host's mode wins outright — the roster is applied even
    // if this side switched mode more recently (its stamp is
    // newer), so a guest's default "Hear translation" can never
    // stick while the host is in another mode. After 30 s the
    // usual stamp comparison resumes. Silent: joining is not a
    // switch, so no "They switched" notice.
    // Dec 5 round 5 follow-up: the mode applies ONLY from a
    // roster that is NEWER than the last one heard, or from the
    // FIRST roster (v=0, last=0 — the admission roster). A
    // same-version re-broadcast (the 5 s heartbeat, v == last >
    // 0) carries no new mode information — but the `<=` → `<`
    // change let it reach this block, and re-applying it on
    // every beat rewound a local tap within 5 s (1q: the joiner
    // tapped "text" and the heartbeat put it back on "call"
    // before the test could even assert it — the first-30-s
    // host-wins rule made every beat win). A mode change always
    // bumps the version (round 3), so a same-version roster
    // can only ever repeat a mode this side already heard.
    // Dec 5 follow-up: modeAt 0 is a VALID stamp — it means the
    // host never switched in this tab (teardown resets the stamp
    // while the mode itself persists across calls). The old
    // truthiness check dropped it, so a joiner kept "call" while
    // the host sat on a persisted "moderated". applyModeMessage's
    // own dt < -1500 guard still protects a stamped local switch
    // from a stamp-less roster from a NON-host sender; the roster
    // itself is host-authored, so its guard is the comparison
    // below. Dec 5 follow-up #2: a TIE (modeAt == my stamp —
    // both 0 for a persisted host mode meeting a fresh joiner)
    // adopts the host's mode — the host is the room's
    // authority, and a tie means neither side has a newer
    // switch to protect.
    // Dec 5 follow-up #3 (re-test UAT): modeAt 0 is a valid
    // stamp — the host's persisted mode must reach a joiner even
    // though teardown reset the stamp. (1k pins this exact
    // condition text — keep it on one line.)
    const modeIsNew =
      msg.v > lastRosterVersionRef.current ||
      (msg.v === 0 && lastRosterVersionRef.current === 0);
    if (msg.mode && msg.modeAt !== undefined && msg.modeAt !== null && modeIsNew) {
      // Dec 10 (phone-test-3 regression fix): the first-30-s
      // host-wins rule is RESTORED — but NARROWED. Removing it
      // broke join-time mode convergence (session-3, 1q, 1r, 1t,
      // 1y, D1, D2): a joiner's stamp is nonzero, so a host
      // modeAt of 0 (the host's persisted mode) never satisfies
      // `msg.modeAt >= modeStampRef.current` and the joiner
      // never adopts the host's mode at join. But the rule as
      // first written was too broad: it also rewound a joiner's
      // OWN tap inside the first 30 s (repro M2 — the joiner
      // taps "text", a stale roster with mode "call", modeAt 0
      // arrives, host-wins rewinds it). A tap is a deliberate
      // choice; host-wins exists only for the joiner who has
      // NOT chosen yet (modeStamp 0 = still on the default).
      // Once the joiner has tapped, only a roster with a NEWER
      // stamp wins (the plain comparison). The heartbeat
      // rewind the removal was meant to fix cannot happen
      // either way: the 5 s heartbeat carries the SAME roster
      // version, so modeIsNew is false and this block is
      // skipped entirely — only a NEWER roster (a real switch,
      // or the first v=0 roster at join) reaches here. The
      // arrival-based applyModeMessage rule (host's choice
      // wins only if the host tapped within 1.5 s) is kept
      // for near-simultaneous taps.
      const hostWinsFirst30s =
        Date.now() - sessionStartedAtRef.current < 30000 &&
        modeStampRef.current === 0;
      const rosterWins = modeFromHostRef.current
        ? msg.modeAt >= lastHostModeAtRef.current
        : hostWinsFirst30s || msg.modeAt >= modeStampRef.current;
      if (rosterWins) {
        applyModeMessageRef.current(
          { type: "mode", mode: msg.mode, at: msg.modeAt },
          { silent: true, fromHost: true },
        );
      } else {
        markModeSynced();
      }
    } else {
      markModeSynced();
    }
    // R15 plain/speaker Hear convergence (TESTER-R14): plain
    // host in Original by DEFAULT (modeAt 0, never tapped) +
    // speaker guest stamped Hear stayed diverged forever —
    // the guest's stamped choice was never pushed and the
    // host roster could not win (guest stamp newer). A stamped
    // Hear now pushes to a default-Original host over data +
    // media metadata (modePush), bounded to 3 pushes/call.
    // An explicit host tap (modeAt > 0) is never overridden.
    if (jtceModeRef.current === "speaker" &&
        voiceModeRef.current === "translated" &&
        msg.mode === "call" && (msg.modeAt ?? 0) === 0 &&
        modeStampRef.current > 0 &&
        hearPushCountRef.current < 3) {
      hearPushCountRef.current += 1;
      const at = modeStampRef.current;
      try {
        sendToAllDataConnsRef.current({ type: "mode", mode: "translated", at });
      } catch { /* media path below */ }
      const peer = peerRef.current;
      const hostId = msg.host || hostIdRef.current;
      if (peer && hostId && hostId !== myPeerIdRef.current) {
        try {
          const push = peer.call(
            hostId, localStreamRef.current ?? new MediaStream(), {
              metadata: {
                lang: myLangRef.current,
                langCode: myLangCodeRef.current,
                returnCall: true, modePush: true,
                mode: "translated", modeAt: at,
                ...jtceMediaMetaRef.current(),
              },
            });
          push.on("error", () => {});
          setTimeout(() => { try { push.close(); } catch { /* gone */ } }, 10000);
        } catch { /* data channel is the other path */ }
      }
    }
    // Membership guard: a roster that does not list me is not
    // mine — a rejected (full) joiner who receives one anyway
    // must not dial into the mesh. A legitimate joiner is always
    // in the roster the host sends them (addToRoster runs before
    // the return call carrying it).
    if (!msg.peers.some((p) => p.id === myPeerIdRef.current)) return;
    // Dec 9 (V5 fix round): a roster that lists me is proof the
    // host is alive — the joiner-side twin of the addToRoster
    // admission above, and of the data-channel-open handler (Fix
    // A). The roster rides the media-call metadata, the channel
    // that actually works when the data channel never opens and
    // no remote stream arrives (mic blocked). Without this the
    // joiner stays "connecting" forever in exactly that call.
    // Same audit as Fix A (see FIX-REPORT-2026-12-09-UAT-FAILS.md);
    // everConnectedRef is deliberately NOT set here.
    if (screenRef.current === "calling" && callStateRef.current !== "connected") {
      setCallState("connected");
      startTimer();
    }
    const rosterVersionChanged = msg.v !== lastRosterVersionRef.current;
    // Multi-call drop (Dec 17): a peer appearing in the roster
    // after the group formed = joined/rejoined — say so plainly.
    if (screenRef.current === "calling" && rosterRef.current.length >= 3) {
      for (const entry of rosterRef.current) {
        if (entry.id !== myPeerIdRef.current && !msg.peers.some((e) => e.id === entry.id)) {
          departedIdsRef.current.add(entry.id);
          showPeerNoticeRef.current(presenceNotice({ name: entry.name ?? null, kind: "left", remainingCount: msg.peers.length }));
        }
      }
    }
    if (rosterRef.current.length >= 2 && msg.peers.length >= 3 && screenRef.current === "calling") {
      for (const entry of msg.peers) {
        if (entry.id !== myPeerIdRef.current && !rosterRef.current.some((e) => e.id === entry.id)) {
          const kind = departedIdsRef.current.has(entry.id) ? "rejoined" : "joined";
          departedIdsRef.current.delete(entry.id);
          showPeerNoticeRef.current(presenceNotice({ name: entry.name ?? null, kind, remainingCount: msg.peers.length }));
        }
      }
    }
    lastRosterVersionRef.current = msg.v;
    rosterVersionRef.current = msg.v;
    rosterRef.current = msg.peers;
    // Dec 3 host-drop resilience: the roster names the room's
    // current host — a joiner retargets hostIdRef at it (the
    // original host, or a promoted survivor after a handover).
    // A promoted survivor that receives a roster naming a
    // higher-authority host steps down (see the roster branch in
    // wireDataConn — the host never applies a roster itself).
    if (msg.host && msg.host !== hostIdRef.current) {
      hostIdRef.current = msg.host;
    }
    for (const p of msg.peers) {
      if (p.id === myPeerIdRef.current) continue;
      const rec = peersRef.current.get(p.id);
      if (rec) {
        if (p.name !== undefined) rec.name = p.name;
        if (p.muted !== undefined) rec.muted = p.muted;
        // Dec 12 hero fix: the roster is the data-down path for
        // the peer's real catalogue code — fold it into the
        // record so labels, the Gemini 4 source hint and the
        // non-core caption guard all read the real code.
        if (isJustTalkLanguageCode(p.langCode) && rec.langCode !== p.langCode) {
          rec.langCode = p.langCode;
          if (rec.v4 || rec.groq || rec.live) endLiveFor(p.id);
          maybeStartTranslatorFor(p.id);
        }
      }
      if (p.lang && rec && rec.lang !== p.lang) {
        const hadSession = !!(rec.v4 || rec.groq || rec.live);
        rec.lang = p.lang;
        if (p.id === primaryPeerIdRef.current) {
          peerLangRef.current = p.lang;
          setPeerLang(p.lang);
        }
        // Speaker changed language mid-call: my engine for them was
        // built with the old source language — rebuild it (the
        // routing gate may also re-elect who translates them).
        if (hadSession) endLiveFor(p.id);
        maybeStartTranslatorFor(p.id);
      }
      if (!rec || !rec.mediaConn) {
        // NOTE Dec 23: a deterministic one-dialer mesh (lower
        // guest id dials, other waits + fallback) was tried for
        // the guest<->guest silence and REVERTED same night: it
        // broke 4-person room formation in the synthetic suite
        // (guests pruned silent, then told "call is full") while
        // the both-dial mesh passes. Glare stream replacement is
        // instead healed where it lands: onRemoteStream retargets
        // engines, the diagnostics tick re-attaches any element
        // bound to a superseded stream, and kick/heal cover every
        // peer's element, not only the primary.
        dialPeerRef.current(p.id, p.lang ?? null);
        const dialed = peersRef.current.get(p.id);
        if (dialed && isJustTalkLanguageCode(p.langCode)) dialed.langCode = p.langCode;
      }
    }
    for (const id of [...peersRef.current.keys()]) {
      if (!msg.peers.some((p) => p.id === id)) removePeerRef.current(id, "left");
    }
    syncParticipants();
    syncRemoteAudioDuck();
    if (rosterVersionChanged) reevaluateConferenceRoutingRef.current();
  }, [maybeStartTranslatorFor, syncParticipants, startTimer, endLiveFor, syncRemoteAudioDuck]);

  // Dec 3 host-drop resilience: roster heartbeat (host) + silence
  // watchdog (joiners), on a 2 s tick while the call is up. The
  // host re-broadcasts the roster every 5 s — through
  // broadcastRoster, i.e. the data channel AND the media-path
  // return-call fallback for peers whose data channel is down
  // (the data channel is the flakiest part of WebRTC and never
  // opens at all in the VM — a data-only heartbeat would never
  // arrive there, and a data-down peer in production would
  // false-fire the watchdog). Each return call is metadata-only
  // and closed at once by the receiver, so the 5 s beat is one
  // short call per data-less peer. A joiner that heard a roster
  // and then hears nothing for 15 s, while another peer is still
  // in the roster, runs the handover. Dec 5: a LONE joiner (1:1)
  // ends the call instead of electing a host of one — before
  // this it never triggered, so a closed host stayed on the
  // roster as "stepped away" forever (UAT: still 2/4 after 40 s,
  // and nothing would ever have cleared it). A backgrounded host
  // gets its 3-minute grace before EITHER path fires — they only
  // stepped away, and ending at 15 s would kill the call every
  // time the host minimises. Dec 5: the tick runs on the call
  // screen in any call state, not only "connected" — a host that
  // never got a stream (both mics blocked) never broadcast or
  // pruned, and a joiner stuck on "connecting" never watched.
  // The election is deterministic (same winner on every
  // survivor), so both sides converging independently is safe
  // even if the winner's broadcast arrives stale-versioned.
  useEffect(() => {
    if (screen !== "calling") return;
    const id = setInterval(() => {
      const now = Date.now();
      if (tearingDownRef.current) return;
      if (roleRef.current === "host") {
        if (now - lastHeartbeatAtRef.current >= HOST_HEARTBEAT_MS) {
          lastHeartbeatAtRef.current = now;
          broadcastRoster();
        }
        // Dec 5: prune peers who backgrounded and never came
        // back. A peer who told us they stepped away gets the
        // 3-minute grace — then they are removed from the roster
        // (and the participant list) instead of sitting there
        // forever. Before this NOTHING ever pruned a backgrounded
        // peer (Dec 5 call: 16 backgrounded events, 0 removals —
        // the roster only ever grew). The grace is measured from
        // their backgrounded timestamp; a peer whose media or
        // speech returns clears the flag (markPeerBackgrounded /
        // the speech path) and is never pruned. The host prunes;
        // joiners apply the roster the host broadcasts.
        for (const [pid, at] of backgroundedPeersRef.current) {
          if (now - at > BACKGROUNDED_GRACE_MS) {
            removePeerRef.current(pid, "left");
          }
        }
        // D2: prune conference peers silent past the presence
        // threshold — the leave the data channel never delivered
        // (bye lost, ICE never connected, media conn hanging in
        // "new"). Backgrounded peers keep their 3-minute grace;
        // a wrongly pruned live peer re-admits on its next beat.
        for (const entry of [...rosterRef.current]) {
          if (entry.id === myPeerIdRef.current) continue;
          if (
            shouldPruneSilentPeer({
              now,
              rosterSize: rosterRef.current.length,
              lastSeenAt: peerLastSeenRef.current.get(entry.id) ?? 0,
              backgroundedAt: backgroundedPeersRef.current.get(entry.id) ?? null,
              backgroundedGraceMs: BACKGROUNDED_GRACE_MS,
            })
          ) {
            diagRef.current?.noteEngineEvent(
              "conference-prune",
              `silent peer ${shortPeerId(entry.id)} pruned from roster`,
            );
            removePeerRef.current(entry.id, "left");
          }
        }
        return;
      }
      // D2 presence beat (guest -> host): proof of life every
      // PRESENCE_HEARTBEAT_MS, data channel when open, media-path
      // metadata call when it is not — the host's prune above is
      // only as good as this beat.
      const presenceHostId = hostIdRef.current;
      if (
        presenceHostId &&
        presenceHostId !== myPeerIdRef.current &&
        now - lastPresenceSentAtRef.current >= PRESENCE_HEARTBEAT_MS
      ) {
        lastPresenceSentAtRef.current = now;
        const hostRec = peersRef.current.get(presenceHostId);
        const msg: PresenceMessage = {
          type: "presence",
          from: myPeerIdRef.current ?? "",
          lang: myLangRef.current,
          langCode: myLangCodeRef.current,
          name: myNameRef.current || undefined,
          muted: mutedRef.current,
          at: now,
        };
        let sent = false;
        if (hostRec?.dataConn?.open) {
          try {
            hostRec.dataConn.send(msg);
            sent = true;
          } catch {
            /* fall through to the media path */
          }
        }
        if (!sent) {
          try {
            const peer = peerRef.current;
            if (peer && !peer.destroyed) {
              const back = peer.call(presenceHostId, localStreamRef.current ?? new MediaStream(), {
                metadata: {
                  lang: myLangRef.current,
                  langCode: myLangCodeRef.current,
                  name: myNameRef.current || undefined,
                  muted: mutedRef.current,
                  presence: true,
                  ...jtceMediaMetaRef.current(),
                },
              });
              back.on("error", () => {});
              setTimeout(() => {
                try { back.close(); } catch { /* already closed */ }
              }, 10000);
            }
          } catch {
            /* host unreachable — its silence watchdog governs */
          }
        }
      }
      const hostId = hostIdRef.current;
      if (!hostId || lastRosterAtRef.current === 0) return;
      if (now - lastRosterAtRef.current < HOST_SILENCE_MS) return;
      // Dec 5: a backgrounded host is known-alive-but-away — its
      // heartbeat stopped because the tab is suspended, not
      // because it is gone. Give it the full 3-minute grace
      // before a handover or an end; a host that went silent
      // WITHOUT the backgrounded message (crash, or a close
      // whose message never arrived) is presumed gone at 15 s.
      const bgAt = backgroundedPeersRef.current.get(hostId);
      if (bgAt !== undefined && now - bgAt <= BACKGROUNDED_GRACE_MS) return;
      const others = rosterRef.current.filter(
        (p) => p.id !== myPeerIdRef.current && p.id !== hostId,
      );
      if (others.length === 0) {
        // Lone joiner (1:1): nobody to elect — the call ends
        // with the honest message instead of keeping a ghost
        // host on the roster forever.
        endCallRef.current("The call dropped — the connection didn't come back. Try again.");
        return;
      }
      handleHostLossRef.current(hostId);
    }, 2000);
    return () => clearInterval(id);
  }, [screen, callState, broadcastRoster]);

  // The host told us the room is full (data channel or a return
  // call carrying {full:true}): show the honest message and go
  // home — no recovery, no re-dial.
  const handleFull = useCallback(() => {
    if (fullRef.current) return;
    fullRef.current = true;
    setError("This call is full — it already has 4 people. Try again later.");
    teardownRef.current();
    setScreen("home");
  }, []);

  // --- Group Moderated mode: host arbitration -------------------
  // Apply a floor-holder id locally: the holder is a peer id, my
  // own id, or null (open). Every handover clears the waiter's
  // take signal, so a stale "turn done" never fires a take for
  // the next holder.
  const applyFloorHolder = useCallback((holder: string | null) => {
    floorHolderRef.current = holder;
    if (holder === null) setFloorState("open");
    else if (holder === myPeerIdRef.current) setFloorState("mine");
    else setFloorState("theirs");
    turnDoneRef.current = false;
    // Per-peer turn latch: the new holder must complete a FRESH
    // turn before a handover fires — a stale latch from their last
    // hold would hand the floor away after any 1.5 s pause, even
    // before they had spoken.
    if (holder && holder !== myPeerIdRef.current) {
      const rec = peersRef.current.get(holder);
      if (rec) rec.turnDone = false;
    }
  }, []);

  // Host only: set the floor and tell every peer.
  const broadcastFloorState = useCallback((holder: string | null) => {
    if (roleRef.current !== "host") return;
    applyFloorHolder(holder);
    // The new holder's silence clock starts at the grant — a
    // holder who has not spoken yet must not lose the floor to
    // the 12 s fallback on the next tick.
    if (holder === myPeerIdRef.current) lastLocalSpeechAtRef.current = Date.now();
    else if (holder) {
      const rec = peersRef.current.get(holder);
      if (rec) rec.lastSpeechAt = Date.now();
    }
    sendToAllDataConns({ type: "floor-state", holder });
  }, [applyFloorHolder, sendToAllDataConns]);

  broadcastFloorStateRef.current = broadcastFloorState;

  // Non-host only: ask the host for the floor (the host
  // arbitrates). Sent on the host's data channel; if that
  // channel is down the take is lost, and the host's 12 s
  // holder-silence fallback still hands the floor back.
  const sendFloorTake = useCallback(() => {
    if (roleRef.current === "host") return;
    const hostId = hostIdRef.current;
    if (!hostId) return;
    const hostRec = peersRef.current.get(hostId);
    const conn = hostRec?.dataConn ?? dataConnRef.current;
    if (conn?.open) {
      try {
        conn.send({ type: "floor-take", from: myPeerIdRef.current ?? "" });
      } catch {
        /* host channel down */
      }
      lastFloorSentRef.current = "take";
    }
  }, []);

  // Host only: a take request arrived — queue it (first-come,
  // first-served); the arbiter tick grants it when the holder's
  // turn completes or the 60 s safeguard fires.
  const enqueueFloorTake = useCallback((from: string) => {
    if (roleRef.current !== "host") return;
    if (!from || from === floorHolderRef.current) return;
    if (floorTakeQueueRef.current.includes(from)) return;
    floorTakeQueueRef.current.push(from);
  }, []);

  dialPeerRef.current = dialPeer;
  removePeerRef.current = removePeer;
  // D2: a peer-unavailable naming a roster peer is leave evidence
  // (the host roster heartbeat / redial dialling a departed
  // guest). Three in a row with no proof of life since the first
  // prunes them from the conference roster — the bye that never
  // arrived can no longer leave a phantom. 1:1 is untouched
  // (recovery graces govern there); a reloading peer re-admits
  // via presence/media when it returns.
  notePeerUnavailableRef.current = (err: unknown) => {
    if (roleRef.current !== "host") return;
    if (rosterRef.current.length < 3) return;
    const message = (err as { message?: unknown } | undefined)?.message;
    const goneId = parsePeerUnavailableId(message);
    if (!goneId || goneId === myPeerIdRef.current) return;
    if (!rosterRef.current.some((p) => p.id === goneId)) return;
    if (backgroundedPeersRef.current.has(goneId)) return;
    const now = Date.now();
    const lastSeen = peerLastSeenRef.current.get(goneId) ?? 0;
    const prev = peerUnavailableRef.current.get(goneId);
    if (!prev || lastSeen > prev.firstAt) {
      peerUnavailableRef.current.set(goneId, { count: 1, firstAt: now });
      return;
    }
    const count = prev.count + 1;
    if (count >= 3) {
      peerUnavailableRef.current.delete(goneId);
      diagRef.current?.noteEngineEvent(
        "conference-prune",
        `peer-unavailable x${count} for ${shortPeerId(goneId)} — pruned from roster`,
      );
      removePeerRef.current(goneId, "left");
      return;
    }
    peerUnavailableRef.current.set(goneId, { count, firstAt: prev.firstAt });
  };
  sendToAllDataConnsRef.current = sendToAllDataConns;
  jtceBroadcastRef.current = sendToAllDataConns;

  const onRemoteStream = useCallback(
    (stream: MediaStream, peerId: string, isFake = false) => {
      notePeerSeen(peerId);
      const rec = peersRef.current.get(peerId) ?? ensurePeerRecord(peerId);
      const isPrimary = peerId === primaryPeerIdRef.current;
      const existing = rec.stream;
      if (existing) {
        const existingIsFake = rec.isFake;
        // A recovery re-call landed: its stream replaces the current
        // one even when the current one is real (round 5). The old
        // path is dead or dying — the new pc is the live path now.
        const replacing = rec.expectReplacement || (isPrimary && expectReplacementRef.current === true);
        if (!existingIsFake && !replacing) {
          // ICE-flap initiator deafness (Dec 1): MY side re-dialed
          // after a flap (group scheduleRedial / dialPeer never set
          // expectReplacement — only the recall RECEIVER's side
          // sets it, in handleIncomingCall), so the replacement
          // stream was dropped here and the live session kept
          // capturing from the dead stream. The old stream is dead
          // when its audio track ended — PeerJS closing the pc on
          // an ICE failure ends the track as a side effect, and the
          // re-dial only goes out after that. (rec.mediaFlowing /
          // rec.rtpStalled / rec.iceState cannot be read here:
          // wireMediaConn already reset them for the NEW
          // connection, so they describe the new path, not the
          // old stream — the old stream's own track is the only
          // signal left.) A healthy old stream still wins: a
          // duplicate stream must not steal the peer.
          const oldTrack = existing.getAudioTracks()[0];
          const existingDead = !oldTrack || oldTrack.readyState === "ended";
          if (!existingDead) return; // real stream already driving this peer
          // Dead old stream + new stream = the re-dial's
          // replacement: fall through as a replacement below.
        }
        if (isFake) return; // fake fallback already in place
        // The real stream arrived after the fake fallback (or after a
        // recovery re-call): swap to it (the fake track never ends,
        // so hangup detection and the translator must move to the
        // real track).
        rec.expectReplacement = false;
        expectReplacementRef.current = false;
        for (const t of existing.getTracks()) {
          try {
            t.stop();
          } catch {
            /* ignore */
          }
        }
        // V4 (Dec 8): the V4 session retargets the same way — its
        // capture re-attaches and frames keep flowing into the same
        // Live session. If the retarget cannot attach, fall back to
        // end + restart via maybeStartTranslatorFor below.
        if (rec.v4) {
          if (!rec.v4.retargetInput(stream)) {
            rec.v4.end("user");
            rec.v4 = null;
            rec.v4SttLeg = null;
            rec.liveState = "ended";
          }
        } else if (rec.live) {
          // Retarget the live session to the replacement stream IN
          // PLACE instead of ending it: the session keeps its Live
          // connection, its queued voice-overs and its gated input
          // buffer (the same held state the receiver-side restart
          // carries via takeHeldState / seedHeldState — here it
          // never leaves the session). Ending it here (the old
          // path) dropped the held state on every replacement. If
          // the retarget cannot attach (session ended
          // concurrently), fall back to the old end + restart —
          // maybeStartTranslatorFor below starts it fresh.
          if (!rec.live.retargetInput(stream)) {
            rec.live.end("user");
            rec.live = null;
            rec.liveState = "ended";
            if (isPrimary) liveRef.current = null;
          }
        }
      }
      rec.stream = stream;
      rec.isFake = isFake;
      refreshExtraAudioPeers();
      rec.dialing = false;
      rec.redialAttempts = 0; // they are back — the flap is over
      // Dec 5 follow-up: media arriving from this peer proves
      // they are back — clear the away flag. Same documented
      // rule as the speaking signal; the code only did the
      // speaking half, so a peer whose audio returned after a
      // hide kept the "stepped away" note.
      clearPeerBackgroundedRef.current(peerId);
      // Dec 5 follow-up #3: media from this peer proves they
      // did not leave after all — cancel any fast-close timer
      // (a reload's media re-arrives inside the grace).
      cancelLeavingGraceRef.current(peerId);
      if (isPrimary) {
        remoteStreamRef.current = stream;
        setRemoteIsFake(isFake);
      }
      everConnectedRef.current = true;
      // A stream arriving proves the room was reached — any earlier
      // "could not reach that room" text is stale and must not sit
      // under a live call (round 7).
      setError("");
      // Arm the silence-fallback clock for this call (primary) and
      // restart this peer's RTP stall clock.
      if (isPrimary) {
        connectedAtRef.current = Date.now();
        lastSpokeAtRef.current = 0;
        setRawFallback(false);
        setAudioStuck(false);
        everHeardSoundRef.current = false;
        lastRemoteBytesGrowthAtRef.current = Date.now();
        prevRemoteBytesRef.current = 0;
        rtpDeltaRef.current = 0;
        rtpStalledRef.current = false;
        setHeardAny(false);
        setSpokeAny(false);
      }
      rec.lastGrowthAt = Date.now();
      rec.prevBytes = 0;
      rec.rtpDelta = 0;
      rec.rtpStalled = false;
      rec.heardAny = false;
      // Raw-audio fallback: attach the remote stream to a hidden
      // <audio> element so the call still carries voice when
      // translation is down. The primary uses the always-mounted
      // element; an additional peer uses their own element (rendered
      // from the participants list — if it is not mounted yet, the
      // element's ref callback attaches the stored stream on mount).
      const audioEl = isPrimary
        ? remoteAudioRef.current
        : remoteAudioElsRef.current.get(peerId);
      if (audioEl) {
        audioEl.srcObject = stream;
        syncRemoteAudioDuck();
        tryPlayRemoteAudio();
      }
      // Remote-sound level meter for the diagnostics line: an
      // AnalyserNode on the remote stream, driven by the shared
      // gesture-created AudioContext (see ensureRemoteAnalyser —
      // the 150 ms tick retries the attach if the context did
      // not exist yet when the stream arrived).
      ensureRemoteAnalyser(rec);
      // Hangup detection that needs no signaling and no data channel:
      // when the other side closes its peer connection, our inbound
      // track ends. (PeerJS MediaConnection.close() is local-only and
      // the server does not broadcast LEAVE, so the media 'close'
      // event alone cannot carry a hangup.) In a group call a peer
      // leaving only removes that peer — the call goes on without them.
      for (const track of stream.getAudioTracks()) {
        track.onended = () => {
          if (tearingDownRef.current) return;
          const recNow = peersRef.current.get(peerId);
          if (!recNow || recNow.stream !== stream) return; // superseded or already removed
          if (screenRef.current === "calling" || screenRef.current === "waiting") {
            // The track ending means this media conn is dead — clear
            // it, so a re-dial (scheduleRedial / dialPeer) is not
            // blocked by the stale object (the close handler nulls
            // it too; the track path must, or a leave read as a flap
            // never re-dials and never gives up — Dec 1, group leave).
            recNow.mediaConn = null;
            const bye = isPrimary ? byeReceivedRef.current : recNow.byeReceived;
            if (bye) {
              // An explicit goodbye (or "leaving") is the ONLY
              // signal that ends the call on the spot.
              if (isGroupCall()) {
                removePeer(peerId, "left");
                // They were the last peer — the call is over.
                if (peersRef.current.size === 0) {
                  endCall("The other person left the call.");
                }
              } else endCall("The other person left the call.");
              return;
            }
            // Dec 9 (P3, phone-test #2): a track ending WITHOUT a
            // bye is NOT a hangup — it is a flap, a screen lock,
            // or the OS killing the track while ICE still reads
            // "connected". The old rule ended the call whenever
            // ICE looked healthy (!iceBad), so a locked phone
            // killed the call on the survivor's side even though
            // the peer was coming back (the Dec 9 lock drop).
            // Now every non-bye track end starts recovery (1:1)
            // or re-dials (group) — startRecovery consults
            // backgroundedPeersRef for the 3-minute grace, and
            // the recovery budget + lone-peer watchdog end the
            // call with the honest "didn't come back" reason if
            // the peer never returns. A real close still ends
            // fast via the separate "leaving" + 10 s grace path
            // (QUALITY-BAR 26/31). The group re-dial gives up
            // after 10 attempts and prunes the peer.
            if (isGroupCall()) {
              // My link to the host flapped (joiner) — global
              // recovery re-calls the host. A peer-to-peer flap
              // just re-dials that peer.
              if (roleRef.current === "joiner" && peerId === hostIdRef.current) {
                startRecoveryRef.current("track-ended");
              } else {
                scheduleRedial(peerId);
              }
            } else {
              startRecoveryRef.current("track-ended");
            }
          }
        };
      }
      // The first stream to arrive connects the call; a later
      // peer's stream does not restart the timer.
      if (callStateRef.current !== "connected") {
        setCallState("connected");
        setScreen("calling");
        startTimer();
      }
      // A stream arriving means the media path is live again — a
      // recovery re-call that delivered closes its episode (round 5).
      // Recovery is primary-scoped: only the primary's stream
      // closes it.
      if (isPrimary) endRecoveryEpisodeRef.current();
      maybeStartTranslatorFor(peerId);
    },
    // endCall is referenced in the track handler but intentionally left
    // out of the deps: it is defined below this callback (TDZ at
    // render time) and is stable — its own deps never change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [maybeStartTranslatorFor, removePeer, scheduleRedial, isGroupCall, startTimer, syncRemoteAudioDuck, tryPlayRemoteAudio, notePeerSeen, refreshExtraAudioPeers],
  );

  // TEST ONLY (no production effect unless the suite calls it):
  // simulate the replacement stream of an initiator re-dial after
  // an ICE flap. The suite cannot produce a real second stream in
  // this VM (ICE never completes here), so the hooks drive the real
  // onRemoteStream path with a fresh oscillator-backed MediaStream:
  // - simulateReplacementStream(): a plain replacement arrival
  //   (the old stream may be the fake fallback or a live real one).
  // - simulateFlapRedial(): the full flap sequence — the old
  //   stream's track ends first (what PeerJS closing the pc does
  //   on an ICE failure), then the replacement stream arrives. The
  //   old track's onended handler is a no-op by then: the stream
  //   was superseded (rec.stream !== old stream), so no recovery
  //   fires for it.
  // Both return { oldStreamId, newStreamId } (null when there is no
  // primary peer or no stream yet) so the suite can prove the live
  // session retargeted to the new stream instead of restarting.
  useEffect(() => {
    const hook = (
      window as unknown as {
        __BHASHACALL_TEST__?: {
          simulateReplacementStream?: () => { oldStreamId: string; newStreamId: string } | null;
          simulateFlapRedial?: () => { oldStreamId: string; newStreamId: string } | null;
        };
      }
    ).__BHASHACALL_TEST__;
    if (!hook) return;
    const makeStream = (): MediaStream | null => {
      try {
        const AC =
          window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        const ctx = sharedAudioCtxRef.current ?? (AC ? new AC() : null);
        if (!ctx) return null;
        const dest = ctx.createMediaStreamDestination();
        const osc = ctx.createOscillator();
        osc.frequency.value = 440;
        osc.connect(dest);
        osc.start();
        return dest.stream;
      } catch {
        return null;
      }
    };
    hook.simulateReplacementStream = () => {
      const id = primaryPeerIdRef.current;
      if (!id) return null;
      const rec = peersRef.current.get(id);
      if (!rec || !rec.stream) return null;
      const stream = makeStream();
      if (!stream) return null;
      const oldStreamId = rec.stream.id;
      onRemoteStream(stream, id, false);
      return { oldStreamId, newStreamId: stream.id };
    };
    hook.simulateFlapRedial = () => {
      const id = primaryPeerIdRef.current;
      if (!id) return null;
      const rec = peersRef.current.get(id);
      if (!rec || !rec.stream) return null;
      for (const t of rec.stream.getAudioTracks()) {
        try {
          t.stop();
        } catch {
          /* already stopped */
        }
      }
      const stream = makeStream();
      if (!stream) return null;
      const oldStreamId = rec.stream.id;
      onRemoteStream(stream, id, false);
      return { oldStreamId, newStreamId: stream.id };
    };
  }, [onRemoteStream]);

  // Reply to a peer whose media call we just accepted with a
  // short return call carrying our language + the roster (the
  // callee reads both and closes it at once — no audio flows on
  // it). This is the language handshake the other way + the mesh
  // roster delivery. Dec 5 round 3: the reply MUST NOT wait on a
  // mic — it was gated on a live stream, so a mic-less host
  // never sent it and a joiner sat unsynced ("Original voice" +
  // "Syncing the room's mode…") until the 5 s heartbeat. An
  // empty stream is enough (PeerJS only iterates its tracks),
  // the same fallback broadcastRoster and dialPeer already use.
  const replyWithRoster = useCallback((id: string) => {
    try {
      const peer = peerRef.current;
      const liveStream = localStreamRef.current ?? new MediaStream();
      if (peer) {
        const back = peer.call(id, liveStream, {
          metadata: {
            lang: myLangRef.current,
            langCode: myLangCodeRef.current,
            name: myNameRef.current || undefined,
            muted: mutedRef.current,
            returnCall: true,
            roster: currentRosterMessage(),
            ...jtceMediaMetaRef.current(),
          },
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
  }, [currentRosterMessage]);

  // After accepting a media call from a peer: if I am the host
  // and they are not on the roster yet, admit them (addToRoster
  // broadcasts it); then reply with the roster. The reply is sent
  // on every accept — a re-call's duplicate is harmless (the
  // callee reads it and closes it at once). This MUST run on step
  // 2's accept paths as well as step 4: a first media call can
  // land in step 2 (its data connection created the record
  // first), and without the reply the caller never learns my
  // language and never meshes.
  const admitAndReply = useCallback(
    (id: string) => {
      if (roleRef.current === "host" && !rosterRef.current.some((p) => p.id === id)) {
        addToRoster(id, peersRef.current.get(id)?.lang ?? null);
      }
      replyWithRoster(id);
    },
    [addToRoster, replyWithRoster],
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
  /**
   * Wire one media connection: per-peer pc/ICE/RTP trackers, the
   * primary mirrors (first wired peer), the stream + fake hooks,
   * and scoped close/error handling (joiner→host link = global
   * recovery, any other peer = bounded re-dial).
   */
  const wireMediaConn = useCallback(
    (conn: MediaConnection, peerId?: string) => {
      const id = peerId ?? conn.peer;
      const rec = ensurePeerRecord(id);
      // The primary is the first peer whose media conn is wired.
      if (primaryPeerIdRef.current === null) primaryPeerIdRef.current = id;
      const isPrimary = primaryPeerIdRef.current === id;
      if (isPrimary) {
        mediaConnRef.current = conn;
        // The primary's language is the call's language: mirror it
        // the moment they become primary. The lang may have been
        // learned before the media conn was wired (data connection
        // created the record, media metadata carried the lang) — so
        // this mirror, not the learn site, is what guarantees the
        // 1:1 UI + translator see it.
        if (rec.lang) {
          peerLangRef.current = rec.lang;
          setPeerLang(rec.lang);
        }
        // A new connection means a new pc and new stats — the media
        // flow latch restarts at 0 bytes (round 7 follow-up).
        mediaFlowingRef.current = false;
        setMediaFlowing(false);
        // Round 10: the RTP growth/stall trackers restart with the pc.
        prevRemoteBytesRef.current = 0;
        rtpDeltaRef.current = 0;
        lastRemoteBytesGrowthAtRef.current = 0;
        rtpStalledRef.current = false;
      }
      rec.mediaConn = conn;
      rec.mediaConnAt = Date.now();
      notePeerSeen(id);
      rec.mediaFlowing = false;
      rec.prevBytes = 0;
      rec.rtpDelta = 0;
      rec.lastGrowthAt = 0;
      rec.rtpStalled = false;
      // Track the media ICE state for diagnostics (addEventListener —
      // never overwrite PeerJS's own oniceconnectionstatechange).
      const pc = (conn as unknown as { peerConnection?: RTCPeerConnection }).peerConnection;
      if (pc) {
        rec.pc = pc;
        if (isPrimary) mediaPcRef.current = pc;
        // Round 8 — ICE candidate errors: record the last one
        // (reset per connection, like the media-flow latch). The
        // diagnostics line shows it when no relay was found, so the
        // next failed call reports WHY the relay did not answer
        // instead of only that it did not. Primary-scoped: the
        // diagnostics line reads the primary pair.
        if (isPrimary) {
          iceCandidateErrorRef.current = null;
          setIceCandidateError(null);
        }
        pc.addEventListener("icecandidateerror", (ev) => {
          if (rec.pc !== pc) return;
          if (!isPrimary) return;
          const e = ev as unknown as {
            url?: unknown;
            errorCode?: unknown;
            errorText?: unknown;
          };
          const recErr: IceCandidateErrorInfo = {
            url: typeof e.url === "string" ? e.url : "",
            errorCode: typeof e.errorCode === "number" ? e.errorCode : null,
            errorText: typeof e.errorText === "string" ? e.errorText : "",
          };
          iceCandidateErrorRef.current = recErr;
          setIceCandidateError(recErr);
        });
        // addEventListener — never overwrite PeerJS's own
        // oniceconnectionstatechange (it closes the connection on
        // ICE "failed"). The ref is the synchronous copy the
        // close/error classifiers read (React state lags a render).
        // Ignore state changes from a pc this connection has been
        // superseded by a re-call (round 5) — the abandoned pc must
        // not drive the flap logic.
        const trackIce = () => {
          if (rec.pc !== pc) return;
          // Test-only: while the suite drives the ICE state
          // (iceDriven), the real pc must not overwrite it — the
          // pair completing mid-flap would otherwise heal the
          // driven "disconnected" before the re-call fires.
          const driven = (
            window as unknown as { __BHASHACALL_TEST__?: { iceDriven?: boolean } }
          ).__BHASHACALL_TEST__?.iceDriven;
          if (driven) return;
          rec.iceState = pc.iceConnectionState;
          if (isPrimary) {
            mediaIceRef.current = pc.iceConnectionState;
            setMediaIce(pc.iceConnectionState);
          }
        };
        pc.addEventListener("iceconnectionstatechange", trackIce);
        trackIce();
      }
      conn.on("stream", (stream) => onRemoteStream(stream, id));
      // TEST ONLY (no production effect unless the flag is set before
      // load): simulate the peer's audio arriving, so the translation
      // engine, captions, mute, timer and end-call can be verified in
      // environments where WebRTC ICE cannot complete (this VM blocks
      // UDP outright — proven with EPERM — so no real media can flow
      // here; real two-device calls are verified on real phones).
      // fakePeerLang fills in the peer's language when the data
      // channel (which also needs ICE) cannot deliver the hello — the
      // call-metadata path is still exercised for real on the host.
      // Primary only: additional peers get their language from the
      // roster / call metadata, which the suite drives directly.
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
      if (isPrimary && hook?.fakeRemote) {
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
            onRemoteStream(dest.stream, id, true);
          } catch {
            /* test hook only — ignore */
          }
        }, 800);
      }
      conn.on("close", () => {
        if (tearingDownRef.current) return;
        if (rec.mediaConn !== conn) return; // superseded by a re-call
        rec.dialing = false;
        // Dec 5 follow-up: a close with no preceding
        // negotiation-failed for this peer is a clean close — the
        // far side went away (tab close / LEAVE), not a transport
        // failure. PeerJS emits the error BEFORE it closes, so by
        // the time this runs the flag is settled either way.
        // Recorded before the early return below: the pre-connect
        // ICE effect needs it even though the close itself ends
        // nothing here.
        if (!negotiationFailedRef.current.has(id)) cleanCloseRef.current.add(id);
        if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
        if (callStateRef.current !== "connected" && !everConnectedRef.current) return; // setup failure — the pre-connect ICE effect governs
        // The conn is gone: clear it, so rec.mediaConn means "a
        // live (open or still-establishing) conn exists" — dialPeer
        // and applyRoster must not re-dial a conn that is merely
        // not open yet, and a re-dial after this close must not be
        // blocked by the stale object. (Group, Dec 1: without this
        // the joiner re-dialed the host the instant the roster
        // arrived, because its just-placed outbound call was not
        // open yet — a duplicate pc that reset mediaIce to "new"
        // and swallowed the recovery flap.)
        rec.mediaConn = null;
        // A close is never, by itself, a hangup (round 5): it fires
        // when PeerJS closes the connection on an ICE failure, when
        // the server reports the peer gone (LEAVE — which is also
        // what a tab reload looks like), and when the far side hangs
        // up. The hangup is delivered by the explicit bye and by the
        // remote track ending — both of which end the call at once —
        // so a close only ever starts recovery here. Ending on it
        // would kill the call on every reload. In a group call a
        // close is scoped to that peer: the host re-dials them (a
        // clean leave already removed them from the roster, so the
        // re-dial is a no-op for them), and a joiner whose link to
        // the host flapped runs the global recovery.
        if (isGroupCall()) {
          if (roleRef.current === "joiner" && id === hostIdRef.current) {
            startRecoveryRef.current("media-close");
          } else {
            scheduleRedial(id);
            // D2: a CLEAN media close (no negotiation-failed) in a
            // conference is leave evidence when the bye never
            // arrived (data down) — arm the leaving grace; a
            // return (hello/media/presence) cancels it, silence
            // prunes them. Backgrounded peers keep their grace.
            if (
              cleanCloseRef.current.has(id) &&
              !backgroundedPeersRef.current.has(id) &&
              rosterRef.current.length >= 3
            ) {
              handlePeerLeavingRef.current(id);
            }
          }
        } else {
          startRecoveryRef.current("media-close");
          // Dec 5 round 4: re-dial on the 1.5 s redial loop too.
          // The recovery's single recall is too fragile for a
          // reload: it fires once, likely before the reloaded tab
          // has re-registered, and a failed recall is never
          // retried — so a host reload ended the guest's call
          // while the host was still coming back. The loop keeps
          // dialing until the peer returns or the grace ends the
          // call; dialPeer uses the empty-stream fallback and
          // opens the data connection, so the returning peer's
          // hello cancels the leaving grace in time. It is NOT
          // gated on the "leaving" message arriving — the data
          // channel is the flakiest part and may never deliver
          // it (in the VM it often does not), and the loop is
          // harmless for a genuine close: dialing a dead id
          // fails fast, and the grace still ends the call on
          // time. The roster check inside scheduleRedial means a
          // peer who already left the roster is never re-dialed.
          scheduleRedial(id);
        }
      });
      conn.on("error", (err) => {
        if (tearingDownRef.current) return;
        if (rec.mediaConn !== conn) return; // superseded by a re-call
        rec.dialing = false;
        // Dec 5 follow-up: PeerJS emits a typed error before it
        // closes the connection — "negotiation-failed" only when
        // ICE itself failed ("connection-closed" is the pc closing
        // for any reason, including the far side going away). The
        // close that follows classifies it; this flag is what the
        // pre-connect ICE effect reads.
        const errType = (err as { type?: string } | undefined)?.type;
        if (errType === "negotiation-failed") negotiationFailedRef.current.add(id);
        if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
        // PeerJS emits an error (then closes the connection) when ICE
        // fails — that is the flap path, not a hangup. The close that
        // follows classifies it; start recovery here so the re-call
        // is already queued. Before the call ever connects an error
        // is a setup failure, as before.
        if (isGroupCall()) {
          if (callStateRef.current === "connected" || everConnectedRef.current) {
            if (roleRef.current === "joiner" && id === hostIdRef.current) {
              startRecoveryRef.current("media-error");
            } else {
              scheduleRedial(id);
            }
          } else {
            // Setup failure for this peer only — drop their conn;
            // the roster re-dial (or the peer's own dial) can still
            // bring them in. Never end the whole call for one peer.
            rec.mediaConn = null;
          }
        } else if (callStateRef.current === "connected" || everConnectedRef.current) {
          startRecoveryRef.current("media-error");
        }
        // Else (1:1, never connected): no immediate end. The close
        // that follows classifies the failure (clean close = the
        // peer went away; negotiation-failed = the transport
        // broke), and the pre-connect ICE effect owns the ending —
        // so a departed peer gets the watchdog's honest "didn't
        // come back" instead of an instant "The call dropped".
        // (Was: an immediate endCall here with "The call dropped.
        // Try again." — it pre-empted the watchdog on every tab
        // close, and the ICE effect then raced it with the relay
        // message.)
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [maybeStartTranslator, onRemoteStream, ensurePeerRecord, scheduleRedial, isGroupCall, notePeerSeen],
  );

  wireMediaConnRef.current = wireMediaConn;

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
    async (incoming: MediaConnection, localStream: MediaStream | null) => {
      const meta = incoming.metadata as
        | {
            lang?: unknown;
            returnCall?: unknown;
            rosterPush?: unknown;
            replaced?: unknown;
            roster?: unknown;
            recall?: unknown;
            recallFrom?: unknown;
            full?: unknown;
            bye?: unknown; endForAll?: unknown;
            presence?: unknown;
            backgrounded?: unknown;
            leaving?: unknown;
            wsText?: unknown;
            wsTextMsg?: unknown;
            modePush?: unknown;
            mode?: unknown;
            modeAt?: unknown;
            /** Stable per-browser-profile id (Dec 5): the same
             * for every tab this person opens. */
            deviceId?: unknown;
            name?: unknown;
            muted?: unknown;
            /** Full catalogue code (non-core pick) — the media
             * path is the reliable handshake when the data
             * channel never opens. */
            langCode?: unknown;
            /** R15 JTCE on signaling metadata: generation +
             * caps + clause envelope fallback (data-down). */
            jtceGeneration?: unknown;
            jtceCaps?: unknown;
            jtceCapsSeq?: unknown;
            jtceCapsEpoch?: unknown;
            jtceEnvelope?: unknown;
          }
        | undefined;
      const metaLang = meta?.lang;
      const validMetaLang =
        metaLang === "hi" || metaLang === "te" || metaLang === "gu" || metaLang === "en" ? metaLang : null;
      // Dec 5: the caller's stable per-browser device id (same
      // for every tab they open). Read once here — every branch
      // below that touches the peer record learns it, because
      // the record is usually created BEFORE the media call
      // arrives (the data connection is wired first, in
      // placeInitialCall) and the re-call branch below would
      // otherwise never see it.
      const metaDeviceId = typeof meta?.deviceId === "string" ? meta.deviceId : null;
      const validMetaLangCode =
        typeof meta?.langCode === "string" && isJustTalkLanguageCode(meta.langCode)
          ? meta.langCode
          : null;
      const metaName = typeof meta?.name === "string" ? sanitizeDisplayName(meta.name) || null : null;
      const metaMuted = typeof meta?.muted === "boolean" ? meta.muted : null;
      const learnIdentity = (rec: { name: string | null; muted: boolean } | undefined) => {
        if (!rec) return;
        if (metaName) rec.name = metaName;
        if (metaMuted !== null) rec.muted = metaMuted;
      };
      const fromId = incoming.peer;
      // Round 11: answer with the CURRENT mic — a Bluetooth swap
      // before connect (devicechange while waiting) replaces
      // localStreamRef, and the stale parameter would answer with
      // the dead track. P0-2: the stream may be absent entirely
      // (mic blocked / not yet requested) — answer() takes no
      // stream (receive-only) in that case.
      let liveStream: MediaStream | undefined =
        localStreamRef.current ?? localStream ?? undefined;

      // Turn a peer away at the cap: remember them (so their data
      // channel gets {type:"full"} too) and tell them on the media
      // path (a return call carrying {full:true}) — the data
      // channel carries it too when their data conn opens (see
      // wireDataConn). The roster is the authoritative head count
      // (the host + every joined peer) — the peer-record map can
      // hold a stale record for someone who left, which must never
      // make a room look full. With no mic there is no return
      // call to place — the data channel carries the refusal.
      const rejectFull = () => {
        fullRejectedRef.current.add(fromId);
        try {
          const peer = peerRef.current;
          if (peer && liveStream) {
            const back = peer.call(fromId, liveStream, {
              metadata: { lang: myLangRef.current, returnCall: true, full: true },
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
        try {
          incoming.close();
        } catch {
          /* ignore */
        }
      };

      // D2: any incoming call from this peer is proof of life.
      notePeerSeen(fromId);
      // R15: generation + caps converge on the signaling path,
      // before any branch below (presence/return/regular) and
      // before any envelope in this metadata is judged. Only
      // the host's generation is authoritative; a guest
      // placeholder never moves the host.
      if (meta?.jtceGeneration) {
        jtceNegotiateGenerationRef.current(
          meta.jtceGeneration, fromId === hostIdRef.current);
      }
      if (Array.isArray(meta?.jtceCaps) && jtceOn(jtceModeRef.current)) {
        const caps = (meta.jtceCaps as unknown[])
          .filter((c): c is string => typeof c === "string")
          .slice(0, 8);
        const applied = jtceSession().notePeerCaps(fromId, caps, {
          seq: typeof meta.jtceCapsSeq === "number"
            ? meta.jtceCapsSeq : undefined,
          epoch: typeof meta.jtceCapsEpoch === "string"
            ? meta.jtceCapsEpoch : undefined,
        });
        if (applied) {
          setRosterProfile(fromId, {
            jtceCaps: caps,
            jtceCapsSeq: typeof meta.jtceCapsSeq === "number"
              ? meta.jtceCapsSeq : null,
            jtceCapsEpoch: typeof meta.jtceCapsEpoch === "string"
              ? meta.jtceCapsEpoch : null,
          });
          maybeStartTranslatorFor(fromId);
        }
      }
      // 0a. Presence beat on the media path (guest -> host, data
      // channel down): stamp + profile, re-admit a wrongly pruned
      // live peer, close at once — never media.
      if (meta?.presence === true) {
        try {
          incoming.close();
        } catch {
          /* ignore */
        }
        if (roleRef.current === "host") {
          const recP = ensurePeerRecord(fromId, validMetaLang ?? undefined);
          learnIdentity(recP);
          if (validMetaLang) recP.lang = validMetaLang;
          if (validMetaLangCode) recP.langCode = validMetaLangCode;
          clearPeerBackgroundedRef.current(fromId);
          cancelLeavingGraceRef.current(fromId);
          setRosterProfile(fromId, {
            ...(validMetaLang ? { lang: validMetaLang } : {}),
            ...(validMetaLangCode ? { langCode: validMetaLangCode } : {}),
            ...(metaName ? { name: metaName } : {}),
            ...(metaMuted !== null ? { muted: metaMuted } : {}),
          });
          if (
            !rosterRef.current.some((p) => p.id === fromId) &&
            !fullRejectedRef.current.has(fromId) &&
            rosterRef.current.length < MAX_PARTICIPANTS &&
            (screenRef.current === "calling" || screenRef.current === "waiting")
          ) {
            addToRoster(fromId, validMetaLang ?? recP.lang);
          }
          syncParticipants();
        }
        return;
      }

      // 0a2. Backgrounded/leaving on the media path (data down):
      // stepped-away grace / fast-close grace, exactly as the
      // data-channel messages. Never media.
      if (meta?.backgrounded === true || meta?.leaving === true) {
        try {
          incoming.close();
        } catch {
          /* ignore */
        }
        if (meta.backgrounded === true) markPeerBackgroundedRef.current(fromId);
        else handlePeerLeavingRef.current(fromId);
        return;
      }

      // 0. Full: the host is telling us the room is full (a return
      // call carrying {full:true} — the data channel carries it
      // too, when it opens).
      if (meta?.full === true) {
        try {
          incoming.close();
        } catch {
          /* ignore */
        }
        handleFull();
        return;
      }

      // 0b. Media-bye: a peer is leaving and says so on the media
      // path (a short return call carrying {bye:true}). The data
      // bye is the primary signal, but the data channel is the
      // flakiest part of WebRTC — on a down channel the peers
      // would never learn the leave (in the VM the channel never
      // opens at all, so a leave was invisible). The media path
      // is the reliable one (the roster already rides it), so the
      // leave rides it too. From the host the call ends for
      // everyone; from a peer they are dropped (unless they were
      // the last one).
      if (meta?.bye === true) {
        try {
          incoming.close();
        } catch {
          /* ignore */
        }
        const recBye = peersRef.current.get(fromId);
        if (recBye) recBye.byeReceived = true;
        handlePeerByeRef.current(fromId, meta?.endForAll === true);
        return;
      }

      // Dec 5 round 3: the "replaced" signal on the media path —
      // the same fallback the roster uses. A data-down peer never
      // sees the data-channel message, so without this it recovers
      // and re-dials, swapping the slot back. The receiver ends
      // quietly, exactly like the data-channel message.
      if (meta?.replaced === true) {
        handleReplacedRef.current();
        try {
          incoming.close();
        } catch {
          /* ignore */
        }
        return;
      }

      // 1. Return call / roster push: metadata only, never media.
      // Read the language + roster, then close at once.
      if (meta?.returnCall === true || meta?.rosterPush === true) {
        const rec = peersRef.current.get(fromId);
        learnIdentity(rec);
        if (rec && validMetaLangCode && rec.langCode !== validMetaLangCode) {
          rec.langCode = validMetaLangCode;
          setRosterProfile(fromId, { langCode: validMetaLangCode });
          syncParticipants();
        }
        if (rec && (metaName || metaMuted !== null)) {
          setRosterProfile(fromId, {
            ...(metaName ? { name: metaName } : {}),
            ...(metaMuted !== null ? { muted: metaMuted } : {}),
          });
          syncParticipants();
        }
        if (rec && validMetaLang && !rec.lang) {
          rec.lang = validMetaLang;
          if (fromId === primaryPeerIdRef.current) {
            peerLangRef.current = validMetaLang;
            setPeerLang(validMetaLang);
          }
          maybeStartTranslatorFor(fromId);
          // Dec 6: the roster entry learns it too (host-side).
          setRosterLang(fromId, validMetaLang);
        }
        if (meta.roster && isRosterMessage(meta.roster)) applyRoster(meta.roster, fromId);
        // R10 mode-push: a guest's in-call Original/Hear switch
        // rides the media path when its data channel is down
        // (host roster already had this fallback; guest mode
        // had none, so phones diverged).
        if (
          meta.modePush === true &&
          (meta.mode === "call" || meta.mode === "text" ||
            meta.mode === "translated" || meta.mode === "moderated")
        ) {
          applyModeMessageRef.current(
            { type: "mode", mode: meta.mode, at: typeof meta.modeAt === "number" ? meta.modeAt : Date.now() },
            { fromHost: fromId === hostIdRef.current },
          );
        }
        // Dec 3 Web Speech fallback: a peer's translated turn,
        // carried on the media path because their data channel
        // is down. Apply it, then close at once.
        if (meta.wsText === true && meta.wsTextMsg && isWsTextMessage(meta.wsTextMsg)) {
          applyWsText(meta.wsTextMsg, fromId);
        }
        // R15 clause-envelope media fallback: when the data
        // channel never opens, the committed clause (heard +
        // translations) rides signaling metadata instead of
        // queueing forever in EnvelopeTransport — this is the
        // synthetic-E2E guest box + TTS path (TESTER-R14).
        // Generation was negotiated above, before judging.
        if (meta.jtceEnvelope && isJtceEnvelopeMessage(meta.jtceEnvelope) &&
            jtceOn(jtceModeRef.current)) {
          const envMsg = meta.jtceEnvelope as {
            envelope: SpeakerEnvelope; from?: string };
          if (!envMsg.from || envMsg.from === fromId) {
            const transport = envelopeTransportRef.current;
            if (transport) {
              transport.receive(envMsg.envelope, fromId, Date.now());
            } else {
              jtceApplyEnvelopeRef.current(envMsg.envelope, fromId);
            }
          }
        }
        try {
          incoming.close();
        } catch {
          /* ignore */
        }
        return;
      }

      // 1b. Dec 5 round 5: the roster rides in EVERY outbound
      // call's metadata (dialPeer) — a host dial to this side
      // carries the room's mode. Read it on a regular call too,
      // not only on return calls: a data-down joiner converges
      // when the host's dial lands instead of waiting for the
      // return-call chain. Host-only: a joiner's roster is its
      // own seed/mirror, never authority — only the host's call
      // may move this side's mode. (The return-call branch
      // above already reads it; this is the same applyRoster,
      // with the same guards.)
      if (meta?.roster && isRosterMessage(meta.roster) && fromId === hostIdRef.current) {
        applyRoster(meta.roster, fromId);
      }

      // P0-2: mic at JOIN, not create. A real call is the moment
      // the mic is requested: await it (the permission prompt)
      // before answering, so the answer carries a live track when
      // the user allows it. Re-calls mid-call return at once —
      // the stream already exists. A denial answers receive-only
      // (answer() with no stream) and the mic banner offers a
      // retry. Metadata-only calls above return before this, so
      // a roster push never prompts for the mic.
      await ensureMicRef.current();
      liveStream = localStreamRef.current ?? localStream ?? undefined;

      // 2. Known peer: a re-call, a glare, or a stray duplicate.
      // NOTE: the record may have been created by the DATA
      // connection (which carries no language) — so the FIRST media
      // call from a peer lands here, not in step 4. The language
      // must be learned on EVERY branch below (re-call, glare,
      // dead-connection replacement, duplicate close), not just the
      // fall-through — otherwise the first call's metadata is lost
      // and the translator never starts (the peer's lang stays
      // null). Learn it here, once, at the top.
      const rec = peersRef.current.get(fromId);
      if (rec) {
        // Dec 5: learn the peer's stable device id from the
        // media-call metadata — the record was usually created
        // by the data connection before this call arrived, so
        // this branch (not step 4) is where the id is first
        // seen. Without it the host never knows the device, and
        // a later rejoin under a new id can never be matched.
        if (metaDeviceId) rec.deviceId = metaDeviceId;
        if (validMetaLangCode && rec.langCode !== validMetaLangCode) {
          rec.langCode = validMetaLangCode;
          setRosterProfile(fromId, { langCode: validMetaLangCode });
          syncParticipants();
        }
        // Dec 5: same-device dedupe, ALSO on this known-peer
        // path — and BEFORE the cap check below. A new peer's
        // record is usually created by its data connection
        // BEFORE its media call arrives, so a rejoin under a
        // new id lands HERE, not in step 3 — and without this
        // check the host admitted it as a second person
        // (debug-1i: both roster entries carried the same
        // device id). If another peer shares this device id,
        // the stale entry is replaced now, so admitAndReply
        // below never grows the roster, and a rejoin at a full
        // table is not wrongly turned away as "full". Dec 5
        // round 3: NO self-id guard — peersRef never holds my
        // own id, so a device-id match is always a remote
        // peer. The old `!== deviceIdRef.current` guard
        // disabled the dedupe exactly when tabs share one
        // browser profile (all tabs share one device id): a
        // second tab auto-rejoining landed as an extra guest
        // (Dec 5 UAT: roster 2→3) instead of replacing the
        // stale entry.
        if (metaDeviceId) {
          for (const [otherId, otherRec] of peersRef.current) {
            if (otherId !== fromId && otherRec.deviceId && otherRec.deviceId === metaDeviceId) {
              replacePeerId(otherId, fromId, validMetaLang);
              break;
            }
          }
        }
        if (validMetaLang && !rec.lang) {
          rec.lang = validMetaLang;
          if (fromId === primaryPeerIdRef.current) {
            peerLangRef.current = validMetaLang;
            setPeerLang(validMetaLang);
          }
          maybeStartTranslatorFor(fromId);
          // Dec 6: the roster entry learns it too (host-side).
          setRosterLang(fromId, validMetaLang);
          syncParticipants();
        }
        // Conference identity on the media path: the record is
        // usually created by the data conn first, so this branch
        // is where the caller's name/mute first arrive when the
        // data channel is down.
        if (metaName || metaMuted !== null) {
          learnIdentity(rec);
          setRosterProfile(fromId, {
            ...(metaName ? { name: metaName } : {}),
            ...(metaMuted !== null ? { muted: metaMuted } : {}),
          });
          syncParticipants();
        }
        // Glare: we dialed them and they dialed us at the same
        // time. The lexicographically smaller peer id keeps its
        // outbound call; the other yields (closes its outbound,
        // answers this one).
        // Cap (group, Dec 1): a record created by their data conn
        // does not make them a member — a peer NOT on the roster
        // is still a new joiner, and at a full table they must be
        // turned away, not admitted via the re-call path below
        // (which never checked the cap). Without this, the 5th
        // joiner's media call was answered + admitted because its
        // data conn had already created a record.
        if (
          roleRef.current === "host" &&
          !rosterRef.current.some((p) => p.id === fromId) &&
          rosterRef.current.length >= MAX_PARTICIPANTS
        ) {
          rejectFull();
          return;
        }
        if (rec.dialing && rec.mediaConn) {
          if ((myPeerIdRef.current ?? "") < fromId) {
            try {
              incoming.close();
            } catch {
              /* ignore */
            }
            return;
          }
          try {
            rec.mediaConn.close();
          } catch {
            /* already closed */
          }
          rec.mediaConn = null;
          rec.expectReplacement = true;
          incoming.answer(liveStream);
          wireMediaConn(incoming, fromId);
          admitAndReply(fromId);
          syncParticipants();
          return;
        }
        // Recovery re-call (round 5): a second media call from the
        // SAME peer while the call is up is the other side re-placing
        // the call after an ICE flap — accept it as a replacement
        // instead of closing it. A rejoin also flags recall:true in
        // its metadata (round 5).
        const metaRecall = meta?.recall === true;
        if (
          metaRecall ||
          callStateRef.current === "connected" ||
          everConnectedRef.current ||
          reconnectingRef.current
        ) {
          rec.expectReplacement = true;
          if (fromId === primaryPeerIdRef.current) expectReplacementRef.current = true;
          incoming.answer(liveStream);
          wireMediaConn(incoming, fromId);
          admitAndReply(fromId);
          syncParticipants();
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
        const remoteTrack = rec.stream?.getAudioTracks()[0];
        const currentDead =
          rec.rtpStalled ||
          !rec.mediaFlowing ||
          remoteTrack?.readyState === "ended" ||
          rec.iceState === "disconnected" ||
          rec.iceState === "failed" ||
          rec.iceState === "closed";
        if (roleRef.current === "host" && currentDead) {
          rec.expectReplacement = true;
          if (fromId === primaryPeerIdRef.current) expectReplacementRef.current = true;
          incoming.answer(liveStream);
          wireMediaConn(incoming, fromId);
          admitAndReply(fromId);
          syncParticipants();
          return;
        }
        // Not a re-call: the language was already learned at the
        // top of step 2 (a record created by the data connection
        // carries no language, so this is the first chance). Close
        // the duplicate call.
        try {
          incoming.close();
        } catch {
          /* ignore */
        }
        return;
      }

      // 3. Unknown peer: a rejoin with a new id replaces the stale
      // roster entry instead of counting as a new person —
      // otherwise a rejoin at a full table would wrongly hear
      // "call is full". Two signals, in order:
      // (a) recallFrom = old id (the explicit recall, round 5);
      // (b) deviceId (Dec 5): the same person rejoining from a
      // second tab — or after a flap that minted a new PeerJS id
      // without a recall flag — carries the same stable
      // per-browser id as their stale roster entry. The hello
      // handler is the second chance for the same dedupe.
      // (metaDeviceId is read at the top of this handler.)
      let deviceMatchId: string | null = null;
      // Dec 5 round 3: no self-id guard here either (see step 2)
      // — peersRef never holds my own id, so a match is always a
      // remote peer sharing this browser profile.
      if (metaDeviceId) {
        for (const [otherId, otherRec] of peersRef.current) {
          if (otherId !== fromId && otherRec.deviceId && otherRec.deviceId === metaDeviceId) {
            deviceMatchId = otherId;
            break;
          }
        }
      }
      if (deviceMatchId) {
        const held = pendingHeldStateRef.current.get(deviceMatchId);
        if (held) {
          pendingHeldStateRef.current.delete(deviceMatchId);
          pendingHeldStateRef.current.set(fromId, held);
        }
        replacePeerId(deviceMatchId, fromId, validMetaLang);
      } else if (
        meta?.recall === true &&
        typeof meta.recallFrom === "string" &&
        peersRef.current.has(meta.recallFrom)
      ) {
        // The replacement inherits the old peer's held state (its
        // queued voice-overs + buffered input) — move the stash
        // from the old id to the new one before the record is
        // replaced, so the new session seeds it.
        const held = pendingHeldStateRef.current.get(meta.recallFrom);
        if (held) {
          pendingHeldStateRef.current.delete(meta.recallFrom);
          pendingHeldStateRef.current.set(fromId, held);
        }
        replacePeerId(meta.recallFrom, fromId, validMetaLang);
      } else if (rosterRef.current.length >= MAX_PARTICIPANTS) {
        // Full: the roster is the authoritative head count — turn
        // them away (see rejectFull above).
        rejectFull();
        return;
      }

      // 4. New participant: answer + wire. The host adds them to
      // the roster (which broadcasts it), and a return call carries
      // the roster so the joiner can mesh with the other peers.
      // Record their device id now (Dec 5) — the hello fills it
      // again, but a fast second rejoin must not miss the match
      // while the hello is still in flight.
      const newRec = ensurePeerRecord(fromId, validMetaLang);
      if (validMetaLangCode) newRec.langCode = validMetaLangCode;
      if (metaDeviceId) newRec.deviceId = metaDeviceId;
      learnIdentity(newRec);
      incoming.answer(liveStream);
      wireMediaConn(incoming, fromId);
      admitAndReply(fromId);
      syncParticipants();
    },
    [maybeStartTranslatorFor, wireMediaConn, applyRoster, applyWsText, addToRoster, replacePeerId, currentRosterMessage, handleFull, ensurePeerRecord, syncParticipants, admitAndReply, setRosterLang, setRosterProfile, notePeerSeen],
  );

  handleIncomingCallRef.current = handleIncomingCall;

  const wireDataConn = useCallback(
    (conn: DataConnection, peerId?: string) => {
      const id = peerId ?? conn.peer;
      const rec = ensurePeerRecord(id);
      const amHost = roleRef.current === "host";
      // The primary data conn is the link to the primary media
      // peer — or the first data conn wired, when no media conn
      // exists yet (the joiner wires its host data conn before
      // its host media conn).
      const isPrimary = primaryPeerIdRef.current === null || primaryPeerIdRef.current === id;
      if (isPrimary) {
        dataConnRef.current = conn;
        isHostRef.current = amHost;
      }
      rec.dataConn = conn;
      const pc = (conn as unknown as { peerConnection?: RTCPeerConnection }).peerConnection;
      const trackIce = () => {
        if (!isPrimary) return; // diagnostics read the primary pair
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
        notePeerSeen(id);
        dataOpenCountRef.current += 1;
        setDataReady(true);
        // Dec 9 (V5 fix round): a data channel opened — the other
        // side IS there, so the call is connected even if no media
        // stream ever arrives (mic blocked ⇒ onRemoteStream never
        // fires). Without this, callState stays "connecting" and
        // the diagnostics tick, media diagnostics, lag watchdog
        // and timer never start. Idempotent: startTimer and the
        // onRemoteStream guard make a later stream a no-op.
        // Audit (see FIX-REPORT-2026-12-09-UAT-FAILS.md): every
        // callState === "connected" dependent was checked —
        // earphone nudge / mute enable / speaking signals are
        // desirable once the channel is open; mic-dead and
        // remote-quiet watchdogs stay inert without a live track
        // or heard sound; the lag watchdog stays inert without
        // sessions/turns; the floor ticks cannot take without mic
        // level; media-ICE failures now go through the recovery
        // effect (:9406, re-dial + grace) instead of the 5 s
        // pre-connect end (:9557).
        if (screenRef.current === "calling" && callStateRef.current !== "connected") {
          setCallState("connected");
          startTimer();
        }
        // P0-3: a data channel opened — the other side IS there,
        // so the join retry (if any) is over.
        setJoinRetryBoth(0);
        // Dec 5 round 5: the join-budget watchdog is over too.
        if (joinBudgetTimerRef.current) {
          clearTimeout(joinBudgetTimerRef.current);
          joinBudgetTimerRef.current = null;
        }
        trackIce();
        if (isPrimary) {
          dataConnOpenCountRef.current += 1;
          // A RE-open is a natural turn boundary: the floor opens on
          // both sides (each side resets on its own re-open, so no
          // message is needed to converge). A FIRST open is not: it
          // can land seconds after connect — after a floor was taken
          // and a turn is mid-translation — and resetting then would
          // clobber the live floor and clear turnDone, killing a
          // handover that was about to fire. (Round 8: the 33b take
          // timed out exactly this way when the VM's ICE finally
          // opened the channel mid-turn.) Group mode: the host
          // arbitrates the floor, so no local reset — the host
          // re-sends the floor state below instead.
          if (dataConnOpenCountRef.current > 1 && !isGroupCall()) setFloorState("open");
        }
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
        // Both sides announce their language on open (symmetric —
        // each side learns the other's, on every link of the mesh).
        // The hello also carries this device's stable id (Dec 5):
        // the host recognises a rejoin from the same browser
        // profile and replaces the stale roster entry instead of
        // counting a second person.
        try {
          conn.send({ type: "hello", lang: myLangRef.current, langCode: myLangCodeRef.current, name: myNameRef.current || undefined, muted: mutedRef.current, deviceId: deviceIdRef.current, ...jtceCapsWire(), jtceGeneration: jtceSessionRef.current?.generation });
        } catch {
          /* conn closing */
        }
        // Dec 13: finals queued while the channel was down go
        // out now — the speaker's phone completes those turns.
        // QA D1: only the finals still owed to THIS peer.
        replayPendingFinalSyncs(id);
        // JTCE fix round 1: announce room generation and
        // request anti-entropy replay of anything missed
        // (drop/rejoin/late join). VNext mode only.
        if (jtceOn(jtceModeRef.current)) {
          const session = jtceSession();
          session.quota.setParticipants(
            Math.max(1, peersRef.current.size + 1),
            Date.now(),
          );
          try {
            // S5: only host announces generation authoritatively.
            if (roleRef.current === "host") {
              conn.send({
                type: "jtce", kind: "generation",
                from: myPeerIdRef.current ?? "",
                generation: session.generation,
                at: Date.now(),
              });
            }
            conn.send({
              type: "jtce", kind: "presence",
              from: myPeerIdRef.current ?? "",
              generation: session.generation,
              presenceState: "joined",
              at: Date.now(),
            });
            conn.send({
              type: "jtce", kind: "sync-request",
              from: myPeerIdRef.current ?? "",
              generation: session.generation,
              seen: session.ledger.seenSeqs(),
              seenKeys: session.ledger.seenUtteranceKeys(),
              offset: 0,
              at: Date.now(),
            });
          } catch { /* conn closing */ }
        }
        // The host re-syncs a peer whose channel just opened (or
        // re-opened): the roster (which carries the room's mode)
        // and, in group Moderated mode, the floor state. A peer
        // turned away at the cap gets {type:"full"} instead of the
        // roster — they are not a member, and the roster would
        // make them dial into the mesh.
        if (amHost) {
          if (fullRejectedRef.current.has(id)) {
            try {
              conn.send({ type: "full" });
            } catch {
              /* conn closing */
            }
          } else {
            try {
              conn.send(currentRosterMessage());
            } catch {
              /* conn closing */
            }
            if (isGroupCall() && voiceModeRef.current === "moderated") {
              try {
                conn.send({ type: "floor-state", holder: floorHolderRef.current });
              } catch {
                /* conn closing */
              }
            }
          }
        }
      });
      conn.on("data", (data: unknown) => {
        // D2: any message from this connection is proof of life.
        notePeerSeen(id);
        if (isFloorMessage(data)) {
          // Moderated mode, 1:1 only: the other side's floor claim
          // / handover. Group mode uses floor-state / floor-take
          // (host arbitration) instead — a legacy floor message
          // there is ignored.
          if (!isGroupCall()) applyFloorMessage(data.state);
        } else if (isModeMessage(data)) {
          // Mode sync: a switch on the other phone applies here
          // too, with a "They switched to …" notice. Dec 5
          // follow-up: a message from the room's host is
          // authoritative (see applyModeMessage's fromHost
          // rule) — the two phones' clocks can differ by more
          // than the 1.5 s stale window.
          applyModeMessageRef.current(data, { fromHost: id === hostIdRef.current });
        } else if (isHelloMessage(data)) {
          // Per-peer language (the hello carries the sender's).
          // Dec 5 follow-up: a fresh hello means they are back —
          // clear the away flag. The comment on
          // clearPeerBackgrounded claimed media/hello cleared it;
          // only the speaking signal ever did.
          clearPeerBackgroundedRef.current(id);
          // Dec 5 follow-up #3: a fresh hello means they are
          // back — a "leaving" from before a reload must not
          // end the call after all.
          cancelLeavingGraceRef.current(id);
          const langChanged = rec.lang !== null && rec.lang !== data.lang;
          rec.lang = data.lang;
          // JTCE round 2: record speaker-owned capability +
          // generation; suppression happens in
          // maybeStartTranslatorFor below.
          // R3 SRC2: hello WITHOUT speaker1 (capture failure /
          // legacy) CLEARS caps + roster, so maybeStart below
          // resumes legacy receiver engines — no deafness.
          if (data.jtceCaps !== undefined) {
            // R5 B4: roster relay stores caps ONLY when the
            // host session applied them — a delayed stale hello
            // rejected here must not be re-broadcast to a late
            // joiner (re-suppress deaf / re-duplicate).
            const capsApplied = jtceSession().notePeerCaps(id, data.jtceCaps, {
              seq: data.jtceCapsSeq, epoch: data.jtceCapsEpoch,
            });
            if (capsApplied) {
              setRosterProfile(id, {
                jtceCaps: data.jtceCaps,
                jtceCapsSeq: data.jtceCapsSeq ?? null,
                jtceCapsEpoch: data.jtceCapsEpoch ?? null,
              });
            }
          }
          if (data.jtceGeneration && jtceOn(jtceModeRef.current)) {
            jtceNegotiateGenerationRef.current(
              data.jtceGeneration, id === hostIdRef.current);
          }
          // Dec 12 hero: full catalogue code (non-core picks).
          // A code change rebuilds my engine for them, same as a
          // core language change — the Gemini 4 source hint and
          // same-language decision read it.
          const codeChanged =
            isJustTalkLanguageCode(data.langCode) &&
            (rec.langCode ?? null) !== data.langCode;
          if (isJustTalkLanguageCode(data.langCode)) rec.langCode = data.langCode;
          if (data.name !== undefined) rec.name = sanitizeDisplayName(data.name) || null;
          if (data.muted !== undefined) rec.muted = data.muted;
          // Dec 6: the roster entry learns it too (host-side) —
          // see setRosterProfile — so a later save carries it.
          setRosterProfile(id, {
            lang: data.lang,
            ...(isJustTalkLanguageCode(data.langCode) ? { langCode: data.langCode } : {}),
            ...(data.name !== undefined ? { name: rec.name } : {}),
            ...(data.muted !== undefined ? { muted: rec.muted } : {}),
          });
          if (langChanged || codeChanged) {
            // Speaker changed language: rebuild my engine for them
            // with the new source language (routing gate decides).
            endLiveFor(id);
            if (codeChanged && !langChanged) reevaluateConferenceRoutingRef.current();
          }
          // Dec 5: learn the peer's stable device id, and — on
          // the host — recognise a rejoin from the same device
          // under a NEW peer id (second tab, or a fresh PeerJS
          // id after a flap): replace the stale roster entry
          // instead of adding a second person. The hello is the
          // second chance (the media-call metadata is the first);
          // whichever arrives first wins, and replacePeerId is
          // idempotent on a stale id.
          if (data.deviceId) {
            rec.deviceId = data.deviceId;
            // Dec 5 round 3: no self-id guard (see step 2) — a
            // match in peersRef is always a remote peer, and
            // tabs sharing one profile share the device id.
            if (roleRef.current === "host") {
              for (const [otherId, otherRec] of peersRef.current) {
                if (otherId !== id && otherRec.deviceId && otherRec.deviceId === data.deviceId) {
                  replacePeerId(otherId, id, data.lang);
                  break;
                }
              }
            }
          }
          if (id === primaryPeerIdRef.current) {
            setPeerLang(data.lang);
            peerLangRef.current = data.lang;
          }
          maybeStartTranslatorFor(id);
          // QA D1: a fresh hello proves this peer is back on an
          // open channel — replay any finals still owed to them
          // (the report claimed hello replay; the code only
          // replayed on channel open, which a rejoin's hello can
          // precede or replace).
          replayPendingFinalSyncs(id);
          // P0-2: a joiner whose mic is blocked cannot place the
          // media call — the host dials them (after a short wait
          // for their own call, the normal path).
          if (roleRef.current === "host") scheduleHostDial(id);
          syncParticipants();
        } else if (isByeMessage(data)) {
          // Graceful hangup from this peer — remember it, so an ICE
          // disconnect afterwards is reported as a hangup, not a
          // network failure. The host ending the call ends it for
          // everyone; a peer leaving only removes them (unless
          // they were the last one).
          rec.byeReceived = true;
          handlePeerByeRef.current(id, data.endForAll === true);
        } else if (isLeavingMessage(data)) {
          // Dec 5 follow-up #3: fast close — the peer's tab is
          // going away (pagehide). Not a minimise: that sends
          // "backgrounded" via visibilitychange and keeps the
          // 3-minute grace. A reload also sends this, and its
          // hello cancels the timer.
          handlePeerLeavingRef.current(id);
        } else if (isReplacedMessage(data)) {
          // Dec 5 round 3: the host moved my slot to another tab
          // of mine — end quietly (no bye, no recovery).
          handleReplacedRef.current();
        } else if (isRosterMessage(data)) {
          // Dec 3 host-drop convergence: two survivors can both
          // promote themselves from divergent rosters. A roster
          // naming a higher-authority host settles it — the
          // original host always wins, otherwise the lower id
          // wins. A promoted host that loses steps down to
          // joiner (and applies the roster below, like any
          // joiner). The host never applies a roster itself, so
          // this runs before the applyRoster guard — and the
          // guard re-reads the CURRENT role, not the wire-time
          // amHost, so a step-down above is honoured.
          if (roleRef.current === "host" && data.host && data.host !== myPeerIdRef.current) {
            const orig = originalHostIdRef.current;
            const myId = myPeerIdRef.current ?? "";
            const claimedOutranksMe =
              (orig !== null && data.host === orig) ||
              (orig !== myId && data.host < myId);
            if (claimedOutranksMe) {
              // Stepping down releases the room alias (QA M3) —
              // rejoins must land on the real host, not a joiner.
              if (aliasTimerRef.current) { clearTimeout(aliasTimerRef.current); aliasTimerRef.current = null; }
              if (aliasPeerRef.current) { try { aliasPeerRef.current.destroy(); } catch { /* ignore */ } aliasPeerRef.current = null; }
              roleRef.current = "joiner";
              hostIdRef.current = data.host;
              isHostRef.current = false;
              syncParticipants();
            }
          }
          // The host's participant list (joiners only — the host
          // owns the roster and never applies one).
          if (roleRef.current !== "host") applyRoster(data, id);
        } else if (isWsTextMessage(data)) {
          // Web Speech fallback: a peer's speech, translated on
          // their phone into my language (or the original, when
          // their keyless MT failed).
          applyWsText(data, id);
        } else if (isTurnSyncMessage(data)) {
          // Dec 9 (P2): the other phone transcribed MY speech
          // (or a third peer's) and synced the turn — it renders
          // on my side of the transcript. Never diag-counted
          // (the transcriber counted it), never re-synced.
          applyTurnSync(data, id);
        } else if (isPlaybackIntentMessage(data)) {
          // JTCE vNext fix round 1: peer phone is about to
          // play this exact TTS text. Register on RECEIVER
          // clock (lead rebased, skew cancels), drop stale
          // generations, and retroactively retract any
          // candidate already delivered before this intent
          // arrived (arrival race).
          if (jtceOn(jtceModeRef.current)) {
            const session = jtceSession();
            if (
              data.generation === session.generation &&
              !session.generationMismatch
            ) {
              const entry = session.intents.register(
                {
                  kind: "playback-intent",
                  roomGeneration: data.generation,
                  participantId: id,
                  utteranceId: data.utteranceId,
                  clauseSeq: 0,
                  text: data.text,
                  lang: data.lang as JtceLang,
                  startsAtMs: data.startsAtMs,
                  startsInMs: data.startsInMs,
                  estimatedDurationMs: data.estimatedDurationMs,
                  atMs: data.at,
                },
                Date.now(),
              );
              echoGuardRef.current.recordPlayed(data.text, "peer-tts", Date.now());
              for (const cand of session.intents.retractCandidatesFor(entry)) {
                const turnId = cand.candidateId.slice(cand.speakerId.length + 1);
                diagRef.current?.noteEngineEvent(
                  "quiet-note",
                  "jtce-vnext retroactive echo retract (intent arrived after candidate)",
                  shortPeerId(cand.speakerId),
                );
                updateTranscriptTurn(cand.speakerId, null, {
                  remove: true, removeForce: true, guardDropped: true, turnId,
                });
              }
            }
          }
        } else if (isJtceEnvelopeMessage(data)) {
          // JTCE round 2 clause envelopes: transport validates
          // speaker-ownership/generation/size, receiver ledger
          // is single writer, render+voice via adapter.
          if (jtceOn(jtceModeRef.current)) {
            // R15: a host envelope arriving before any hello/
            // roster announce still converges generation first
            // (authoritative sender only), instead of being
            // dropped as foreign-generation.
            const envGen = (data.envelope as { generation?: unknown })
              ?.generation;
            if (typeof envGen === "string" &&
                envGen !== jtceSession().generation &&
                id === hostIdRef.current) {
              jtceNegotiateGenerationRef.current(envGen, true);
            }
            const transport = envelopeTransportRef.current;
            if (transport) {
              transport.receive(data.envelope, id, Date.now());
            } else {
              jtceApplyEnvelopeRef.current(
                data.envelope as SpeakerEnvelope, id);
            }
          }
        } else if (isJtceControlMessage(data)) {
          // JTCE fix round 1 control plane: generation
          // negotiation, anti-entropy replay, receipts.
          if (jtceOn(jtceModeRef.current)) {
            const session = jtceSession();
            const fromHost = id === hostIdRef.current;
            if (data.kind === "generation" && data.generation) {
              const verdict = jtceNegotiateGenerationRef.current(
                data.generation, fromHost);
              if (verdict === "mismatch") {
                diagRef.current?.noteEngineEvent(
                  "quiet-note",
                  "jtce-vnext generation mismatch (stale link)",
                  shortPeerId(id),
                );
              }
            } else if (data.kind === "presence") {
              // A2: presence wired — hearing matrix scoping.
              if (data.generation === session.generation) {
                session.ledger.applyEnvelope({
                  kind: "presence",
                  roomGeneration: session.generation,
                  participantId: id,
                  state: data.presenceState ?? "joined",
                  atMs: Date.now(),
                });
              }
            } else if (data.kind === "sync-request") {
              // S4: generation-checked. Host answers with its
              // authoritative generation so a placeholder joiner
              // can adopt; non-host mismatch is ignored.
              if (data.generation !== session.generation &&
                  roleRef.current !== "host") {
                // ignore stale sync plane
              } else {
                const page = session.ledger.missingSinceKeys(
                  data.seenKeys ?? [], { limit: 100, offset: data.offset ?? 0 });
                try {
                  conn.send({
                    type: "jtce", kind: "sync",
                    from: myPeerIdRef.current ?? "",
                    generation: session.generation,
                    entries: page.entries as unknown[],
                    offset: page.nextOffset,
                    hasMore: page.hasMore,
                    at: Date.now(),
                  });
                } catch { /* conn closing */ }
              }
            } else if (data.kind === "sync" && Array.isArray(data.entries)) {
              // Adopt host generation first if unconfirmed.
              if (data.generation && data.generation !== session.generation) {
                session.negotiateGeneration(data.generation, { authoritative: fromHost });
                setJtceGeneration(session.generation);
              }
              if (data.generation === session.generation &&
                  !session.generationMismatch) {
                for (const raw of data.entries.slice(0, 100)) {
                  const entry = raw as ReplayEntry;
                  if (entry.kind === "legacy") {
                    // H1: replay bypasses silence gate (jtceReplay).
                    updateTranscriptTurn(entry.speakerId, entry.speakerLang ?? null, {
                      heard: entry.heard,
                      heardFinal: entry.heardFinal,
                      translated: entry.translated,
                      translatedFinal: entry.translatedFinal,
                      turnId: entry.turnId,
                      servedBy: entry.servedBy,
                      jtceReplay: true,
                    });
                  } else {
                    session.ledger.applyReplayEntry(entry);
                  }
                }
                if (data.hasMore) {
                  try {
                    conn.send({
                      type: "jtce", kind: "sync-request",
                      from: myPeerIdRef.current ?? "",
                      generation: session.generation,
                      seenKeys: session.ledger.seenUtteranceKeys(),
                      offset: data.offset ?? 0,
                      at: Date.now(),
                    });
                  } catch { /* conn closing */ }
                }
              }
            } else if (data.kind === "receipt" && data.utteranceId) {
              // S4: generation-checked, receipt identity is the
              // connection id, never self-asserted from.
              if (data.generation === session.generation) {
                session.ledger.recordReceipt({
                  utteranceId: data.utteranceId,
                  participantId: id,
                  renderedAtMs: data.at,
                  atMs: Date.now(),
                });
              }
            }
          }
        } else if (isFullMessage(data)) {
          // The host says the room is full.
          handleFull();
        } else if (isFloorTakeMessage(data)) {
          // Group Moderated: a peer asks the host for the floor.
          if (amHost) enqueueFloorTake(id); // connection sender, not self-asserted from
        } else if (isFloorStateMessage(data)) {
          // Group Moderated: the host's floor state (non-hosts
          // only — the host never takes a floor-state from a peer).
          if (!amHost && isGroupCall()) applyFloorHolder(data.holder);
        } else if (isSpeakingMessage(data)) {
          // Speaking indicator (Dec 1): the peer's own mic
          // level, OR'd with the local RMS meter on their stream
          // (see applySpeakingMessage — the signal expires, so a
          // lost "false" can never stick the badge on). A speaking
          // signal also means they are back from backgrounding.
          clearPeerBackgroundedRef.current(id);
          // Dec 5 follow-up #3: they are speaking, so they did
          // not leave after all — cancel any fast-close timer.
          cancelLeavingGraceRef.current(id);
          applySpeakingMessageRef.current(id, data.speaking, data.at);
        } else if (isBackgroundedMessage(data)) {
          // Dec 3 minimize fix: the peer left the foreground —
          // their socket may die, but they are coming back: mark
          // them away and give them the 3-minute grace instead of
          // the 30 s one (see startRecovery).
          markPeerBackgroundedRef.current(id);
        } else if (isReturnedMessage(data)) {
          // Dec 5 follow-up: the peer is back in the foreground
          // — clear the away note at once. The old code only
          // cleared on a speaking signal, which never arrives
          // while audio is blocked, so a transient hide left a
          // permanent "stepped away" note.
          clearPeerBackgroundedRef.current(id);
          // Dec 5 follow-up #3: back in the foreground means
          // the earlier "leaving" was a reload, not a close.
          cancelLeavingGraceRef.current(id);
        } else if (isProfileMessage(data)) {
          // Conference profile (Dec 11): name/language/mute changed
          // mid-call — update the record, fold into the host
          // roster, re-elect designated translators, re-duck
          // (same-language original audibility may have changed).
          const langChanged = rec.lang !== null && rec.lang !== data.lang;
          rec.lang = data.lang;
          const codeChanged =
            isJustTalkLanguageCode(data.langCode) &&
            (rec.langCode ?? null) !== data.langCode;
          if (isJustTalkLanguageCode(data.langCode)) rec.langCode = data.langCode;
          if (data.name !== undefined) rec.name = sanitizeDisplayName(data.name) || null;
          if (data.muted !== undefined) rec.muted = data.muted;
          setRosterProfile(id, {
            lang: data.lang,
            ...(isJustTalkLanguageCode(data.langCode) ? { langCode: data.langCode } : {}),
            ...(data.name !== undefined ? { name: rec.name } : {}),
            ...(data.muted !== undefined ? { muted: rec.muted } : {}),
          });
          if (id === primaryPeerIdRef.current) {
            setPeerLang(data.lang);
            peerLangRef.current = data.lang;
          }
          if (langChanged || codeChanged) endLiveFor(id);
          reevaluateConferenceRoutingRef.current();
          syncRemoteAudioDuck();
          syncParticipants();
        } else if (isPresenceMessage(data)) {
          // D2 presence beat (guest -> host): proof of life +
          // profile convergence. The connection sender id is
          // authoritative; data.from must agree.
          if (data.from === id) {
            clearPeerBackgroundedRef.current(id);
            cancelLeavingGraceRef.current(id);
            const langChanged = rec.lang !== null && rec.lang !== data.lang;
            rec.lang = data.lang;
            const codeChanged =
              isJustTalkLanguageCode(data.langCode) &&
              (rec.langCode ?? null) !== data.langCode;
            if (isJustTalkLanguageCode(data.langCode)) rec.langCode = data.langCode;
            if (data.name !== undefined) rec.name = sanitizeDisplayName(data.name) || null;
            if (data.muted !== undefined) rec.muted = data.muted;
            setRosterProfile(id, {
              lang: data.lang,
              ...(isJustTalkLanguageCode(data.langCode) ? { langCode: data.langCode } : {}),
              ...(data.name !== undefined ? { name: rec.name } : {}),
              ...(data.muted !== undefined ? { muted: rec.muted } : {}),
            });
            // A live peer wrongly pruned (timer throttling) re-
            // admits itself with its next beat — unless the room
            // filled meanwhile or it was turned away at the cap.
            if (
              roleRef.current === "host" &&
              !rosterRef.current.some((p) => p.id === id) &&
              !fullRejectedRef.current.has(id) &&
              rosterRef.current.length < MAX_PARTICIPANTS &&
              (screenRef.current === "calling" || screenRef.current === "waiting")
            ) {
              addToRoster(id, data.lang);
            }
            if (langChanged || codeChanged) {
              endLiveFor(id);
              reevaluateConferenceRoutingRef.current();
            }
            syncParticipants();
          }
        } else if (isHostControlMessage(data)) {
          // D1: honoured only from the host's own connection —
          // the connection sender id, never the self-asserted
          // data.from (see applyHostControlRef).
          applyHostControlRef.current(data, id);
        } else if (isClarifyMessage(data)) {
          // Conversation repair (Dec 2): a peer asked me to repeat
          // that — a small notice only, never an interruption.
          applyClarifyMessageRef.current(id, data.turnId);
        }
      });
      conn.on("close", () => {
        if (rec.dataConn !== conn) return; // superseded by a rejoin
        rec.dataConn = null;
        if (dataConnRef.current === conn) dataConnRef.current = null;
        // The data channel has its own peer connection and can flap
        // on its own — its close is not a hangup. Only an explicit
        // bye ends the call; the media path (and the recovery around
        // it) governs the call lifetime (round 5).
        dataOpenCountRef.current = Math.max(0, dataOpenCountRef.current - 1);
        setDataReady(dataOpenCountRef.current > 0);
        // D2: in a conference, a data close while the media path
        // is also dead (no live stream / ICE not connected) arms
        // the leaving grace — a return (hello/media/presence)
        // cancels it; silence prunes them instead of a phantom
        // roster entry. Backgrounded peers keep their grace.
        if (
          rosterRef.current.length >= 3 &&
          rosterRef.current.some((p) => p.id === id) &&
          !backgroundedPeersRef.current.has(id) &&
          rec.iceState !== "connected" &&
          rec.iceState !== "completed"
        ) {
          handlePeerLeavingRef.current(id);
        }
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
      // never sets this flag. Primary only.
      const testHook = (
        window as unknown as { __BHASHACALL_TEST__?: { failDataConn?: boolean } }
      ).__BHASHACALL_TEST__;
      if (isPrimary && testHook?.failDataConn) {
        setTimeout(() => {
          try {
            if (!conn.open)
              conn.send({ type: "hello", lang: myLangRef.current, langCode: myLangCodeRef.current, name: myNameRef.current || undefined, muted: mutedRef.current, deviceId: deviceIdRef.current, ...jtceCapsWire(), jtceGeneration: jtceSessionRef.current?.generation });
          } catch {
            /* send on a closing connection */
          }
        }, 500);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // P0-2: scheduleHostDial is intentionally absent — it is
    // defined below (after getMic) and is only ever invoked from
    // a data event, long after the component has rendered.
    [maybeStartTranslatorFor, applyRoster, enqueueFloorTake, applyFloorHolder, removePeer, handleFull, ensurePeerRecord, isGroupCall, currentRosterMessage, syncParticipants, replacePeerId, setRosterLang, setRosterProfile, applyTurnSync, endLiveFor, syncRemoteAudioDuck, notePeerSeen, addToRoster],
  );

  wireDataConnRef.current = wireDataConn;

  const teardown = useCallback(() => {
    tearingDownRef.current = true;
    // Dec 26 tester: diag now starts on waiting; every teardown
    // exit must finalize/clear it or next room reuses old callId.
    if (diagRef.current?.active) diagRef.current.finalize("teardown");
    diagRef.current = null;
    callGenRef.current++;
    if (rejoinTimerRef.current) { clearTimeout(rejoinTimerRef.current); rejoinTimerRef.current = null; }
    // P0-3: a pending join retry must not re-join after the user
    // cancelled / the call ended.
    if (joinRetryTimerRef.current) {
      clearTimeout(joinRetryTimerRef.current);
      joinRetryTimerRef.current = null;
    }
    // Dec 5 round 5: the join-budget watchdog must not outlive
    // the join either — a stale one firing into a later call
    // would end it with "Nobody is waiting" for a room that is
    // live.
    if (joinBudgetTimerRef.current) {
      clearTimeout(joinBudgetTimerRef.current);
      joinBudgetTimerRef.current = null;
    }
    // Dec 5 follow-up #3: no fast-close timer may outlive the
    // call — a stale one firing into a later call would end it
    // for a peer who never left.
    for (const t of leavingTimersRef.current.values()) clearTimeout(t);
    leavingTimersRef.current.clear();
    leavingPeersRef.current.clear();
    // QA D1: turn-sync state dies with the call. A queued final
    // replaying into the NEXT call/room would land a dead
    // call's words on a new peer's phone; a trailing interim
    // timer firing after teardown would sync into whatever
    // room came next; a stale throttle stamp would swallow the
    // next call's first interim. Clear all three, plus the
    // Gemini 4 latency-clock maps (same leak shape).
    pendingFinalSyncsRef.current = [];
    for (const t of turnSyncTrailingRef.current.values()) clearTimeout(t);
    turnSyncTrailingRef.current.clear();
    turnSyncThrottleRef.current.clear();
    gemini4CaptionRecordedRef.current.clear();
    gemini4OnsetRef.current.clear();
    gemini4TurnStartedAtRef.current.clear();
    // Dec 13 echo-hardening: played-text registry + suppression
    // state die with the call — a stale registry must never
    // suppress the NEXT call's genuine speech.
    echoGuardRef.current.clear();
    // JTCE fix round 1: session dies with the call.
    jtceResetCall();
    echoSuppressedRef.current = { count: 0, interimCount: 0, last: null };
    echoSuppressedTurnKeysRef.current.clear();
    echoInterimCountedKeysRef.current.clear();
    setJoinRetryBoth(0);
    setEchoSuggest(false);
    echoSuggestShownRef.current = false;
    // Conversation repair (Dec 2): a repeat must not outlive
    // the call.
    try {
      window.speechSynthesis?.cancel();
    } catch {
      /* ignore */
    }
    endRecoveryEpisodeRef.current();
    clearSession();
    // Dec 4 swipe-down fix: the room must not linger in the URL
    // after the call ends — a reload of ?room=…&host=1 would
    // otherwise offer the host restore card for a call the user
    // deliberately ended (and the ended screen used to reload
    // into the joiner question instead of home). Strip the query
    // so a reload is a fresh visit. createCall re-sets the URL
    // right after its own teardown() call, so this costs nothing
    // on the create path; joinCall sets no URL, so the joiner's
    // address bar goes bare — the saved session (not the URL)
    // is what brings a rejoin back.
    try {
      window.history.replaceState(null, "", "/");
    } catch {
      /* history unavailable — the session is still cleared */
    }
    stopTimer();
    // Privacy rule (Nov 30): no record of the call survives it —
    // the elapsed time is cleared with the captions, so nothing
    // about the ended call lingers in state.
    setElapsed(0);
    endLive();
    // Group: close every peer's conns, stop their tracks, free
    // their analysers and audio elements, and drop the roster.
    // (Privacy rule: nothing about the call survives it — the
    // roster and participants list are session-only, like the
    // captions.)
    for (const rec of peersRef.current.values()) {
      try {
        rec.mediaConn?.close();
      } catch {
        /* ignore */
      }
      try {
        rec.dataConn?.close();
      } catch {
        /* ignore */
      }
      try {
        rec.stream?.getTracks().forEach((t) => t.stop());
      } catch {
        /* ignore */
      }
      try {
        rec.analyserSource?.disconnect();
      } catch {
        /* ignore */
      }
      const el = remoteAudioElsRef.current.get(rec.id);
      if (el) el.srcObject = null;
    }
    peersRef.current.clear();
    remoteAudioElsRef.current.clear();
    for (const t of redialTimersRef.current.values()) clearTimeout(t);
    redialTimersRef.current.clear();
    primaryPeerIdRef.current = null;
    myPeerIdRef.current = null;
    hostIdRef.current = null;
    rosterRef.current = [];
    confVoiceQueueRef.current.clear();
    utteranceRegistryRef.current.clear();
    peerLastSeenRef.current.clear();
    peerUnavailableRef.current.clear();
    takeoverSpeakersRef.current.clear();
    lastDesignatedFanoutRef.current.clear();
    confSpeechRef.current.clear();
    setHostNotice(null);
    rosterVersionRef.current = 0;
    lastRosterVersionRef.current = 0;
    // Dec 5 round 5: no roster has been heard in the (new) call
    // either — without this a rejoin inherited the previous
    // call's last-roster timestamp, so "never reached the host"
    // could never be true again (the prune in the join
    // peer-unavailable path reads it) and the silence watchdog
    // started armed for a host it had never heard.
    lastRosterAtRef.current = 0;
    setParticipants([]);
    dataOpenCountRef.current = 0;
    floorHolderRef.current = null;
    floorTakeQueueRef.current = [];
    holderSpeechRunSinceRef.current = 0;
    fullRef.current = false;
    fullRejectedRef.current.clear();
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
    if (aliasTimerRef.current) { clearTimeout(aliasTimerRef.current); aliasTimerRef.current = null; }
    if (aliasPeerRef.current) {
      try { aliasPeerRef.current.destroy(); } catch { /* ignore */ }
      aliasPeerRef.current = null;
    }
    if (peerNoticeTimerRef.current) { clearTimeout(peerNoticeTimerRef.current); peerNoticeTimerRef.current = null; }
    setPeerNotice(null);
    departedIdsRef.current.clear();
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
    micStrongSinceRef.current = 0;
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
    // Dec 5 follow-up: the close-classification sets die with
    // the call — a clean close from the last call must never
    // suppress the relay message in the next one.
    negotiationFailedRef.current.clear();
    cleanCloseRef.current.clear();
    setDataReady(false);
    setDataDebug({ ice: null, dc: null });
    setMuted(false);
    setTranslatedCaption("");
    setHeardCaption("");
    // Group fix (Dec 1): the rolling transcript dies with the
    // call too — stale turns from the last call must never greet
    // the next one.
    setTranscriptTurns([]);
    // Rolling feed (user, Dec 1): the feed dies with the call,
    // so nothing lingers after.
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
    (reason: string, opts?: { quiet?: boolean; endForAll?: boolean }) => {
      // Idempotent: the first end wins (teardown is scheduled once).
      if (tearingDownRef.current) return;
      tearingDownRef.current = true;
      // Silent diagnostics: finalise the per-call log FIRST (pair
      // off untranslated heard turns as missed, persist the last-50
      // store, POST the full log to /api/diag) — teardown clears
      // the refs the log's meta came from, and the finalize is
      // fire-and-forget so it can never delay the hangup.
      diagRef.current?.finalize(reason);
      diagRef.current = null;
      // Dec 17: explicit End (mine, or host end-for-all)
      // clears all call state + tombstones the room so a
      // reopened link starts fresh. A dropped connection is
      // NOT an explicit end — its session stays restorable.
      // Dec 20: other-person-left is terminal too (reopening
      // the dead room's link must start fresh); quiet
      // moved-to-another-tab never tombstones.
      const explicitEnd = isTerminalEndReason(reason, opts?.quiet === true);
      if (explicitEnd) {
        clearSessionForExplicitEnd(roomCodeRef.current);
        try {
          clearTabLock(localStorage, tabIdRef.current);
        } catch {
          /* ignore */
        }
      }
      // Bye to every peer (the host ending the call ends it for
      // everyone; a joiner leaving tells all peers to drop them).
      // Skipped when quiet (Dec 5 round 3): a replaced tab's bye
      // would end the host's 1:1 call — the slot is still live,
      // just under the new tab now.
      if (!opts?.quiet) {
        sendToAllDataConns({ type: "bye", endForAll: opts?.endForAll === true });
      // Media-bye: a short return call to each peer carrying
      // {bye:true} (see handleIncomingCall step 0b). The data bye
      // is primary, but the data channel is the flakiest part of
      // WebRTC — on a down channel the peers would never learn the
      // leave (in the VM the channel never opens at all, so a leave
      // was invisible and the host never dropped the peer). The
      // media path is the reliable one (the roster already rides
      // it), so the leave rides it too. Teardown waits a beat so
      // the bye offers go out before the peer is destroyed
      // (PeerJS sends the offer asynchronously).
      const peer = peerRef.current;
      // D2: empty-stream fallback (mic blocked / already stopped
      // must not silence the bye) and every roster member gets
      // one, not only peers with a live record here.
      const liveStream = localStreamRef.current ?? new MediaStream();
      if (peer) {
        const byeTargets = new Set<string>([
          ...peersRef.current.keys(),
          ...rosterRef.current.map((p) => p.id),
        ]);
        byeTargets.delete(myPeerIdRef.current ?? "");
        for (const id of byeTargets) {
          try {
            const back = peer.call(id, liveStream, {
              metadata: { lang: myLangRef.current, bye: true, endForAll: opts?.endForAll === true },
            });
            back.on("error", () => {
              /* the callee closing it is the normal path */
            });
            setTimeout(() => {
              try {
                back.close();
              } catch {
                /* already closed */
              }
            }, 5000);
          } catch {
            /* peer unreachable — the data bye already went out */
          }
        }
      }
      }
      setEndReason(reason);
      setTimeout(() => {
        // A new call in the meantime resets tearingDownRef — never
        // tear down a fresh call with a stale timeout.
        if (!tearingDownRef.current) return;
        teardown();
        setScreen("ended");
      }, 900); // D2: let the media-bye offers flush before destroy
    },
    [teardown, sendToAllDataConns],
  );

  teardownRef.current = teardown;

  /** A rejoin that could not register (Dec 5 round 4): the room
   * is live and the code is ours, so the user must never be
   * stranded on a dead-end error ("room code is busy" / "could
   * not reach that room"). The interrupted-call card comes back
   * — re-saved to storage too, so a later reload still offers
   * it — with a plain-words reason and one tap to retry. No
   * teardown here: it would clear the session just re-saved,
   * and nothing is live yet (peer registration failed). */
  const failRejoin = useCallback((message: string) => {
    if (diagRef.current?.active) diagRef.current.finalize("rejoin-failed");
    diagRef.current = null;
    const pending = pendingRejoinRef.current;
    pendingRejoinRef.current = null;
    setRejoining(false);
    if (pending) {
      saveSession(pending);
      setRestoreSession(pending);
    }
    setError(message);
    setScreen("home");
  }, []);

  // ICE-flap recovery (round 5). The old code ended the call 5 s
  // after ICE "disconnected" — but consent freshness expires after
  // ~15 s (RFC 8445), so a frozen tab (user switched apps to share
  // the link) surfaces as "disconnected" then "failed", and PeerJS
  // closes the media connection itself on "failed". One flap killed
  // the call and reported it as a hangup. Now a flap starts a
  // recovery episode: the call stays up, the media call is re-placed,
  // and the call only ends if nothing comes back within the grace.
  endCallRef.current = endCall;
  endCallRef.current = endCall;

  // D1 host-control handler: honoured ONLY when the data
  // connection's sender id is the current host (verifyHostControl-
  // Sender + canHostControl). msg.from is self-asserted — any
  // guest knows the host id from the roster and could otherwise
  // end the call for everyone with a modified client.
  applyHostControlRef.current = (msg: HostControlMessage, connectionSenderId?: string) => {
    const senderId = connectionSenderId ?? msg.from;
    if (
      !verifyHostControlSender({
        connectionSenderId: senderId,
        claimedFrom: msg.from,
        hostId: hostIdRef.current,
        myId: myPeerIdRef.current,
      })
    ) return;
    if (!canHostControl(confParticipants(), senderId, msg.action, msg.target)) return;
    if (msg.action === "end-for-all") {
      endCall("The host ended the call.");
    } else if (msg.action === "mute-request" && msg.target === myPeerIdRef.current) {
      const stream = localStreamRef.current;
      if (stream) for (const track of stream.getAudioTracks()) track.enabled = false;
      mutedRef.current = true;
      setMuted(true);
      setHostNotice("The host muted you. Tap Unmute to speak again.");
      broadcastProfileRef.current();
    }
  };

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
    // Dec 5 round 4: a mic-less side must still be able to
    // recall — PeerJS only iterates the stream's tracks, so an
    // empty stream places the call (the same fallback dialPeer
    // uses). Without this a blocked mic left the guest with no
    // re-dial at all after a host reload, and the 10 s leaving
    // grace fired while the host was still coming back.
    const stream = localStreamRef.current ?? new MediaStream();
    if (!peer || peer.destroyed || !target) return;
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
      const s = localStreamRef.current ?? new MediaStream();
      if (!p || p.destroyed || !t || !s) return;
      expectReplacementRef.current = true;
      try {
        // recall:true flags the re-call as the same peer (round 5):
        // the far side accepts it as a replacement even if the peer
        // id changed since the call started. The device id rides
        // along (Dec 5) so the host (re-)learns it on a re-call.
        const rec2 = p.call(t, s, {
          metadata: { lang: myLangRef.current, langCode: myLangCodeRef.current, name: myNameRef.current || undefined, muted: mutedRef.current, recall: true, deviceId: deviceIdRef.current, ...jtceMediaMetaRef.current() },
        });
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
      // Test-only: long Translated sessions in the suite (round 12)
      // outlive the VM's ICE consent — with no RTP the pair goes
      // "disconnected" ~17 s in and the recovery would re-call,
      // ending the Live session mid-test. The recovery itself is
      // covered by the round-5/8 sections; here it is silenced so
      // the session (and its test overrides) survive the section.
      // No production effect: the hook is only set by the suite.
      if (
        (window as unknown as { __BHASHACALL_TEST__?: { disableRecovery?: boolean } })
          .__BHASHACALL_TEST__?.disableRecovery === true
      )
        return;
      // Group mode, host side: a flap is scoped to one peer — the
      // per-peer close/error handlers re-dial that peer, and a
      // global recovery episode (which ends the whole call after
      // its grace) must not fire for one peer's flap. Only
      // re-register the socket, so re-dials can go out.
      if (peersRef.current.size >= 2 && roleRef.current === "host") {
        setError("");
        try {
          const peer = peerRef.current;
          if (peer && !peer.destroyed && peer.disconnected) peer.reconnect();
        } catch {
          /* the re-dial attempts retry it */
        }
        return;
      }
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
      // Dec 3 minimize fix: a peer who told us they backgrounded
      // the app gets the 3-minute grace — iOS suspends their
      // WKWebView and the socket dies, but they are coming back
      // (share-to-WhatsApp and minimize alike). The flag clears
      // when they speak or their media returns, so a peer who
      // never comes back still ends the call — just later.
      const anyBackgrounded = [...backgroundedPeersRef.current.values()].some(
        (at) => Date.now() - at < BACKGROUNDED_GRACE_MS,
      );
      const grace =
        typeof hookGrace === "number" && hookGrace > 0
          ? hookGrace
          : anyBackgrounded
            ? BACKGROUNDED_GRACE_MS
            : ICE_RECOVERY_GRACE_MS;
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
          // Dec 3 host-drop resilience: the grace expired but at
          // least one OTHER peer is still live (media conn +
          // live audio track) — the call survives. If the dead
          // link was the host, the survivors elect a new one;
          // otherwise the dead peer is dropped and the call goes
          // on with the rest. Only when nobody else is live does
          // the call end.
          const primaryId = primaryPeerIdRef.current;
          const liveOther =
            primaryId !== null &&
            [...peersRef.current.values()].some(
              (r) =>
                r.id !== primaryId &&
                r.mediaConn &&
                r.stream &&
                r.stream.getAudioTracks().some((t) => t.readyState === "live"),
            );
          if (liveOther && primaryId) {
            handleHostLossRef.current(primaryId);
            return;
          }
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
  // Dec 5 follow-up: whether this tab has EVER been visible.
  // pageshow fires on the initial load too, and a tab that
  // loads in the background (a second tab in the same browser,
  // a link opened behind the current tab) reports hidden before
  // the user ever saw it — sending "backgrounded" then marks a
  // peer "stepped away" for someone who never left. The hide
  // branch below only sends once the tab has been visible.
  const everVisibleRef = useRef(false);
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "hidden") {
        // Dec 3 minimize fix: tell the peer(s) this tab is
        // leaving the foreground, so they extend the recovery
        // grace to 3 minutes instead of ending the call at 30 s.
        // Nothing ends locally — on return the handler below
        // reconnects/resumes instead. Dec 5 follow-up: only
        // when the tab was visible before — a fresh tab loading
        // in the background never left anything, and the UAT
        // showed both sides flagged "stepped away" while both
        // tabs were still open, purely from tab-load/tab-switch
        // hides with audio never connected.
        if (everVisibleRef.current) {
          try {
            sendBackgroundedRef.current();
          } catch {
            /* best-effort only */
          }
        }
        return;
      }
      if (document.visibilityState !== "visible") return;
      if (screenRef.current !== "calling" && screenRef.current !== "waiting") return;
      everVisibleRef.current = true;
      // Dec 9 (P3): the OS releases the wake lock on hide —
      // re-acquire it on return, so the screen stays awake for
      // the rest of the call.
      void requestWakeLockRef.current();
      // Dec 5 follow-up: I am back — tell the peers, so a
      // "stepped away" note from my earlier hide clears at once
      // instead of waiting for a speaking signal or media
      // (neither arrives while audio is blocked).
      try {
        sendReturnedRef.current();
      } catch {
        /* best-effort only */
      }
      const peer = peerRef.current;
      try {
        if (peer && !peer.destroyed && peer.disconnected) peer.reconnect();
      } catch {
        /* recovery owns the outcome */
      }
      // Dec 3 share/minimize: if the peer is gone entirely
      // (destroyed, or never created — the tab was discarded and
      // the reload did not restore it), reconnecting cannot help:
      // re-create the call with the same room + peer id instead
      // of leaving a dead room on screen. rejoinCall no-ops when
      // no session is saved, so this is safe to attempt blindly.
      const peerAfter = peerRef.current;
      if (!peerAfter || peerAfter.destroyed) {
        void rejoinCallRef.current();
        return;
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
        // Dec 5 follow-up: a peer that stepped away (backgrounded
        // message) or whose connection closed clean — no
        // negotiation-failed — is a silent host, not a relay
        // failure. The lone-host watchdog owns the honest
        // "didn't come back" ending; ending here would blame the
        // network for a peer who simply left (the Dec 5 re-test:
        // the joiner's call ended with "no relay answered"
        // seconds after the host tab closed, because the pc's
        // "closed" state armed this effect and nothing told it
        // the peer was gone). Only yield when a roster was heard
        // (the watchdog is armed) — otherwise the call would hang
        // with no owner at all.
        const primaryId = primaryPeerIdRef.current;
        const peerGone =
          primaryId !== null &&
          (backgroundedPeersRef.current.has(primaryId) ||
            cleanCloseRef.current.has(primaryId) ||
            leavingPeersRef.current.has(primaryId));
        if (peerGone && lastRosterAtRef.current !== 0) return;
        endCallRef.current(
          `Couldn't connect the audio — ${audioBlockedAdvice(!icePairRef.current?.hasRelay)}`,
        );
      }
    }, 5000);
    return () => clearTimeout(t);
  }, [mediaIce, screen, callState]);
  // Disconnect rule (Dec 3, user-set): the call ends ONLY on an
  // explicit hangup (End / Cancel) or a setup failure — NEVER on
  // an unmount, and never on beforeunload either (round 5): a tab
  // reload fires beforeunload, and a bye would make the other
  // side end the call at once — exactly the failure a
  // reload-restore is supposed to survive. A graceful hangup
  // still sends bye explicitly from the End button. A tab going
  // away (close or reload) sends "leaving" on pagehide instead
  // (Dec 5 follow-up #3) — the survivor ends the call after a
  // 10 s return-grace, and a reload's hello cancels it, so the
  // restore survives; a hidden/discard close sends only
  // "backgrounded" and keeps the 3-minute grace. If no signal
  // ever arrives (crash, killed tab), the tab looks like a
  // network flap to the other side, and the recovery grace
  // decides: a rejoin within the grace resumes the call, a tab
  // that never comes back ends it after 30 s with the honest
  // "didn't come back" message.
  // There WAS a teardown-on-unmount effect here; it cleared the
  // saved session, so dismissing the in-app browser (swipe-down)
  // cancelled the call outright instead of leaving it restorable
  // — the Dec 3 "swipe down cancels the call" report. A real
  // unload never runs React cleanups anyway, so the effect bought
  // nothing on the unload path and only endangered a live unmount
  // (e.g. an error-boundary reset). Backgrounding is signalled by
  // pagehide (backgrounded) and the peer reconnects / rejoins on
  // return; the session is what brings the call back, so nothing
  // but an explicit end clears it.

  const getMic = useCallback(async (opts?: { silent?: boolean }): Promise<MediaStream | null> => {
    // Round 11 — initial acquisition with a Bluetooth mic already
    // connected (the reported bug: AirPods on before the call, mic
    // silent from the start). Two things, both cheap:
    // P0-2 (Dec 3): `silent` skips the error banner — the join /
    // first-call paths acquire the mic in the background and show
    // the mic-missing banner instead; only an explicit retry
    // (the user tapped "Try the mic again") reports the failure
    // as an error.
    // (a) kick the audio session BEFORE the grant too — MDN's own
    // example sets play-and-record before getUserMedia, and the
    // post-grant kick below stays (kody-video: before works ~half
    // the time, after is the reliable one; both together is the
    // best-effort maximum). Note on enumeration: on iOS
    // enumerateDevices exposes a single opaque "default" input,
    // so there is no AirPods deviceId to select — the default
    // input follows the OS audio session, which is what the kick
    // influences (WebKit 211192).
    // (b) constraint ladder (Dec 13 echo audit) — host and
    // guest run this same getMic, so both ask
    // echoCancellation:true first (STT_MIC_CONSTRAINTS). Safari
    // iOS handles echoCancellation/noiseSuppression
    // inconsistently with an HFP (Bluetooth hands-free) mic;
    // if the processed grant fails, the ladder keeps an EC-ON
    // rung (AGC dropped) before processing EXPLICITLY off —
    // the old jump straight to echoCancellation:false lost AEC
    // entirely on the path where echo is worst, with the mic
    // now open during voice-over (overlap rule). Plain
    // {audio:true} does NOT turn the voice-processing unit off
    // on iOS Safari — only an explicit echoCancellation: false
    // disables the primary AEC filter (WebKit 179411) — so the
    // last rung spells all three off. The applied settings are
    // exposed in the diag snapshot (micSettings) so a phone
    // test can prove which rung actually landed.
    engageRecordAudioSession();
    let stream: MediaStream | null = null;
    let lastError: unknown = null;
    // QA D5: a failed acquisition must not leave a stale rung
    // paired with the previous track's settings in diag.
    const prevRung = micConstraintRungRef.current;
    micConstraintRungRef.current = null;
    for (let rung = 0; rung < MIC_CONSTRAINT_LADDER.length; rung++) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: MIC_CONSTRAINT_LADDER[rung],
        });
        micConstraintRungRef.current = rung;
        break;
      } catch (e) {
        lastError = e;
      }
    }
    // Dec 13 echo-hardening: verify AEC actually landed (iOS
    // Safari can grant with it silently off) and switch it on
    // in place if not — except on the explicit-off last rung,
    // where processing-off is the deliberate landing spot.
    if (stream && (micConstraintRungRef.current ?? 0) < MIC_CONSTRAINT_LADDER.length - 1) {
      await enforceEchoCancellation(stream.getAudioTracks()[0]);
    }
    if (!stream) {
      micConstraintRungRef.current = prevRung;
      if (!opts?.silent) {
        const name = lastError instanceof Error ? lastError.name : "";
        setError(
          name === "NotAllowedError" || name === "SecurityError"
            ? "Microphone blocked — allow the mic for this site in your browser settings, then try again."
            : "Could not open the microphone on this device.",
        );
      }
      return null;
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
   * plain {audio:true} does NOT actually leave the voice-processing
   * unit (WebKit 179411) — so "relaxed" means processing
   * EXPLICITLY off: { echoCancellation: false,
   * noiseSuppression: false, autoGainControl: false }. That is the
   * speakerphone fix (round 12): the AEC that over-suppresses a
   * speakerphone mic is only escaped by an explicit off, never by
   * an unconstrained grant.
   */
  const reacquireMic = useCallback(
    async (reason: "devicechange" | "silent"): Promise<boolean> => {
      if (tearingDownRef.current || micSwapInFlightRef.current) return false;
      const oldStream = localStreamRef.current;
      const oldTrack = oldStream?.getAudioTracks()[0];
      if (!oldStream || !oldTrack) return false;
      micSwapInFlightRef.current = true;
      const prevRung = micConstraintRungRef.current;
      try {
        const relaxed = reason === "silent" && silentSwapCountRef.current >= 1;
        // Round 11: route the new grant to the current input —
        // same before-grant kick as getMic (see there).
        engageRecordAudioSession();
        let next: MediaStream | null = null;
        // Relaxed (silent-mic escape) goes straight to
        // processing-off — AEC over-suppression is the
        // suspected fault there. Every other reacquire walks
        // the EC-on ladder first (Dec 13 echo audit).
        const ladder = relaxed
          ? [MIC_CONSTRAINTS_PROCESSING_OFF]
          : MIC_CONSTRAINT_LADDER;
        for (let rung = 0; rung < ladder.length; rung++) {
          try {
            next = await navigator.mediaDevices.getUserMedia({ audio: ladder[rung] });
            micConstraintRungRef.current = relaxed
              ? MIC_CONSTRAINT_LADDER.length - 1
              : rung;
            break;
          } catch {
            next = null;
          }
        }
        if (next && !relaxed && (micConstraintRungRef.current ?? 0) < MIC_CONSTRAINT_LADDER.length - 1) {
          await enforceEchoCancellation(next.getAudioTracks()[0]);
        }
        if (!next) {
          // QA D5: old track still live — its rung is the truth.
          micConstraintRungRef.current = prevRung;
          return false;
        }
        const newTrack = next.getAudioTracks()[0];
        if (!newTrack) {
          micConstraintRungRef.current = prevRung;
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
        // Swap the track into every live connection first; only then
        // retire the old stream, so a failed swap is invisible.
        // (Group: each peer has its own pc — the new mic must reach
        // all of them. A single peer failing does not fail the
        // swap; only if every attempted swap fails is it a failure.)
        const pcs: RTCPeerConnection[] = [];
        if (mediaPcRef.current) pcs.push(mediaPcRef.current);
        for (const rec of peersRef.current.values()) {
          if (rec.pc && rec.pc !== mediaPcRef.current) pcs.push(rec.pc);
        }
        let attempted = 0;
        let replaced = 0;
        for (const pc of pcs) {
          const sender = pc
            .getSenders()
            .find((s) => s.track === oldTrack || s.track?.kind === "audio");
          if (!sender) continue;
          attempted += 1;
          try {
            await sender.replaceTrack(newTrack);
            replaced += 1;
          } catch {
            /* this peer keeps the old track — the others still swap */
          }
        }
        if (attempted > 0 && replaced === 0) {
          micConstraintRungRef.current = prevRung;
          for (const t of next.getTracks()) {
            try {
              t.stop();
            } catch {
              /* ignore */
            }
          }
          return false;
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

  // P0-2 (Dec 3): mic at JOIN, not create. Creating a room no
  // longer requires mic permission — the link is produced with no
  // mic at all — and the mic is requested when the call actually
  // starts (first incoming call on the host, join on the guest).
  // A side whose mic is blocked still joins: it answers / is
  // dialed receive-only and the mic-missing banner offers a
  // retry. Two helpers:
  // - ensureMic(): the current stream, or a quiet acquisition
  //   (no error banner — the banner owns the failure). Concurrent
  //   callers share one in-flight prompt.
  // - redialAfterMic(): once a mic IS acquired mid-call, the
  //   receive-only connection cannot gain a sender without
  //   renegotiation, so the call is re-placed (recall:true — the
  //   far side accepts it as a replacement, same as a flap
  //   re-call).
  const micPromiseRef = useRef<Promise<MediaStream | null> | null>(null);
  const ensureMic = useCallback(async (): Promise<MediaStream | null> => {
    if (localStreamRef.current) return localStreamRef.current;
    if (tearingDownRef.current) return null;
    if (!micPromiseRef.current) {
      micPromiseRef.current = getMic({ silent: true }).finally(() => {
        micPromiseRef.current = null;
      });
    }
    const s = await micPromiseRef.current;
    const inCall =
      screenRef.current === "calling" || screenRef.current === "waiting";
    setMicMissingBoth(inCall && !s);
    return s;
  }, [getMic, setMicMissingBoth]);
  ensureMicRef.current = ensureMic;

  const redialAfterMic = useCallback(() => {
    const peer = peerRef.current;
    const stream = localStreamRef.current;
    const target = mediaConnRef.current?.peer ?? primaryPeerIdRef.current;
    if (!peer || peer.destroyed || !stream || !target) return;
    if (screenRef.current !== "calling") return;
    expectReplacementRef.current = true;
    try {
      const rec = peer.call(target, stream, {
        // The device id rides along (Dec 5) so the far side
        // (re-)learns it on a re-dial after the mic returns.
        metadata: { lang: myLangRef.current, langCode: myLangCodeRef.current, name: myNameRef.current || undefined, muted: mutedRef.current, recall: true, deviceId: deviceIdRef.current, ...jtceMediaMetaRef.current() },
      });
      wireMediaConn(rec);
    } catch {
      /* the recovery grace governs the end */
    }
  }, [wireMediaConn]);

  // Explicit mic retry from the mic-missing banner: loud (a
  // failure reports as an error — the user asked), and a success
  // re-dials with the new stream.
  const retryMic = useCallback(async () => {
    const s = await getMic();
    if (!s) return;
    setMicMissingBoth(false);
    redialAfterMic();
  }, [getMic, redialAfterMic, setMicMissingBoth]);

  // P0-2 host side: a joiner whose mic is blocked cannot place
  // the media call at all (PeerJS requires a stream to call) —
  // so the host dials THEM. The hello proves the joiner is here;
  // wait 2.5 s for their own call first (the normal path — the
  // joiner's call lands within ~1 s of the hello), then dial if
  // they still have no media connection. Admit them to the roster
  // first, so the dial is a roster member's call. Dec 5 UAT: a
  // host with no mic of its own dials anyway — the mic is
  // requested first (the prompt; a denial sets the mic-missing
  // banner), and dialPeer calls with an empty stream when there
  // is still none. Before this the gate below returned early
  // and BOTH sides waited on their mic banners forever: the host
  // never left "Waiting…" and no call ever existed.
  const hostDialTimersRef = useRef<Set<string>>(new Set());
  const scheduleHostDial = useCallback((id: string) => {
    if (roleRef.current !== "host") return;
    if (hostDialTimersRef.current.has(id)) return;
    hostDialTimersRef.current.add(id);
    setTimeout(() => {
      void (async () => {
        hostDialTimersRef.current.delete(id);
        if (tearingDownRef.current) return;
        if (roleRef.current !== "host") return;
        await ensureMicRef.current();
        const rec = peersRef.current.get(id);
        if (!rec || rec.mediaConn) return;
        if (!rosterRef.current.some((p) => p.id === id)) {
          addToRoster(id, rec.lang ?? null);
        }
        dialPeerRef.current(id, rec.lang ?? null);
      })();
    }, 2500);
  }, [addToRoster]);

  const createCall = useCallback(async (codeOverride?: string, attempt = 0) => {
    setEndedNotice(false);
    // A previous peer left registered answers stale rooms (round 7
    // follow-up): creating a second call without destroying the
    // first leaves the old peer id live on the server, so a joiner
    // dialing the old room still reaches a peer whose screen has
    // moved on — the host's screen can then show a stale pair while
    // the live joiner never completes. Tear it down first; the fresh
    // call re-saves its own session when the screen changes.
    // Dec 5 round 4: NOT on a rejoin retry (attempt > 0) — the
    // previous attempt was already torn down by the error handler
    // (peer destroyed, mic stopped), and a full teardown here
    // would clear the saved session the restore card needs, so a
    // failed rejoin would strand the user with no way back.
    if (attempt === 0) {
      const preJoinMode = modeStampRef.current > 0
        ? voiceModeRef.current : null;
      const preJoinStamp = modeStampRef.current;
      teardown();
      if (preJoinMode && !pendingRejoinRef.current) {
        voiceModeRef.current = preJoinMode;
        setVoiceModeState(preJoinMode);
        modeStampRef.current = preJoinStamp;
      }
      // Dec 5 round 4: the teardown zeroes the mode stamp (a new
      // call starts fresh) — but a rejoin is the SAME call coming
      // back, so its stamp survives: the roster must carry the
      // restored stamp, or the peer's roster guard (which
      // remembers the pre-reload stamp) rejects the rejoin's
      // roster as stale.
      if (pendingRejoinRef.current) {
        modeStampRef.current = pendingRejoinRef.current.modeAt ?? 0;
      }
    } else {
      tearingDownRef.current = false;
    }
    unlockAudio(); // gesture-time unlock for iOS Safari
    tearingDownRef.current = false;
    if (attempt === 0) jtceStartCall(true);
    setError("");
    // P0-1: the host IS the room's mode authority — synced from
    // the start, and the 30 s host-wins clock starts now.
    joinedAtRef.current = Date.now();
    markModeSynced();
    // P0-2: NO mic here — the room + link are produced with no
    // mic at all. The mic is requested when the first peer
    // arrives (handleIncomingCall awaits ensureMic before
    // answering a real call); with the mic blocked the host
    // answers receive-only and the mic banner offers a retry.
    // A rejoin reuses the saved room code (the peer id is derived
    // from it, so the joiner can reach the same room); a fresh call
    // makes a new one.
    const code = codeOverride ?? makeRoomCode();
    // Dec 17/20: explicit create clears only THIS room's
    // tombstone; other ended rooms stay tombstoned.
    try {
      clearTombstoneForRoom(localStorage, code);
    } catch {
      /* ignore */
    }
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
    // Dec 3 quick connect: warm the voice list on the Create tap
    // (a gesture — what unlocks voice loading on iOS) and mint
    // the Live token IN PARALLEL with the peer registration, so
    // the first session does not pay the token round-trip on top
    // of the signaling round-trip.
    warmUpVoices();
    // Signaling config must be resolved before the peer is built:
    // the mount effect fetches it async, and a fast first tap can
    // beat it — the peer would then silently fall back to the
    // PeerJS cloud default even when the deployment overrides the
    // signaling server (e.g. the suite's local PeerServer). Await
    // the cached fetch when the ref is still empty; after the first
    // resolution this costs nothing.
    const peerCfg = peerConfigRef.current ?? (await getPeerConfig());
    peerConfigRef.current = peerCfg;
    const peerPromise = createPeer(hostPeerId(code), peerCfg);
    peerPromise.catch(() => undefined); // awaited below; no unhandled rejection meanwhile
    const peer = await peerPromise;
    peerRef.current = peer;
    // Group: this tab is the host — its id is the room's host id,
    // and the roster starts with just the host.
    myPeerIdRef.current = hostPeerId(code);
    hostIdRef.current = hostPeerId(code);
    // Dec 3 host-drop resilience: the original host id never
    // changes, even after a handover — a promoted survivor never
    // outranks it if it comes back.
    originalHostIdRef.current = hostPeerId(code);
    rosterRef.current = [{ id: hostPeerId(code), lang: myLangRef.current, langCode: myLangCodeRef.current, name: myNameRef.current || null, muted: mutedRef.current, colorIndex: 0 }];
    rosterVersionRef.current = 0;
    lastRosterVersionRef.current = 0;
    syncParticipants();
    // Dec 5 round 4: a rejoining host dials the peers it had.
    // The joiner cannot re-dial: its media conn may not have
    // closed yet (ICE takes seconds to notice a dead remote)
    // and the 10 s leaving grace fires first — the Dec 5 UAT
    // showed exactly that (guest "didn't come back" in 5–10 s
    // while the host sat on "waiting"). Media arriving cancels
    // the grace, so the host's dial is what brings the call
    // back. scheduleHostDial waits 2.5 s (the joiner's own
    // re-dial, if any, wins the race) and skips a peer with a
    // live conn; a peer who really left is dropped by the
    // redial budget (~15 s), so no phantom lingers.
    const dialSavedPeers = (pending: SavedSession | null) => {
      if (!pending || pending.role !== "host") return;
      for (const peer of pending.peers ?? []) {
        const pid = peer.id;
        if (pid === hostPeerId(code)) continue;
        // Dec 6: the saved language rides into the record, so
        // the roster entry the host dial admits (scheduleHostDial
        // reads rec.lang) carries it from the start — the guest
        // is "Guest — Hindi" on the first sighting, not after
        // the re-handshake.
        ensurePeerRecord(pid, peer.lang ?? undefined);
        scheduleHostDial(pid);
      }
    };
    peer.on("open", () => {
      diagRef.current?.noteEngineEvent("room-open", `host registered bc-${code}`);
      // Dec 5 round 4: registration succeeded — a rejoin in
      // flight is past the failure point, so the interrupted-call
      // card is done (the room is live again; a reconnect
      // re-firing "open" mid-call clears nothing that matters).
      const pending = pendingRejoinRef.current;
      pendingRejoinRef.current = null;
      setRestoreSession(null);
      setRejoining(false);
      dialSavedPeers(pending);
      // A reconnect re-firing "open" mid-call must not knock the
      // call back to "connecting".
      if (callStateRef.current === "connected") return;
      setCallState("connecting");
    });
    if (peer.open) {
      const pending = pendingRejoinRef.current;
      pendingRejoinRef.current = null;
      setRestoreSession(null);
      setRejoining(false);
      dialSavedPeers(pending);
    }
    peer.on("disconnected", () => {
      // PeerJS destroy() emits disconnected BEFORE _destroyed=true;
      // immediate reconnect resurrects a zombie registration holding
      // bc-<room> (tester-proved). Delay + identity/teardown guard.
      setTimeout(() => {
        if (tearingDownRef.current || peer.destroyed || peerRef.current !== peer) return;
        if (screenRef.current !== "waiting" && screenRef.current !== "calling") return;
        diagRef.current?.noteEngineEvent("peer-disconnected", `host socket down room ${code} — re-registering`);
        try { peer.reconnect(); } catch { /* heartbeat retries */ }
      }, 1000);
    });
    peer.on("connection", (conn) => {
      diagRef.current?.noteEngineEvent("guest-arriving", `data conn from ${shortPeerId(conn.peer)} room ${code}`);
      wireDataConn(conn, conn.peer);
    });
    // P0-2: no mic is held at create time — handleIncomingCall
    // reads the CURRENT mic from the ref (and requests it on the
    // first real call), so pass the ref's value, not a capture.
    peer.on("call", (incoming) => handleIncomingCall(incoming, localStreamRef.current));
    peer.on("error", (err: unknown) => {
      const type = (err as { type?: string })?.type ?? "";
      if (type === "unavailable-id") {
        // Dec 5 round 4: rejoining a room whose old registration
        // has not expired on the server yet. The room is LIVE and
        // the code is ours, so "busy" is never the right answer
        // for a rejoin — retry on the backoff, staying on the
        // waiting screen, and only after the budget is spent does
        // the interrupted-call card come back (failRejoin) for one
        // tap to try again. The saved session is re-saved across
        // the retry gap, so a reload mid-retry still offers the
        // card. A FRESH create (no codeOverride) keeps the old
        // "busy" path — a generated code colliding is a real
        // conflict, not a rejoin.
        diagRef.current?.noteEngineEvent("join-retry", `host unavailable-id attempt ${attempt + 1} room ${code} — old registration held`);
        if (codeOverride && attempt < REJOIN_MAX_ATTEMPTS) {
          if (peerRef.current === peer) peerRef.current = null;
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
          const pending = pendingRejoinRef.current;
          if (pending) saveSession(pending);
          setRejoining(true);
          const gen = callGenRef.current;
          rejoinTimerRef.current = setTimeout(() => {
            rejoinTimerRef.current = null;
            if (gen !== callGenRef.current || tearingDownRef.current) return;
            void createCall(codeOverride, attempt + 1);
          }, REJOIN_BACKOFF_MS[attempt] ?? 5000);
          return;
        }
        if (codeOverride) {
          // Multi-call drop (Dec 17, QA H2): the room address may
          // now be held by the elected survivor's alias — the
          // original host rejoins as a guest through it instead
          // of being stranded outside their own session.
          if (pendingRejoinRef.current) {
            void joinCallRef.current(codeOverride);
            return;
          }
          failRejoin(
            "Couldn't rejoin your room — the call server still holds the old connection. Tap Rejoin to try again.",
          );
          return;
        }
        setError("That room code is busy — tap Create again for a new one.");
        teardown();
        setScreen("home");
      } else if (type === "peer-unavailable") {
        // Host side: the joiner is gone; keep waiting — but in a
        // conference, repeated peer-unavailable for a roster peer
        // is leave evidence and prunes the phantom (D2).
        notePeerUnavailableRef.current(err);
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
  }, [getMic, handleIncomingCall, teardown, unlockAudio, wireDataConn, syncParticipants, failRejoin, ensurePeerRecord, scheduleHostDial, startTimer]);

  const joinCall = useCallback(
    async (
      codeOverride?: string,
      peerIdOverride?: string,
      attempt = 0,
      joinRetryAttempt = 0,
      recallFromOverride?: string,
    ) => {
      setEndedNotice(false);
      // Same stale-peer rule as createCall (round 7 follow-up): a
      // double-tap on a language card must not leave two live
      // joiner peers — the first one's continuation stalls harmlessly
      // (a destroyed peer never opens) and the second owns the call.
      // Dec 5 round 4: NOT on an unavailable-id retry (attempt >
      // 0) — the previous attempt was already torn down by the
      // error handler, and a full teardown here would clear the
      // saved session the restore card needs.
      if (attempt === 0) {
        // R13 D3: an explicit pre-join tap (Original/Hear on
        // the joiner screen, stamped) must survive teardown —
        // before, teardown zeroed stamp+pending and the host
        // roster silently overrode the joiner's choice.
        const preJoinMode = modeStampRef.current > 0
          ? voiceModeRef.current : null;
        const preJoinStamp = modeStampRef.current;
        teardown();
        if (preJoinMode && !pendingRejoinRef.current) {
          voiceModeRef.current = preJoinMode;
          setVoiceModeState(preJoinMode);
          modeStampRef.current = preJoinStamp;
          pendingModeRef.current = preJoinMode;
        }
        // Dec 5 round 4: the teardown zeroes the mode stamp — a
        // rejoin is the SAME call coming back, so its stamp
        // survives (see createCall).
        if (pendingRejoinRef.current) {
          modeStampRef.current = pendingRejoinRef.current.modeAt ?? 0;
        }
      } else {
        tearingDownRef.current = false;
      }
      unlockAudio(); // gesture-time unlock for iOS Safari
      tearingDownRef.current = false;
      if (attempt === 0) jtceStartCall(false);
      // P0-3: teardown() above resets the join-retry display —
      // a retry invocation restores its own attempt number, so
      // "Still finding the room…" stays up until the host is
      // reached (first data conn open clears it).
      if (joinRetryAttempt > 0) setJoinRetryBoth(joinRetryAttempt);
      const code = (codeOverride ?? joinCode).trim().toLowerCase();
      try {
        clearTombstoneForRoom(localStorage, code);
      } catch {
        /* ignore */
      }
      if (!isValidRoomCode(code)) {
        setError("Enter the 6-character room code from the other person.");
        return;
      }
      setError("");
      // P0-1: a joiner starts UNSYNCED — the room's mode is the
      // host's, learned from the first roster / mode message
      // (host wins for the first 30 s). Until then the mode
      // toggle shows "Syncing the room's mode…" so the default
      // is never presented as the room's mode.
      joinedAtRef.current = Date.now();
      modeSyncedRef.current = false;
      setModeSynced(false);
      // P0-2: mic at join — requested here, but a failure no
      // longer aborts the join. With no mic the joiner still
      // opens the data connection (the host dials them — PeerJS
      // cannot place a call without a stream, but it can ANSWER
      // one) and the mic banner offers a retry once in the call.
      // Dec 3 link-join speed: the mic prompt is the slow step
      // (the user decides), and the peer registration + token
      // mint do not need to wait for the answer — start them IN
      // PARALLEL with the prompt, so the room join is already
      // warm when the user taps Allow. The screen moves to
      // "connecting" at once (progress while deciding); the
      // media call still waits for the stream. Voice list warmed
      // on the language-card tap (a gesture).
      warmUpVoices();
      roleRef.current = "joiner";
      setRoomCode(code);
      setCallState("connecting");
      setScreen("calling");
      // Dec 9 (V5 fix round, issue 3 minimal alternative):
      // start the timer on entering the calling screen, not only
      // on the first remote stream — mic blocked ⇒ no stream ⇒
      // the timer stayed 00:00 for the whole call. Idempotent
      // (timerRef guard), and onRemoteStream still starts it for
      // the normal path.
      startTimer();
      const myId = peerIdOverride ?? makeJoinerId();
      // Same signaling-config race as createCall (see there): the
      // mount fetch may not have resolved yet. Resolve it as a
      // promise IN PARALLEL with the mic prompt, so the peer is
      // still built without waiting for the user — but always with
      // the resolved config, never the cloud default.
      const peerPromise = (peerConfigRef.current
        ? Promise.resolve(peerConfigRef.current)
        : getPeerConfig()
      ).then((cfg) => {
        peerConfigRef.current = cfg;
        return createPeer(myId, cfg);
      });
      peerPromise.catch(() => undefined); // awaited below; no unhandled rejection meanwhile
      const stream = await getMic({ silent: true });
      if (!stream) setMicMissingBoth(true);
      // A rejoin re-registers with the SAME peer id (round 5) so the
      // host recognises the re-call as the same peer. If the old
      // registration has not expired yet, retry once with a fresh id.
      const peer = await peerPromise;
      peerRef.current = peer;
      const hostId = hostPeerId(code);
      // Group: my id is the peer id I registered with; the host is
      // the room's host id. The roster starts with ME ONLY (Dec 6
      // UAT: seeding [host, me] presented the host as a
      // participant before they were ever reached — a rejoin to an
      // ended room read "In this call (2/4)" with a ghost host
      // until the first peer-unavailable pruned it). The host
      // appears when contact is actually made — the host's roster
      // broadcast, hello, or media call — never as a guess.
      // Incoming data conns from other peers land here too — the
      // mesh is peer-to-peer, not only through the host.
      myPeerIdRef.current = myId;
      hostIdRef.current = hostId;
      // Dec 3 host-drop resilience: the original host id (see
      // createCall) — a promoted survivor never outranks it.
      originalHostIdRef.current = hostId;
      rosterRef.current = [{ id: myId, lang: myLangRef.current, langCode: myLangCodeRef.current, name: myNameRef.current || null, muted: mutedRef.current, colorIndex: 1 }];
      rosterVersionRef.current = 0;
      lastRosterVersionRef.current = 0;
      syncParticipants();
      peer.on("disconnected", () => {
        setTimeout(() => {
          if (tearingDownRef.current || peer.destroyed || peerRef.current !== peer) return;
          if (screenRef.current !== "waiting" && screenRef.current !== "calling") return;
          diagRef.current?.noteEngineEvent("peer-disconnected", `guest socket down room ${code} — re-registering`);
          try { peer.reconnect(); } catch { /* heartbeat retries */ }
        }, 1000);
      });
      peer.on("connection", (conn) => {
        wireDataConn(conn, conn.peer);
      });
      // Incoming calls: the host's return call, which carries the host's
      // language in its metadata. Without this the joiner would never
      // learn the host's language when the data channel cannot open.
      peer.on("call", (incoming) => handleIncomingCall(incoming, stream));
      // PeerJS fires "open" exactly once, with no replay — and
      // this peer was constructed BEFORE the mic prompt above, so
      // on a fast signaling server "open" can already have fired
      // by the time this handler is attached. The dial would then
      // never happen and the joiner would sit on "calling /
      // connecting" until a recovery re-dial rescued it minutes
      // later (the Dec 3 slow-link-join symptom). So the placement
      // runs immediately when the peer is already open, guarded to
      // run once either way.
      // Dec 5 round 5: the dial itself — data conn + media call
      // to the host — factored out of placeInitialCall so a join
      // retry can re-dial on the SAME live peer instead of
      // destroying it and re-registering. A peer-unavailable is a
      // per-dial error; the peer stays registered and usable, and
      // each re-registration costs ~5 s on the free PeerJS cloud
      // (the VM probe: four destroy/recreate cycles turned the
      // ~6 s backoff into ~33 s for an empty room). The re-dial
      // uses the live refs (the peer/stream may have been
      // replaced since this joinCall ran) with the closure values
      // as fallback. Returns false when the peer is gone — the
      // caller falls back to a full rejoin.
      const dialHostNow = () => {
        const peerNow = peerRef.current ?? peer;
        if (!peerNow || peerNow.destroyed) return false;
        const hostIdNow = hostIdRef.current || hostId;
        const streamNow = localStreamRef.current ?? stream ?? new MediaStream();
        const conn = peerNow.connect(hostIdNow, { reliable: true });
        wireDataConn(conn, hostIdNow);
        // Place the media call immediately, in parallel with the data
        // channel — the call must not wait for the data channel to open.
        // The language handshake rides on the call metadata both ways;
        // the translator starts once both the remote stream and the
        // peer's language are known. A rejoin flags recall:true so the
        // host accepts it as the same peer even if the id had to change
        // (round 5) — recallFrom carries the old id, so in a group
        // call the host can replace the stale roster entry instead of
        // counting the rejoiner as a 5th person.
        // P0-2: no mic, no outbound call — PeerJS refuses to call
        // without a stream. Dec 5 UAT: that left a mic-less
        // joiner with no media call at all, so when the host
        // could not dial either (no mic of its own) no call ever
        // existed. An empty stream is enough — PeerJS only
        // iterates its tracks — so the call is always placed; the
        // host answers with its stream or receive-only, and the
        // mic banner offers a retry. The data connection above is
        // still placed, and the host dials this side on the hello
        // (scheduleHostDial) as a backup.
        {
          const call = peerNow.call(hostIdNow, streamNow, {
            metadata: {
              lang: myLangRef.current,
              langCode: myLangCodeRef.current,
              name: myNameRef.current || undefined,
              muted: mutedRef.current,
              deviceId: deviceIdRef.current,
              ...jtceMediaMetaRef.current(),
              // The recall identity is the OLD id, not necessarily
              // the id this attempt registers as: the
              // unavailable-id retry mints a FRESH id (the old
              // registration is still live) but must still carry
              // recallFrom:<old id> so the host recognises it as
              // the same peer. recallFromOverride carries it on a
              // retry; otherwise the override id itself is the
              // recall identity (a same-id rejoin).
              ...(recallFromOverride ?? peerIdOverride
                ? { recall: true, recallFrom: recallFromOverride ?? peerIdOverride }
                : {}),
            },
          });
          wireMediaConn(call, hostIdNow);
        }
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
          // P0-2: with no mic this side's media call carries an
          // empty stream (Dec 5) — the host dials on the hello as
          // well. A data error then is not conclusive (the media
          // pc is separate and may still land); the audio-stuck
          // path governs.
          if (micMissingRef.current) return;
          setError("Could not reach that room — check the code and try again.");
          teardown();
          setScreen("home");
        });
        return true;
      };
      let initialDialPlaced = false;
      const placeInitialCall = () => {
        if (initialDialPlaced) return;
        initialDialPlaced = true;
        // Dec 5 round 4: registration succeeded — a rejoin in
        // flight is past the failure point, so the
        // interrupted-call card is done (the dial below is what
        // brings the call back).
        pendingRejoinRef.current = null;
        setRestoreSession(null);
        setRejoining(false);
        // A reconnect re-firing "open" mid-call must not place a second
        // media call — the recovery re-call (attemptRecall) owns that.
        // Only place the call when there is no live one yet.
        if (
          mediaConnRef.current &&
          (callStateRef.current === "connected" || reconnectingRef.current)
        ) {
          return;
        }
        dialHostNow();
      };
      peer.on("open", placeInitialCall);
      if (peer.open) placeInitialCall();
      peer.on("error", (err: unknown) => {
        const type = (err as { type?: string })?.type ?? "";
        if (type === "unavailable-id") {
          // Rejoining with a peer id whose old registration has not
          // expired on the server yet — retry once with a FRESH id
          // (round 5: the old id is still held by the live tab, so
          // re-registering under it would fail again). The retry
          // keeps the recall identity: the 5th argument carries
          // recallFrom:<old id> (placeInitialCall attaches it),
          // so the host accepts the fresh-id re-call as the same
          // peer. Dec 5 round 3 correction: an earlier version of
          // this fix passed peerIdOverride as the 2nd argument,
          // which kept the recall flag but REUSED the taken id —
          // the retry then failed outright in production (and in
          // the VM it "succeeded" only because the old tab's
          // registration had dropped, leaving both tabs on one
          // peer id). The old code passed undefined here, dropping
          // the recall flag — the rejoin then depended entirely
          // on the device-id dedupe, which misses when the stale
          // record's id was never learned.
          if (peerIdOverride && attempt === 0) {
            if (peerRef.current === peer) peerRef.current = null;
            try {
              peer.destroy();
            } catch {
              /* ignore */
            }
            peerRef.current = null;
            const gen = callGenRef.current;
            rejoinTimerRef.current = setTimeout(() => {
              rejoinTimerRef.current = null;
              if (gen !== callGenRef.current || tearingDownRef.current) return;
              void joinCall(codeOverride, undefined, 1, 0, peerIdOverride);
            }, 2500);
            return;
          }
          // Dec 5 round 4: a rejoin that could not register must
          // not die on "Could not reach that room" — the room is
          // live and this device was in it. The interrupted-call
          // card comes back (failRejoin) for one tap to try
          // again. A fresh join keeps the old dead end.
          if (peerIdOverride) {
            failRejoin(
              "Couldn't rejoin that room — the call server still holds the old connection. Tap Rejoin to try again.",
            );
            return;
          }
          setError("Could not reach that room — check the code and try again.");
          teardown();
          setScreen("home");
        } else if (type === "peer-unavailable") {
        // D2: if I was promoted to host, this is leave evidence
        // for a roster peer (no-op for a plain joiner).
        notePeerUnavailableRef.current(err);
        // During recovery a failed re-call to a gone peer is not a
        // setup failure — the grace timer governs the end.
        if (reconnectingRef.current) return;
        // P0-3: during the JOIN (never connected) the host may
        // simply not be registered yet — the link was opened a
        // beat before the host created the room, or the host's
        // registration is still propagating. Retry up to 3 times
        // on a backoff with the SAME peer id, showing "Still
        // finding the room…", instead of failing at once. Only
        // after the third failure is it an honest "nobody is
        // waiting". A peer-unavailable AFTER a connection is not
        // a join — it is a gone peer, and the grace governs it.
        // Dec 5 round 5: the backoff was [2500, 5000, 10000] —
        // ~17.5 s of "Still finding the room…" for a room with
        // nobody in it (Dec 5 UAT). The race it covers — the
        // host registering a beat after the link is opened, or a
        // host mid-reload re-registering — is a few seconds at
        // most, and a failed REJOIN is not a dead end anyway (the
        // card comes back for one tap to try again). [1000, 2000,
        // 3000] fails an empty room in ~6 s of backoff. But the
        // backoff was only half the wait: each retry destroyed
        // the peer and re-registered it (~5 s on the free PeerJS
        // cloud — the VM probe measured ~33 s end to end), and
        // re-seeded the roster, undoing the prune above. So the
        // retry now RE-DIALS on the same live peer (a
        // peer-unavailable is a per-dial error; the peer stays
        // registered and usable) — no destroy, no re-register,
        // no re-seed, so the prune stands across retries. The
        // counter is joinRetryRef, not the joinCall parameter:
        // the same error handler fires for every re-dial, so the
        // parameter would stay 0 and the retries would never end.
        if (!everConnectedRef.current && callStateRef.current !== "connected") {
          // Dec 5 round 5: the host is not registered right now
          // — the joiner's seeded roster ([host, me]) is a guess,
          // and it must stop listing them as a participant while
          // the retries run. A host who ended their call left a
          // stale "Host — …" row on the rejoined side until the
          // retries gave up (Dec 5 UAT). Prune the host here,
          // but ONLY when they were never reached — no roster
          // ever heard, so a live host is never dropped. The
          // host's own roster restores the entry the moment
          // contact resumes.
          if (lastRosterAtRef.current === 0) {
            const hostId = hostIdRef.current;
            if (hostId && rosterRef.current.some((p) => p.id === hostId)) {
              rosterRef.current = rosterRef.current.filter((p) => p.id !== hostId);
              syncParticipants();
            }
          }
          const attemptNow = joinRetryRef.current;
          // Dec 26 join fix: 3 retries / 12 s was too short when
          // the host tab is backgrounded sharing the link (iOS
          // suspends it, bc-<room> unregisters). Keep finding
          // the room ~45 s so the host returning re-registers
          // and the guest lands instead of "Nobody waiting".
          // R13 D4: invalid/typo code reaches a plain terminal
          // "not found" in ~15 s (was attempt 8/10 at 70 s).
          // 4 re-dials still cover a host registering a beat
          // late or returning from sharing the link.
          if (attemptNow < 4) {
            const next = attemptNow + 1;
            setJoinRetryBoth(next);
            diagRef.current?.noteEngineEvent("join-retry", `peer-unavailable attempt ${next} room ${code}`);
            const backoff = [1000, 2000, 3000, 5000][attemptNow] ?? 5000;
            if (joinRetryTimerRef.current) clearTimeout(joinRetryTimerRef.current);
            joinRetryTimerRef.current = setTimeout(() => {
              joinRetryTimerRef.current = null;
              if (tearingDownRef.current) return;
              // Same live peer, fresh dial. Only if the peer died
              // under us do we fall back to a full rejoin (which
              // re-registers and re-seeds).
              if (!dialHostNow()) {
                void joinCall(codeOverride, myId, 0, next);
              }
            }, backoff);
            // Dec 5 round 5: arm the join-budget watchdog on the
            // first failure (once). The retry loop ends on the
            // 4th peer-unavailable, but the server does not always
            // send one — the 4th re-dial can hang with no error —
            // so the watchdog ends the join with the same honest
            // outcome 12 s later if the loop never closed it.
            // The normal loop finishes in ~9 s, so this is a
            // backstop, not the path; a rejoin gets the card, a
            // fresh join gets "Nobody is waiting".
            if (attemptNow === 0 && !joinBudgetTimerRef.current) {
              joinBudgetTimerRef.current = setTimeout(() => {
                joinBudgetTimerRef.current = null;
                if (tearingDownRef.current) return;
                if (callStateRef.current === "connected" || everConnectedRef.current) return;
                // Dec 10 (phone-test-3 regression fix): a roster
                // heard means the room is not empty — the ref
                // above can lag the state across a stalled render,
                // but lastRosterAt is stamped synchronously in
                // applyRoster, so it is the robust signal here.
                if (lastRosterAtRef.current > 0) return;
                if (pendingRejoinRef.current) {
                  failRejoin(
                    "Couldn't get back into that room — the other side hasn't come back yet. Tap Rejoin to try again.",
                  );
                  return;
                }
                diagRef.current?.noteEngineEvent("join-failed", `join budget exhausted room ${code}`);
                setError(`Room code not found — nobody is waiting in room ${code.toUpperCase()}. Check the code, or ask the host for their newest link.`);
                teardown();
                setScreen("home");
              }, 20000);
            }
            return;
          }
        }
        // Dec 5 round 4: a rejoin whose host never came back is
        // not a wrong code — the card comes back (failRejoin)
        // instead of the dead-end "Nobody is waiting" error.
        if (pendingRejoinRef.current) {
          failRejoin(
            "Couldn't get back into that room — the other side hasn't come back yet. Tap Rejoin to try again.",
          );
          return;
        }
        // Dec 10 (phone-test-3 regression fix): a peer-unavailable
        // AFTER the joiner heard a roster (or is connected) is
        // not an empty room — the roster IS the connection proof
        // (applyRoster sets callState "connected" on it). The
        // retry branch above skips when connected, but execution
        // then fell through to here and tore the live call down
        // with "Nobody is waiting" (1y: the injected roster had
        // converged the mode, then a late peer-unavailable from
        // a pre-injection re-dial ended the call). A gone peer
        // after connection is governed by the 15 s roster-silence
        // tick, not by this join-failure path. The empty-room
        // failure (1ab) is unaffected: no roster ever heard,
        // never connected.
        if (
          callStateRef.current === "connected" ||
          everConnectedRef.current ||
          lastRosterAtRef.current > 0
        ) {
          return;
        }
        setError(`Room code not found — nobody is waiting in room ${code.toUpperCase()}. Check the code, or ask the host for their newest link.`);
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
  }, [getMic, handleIncomingCall, joinCode, teardown, unlockAudio, wireDataConn, wireMediaConn, syncParticipants, inviteHostLang, failRejoin]);

  joinCallRef.current = joinCall;

  const toggleMute = useCallback(() => {
    const stream = localStreamRef.current;
    if (!stream) return;
    const next = !muted;
    for (const track of stream.getAudioTracks()) track.enabled = !next;
    mutedRef.current = next;
    setMuted(next);
    setHostNotice(null);
    // Conference: everyone sees my muted badge at once.
    broadcastProfileRef.current();
  }, [muted]);

  // Dec 10 (reference layout): Speaker — hear / don't-hear for
  // this side's call audio. Turning it off cancels any in-flight
  // translation voice-over and mutes the remote elements via the
  // duck; turning it back on re-applies the duck (which also
  // re-plays the remote audio).
  const toggleSpeaker = useCallback(() => {
    const next = !speakerOnRef.current;
    speakerOnRef.current = next;
    setSpeakerOn(next);
    if (!next) {
      try {
        window.speechSynthesis?.cancel();
      } catch {
        /* synthesis unavailable */
      }
      clearVoiceOverSources();
    }
    syncRemoteAudioDuck();
  }, [clearVoiceOverSources, syncRemoteAudioDuck]);

  /**
   * Four call modes (user, Nov 30, confirmed; renamed Dec 3,
   * review P1-1 — default Hear translation since Dec 3):
   * switch between Original voice (a plain voice call — the Live
   * session stops, no text, no translation), Read translation (raw
   * voice + text, no voice-over — the fallback when the spoken
   * translation sounds off), Hear translation (text + voice-over,
   * raw voice muted entirely — the clean mode when both sides talk
   * at once) and Take turns (turn-taking with a real mic handover,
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
      // Dec 10 (Item 2): a switch cancels every staggered
      // translator start an earlier switch scheduled — a rapid
      // switch back to Call only must not let a stale 800 ms
      // timer restart a translator after endLive(). A tap (not
      // a received switch) stamps lastLocalTapAt, so the sync
      // rules can tell "I just tapped" from clock skew.
      clearModeStartTimers();
      if (opts?.broadcast !== false) lastLocalTapAtRef.current = Date.now();
      voiceModeRef.current = mode;
      setVoiceModeState(mode);
      // R10: stale "Original Voice is on" pill must not survive
      // switching back to Hear translation.
      if (mode !== "call") setJtcePill((v) => (v.includes("Original Voice is on") ? "" : v));
      // Dec 23: Read/text on a core language is speculative-first
      // (H3) — say so at the switch. If this phone is designated
      // for nobody, startPrimaryFor never runs and the label kept
      // claiming Gemini 4 (conference suite flake by peer-id
      // election). A non-core Gemini 4 session re-sets the label
      // when it reaches listening.
      if (mode === "text" && isCoreLanguageCode(myLangCodeRef.current)) {
        setEngineUi("speculative");
      }
      // Dec 5 round 3: a mode set here is mine (local tap) or a
      // peer's (a switch arriving over the wire) — never the
      // host's. applyModeMessage sets modeFromHost true again
      // right after this call when the switch IS the host's, so
      // the roster guard can tell the two apart.
      modeFromHostRef.current = false;
      // My own switch defines the mode (P0-1): the room is
      // synced by definition once I choose.
      markModeSynced();
      // Dec 9: entering a spoken translation mode starts the
      // "nothing to translate yet" clock; leaving one (or
      // entering Call only) clears the note.
      if (mode === "translated" || mode === "moderated") {
        translatedModeEnteredAtRef.current = Date.now();
      } else {
        translatedModeEnteredAtRef.current = 0;
        setListeningEmpty(false);
      }
      if (mode === "call") {
        // Plain voice call: stop translation engines. Dec 16:
        // the held transcript (original + translation already
        // read) is NEVER cleared by a mode switch.
        endLive();
        rawFallbackRef.current = false;
        setRawFallback(false);
      } else {
        // Instruction flip (Dec 2, wording corrected Dec 3):
        // the system instruction is fixed when a Live session
        // connects — Text only gets the short-pieces instruction,
        // the spoken modes the speak-only-the-translation one —
        // so a switch between Text only and a spoken mode
        // restarts each live session, otherwise the peer would
        // keep hearing (or not hearing) the OLD behaviour. The
        // response modality is AUDIO in both cases (Dec 2 round
        // 3 — the model refuses TEXT setups), so the restart is
        // for the instruction, not the modality. The restart is
        // staggered 800 ms apart, as at call start, so three
        // token fetches never land at once; held state
        // (buffered audio + queued voice-overs) survives via
        // the flap-recall handoff. Switching between the two
        // spoken modes needs no restart (same instruction), and
        // leaving Call only starts fresh sessions anyway.
        if (prev !== "call" && (prev === "text") !== (mode === "text")) {
          const ids = [...peersRef.current.keys()];
          ids.forEach((id, i) => {
            const rec = peersRef.current.get(id);
            // Dec 3: a Groq-primary peer (Text only) has no Live
            // session, and a WebSpeech-fallback peer has neither
            // Live nor Groq — skipping either here would leave
            // the old engine running after a mode switch (a Groq
            // session with speakTranslation=false in a spoken
            // mode = no voice-over; a WebSpeech peer never
            // re-tried on the new mode's primary engine at all —
            // the 1b suite failure: switching back to Text only
            // from Translated started no Groq attempt). Any live
            // engine restarts.
            // H3: with Gemini 4 primary the ENGINE changes
            // across the Read↔voice boundary (speculative in
            // Read, Gemini 4 in voice modes), so a V4-only peer
            // restarts too. Pinned speculative keeps the old
            // in-place speak flip (same engine both sides).
            if (
              !rec?.live &&
              !rec?.groq &&
              rec?.translatorKind !== "webspeech" &&
              !(primaryEngine === "gemini4" && rec?.v4)
            )
              return;
            const held = rec.live?.takeHeldState();
            if (held && (held.queue.length > 0 || held.input.length > 0)) {
              pendingHeldStateRef.current.set(id, held);
            }
            // Dec 3 missed-turn fix: translate the open heard
            // turns before the old session dies, or they are lost
            // with it (the 7-turn burst in the Dec 3 test call).
            void catchUpPendingTurns(id);
            endLiveFor(id);
            // A restarted WebSpeech peer leaves the shared
            // speaker-side session with no consumer — end it
            // when no peer needs it, so it does not linger
            // recognising speech for nobody (the dispatcher
            // below starts a fresh one if the fallback is
            // reached again).
            updateWebSpeechSession();
            rec.liveRetries = 0;
            if (i === 0) maybeStartTranslatorFor(id);
            else modeStartTimersRef.current.push(setTimeout(() => maybeStartTranslatorFor(id), i * 800));
          });
        }
        // Leaving Call only for a translation mode: (re)start the
        // sessions. A no-op until the remote stream / peer language
        // is in — the onRemoteStream / hello paths start them then.
        // Group "free tier busy" fix (Dec 1): start the peers'
        // sessions 800 ms apart instead of all at once — three
        // simultaneous token fetches 429'd the free tier at call
        // start and showed the busy card. 1:1 starts immediately.
        if (prev === "call") {
          const ids = [...peersRef.current.keys()];
          ids.forEach((id, i) => {
            if (i === 0) maybeStartTranslatorFor(id);
            else modeStartTimersRef.current.push(setTimeout(() => maybeStartTranslatorFor(id), i * 800));
          });
          // The primary rides its staggered slot above when
          // connected; the wrapper only matters if it is not in
          // the loop (otherwise it would start the primary at
          // once and defeat the stagger). A second start for an
          // already-live peer is a no-op in any case.
          if (!ids.includes(primaryPeerIdRef.current ?? "")) maybeStartTranslator();
        }
      }
      // Dec 10 (Item 2): the D1 applicator runs for EVERY mode —
      // it used to live inside the else above, so the "call"
      // branch skipped it and left the recipient policy
      // (speakTranslation=true, rawAudible=false) stale after a
      // return to Original voice: a session started later
      // inherited the wrong policy and the mode record lied.
      // It runs after the else above, so in the prev==="call"
      // case the sessions the else just started already exist
      // and the applicator flips them in place; a session
      // started later inherits the recipient policy by
      // construction (see startV4For).
      // V5 Phase 3 (D1 / F-1): the mode lives on the
      // RECIPIENT, not the session. One applicator pushes the
      // derived policy into every live session (V4 + old Live)
      // and records the acknowledged application — with a
      // read-back from the recipient state — in `modeApplied`
      // (diagnostics). No session carries its own policy: a
      // session started later inherits the recipient's mode by
      // construction (see startV4For). The old per-engine
      // `rec.live?.setSpeakTranslation` call sites in the V5
      // path are deleted, not supplemented — this loop IS the
      // applicator. F-1: `rec.v4.setSpeakTranslation` is the
      // V4-path half of the same application.
      // NOTE: the restart loop above deliberately skips
      // V4-only peers — the speak flip needs no restart, the
      // applicator below flips the session in place.
      for (const rec of peersRef.current.values()) {
        const recipient =
          recipientPolicyRef.current.get(rec.id) ??
          newRecipientState(rec.id, mode as V5VoiceMode, floorRef.current as V5Floor);
        recipientPolicyRef.current.set(rec.id, recipient);
        const applied = applyModePolicy(
          recipient,
          mode as V5VoiceMode,
          floorRef.current as V5Floor,
          (policy) => {
            rec.live?.setSpeakTranslation(policy.speakTranslation);
            rec.v4?.setSpeakTranslation(policy.speakTranslation);
            rec.v4?.setRemoteInputAllowed(policy.remoteInputAllowed);
            rec.v4?.setUninterruptiblePlayback(policy.uninterruptiblePlayback);
            // Dec 9: Groq was missing from this applicator — a
            // Groq session built in Text-only mode stayed mute
            // after a switch to Hear translation (its
            // speakTranslation was construction-only). It is a
            // live session for policy purposes, same as V4.
            rec.groq?.setSpeakTranslation(policy.speakTranslation);
            rec.groq?.setUninterruptiblePlayback(policy.uninterruptiblePlayback);
          },
        );
        modeAppliedRef.current = applied;
        // Bounded queue cap re-asserted on every mode switch
        // (§7.8): the cap is a queue property, not a mode
        // property, but the switch is the natural re-assert
        // point for sessions that started before the cap was
        // introduced.
        rec.v4?.setQueueCap(isGroupCall() ? V4_QUEUE_CAP_GROUP : V4_QUEUE_CAP_1V1);
      }
      // Old-Live primary mirror (retained engine, not the V5
      // path): keep its speak flag in step.
      liveRef.current?.setSpeakTranslation(mode !== "text");
      // Group lag fix (Dec 1), extended to 1:1 (Dec 3): a queued
      // voice-over waits at most 5 s for a pause in Translated
      // and Moderated calls — the Dec 3 test call's voice-overs
      // waited 21–63 s in 1:1 because there was no wait cap at
      // all (null = wait forever). In 1:1 the cap still waits
      // for MY side to be quiet (the voice-over speaks in my
      // ear); group keeps the old full bypass, where several
      // peers' turns interleave. The queue holds 5 turns in
      // group, 3 in 1:1.
      const group = isGroupCall();
      for (const rec of peersRef.current.values()) {
        rec.live?.setQueuedTurnsMax(group ? 5 : 3);
        rec.live?.setMaxQueueWaitMs(
          mode === "translated" || mode === "moderated" ? GROUP_MAX_QUEUE_WAIT_MS : null,
        );
        // Dec 4 absolute ceiling: a voice-over that has waited
        // 10 s plays even if both sides are still talking (the
        // polite cap above needs my side quiet, which never
        // happens in a two-phones-in-one-room test).
        rec.live?.setMaxQueueWaitAbsoluteMs(
          mode === "translated" || mode === "moderated" ? VOICE_OVER_MAX_WAIT_ABSOLUTE_MS : null,
        );
        rec.live?.setMaxQueueWaitNeedsLocalQuiet(!group);
      }
      liveRef.current?.setMaxQueueWaitAbsoluteMs(
        mode === "translated" || mode === "moderated" ? VOICE_OVER_MAX_WAIT_ABSOLUTE_MS : null,
      );
      // Dec 10 (Item 2): a switch INTO a mode where nothing may
      // speak clears the voice-over bracket synchronously (see
      // clearVoiceOverSources) — sessions end / restart on the
      // switch, and an iOS utterance whose onend never fires
      // after cancel() would otherwise keep the mic muted into
      // the new mode.
      if (prev !== mode && (mode === "call" || mode === "text")) clearVoiceOverSources();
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
      // R10 convergence retry: a guest switch could be dropped
      // by the host-wins near-simultaneous window or a data
      // channel that was not open yet, leaving phones diverged
      // (Playwright 2-page repro). Re-send the SAME stamp at
      // +2 s/+5 s while this switch is still current; the
      // receiver's same-mode guard makes repeats harmless.
      // R10: speaker-mode switch also rides media metadata to
      // peers whose data channel is down (guest->host had no
      // convergence path; host roster push was host-only).
      if (jtceModeRef.current === "speaker") {
        const peer = peerRef.current;
        if (peer) {
          for (const rec of peersRef.current.values()) {
            if (rec.dataConn?.open) continue;
            try {
              const push = peer.call(rec.id, localStreamRef.current ?? new MediaStream(), {
                metadata: {
                  lang: myLangRef.current, langCode: myLangCodeRef.current,
                  returnCall: true, modePush: true, mode, modeAt: at,
                  ...jtceMediaMetaRef.current(),
                },
              });
              push.on("error", () => {});
              setTimeout(() => { try { push.close(); } catch { /* gone */ } }, 10000);
            } catch { /* data channel is the other path */ }
          }
        }
      }
      for (const t of modeResendTimersRef.current) clearTimeout(t);
      modeResendTimersRef.current = [2000, 5000].map((ms) =>
        setTimeout(() => {
          if (voiceModeRef.current === mode && modeStampRef.current === at) {
            sendMode(mode, at);
            if (roleRef.current === "host") broadcastRoster();
          }
        }, ms),
      );
      // Dec 5 follow-up: the roster is the convergence backstop
      // (it carries the mode), and it only went out on the 5 s
      // heartbeat — a switch could leave the other phone on the
      // old mode for ~10 s while both buttons looked selected
      // across the two phones. Push it at once, over both
      // transports (broadcastRoster is host-only by itself).
      // Dec 5 round 3: a mode change IS a new roster snapshot —
      // bump the version, or the broadcast carries the same
      // version as the admission roster and the receiver's
      // version guard drops it as stale. That defeated the
      // backstop entirely for a data-down peer: the mode message
      // stayed pending, the 5 s heartbeat carried the same stale
      // version, and the peer never learned the switch (1t).
      // Host-only: a joiner applying a host switch returns early
      // above (broadcast: false), and a joiner's own tap needs no
      // bump (broadcastRoster is a host-only no-op for it).
      if (roleRef.current === "host") rosterVersionRef.current += 1;
      broadcastRoster();
    },
    [syncRemoteAudioDuck, endLive, maybeStartTranslator, maybeStartTranslatorFor, setFloorState, sendFloor, syncModeratedGates, sendMode, markModeSynced, catchUpPendingTurns, updateWebSpeechSession, broadcastRoster, clearVoiceOverSources, clearModeStartTimers, primaryEngine],
  );

  // Dec 10 (phone-test-3, reference layout): restart every live
  // translator session (the language cards changed a language,
  // so the sessions must rebuild with the new source/target).
  // Same steps as the text↔spoken restart loop inside
  // setVoiceMode above — held state survives via the flap-recall
  // handoff, open heard turns are translated before the old
  // session dies. No-op in Call only (no sessions to restart).
  const restartTranslators = useCallback(() => {
    if (voiceModeRef.current === "call") return;
    const ids = [...peersRef.current.keys()];
    ids.forEach((id, i) => {
      const rec = peersRef.current.get(id);
      // Dec 11 conference: V4 sessions must restart too — the old
      // condition skipped them, so a mid-call language change left
      // the V4 engine translating into the OLD target language.
      // A peer with no session may have become designated by the
      // change (fan-out receiver → translator): the routing gate
      // decides, so ask it instead of skipping.
      if (!rec?.live && !rec?.groq && !rec?.v4 && rec?.translatorKind !== "webspeech") {
        maybeStartTranslatorFor(id);
        return;
      }
      const held = rec.live?.takeHeldState();
      if (held && (held.queue.length > 0 || held.input.length > 0)) {
        pendingHeldStateRef.current.set(id, held);
      }
      void catchUpPendingTurns(id);
      endLiveFor(id);
      updateWebSpeechSession();
      rec.liveRetries = 0;
      if (i === 0) maybeStartTranslatorFor(id);
      else modeStartTimersRef.current.push(setTimeout(() => maybeStartTranslatorFor(id), i * 800));
    });
    if (!ids.includes(primaryPeerIdRef.current ?? "")) maybeStartTranslator();
  }, [catchUpPendingTurns, endLiveFor, updateWebSpeechSession, maybeStartTranslatorFor, maybeStartTranslator]);

  // Dec 10 (reference layout): the language cards. My card
  // changes MY listening language — the sessions rebuild with
  // the new target, and the new language is announced to the
  // room (host: roster broadcast; joiner: a fresh hello over
  // the data channel, which the host folds into the roster).
  // The guest card changes the PEER's declared language as a
  // LOCAL override (peerLangOverrideRef) — the peer's own app
  // still declares its language, but this phone may correct it
  // mid-call. Both restart the translators when a translation
  // mode is live; in Call only they just re-label the cards.
  const changeMyLang = useCallback(
    (lang: Lang) => {
      if (lang === myLangRef.current && myLangCodeRef.current === lang) return;
      setMyLang(lang);
      myLangRef.current = lang;
      setMyLangCode(lang);
      myLangCodeRef.current = lang;
      // Conference: language change propagates to the whole room
      // (profile broadcast + host roster fold) and designated
      // translators re-elect for the new language grouping.
      broadcastProfileRef.current();
      if (roleRef.current !== "host") {
        try {
          sendToAllDataConns({ type: "hello", lang, langCode: myLangCodeRef.current, name: myNameRef.current || undefined, muted: mutedRef.current, deviceId: deviceIdRef.current });
        } catch {
          /* data channel down — the media-call metadata carries it on the next dial */
        }
      }
      restartTranslators();
      syncRemoteAudioDuck();
    },
    [broadcastRoster, sendToAllDataConns, restartTranslators],
  );
  const changePeerLang = useCallback(
    (lang: Lang) => {
      const firstGuest = [...peersRef.current.values()][0];
      if (firstGuest) {
        firstGuest.lang = lang;
        firstGuest.langCode = lang;
        peerLangOverrideRef.current = lang;
        peerLangRef.current = lang;
        setPeerLang(lang);
        syncParticipants();
        if (roleRef.current === "host") broadcastRoster();
      } else {
        // No peer connected yet (waiting room): remember the
        // override for when they arrive.
        peerLangOverrideRef.current = lang;
        peerLangRef.current = lang;
        setPeerLang(lang);
      }
      restartTranslators();
    },
    [broadcastRoster, restartTranslators, syncParticipants],
  );
  const swapLanguages = useCallback(() => {
    const peer = peerLangOverrideRef.current ?? peerLangRef.current;
    if (!peer) return;
    const mine = myLangRef.current;
    // Swap both at once, then restart once (not once per side).
    setMyLang(peer);
    myLangRef.current = peer;
    setMyLangCode(peer);
    myLangCodeRef.current = peer;
    setTheirLangCode(mine);
    theirLangCodeRef.current = mine;
    peerLangOverrideRef.current = mine;
    peerLangRef.current = mine;
    setPeerLang(mine);
    const firstGuest = [...peersRef.current.values()][0];
    if (firstGuest) {
      firstGuest.lang = mine;
      firstGuest.langCode = mine;
    }
    syncParticipants();
    if (roleRef.current === "host") broadcastRoster();
    else {
      try {
        sendToAllDataConns({ type: "hello", lang: peer, langCode: peer, name: myNameRef.current || undefined, muted: mutedRef.current, deviceId: deviceIdRef.current });
      } catch {
        /* data channel down */
      }
    }
    restartTranslators();
  }, [broadcastRoster, sendToAllDataConns, restartTranslators, syncParticipants]);

  // Dec 10 (reference layout): the status banner under the feed
  // names what THIS mode actually does, so the screen never
  // promises hearing a translation in a mode that does not speak
  // one (the reference's fixed text is only true in Live
  // Translation / Hear translation).
  // Dec 11 hold round: ONE truthful banner from actual state —
  // quiet/failure override the real-time claim in the same box
  // (the screenshot showed "translation is quiet" AND "reading
  // the translation in real time" stacked together).
  const statusBanner = deriveStatusBanner({
    mode: voiceMode,
    translationQuiet: rawFallback,
    liveFailed: liveFailed !== null,
    chainDead: chainDead !== null,
  });
  const modeBannerText = statusBanner.text;

  /**
   * A mode switch arriving over the data channel (or via the
   * injectMode test hook — same handler). Rules, in order:
   * 1. Already there: same mode — nothing to do, and no notice
   *    (a duplicate delivery must not re-show it).
   * 2. Near-simultaneous switches: the HOST's choice wins — but
   *    ONLY when the host actually tapped within the last 1.5 s.
   *    Dec 10 (phone-test-3, Item 2): the old rules compared the
   *    message's wall-clock stamp against my stamp — the two
   *    phones' clocks can differ by seconds, so a joiner's switch
   *    looked "stale" (dt < -1500) and was silently dropped, and
   *    the host-wins tie-break fired on clock skew rather than a
   *    real near-simultaneous tap. The tap time is LOCAL, so it
   *    cannot lie about whether I just tapped. Otherwise the
   *    switch APPLIES — a wrongly applied switch is corrected by
   *    the next roster heartbeat within 5 s; a wrongly dropped
   *    switch stays stuck in the old mode, which is the defect
   *    the user reported.
   * 3. Otherwise apply the switch locally (which stops/starts
   *    the Live session as the mode requires) and show the
   *    transient "They switched to …" notice for 5 s.
   */
  const applyModeMessage = useCallback(
    (msg: ModeMessage, opts?: { silent?: boolean; fromHost?: boolean }) => {
      // Any mode message received means the room's mode is known
      // (P0-1): the joiner's "syncing" state clears here too.
      markModeSynced();
      if (msg.mode === voiceModeRef.current) {
        // Already there — but a host message still proves the
        // room's mode at this stamp, so a later stale roster
        // must not rewind it either (Dec 5 round 3).
        if (opts?.fromHost) {
          modeFromHostRef.current = true;
          lastHostModeAtRef.current = Math.max(lastHostModeAtRef.current, msg.at);
        }
        return;
      }
      if (
        roleRef.current === "host" &&
        Date.now() - lastLocalTapAtRef.current < 1500
      ) {
        // Near-simultaneous switch, and I am the host and I just
        // tapped: my choice wins — re-assert it so the other side
        // converges.
        const at = Date.now();
        modeStampRef.current = at;
        sendMode(voiceModeRef.current, at);
        return;
      }
      modeStampRef.current = Math.max(modeStampRef.current, msg.at);
      setVoiceMode(msg.mode, { broadcast: false });
      // Dec 5 round 3: this mode came from the host — record
      // its stamp so the roster guard (applyRoster) can refuse
      // an older roster that would rewind it.
      if (opts?.fromHost) {
        modeFromHostRef.current = true;
        lastHostModeAtRef.current = Math.max(lastHostModeAtRef.current, msg.at);
      }
      // Silent applies (roster convergence on join) show no
      // "They switched" notice — nobody switched, the guest is
      // just adopting the room's mode. R13 D3 exception: if
      // this phone had an explicit stamped choice, an override
      // is never silent.
      if (opts?.silent) {
        if (lastLocalTapAtRef.current > 0 &&
            Date.now() - lastLocalTapAtRef.current < 120000) {
          setModeNotice(
            `The room is on ${MODE_LABEL[msg.mode]} — your earlier choice was changed to match. Tap Hear translation or Original voice to switch.`);
          if (modeNoticeTimerRef.current) clearTimeout(modeNoticeTimerRef.current);
          modeNoticeTimerRef.current = setTimeout(() => {
            modeNoticeTimerRef.current = null;
            setModeNotice(null);
          }, 8000);
        }
        return;
      }
      setModeNotice(`They switched to ${MODE_LABEL[msg.mode]}`);
      if (modeNoticeTimerRef.current) clearTimeout(modeNoticeTimerRef.current);
      modeNoticeTimerRef.current = setTimeout(() => {
        modeNoticeTimerRef.current = null;
        setModeNotice(null);
      }, 5000);
    },
    [setVoiceMode, sendMode, markModeSynced],
  );
  applyModeMessageRef.current = applyModeMessage;

  /** Conversation repair (Dec 2): a peer asked ME to repeat a
   * turn. A small notice only — it never interrupts or mutes
   * audio, never auto-replays anything, and never touches the
   * mic. The requester is named (Host / Guest N) so a group
   * call's speaker knows who asked. Gone after 6 s. */
  const applyClarifyMessage = useCallback(
    (from: string, _turnId?: string) => {
      setClarifyNotice(`${peerLabel(from)} asked you to repeat that`);
      if (clarifyNoticeTimerRef.current) clearTimeout(clarifyNoticeTimerRef.current);
      clarifyNoticeTimerRef.current = setTimeout(() => {
        clarifyNoticeTimerRef.current = null;
        setClarifyNotice(null);
      }, 6000);
      diagRef.current?.noteRepair("clarify-received", shortPeerId(from));
    },
    [peerLabel],
  );
  applyClarifyMessageRef.current = applyClarifyMessage;

  /** The share link carries the host's language (?hostLang=te) so the
   * joiner is asked one question on open. The room code is unchanged. */
  const shareLink = useCallback(() => {
    // Dec 12 hero: the link also carries the full catalogue
    // codes — my real pick and the guest language I suggested.
    // hostLang (core) stays for old clients / the joiner cards.
    return withJtceParam(
      `${window.location.origin}/?room=${roomCode}&hostLang=${myLang}&hostLangCode=${myLangCode}&guestLang=${theirLangCode}`,
      jtceModeRef.current,
      jtceSessionRef.current?.generation,
    );
  }, [roomCode, myLang, myLangCode, theirLangCode]);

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

  // P1-7 (Dec 3), fixed Dec 4 (phone test): "Share on WhatsApp"
  // must NOT open a new tab and must NOT navigate away. The old
  // window.open(wa.me, "_blank") left a blank wa.me tab on top
  // (wa.me redirects to the WhatsApp app, so on return from
  // WhatsApp the user saw that blank tab, not the call — the Dec 3
  // "blank page" report). The Dec 3 same-tab fix still destroyed
  // the call page — it navigated the tab to wa.me, stranding the
  // user on a blank page with no way back to the call (the Dec 4
  // "share closes the call" report). The native sheet opens
  // WhatsApp from the SAME page, so the waiting screen — and the
  // call — is still underneath on return. No Web Share: the link
  // is COPIED and the user pastes it in WhatsApp; the call page
  // stays alive underneath. No navigation, ever. A cancelled
  // sheet (AbortError) is not an error — the user just stays put.
  const copyWhatsAppLink = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(shareLink());
      setWaCopied(true);
      setTimeout(() => setWaCopied(false), 3000);
    } catch {
      setError("Copy didn't work — long-press the link to copy it.");
    }
  }, [shareLink]);
  const shareWhatsApp = useCallback(() => {
    const link = shareLink();
    const text = `Join my JusTalk — we talk, each of us hears it in our own language. Room code ${roomCode.toUpperCase()}: ${link}`;
    const nav = window.navigator as Navigator & {
      share?: (data: ShareData) => Promise<void>;
    };
    if (typeof nav.share === "function") {
      void nav.share({ text, url: link }).catch((e: unknown) => {
        if (e instanceof Error && e.name === "AbortError") return;
        void copyWhatsAppLink();
      });
      return;
    }
    void copyWhatsAppLink();
  }, [roomCode, shareLink, copyWhatsAppLink]);

  // P1-7: the native share sheet, as its own button ("Share…").
  // A cancelled sheet (AbortError) is not an error — the user
  // just stays on the waiting screen. Where Web Share is
  // unavailable the link is copied instead.
  const shareNative = useCallback(() => {
    const link = shareLink();
    const text = `Join my JusTalk — we talk, each of us hears it in our own language. Room code ${roomCode.toUpperCase()}: ${link}`;
    const nav = window.navigator as Navigator & {
      share?: (data: ShareData) => Promise<void>;
    };
    if (typeof nav.share === "function") {
      void nav.share({ text, url: link }).catch((e: unknown) => {
        if (e instanceof Error && e.name === "AbortError") return;
        void copyLink();
      });
      return;
    }
    void copyLink();
  }, [roomCode, shareLink, copyLink]);

  // P1-7: invite by text message — opens the phone's SMS app
  // with the invite pre-filled. The "?&body=" form works on both
  // iOS and Android.
  const shareSms = useCallback(() => {
    const link = shareLink();
    const text = `Join my JusTalk — we talk, each of us hears it in our own language. Room code ${roomCode.toUpperCase()}: ${link}`;
    window.location.href = `sms:?&body=${encodeURIComponent(text)}`;
  }, [roomCode, shareLink]);

  // Dec 4 — Move to Safari (the swipe-down report): the in-app
  // browser sheet is DESTROYED when swiped down, so no in-page
  // fix can keep the call alive while the user is in Muse — the
  // call has to live in Safari, which keeps running across app
  // switches. A web page cannot open Safari.app itself, so this
  // copies the right link and says how. The link is role-aware:
  // the host's carries &host=1, so the Safari tab restores as
  // host via the card (no stored session exists there — a
  // different localStorage); the joiner's carries &peer=<id>,
  // so the Safari tab re-registers as the SAME peer (recall)
  // instead of a duplicate. Swipe this browser away first — a
  // live registration in the sheet blocks the same id in Safari
  // (the host's re-register retries once, then reports the room
  // busy).
  const safariMoveLink = useCallback(() => {
    const base =
      roleRef.current === "host"
        ? `${window.location.origin}/?room=${roomCode}&hostLang=${myLang}&host=1`
        : `${window.location.origin}/?room=${roomCode}&hostLang=${peerLang ?? myLang}${myPeerIdRef.current ? `&peer=${myPeerIdRef.current}` : ""}`;
    return withJtceParam(base, jtceModeRef.current, jtceSessionRef.current?.generation);
  }, [roomCode, myLang, peerLang]);
  const copySafariMoveLink = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(safariMoveLink());
      setSafariMoveCopied(true);
      setTimeout(() => setSafariMoveCopied(false), 5000);
    } catch {
      setError("Copy didn't work — long-press the link to copy it.");
    }
  }, [safariMoveLink]);

  /** In-call invite (user, Dec 1): add someone to the LIVE call.
   * Shares the same JOINER link shareLink() builds — never the
   * address-bar URL with ?host=1 — via the native share sheet
   * first (round 6 pattern: no stray tab), clipboard-copy
   * fallback when Web Share is unavailable. The room code is
   * shown on screen too, so the inviter can just read it out.
   * Any participant can invite; the 4-person cap is enforced
   * on the button, not here. A cancelled sheet (AbortError) is
   * not an error — the user just stays on the call. */
  const inviteInCall = useCallback(async () => {
    const link = shareLink();
    const text = `Join my JusTalk call — we talk, each of us hears it in our own language. Room code ${roomCode.toUpperCase()}: ${link}`;
    const nav = window.navigator as Navigator & {
      share?: (data: ShareData) => Promise<void>;
    };
    if (typeof nav.share === "function") {
      try {
        await nav.share({ text, url: link });
        setInviteShared(true);
        setTimeout(() => setInviteShared(false), 3000);
        return;
      } catch (e) {
        if (e instanceof Error && e.name === "AbortError") return;
        // Any other share failure falls through to copy.
      }
    }
    try {
      await navigator.clipboard.writeText(link);
      setInviteCopied(true);
      setTimeout(() => setInviteCopied(false), 3000);
    } catch {
      setError(`Copy didn't work — tell them the room code: ${roomCode.toUpperCase()}`);
    }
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
      // Dec 5 round 4: this is a rejoin of my own live room, so
      // a failed registration must bring the card back
      // (failRejoin), not the "busy" dead end.
      pendingRejoinRef.current = saved;
      await createCall(code);
      return;
    }
    await joinCall();
  }, [joinCode, createCall, joinCall]);

  const newCall = useCallback(() => {
    teardown();
    tearingDownRef.current = false;
    pendingRejoinRef.current = null;
    setRejoining(false);
    setRestoreSession(null);
    setScreen("home");
    setRoomCode("");
    setJoinCode("");
    setEndReason("");
    setElapsed(0);
  }, [teardown]);

  /** Rejoin the saved call after a reload (round 5): the same room,
   * the same role — the host re-registers as bc-<code>, the
   * joiner re-registers with the SAME peer id (recall) so the host
   * recognises the re-call as the same peer. Dec 4: both roles
   * rejoin — the old host-only card rule left a returning joiner
   * with no path back. A tap, so getUserMedia has its gesture
   * (the auto-rejoin path calls this without one — the mic then
   * comes back receive-only with the mic banner, same as the
   * host's auto-rejoin). */
  const rejoinCall = useCallback(async () => {
    const saved = restoreSession ?? readSession();
    if (!saved) return;
    // Dec 5 round 4: the card stays up until the peer has
    // registered (createCall/joinCall clear it on "open") — a
    // failed rejoin must leave the card in place for another
    // tap instead of stranding the user on home with a dead-end
    // error.
    pendingRejoinRef.current = saved;
    if (saved.role === "host") {
      await createCall(saved.room);
    } else {
      await joinCall(saved.room, saved.peerId ?? undefined);
    }
  }, [restoreSession, createCall, joinCall]);
  // Ref mirror (same pattern as startRecoveryRef): the
  // visibilitychange/pageshow effect has [] deps and must reach
  // the current rejoin without re-subscribing.
  const rejoinCallRef = useRef(rejoinCall);
  rejoinCallRef.current = rejoinCall;
  // Dec 3 share/minimize round-trip: the host left seconds ago
  // (WhatsApp share, minimize) and is back on a reloaded tab —
  // rejoin the same room immediately, no tap. Only for a FRESH
  // saved session (< 5 min): an older one still shows the card,
  // so a stale room never rejoins itself. Dec 4: both roles —
  // the old host-only gate left a returning joiner on the home
  // screen. A URL-derived host restore (source "url", Move to
  // Safari) is card-only, never auto-rejoin: the URL alone must
  // not claim host by itself.
  const autoRejoinDoneRef = useRef(false);
  useEffect(() => {
    if (!restoreSession || autoRejoinDoneRef.current) return;
    if (restoreSession.source === "url") return;
    // Dec 17: URL arrival / duplicate tab / tombstone never
    // auto-joins — the card waits for a confirm tap.
    if (!restoreAutoAllowed) return;
    const savedAt = restoreSession.savedAt ?? 0;
    if (Date.now() - savedAt > AUTO_REJOIN_FRESH_MS) return;
    autoRejoinDoneRef.current = true;
    void rejoinCall();
  }, [restoreSession, rejoinCall, restoreAutoAllowed]);

  const isIOS =
    typeof navigator !== "undefined" &&
    (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

  // In Call only there is no translation session at all, so the
  // pill says so instead of "Starting translation…" (the Live
  // state sits at "connecting" with no session behind it).
  // Item 5 — the pill says what translation is actually doing,
  // not just that it is on (the user's contract: show they spoke
  // + translation ongoing, and only the clear translated voice is
  // heard). "Speaking" = the voice-over is playing now; "queued" =
  // a finished turn waits for the next pause; "Listening" = waiting
  // for the peer to speak.
  // Dec 9 (P2): the LATEST turn — open (still streaming) or
  // the last final one. It feeds the pill's translating clock
  // and the transcript panel's live line (the latest open turn
  // carries `translated-caption`); the caption card and history
  // strip that used to render it are retired.
  const liveTurn = transcriptTurns.length > 0 ? transcriptTurns[transcriptTurns.length - 1] : null;
  // Dec 3 (host sees who is talking): who is speaking RIGHT NOW
  // — the first speaking remote participant, else me. The caption
  // shows "Listening to <label>…" the moment speech starts (the
  // speaking signal arrives in ~10 ms), instead of sitting on a
  // static "Listening…" until the first translated text lands
  // seconds later. That was the visible gap in the Dec 3 test:
  // the ring is small on a phone; the caption is the big element,
  // and it did not change while anyone talked.
  const speakingPeer = participants.find((p) => !p.isMe && p.speaking);
  const speakingLabel = speakingPeer ? peerLabel(speakingPeer.id) : localSpeaking ? "You" : null;
  // P2-4 (Dec 3): the connected card's peer language — the
  // primary peer's lang, falling back to any other participant's
  // lang from the roster when peerLang is null (the media
  // handshake hasn't delivered it yet). The group header lists
  // the distinct languages in the room.
  const otherParticipants = participants.filter((p) => !p.isMe);
  const cardPeerLang =
    peerLang ?? otherParticipants.find((p) => p.lang)?.lang ?? null;
  const groupLangs = [
    ...new Set(otherParticipants.filter((p) => p.lang).map((p) => p.lang as Lang)),
  ];
  // Dec 10 (reference layout): the language cards name the two
  // parties — "You (Host)" / "Guest 1 (Speaker)" from the host's
  // side, "You (Guest)" / "Host (Speaker)" from the joiner's.
  const meParticipant = participants.find((p) => p.isMe) ?? null;
  const otherParticipant = otherParticipants[0] ?? null;
  const myCardWho = meParticipant?.isHost ? "You (Host)" : "You (Guest)";
  const otherCardWho = otherParticipant?.isHost ? "Host (Speaker)" : "Guest 1 (Speaker)";
  // P1-3: seconds since the open turn started — the pill's
  // "Translating (Ns)" ticks off the existing 1 s call timer
  // (elapsed re-renders every second), so no new interval.
  const translatingSecs = liveTurn
    ? Math.max(0, Math.floor((Date.now() - liveTurn.at) / 1000))
    : 0;

  // A translation is in flight when a heard-final turn has no
  // translation yet (Dec 4): the pill tells the speaker to wait
  // for it to finish before speaking, so nobody talks over an
  // in-flight translation. Covers the spoken modes and Text only
  // (the pill is shared) — the speaker is the one who must wait
  // in every mode.
  const translationPending =
    voiceMode !== "call" &&
    transcriptTurns.some(
      (t) => t.heardFinal && !t.final && !(t.translated ?? "").trim() && (t.heard ?? "").trim(),
    );

  // V5 Phase 3 (D3, §7.5): the pill and the diagnostics
  // translation line derive from ONE function over the per-peer
  // translation flags — the single derivation table. There is no
  // `else` fallthrough and no "Translation off" string anywhere:
  // the only "off" wording is row 1 ("off by mode"). The
  // transport state "Reconnecting…" is NOT a translation state
  // (the table does not define it), so it overrides the pill
  // only, while diagnostics still come from the table.
  const v5PeerDebug = [...peersRef.current.values()].map((r) => ({
    rec: r,
    debug: (r.v4?.debug() ?? {}) as Record<string, unknown>,
  }));
  // Dec 5 fix, preserved by the §7.5 table: rows 10/11 only
  // claim "starting" while a translation session is actually
  // starting — the aggregate is connecting AND a session object
  // exists (Live / V4 / Groq / Web Speech) or a live remote
  // stream exists for one to start from. A call with neither
  // names the mode (row 13) — never "Starting translation…"
  // (1aa) and never "Translation paused — tap Retry" (1ae).
  const sessionStarting =
    liveState === "connecting" &&
    v5PeerDebug.some(
      ({ rec }) =>
        rec.live !== null ||
        rec.v4 !== null ||
        rec.groq !== null ||
        rec.translatorKind === "webspeech" ||
        rec.stream !== null,
    );
  const translationDisplay = deriveTranslationDisplay({
    mode: voiceMode,
    modeName: MODE_LABEL[voiceMode],
    noPeerConnected: peersRef.current.size === 0,
    peers: v5PeerDebug.map(({ rec, debug }) => {
      const st = peerTranslationStatesRef.current[rec.id] ?? newPeerTranslationState();
      const servingLeg = (rec.v4SttLeg ? V4_STT_LEG_LABEL[rec.v4SttLeg] : null) as V5SttLegLabel | null;
      return {
        state: st.state,
        cause: st.cause,
        engine: st.engine,
        deadLeg: st.state === "degraded" ? servingLeg : null,
        servingLeg,
        reProbeInSec: typeof debug.reProbeInSec === "number" ? debug.reProbeInSec : null,
      };
    }),
    liveState,
    translatingSecs: translationPending ? translatingSecs : 0,
    translatingTurnId: liveTurn && !liveTurn.final ? liveTurn.id : null,
    speakingTurnId: liveState === "speaking" && liveTurn ? liveTurn.id : null,
    queueDepth: v5PeerDebug.reduce(
      (n, { debug }) => n + (typeof debug.queueDepth === "number" ? debug.queueDepth : 0),
      0,
    ),
    sessionAgeSec: Math.max(0, Math.floor((Date.now() - sessionStartedAtRef.current) / 1000)),
    sessionStarting,
    mediaDown: everConnectedRef.current && callState !== "connected" && !audioConnected,
  });
  const pillToneCls: Record<string, string> = {
    ok: "bg-success",
    warn: "bg-warning text-dark",
    bad: "bg-danger",
    idle: "bg-secondary",
  };
  const livePill = reconnecting
    ? { label: "Reconnecting…", cls: "bg-warning text-dark" }
    : { label: translationDisplay.pill, cls: pillToneCls[translationDisplay.pillTone] };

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
  // V5 Phase 3 (D3, §7.5): the diagnostics translation line is
  // the same derivation as the pill — one function, one table.
  // "Translation off" as a bare string is deleted; the only
  // "off" wording is row 1 ("off by mode").
  const translationLabel = translationDisplay.diagnostics;
  // Bug 4: the sound label must describe what is AUDIBLE, not
  // just the remote stream. In Translated-only / Moderated the raw
  // is muted by design, so when translation is dead there is no
  // voice-over either — "Hearing sound" would be a lie even while
  // the peer's stream carries audio.
  const translationAudible =
    voiceMode !== "translated" && voiceMode !== "moderated"
      ? true
      : liveFailed === null && chainDead === null;
  const soundLabel =
    remoteSound === null
      ? "Sound: …"
      : remoteSound && translationAudible
        ? "Hearing sound"
        : "No sound arriving";

  /* Dec 12 hero: mascot state derived from existing states only
   * (no engine changes). Mapping: home=idle, waiting/connecting=
   * connecting, reconnecting mid-call=interrupted, voice-over or
   * a turn in flight=translating, my mic live=speaking (left
   * monkey), peer talking / connected quiet=listening (right
   * monkey glows while they speak), ended=ended. There is no
   * distinct "interrupted" engine state (barge-in is internal),
   * so reconnecting/audio-stuck is the honest closest map. */
  const heroState: JustTalkHeroState =
    screen === "ended"
      ? "ended"
      : screen === "home"
        ? "idle"
        : screen === "waiting" || callState !== "connected"
          ? "connecting"
          : reconnecting || audioStuck
            ? "interrupted"
            : liveState === "speaking" || translationPending
              ? "translating"
              : localSpeaking
                ? "speaking"
                : "listening";
  const heroSpeakingSide: "left" | "right" | null =
    screen !== "calling"
      ? null
      : localSpeaking
        ? "left"
        : speakingPeer || heroState === "translating"
          ? "right"
          : null;

  // Dec 12 hero language picks. Your: catalogue code + core
  // fallback for every legacy path. Their: preference/invite
  // hint only — the guest picks independently when they join.
  const pickMyLanguage = (code: string) => {
    if (!isJustTalkLanguageCode(code)) return;
    setMyLangCode(code);
    myLangCodeRef.current = code;
    const core = coreLangForCode(code);
    const fallback: Lang = core ?? "en";
    setMyLang(fallback);
    myLangRef.current = fallback;
    if (core) speakHello(core);
  };
  const pickTheirLanguage = (code: string) => {
    if (!isJustTalkLanguageCode(code)) return;
    setTheirLangCode(code);
    theirLangCodeRef.current = code;
    const core = coreLangForCode(code);
    if (core) speakHello(core);
  };
  const nonCoreSelected =
    !isCoreLanguageCode(myLangCode) || !isCoreLanguageCode(theirLangCode);
  const myLanguageName = justTalkLanguage(myLangCode)?.name ?? LANG_NAME[myLang];
  const theirLanguageName =
    justTalkLanguage(theirLangCode)?.name ?? theirLangCode;
  const primaryPeerCode =
    (primaryPeerIdRef.current
      ? (peersRef.current.get(primaryPeerIdRef.current)?.langCode ?? null)
      : null) ??
    otherParticipant?.langCode ??
    null;
  // In-call non-core pair (either real pick outside the core
  // four) — drives the honest engine/mode wording below.
  const inCallNonCore =
    !isCoreLanguageCode(myLangCode) ||
    (!!primaryPeerCode && !isCoreLanguageCode(primaryPeerCode));

  /* R11 (Rakesh: "How come the button itself is removed"):
   * ROOT CAUSE — mode UI existed ONLY on the calling screen;
   * Hear translation had no pill there (Dec 10 reference
   * layout buried it in Settings), home/joiner/waiting had no
   * mode button at all, and the calling pills row scrolls off
   * above the boxes. One shared switch now renders on home,
   * joiner, waiting AND in-call (sticky), always visible. */
  const renderHearSwitch = (where: string, withLang = false) => (
    <div
      className="d-flex flex-wrap gap-2 align-items-center justify-content-center my-2"
      role="group"
      aria-label="Hear translation or original voice"
      data-testid={`mode-switch-${where}`}
      style={where === "incall" ? { position: "sticky", top: 0, zIndex: 20, background: "rgba(10,25,40,0.92)", borderRadius: 12, padding: "6px 4px" } : undefined}
    >
      <button
        type="button"
        data-testid="jtce-hear-translation-btn"
        className={`btn btn-sm fw-bold ${voiceMode === "translated" ? "btn-success" : "btn-light"}`}
        aria-pressed={voiceMode === "translated"}
        onClick={() => setVoiceMode("translated")}
      >
        🔊 Hear translation
      </button>
      <button
        type="button"
        data-testid="jtce-original-voice-btn"
        className={`btn btn-sm fw-bold ${voiceMode === "call" ? "btn-dark" : "btn-light"}`}
        aria-pressed={voiceMode === "call"}
        onClick={() => setVoiceMode("call")}
      >
        🎤 Original voice
      </button>
      {withLang && (
        <>
          <label className="small fw-semibold mb-0" htmlFor="jtce-my-lang">I speak</label>
          <select
            id="jtce-my-lang"
            data-testid="jtce-my-lang-select"
            className="form-select form-select-sm w-auto"
            aria-label="Change my language in this call"
            value={myLang}
            onChange={(e) => changeMyLang(e.target.value as Lang)}
          >
            {LANGS.map((l) => (
              <option key={l.code} value={l.code}>{l.label}</option>
            ))}
          </select>
        </>
      )}
    </div>
  );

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
    <main className="jt-main">
      {jtceOn(jtceMode) && screen !== "calling" && (
        <div
          className="jtce-marker-pill"
          data-testid="jtce-vnext-marker"
        >
          {jtceMode === "speaker" ? JTCE_SPEAKER_MARKER : JTCE_BUILD_MARKER} · ledger on · ?jtce=0 to exit
        </div>
      )}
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
      {/* Group calls: one hidden element per additional peer (the
          primary plays through remote-audio above). The ref callback
          attaches a stream that arrived before the element rendered
          (participants state updates async after the stream). */}
      {/* Dec 23: union roster participants with media-connected
          peers — a roster-lagged 3rd person still gets an element
          (the ref callback attaches their stored stream). */}
      {[...new Set([
        ...participants.filter((p) => !p.isMe && !p.isPrimary).map((p) => p.id),
        ...extraAudioPeerIds,
      ])].map((id) => (
        <audio
          key={id}
          data-testid={`remote-audio-${id}`}
          data-peer-id={id}
          autoPlay
          playsInline
          aria-hidden="true"
          style={{ position: "absolute", width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
          ref={remoteAudioElRef}
        />
      ))}
      {screen !== "home" && (
        <JustTalkHero state={heroState} speakingSide={heroSpeakingSide} variant="call" />
      )}

      {screen === "home" && (!inviteHostLang || restoreSession) && (
        <>
          <section className="jt-home">
            <JustTalkHero state={heroState} speakingSide={heroSpeakingSide} />
            <nav className="jt-nav" aria-label="Just Talk">
              <a className="jt-logo" href="/" aria-label="Just Talk home">
                <JustTalkWaveMark />
                <span>
                  Just <span className="jt-logo-talk">Talk</span>
                  <sup>™</sup>
                </span>
              </a>
              <div className="jt-nav-links">
                <a href="#how-it-works">How it Works</a>
                <a href="#features">Features</a>
                <a href="#use-cases">Use Cases</a>
                <a className="jt-get-started" href="#jt-talk-panel">
                  Get Started
                </a>
              </div>
            </nav>

            <div className="jt-heading">
              <JustTalkWaveMark />
              <h1>
                Just <span className="jt-talk-word">Talk</span>
              </h1>
              <p className="jt-sub">Talk to anyone, in any language.</p>
              <p className="jt-tagline">
                Real-time voice translation. Simple. Natural. Seamless.
              </p>
            </div>

            {/* Reload restore (round 5): a call was live in this tab
                when the page went away. Offer to rejoin the same
                room instead of silently losing it. */}
            {endedNotice && !restoreSession && (
              <div className="jt-restore-card" data-testid="ended-notice">
                <h2 className="h5 fw-bold mb-1">Previous call ended</h2>
                <p className="mb-0">
                  Start a new call below, or join with a code — the old
                  room will not reopen by itself.
                </p>
              </div>
            )}
            {restoreSession && (
              <div className="jt-restore-card" data-testid="restore-call">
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
                    className="btn btn-outline-light"
                    onClick={() => {
                      clearSessionForExplicitEnd(restoreSession.room);
                      pendingRejoinRef.current = null;
                      setRejoining(false);
                      setRestoreSession(null);
                    }}
                  >
                    Start a new call instead
                  </button>
                </div>
              </div>
            )}

            {!isOnline && (
              <div className="alert alert-danger jt-home-alert" role="alert" data-testid="offline-banner">
                You&apos;re offline — check your connection. A call can&apos;t start until
                you&apos;re back online.
              </div>
            )}
            {error && (
              <div className="alert alert-danger jt-home-alert" role="alert" data-testid="error">
                {error}
              </div>
            )}

            <div className="jt-home-spacer" />

            <div className="jt-home-bottom" id="jt-talk-panel">
              <div className="jt-panel">
                <LanguageDropdown
                  label="Your Language"
                  value={myLangCode}
                  onPick={pickMyLanguage}
                  testIdPrefix="your-lang"
                  optionTestId={(code) => `lang-${code}`}
                />
                <div className="jt-talk-wrap">
                  <button
                    type="button"
                    data-testid="create-btn"
                    className="jt-talk-btn"
                    aria-label={`Talk — create a call in ${myLanguageName} (up to 4 people)`}
                    onClick={() => void createCall()}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M6.62 10.79a15.05 15.05 0 0 0 6.59 6.59l2.2-2.2a1 1 0 0 1 1.02-.24 11.4 11.4 0 0 0 3.57.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1.02l-2.2 2.2Z" />
                    </svg>
                  </button>
                  <span className="jt-talk-label" aria-hidden="true">
                    Talk
                  </span>
                </div>
                <LanguageDropdown
                  label="Their Language"
                  value={theirLangCode}
                  onPick={pickTheirLanguage}
                  testIdPrefix="their-lang"
                  align="right"
                />
              </div>

              {renderHearSwitch("home")}
              {nonCoreSelected && (
                <p className="jt-engine-note" data-testid="lang-engine-note">
                  {!isCoreLanguageCode(myLangCode) && !isCoreLanguageCode(theirLangCode)
                    ? `${myLanguageName} and ${theirLanguageName} run on Gemini Live Translate`
                    : !isCoreLanguageCode(myLangCode)
                      ? `${myLanguageName} runs on Gemini Live Translate`
                      : `${theirLanguageName} runs on Gemini Live Translate`}
                  {" "}— if it&apos;s busy, translation in that language pauses and retries
                  (the backup engine covers Hindi, Telugu, Gujarati and English). Read
                  translation captions run on Gemini too, with no spoken translation in
                  that mode. Your guest still picks their own language when they join.
                </p>
              )}

              <div className="jt-home-strip">
                <input
                  type="text"
                  data-testid="name-input"
                  className="jt-strip-input"
                  placeholder="Your name (optional)"
                  maxLength={24}
                  value={myName}
                  onChange={(e) => setMyNameBoth(e.target.value)}
                  aria-label="Your name (optional — shown to the call)"
                />
                <div className="jt-join-group">
                  <input
                    type="text"
                    data-testid="join-input"
                    className="jt-strip-input"
                    placeholder="Have a code?"
                    maxLength={6}
                    value={joinCode}
                    onChange={(e) =>
                      setJoinCode(e.target.value.toLowerCase().replace(/[^a-z0-9]/g, ""))
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void joinByCode();
                    }}
                    aria-label="Room code"
                  />
                  <button
                    type="button"
                    data-testid="join-btn"
                    className="jt-join-btn"
                    onClick={() => void joinByCode()}
                  >
                    Join
                  </button>
                </div>
              </div>
              {/* Free-tier disclosure stays visible before any
                  call (G4-3) — small, under the panel strip. */}
              <p className="jt-disclosure" data-testid="gemini4-disclosure-home">
                {GEMINI4_DISCLOSURE}
              </p>
            </div>
          </section>

          <div className="jt-sections">
            <div className="jt-sections-inner">
              <section className="jt-section-block" id="how-it-works">
                <h2>
                  How it <span className="jt-talk-word">Works</span>
                </h2>
                <p className="jt-section-sub">
                  Pick your language, tap Talk, share the link. Each person speaks their own
                  language and hears the other in theirs.{" "}
                  <span className="jt-free-badge" data-testid="free-badge">
                    Free
                  </span>
                </p>

                {/* Looping silent demo: Hindi ↔ Telugu, translated live. */}
                <div className="card mb-4" data-testid="demo-animation">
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

                <div className="jt-cards">
                  <section
                    data-testid="step-1"
                    role="button"
                    tabIndex={0}
                    aria-expanded={openStep === 1}
                    className="jt-card"
                    onClick={() => setOpenStep(1)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setOpenStep(1);
                      }
                    }}
                  >
                    <span className="step-num">1</span>
                    <h3>I speak…</h3>
                    <p>Pick your language — then tap Talk to create the call.</p>
                    {openStep === 1 && (
                      <div data-testid="step-1-detail" className="mt-2">
                        <p>
                          You: <strong>{myLanguageName}</strong> · Them:{" "}
                          <strong>{theirLanguageName}</strong>. Change either in the panel
                          above — 73 languages, searchable. Up to 4 people can join the call.
                        </p>
                      </div>
                    )}
                  </section>
                  <section
                    data-testid="step-2"
                    role="button"
                    tabIndex={0}
                    aria-expanded={openStep === 2}
                    className="jt-card"
                    onClick={() => setOpenStep(2)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setOpenStep(2);
                      }
                    }}
                  >
                    <span className="step-num">2</span>
                    <h3>Share the link</h3>
                    <p>Send the code — or join with one you got.</p>
                    {openStep === 2 && (
                      <div data-testid="step-2-detail" className="mt-2">
                        <p>
                          Got a link instead? Open it — the code fills in for you. Creating a
                          call gives you a link to share, and your guest picks their own
                          language when they join.
                        </p>
                      </div>
                    )}
                  </section>
                  <section
                    data-testid="step-3"
                    role="button"
                    tabIndex={0}
                    aria-expanded={openStep === 3}
                    className="jt-card"
                    onClick={() => setOpenStep(3)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setOpenStep(3);
                      }
                    }}
                  >
                    <span className="step-num">3</span>
                    <h3>Talk</h3>
                    <p>Each person hears the other in their own language.</p>
                    {openStep === 3 && (
                      <div data-testid="step-3-detail" className="mt-2">
                        <p>
                          Speak in short sentences and pause — the translation plays after each
                          one. Earphones give the clearest sound.
                        </p>
                        <p className="small mt-2">{FREE_NOTE}</p>
                        <p className="small mt-2" data-testid="gemini4-disclosure">
                          {GEMINI4_DISCLOSURE}
                        </p>
                      </div>
                    )}
                  </section>
                </div>
              </section>

              <section className="jt-section-block" id="features">
                <h2>
                  <span className="jt-talk-word">Features</span>
                </h2>
                <p className="jt-section-sub">
                  Real-time voice translation, live captions, and no account — free.
                </p>
                <div className="jt-cards">
                  <div className="jt-card">
                    <h3>73 languages</h3>
                    <p>
                      The full Gemini Live Translate list, searchable on both sides. Hindi,
                      Telugu, Gujarati and English also run on the backup engine.
                    </p>
                  </div>
                  <div className="jt-card">
                    <h3>Live captions</h3>
                    <p>
                      See what they said and the translation as it lands — read it, hear it, or
                      both. Modes switch mid-call.
                    </p>
                  </div>
                  <div className="jt-card">
                    <h3>No account, no recording</h3>
                    <p>
                      Calls are peer-to-peer and nothing is stored. Share a link, talk, hang
                      up — that&apos;s the whole record.
                    </p>
                  </div>
                </div>
              </section>

              <section className="jt-section-block" id="use-cases">
                <h2>
                  Use <span className="jt-talk-word">Cases</span>
                </h2>
                <p className="jt-section-sub">For the conversations language used to block.</p>
                <div className="jt-cards">
                  <div className="jt-card">
                    <h3>Family across languages</h3>
                    <p>Grandparents in Telugu, grandkids in English — one call, both heard.</p>
                  </div>
                  <div className="jt-card">
                    <h3>Travel &amp; everyday help</h3>
                    <p>Hotels, drivers, shops, appointments — speak yours, hear theirs.</p>
                  </div>
                  <div className="jt-card">
                    <h3>Work without interpreters</h3>
                    <p>Small teams and customers across languages, up to 4 people per call.</p>
                  </div>
                </div>
              </section>

              {showInstall && (
                <div
                  className="alert alert-light border d-flex justify-content-between align-items-start"
                  role="note"
                >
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
                fail to connect. Translation runs on Google&apos;s speech service: your voice
                audio is sent to Google to be translated, and nothing is stored. Speak in short
                sentences and pause — the translation plays after each sentence.
              </p>
            </div>
          </div>
        </>
      )}

      {screen === "home" && inviteHostLang && !restoreSession && (
        <section className="jt-home">
          <JustTalkHero state={heroState} speakingSide={heroSpeakingSide} />
          <nav className="jt-nav" aria-label="Just Talk">
            <a className="jt-logo" href="/" aria-label="Just Talk home">
              <JustTalkWaveMark />
              <span>
                Just <span className="jt-logo-talk">Talk</span>
                <sup>™</sup>
              </span>
            </a>
          </nav>
          {endedNotice && (
            <div className="jt-restore-card" data-testid="ended-notice">
              <h2 className="h5 fw-bold mb-1">Previous call ended</h2>
              <p className="mb-0">
                Start a new call, or join with a code below — the old
                room will not reopen by itself.
              </p>
            </div>
          )}
          <div className="jt-joiner-card" data-testid="joiner-question">
            <h2 className="h4 fw-bold mb-1">
              They speak{" "}
              {justTalkLanguage(inviteHostLangCode)?.name ?? LANG_NAME[inviteHostLang]}.
            </h2>
            <p className="fs-5 mb-3">What do you speak?</p>
            {renderHearSwitch("joiner")}
            <input
              type="text"
              data-testid="joiner-name-input"
              className="form-control mb-3 conf-name-input"
              placeholder="Your name (optional)"
              maxLength={24}
              value={myName}
              onChange={(e) => setMyNameBoth(e.target.value)}
              aria-label="Your name"
            />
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
                setMyLangCode(l);
                myLangCodeRef.current = l;
                if (inviteHostLang) {
                  setPeerLang(inviteHostLang);
                  peerLangRef.current = inviteHostLang;
                }
                // Dec 4 — Move to Safari: ?peer= from the move
                // link re-registers as the same peer (recall).
                void joinCall(joinCode, mountPeerIdRef.current ?? undefined);
              }}
            />
            <div className="mt-3">
              <LanguageDropdown
                label="Or pick from all 73 languages"
                value={inviteGuestLangCode}
                testIdPrefix="joiner-more-lang"
                onPick={(code) => {
                  // Guest's independent choice (Dec 12): any of
                  // the 73, joined in one pick. Non-core runs on
                  // Gemini Live Translate (labelled in the menu).
                  setInviteGuestLangCode(code);
                  pickMyLanguage(code);
                  if (inviteHostLang) {
                    setPeerLang(inviteHostLang);
                    peerLangRef.current = inviteHostLang;
                  }
                  void joinCall(joinCode, mountPeerIdRef.current ?? undefined);
                }}
              />
              {(!isCoreLanguageCode(inviteGuestLangCode) ||
                (inviteHostLangCode && !isCoreLanguageCode(inviteHostLangCode))) && (
                <p className="small text-muted mt-2 mb-0" data-testid="joiner-lang-note">
                  {!isCoreLanguageCode(inviteGuestLangCode)
                    ? `${justTalkLanguage(inviteGuestLangCode)?.name} runs on Gemini Live Translate`
                    : `${justTalkLanguage(inviteHostLangCode)?.name} runs on Gemini Live Translate`}
                  {" "}— if it&apos;s busy, translation pauses and retries (the backup
                  engine covers Hindi, Telugu, Gujarati and English). Read translation
                  captions run on Gemini too, with no spoken translation in that mode.
                </p>
              )}
            </div>
            <p className="text-muted small mt-3 mb-2">Room {joinCode.toUpperCase()}</p>
            <button
              type="button"
              data-testid="joiner-back"
              className="btn btn-link btn-sm p-0"
              onClick={() => setInviteHostLang(null)}
            >
              ← Not this call? Go back
            </button>
            {error && (
              <div className="alert alert-danger mt-3" role="alert" data-testid="error">
                {error}
              </div>
            )}
            <p className="text-muted small mt-3">{FREE_NOTE}</p>
            <p className="text-muted small" data-testid="gemini4-disclosure">
              {GEMINI4_DISCLOSURE}
            </p>
          </div>
          <div className="jt-home-spacer" />
        </section>
      )}

      {screen === "waiting" && (
        <div className="jt-call-shell">
        <div className="jt-call-inner text-center">
          {/* P2-5: offline — nobody can join until the connection is back. */}
          {!isOnline && (
            <div className="alert alert-danger" role="alert" data-testid="offline-banner">
              You&apos;re offline — check your connection. Nobody can join until you&apos;re back
              online.
            </div>
          )}
          <div className="card mb-3">
            <div className="card-body">
              <div className="text-muted">Room code — share it</div>
              <div className="display-4 fw-bold tracking-wide" data-testid="room-code">
                {roomCode.toUpperCase()}
              </div>
              <div className="text-muted small mb-3" data-testid="call-link">
                {typeof window !== "undefined" ? shareLink() : ""}
              </div>
              {typeof window !== "undefined" && <InviteQr link={shareLink()} />}
              <p className="text-muted small">Up to 4 people can join this room.</p>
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
                  {waCopied ? "✓ Link copied — paste it in WhatsApp" : "Share on WhatsApp"}
                </button>
                {/* P1-7: SMS + the native share sheet, as their own
                  buttons — WhatsApp is no longer the only route. */}
                <button
                  type="button"
                  data-testid="sms-share"
                  className="btn btn-outline-secondary btn-lg"
                  onClick={shareSms}
                >
                  Share by SMS
                </button>
                <button
                  type="button"
                  data-testid="native-share"
                  className="btn btn-outline-secondary btn-lg"
                  onClick={shareNative}
                >
                  Share…
                </button>
                {/* Dec 4 — Move to Safari: the in-app browser is
                  destroyed on swipe-down, so a call that must
                  survive switching apps has to live in Safari. */}
                <button
                  type="button"
                  data-testid="safari-move-btn"
                  className="btn btn-outline-secondary btn-lg"
                  onClick={() => void copySafariMoveLink()}
                >
                  {safariMoveCopied ? "✓ Link copied — paste it in Safari" : "Move call to Safari"}
                </button>
                {safariMoveCopied && (
                  <div className="text-muted small mt-1" data-testid="safari-move-note">
                    Swipe this browser away first, then paste the link in Safari — the call keeps
                    running while you switch apps. Or tap the compass icon at the bottom of this
                    browser to open this page in Safari.
                  </div>
                )}
              </div>
            </div>
          </div>
          {isIOS && (
            <p className="text-muted small" data-testid="safari-hint">
              On iPhone, this in-app browser closes the call when you swipe it away — move the
              call to Safari to keep talking while you use other apps.
            </p>
          )}
          {renderHearSwitch("waiting")}
          <div className="spinner-border text-success mb-2" role="status" aria-label="Waiting" />
          <p className="fw-semibold">Waiting for the other person…</p>
          <p className="text-muted small" data-testid="same-code-note">
            Keep this screen open. The guest phone must show room <strong>{roomCode.toUpperCase()}</strong> too —
            a different code means they opened an old link; send this link again.
          </p>
          {/* Dec 5 round 4: a rejoin retrying its peer registration
            (the old registration has not expired on the server
            yet) says so — the wait is the server catching up,
            not a dead room. */}
          {rejoining && (
            <p className="text-warning fw-semibold" data-testid="rejoining-note">
              Rejoining your room — the call server still holds the old connection…
            </p>
          )}
          {reconnecting && (
            <p className="text-warning fw-semibold" data-testid="reconnecting-note">
              Connection wobbled — reconnecting…
            </p>
          )}
          <p className="text-muted small">
            They open the link, tap their language, and join. Your language:{" "}
            <strong>{myLanguageName}</strong>.
          </p>
          {/* P0-2: the mic is requested when someone joins — the
            link is created without it, so a blocked mic never
            stops the room from existing. */}
          <p className="text-muted small">
            The mic is requested when someone joins — a blocked mic won&apos;t stop the call
            from starting.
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
        </div>
      )}

      {screen === "calling" && (
        <div className={`jt-call-shell jt-call-shell-live${callState === "connected" ? " jt-connected" : ""}`}>
        <div className="jt-call-inner jt-call-inner-wide">
        <div className="d-lg-flex gap-3 align-items-start jt-call-row">
          <div onClick={retryAudioOnTap} className="flex-grow-1 jt-call-column" style={{ minWidth: 0 }}>
          {/* Dec 10 (phone-test-3, reference layout): the call
            header — title + LIVE pill + timer + info. The timer
            is NOT in the reference (deviation, kept: the call
            length is the only in-call clock and the ended screen
            deliberately shows no duration). */}
          <header className="ref-call-header">
            <span className="ref-lang-icon" aria-hidden="true">
              <span className="ref-lang-icon-a">A</span>
              <span className="ref-lang-icon-hi">अ</span>
            </span>
            <h1 className="ref-call-title">Live Translation Call</h1>
            <span
              className={`badge fs-6 ${livePill.cls}`}
              title="Live"
            >
              {/* Dec 10 (phone-test-3): the header pill is the
                reference's short "LIVE" — the old long status
                ("Listening via V4 · …", ~280px) crushed the title
                to 0px and pushed the info button 36px past the
                390px edge. The detail lives in the status row
                directly under the header (data-testid="live-pill"),
                the diagnostics line and the status banner. */}
              {reconnecting ? "Reconnecting…" : "LIVE"}
            </span>
            <span className="fw-bold" data-testid="timer">
              {formatElapsed(elapsed)}
            </span>
            <button
              type="button"
              className="ref-info-btn"
              data-testid="call-info-btn"
              aria-label="Call info"
              aria-expanded={infoOpen}
              onClick={() => setInfoOpen((v) => !v)}
            >
              i
            </button>
          </header>
          {/* Dec 10 (phone-test-3 regression fix): the dynamic
            live-translation status pill, as its own slim row
            directly under the reference header. The header's
            LIVE badge is the reference's static mark; this row
            carries the live status text the suite and the user
            rely on ("Translating (Ns)", "Original audio only —
            translation unavailable", "Take turns", "Hear
            translation", "Listening via V4 · Transcribe Live",
            "Translation via fallback") with the same tone class
            and the same 5-tap diagnostics handler. One-line
            deviation from the reference mockup: the 390px header
            row cannot hold the ~280px status text, so the status
            gets its own row instead of crushing the title. */}
          <div
            className="ref-live-status-row"
            data-testid="live-pill"
            onClick={onLivePillTap}
            title="Tap 5 times to show diagnostics"
          >
            <span className={`badge ${livePill.cls}`}>{livePill.label}</span>
          </div>
          {voiceMode !== "call" && (
            <div className="text-muted small" data-testid="engine-label">
              {engineUi === "gemini4"
                ? GEMINI4_ENGINE_LABEL
                : engineUi === "paused"
                  ? primaryPeerCode && myLangCode === primaryPeerCode
                    ? "Same language — no translation needed"
                    : primaryEngine !== "gemini4"
                      ? "Translation paused — the backup engine covers Hindi, Telugu, Gujarati and English only"
                      : GEMINI4_PAUSED_LABEL
                  : engineUi === "fallback"
                    ? `${FALLBACK_ENGINE_LABEL} — Gemini 4 unavailable`
                    : FALLBACK_ENGINE_LABEL}
            </div>
          )}
          {jtceOn(jtceMode) && (
            <div className="jtce-marker-pill" data-testid="jtce-vnext-marker" data-jtce-talk-surface="true">
              <span>
                {jtceMode === "speaker" ? JTCE_SPEAKER_MARKER : JTCE_BUILD_MARKER}
                {jtcePill ? ` · ${jtcePill}` : ""}
                {jtceGeneration ? ` · gen ${generationShortHash(jtceGeneration)}` : ""}
                {jtceDiagLine ? ` · ${jtceDiagLine.replace(/^JTCE vNext · /, "")}` : ""}
              </span>
              <button
                type="button"
                className="jtce-same-room-btn"
                data-testid="jtce-same-room"
                aria-pressed={jtceSameRoom}
                onClick={() => {
                  const next = !jtceSameRoomRef.current;
                  jtceSameRoomRef.current = next;
                  setJtceSameRoom(next);
                  setJtcePill(next
                    ? "Same room: one voice at a time"
                    : "Remote: voices serialized");
                }}
              >
                Same room {jtceSameRoom ? "on" : "off"}
              </button>
            </div>
          )}
          {renderHearSwitch("incall", jtceMode === "speaker")}
          {jtceOn(jtceMode) && jtceHeldLines.length > 0 && (
            <div className="jtce-held-lines" data-testid="jtce-held-lines" aria-live="polite">
              {jtceHeldLines.slice(-4).map((line, i) => (
                <div key={`${i}-${line.slice(0, 24)}`}>{line}</div>
              ))}
            </div>
          )}
          {infoOpen && (
            <div className="ref-info-card" data-testid="call-info-card">
              <div>
                Room <strong>{roomCode.toUpperCase()}</strong>
              </div>
              <div>
                Mode: <strong>{MODE_LABEL[voiceMode]}</strong>
              </div>
              <div>
                You hear <strong>{myLanguageName}</strong>
                {participantLanguageName(primaryPeerCode, cardPeerLang) ? (
                  <>
                    {" "}· They speak{" "}
                    <strong>{participantLanguageName(primaryPeerCode, cardPeerLang)}</strong>
                  </>
                ) : null}
              </div>
              <div className="text-muted small">
                {participants.length} {participants.length === 1 ? "person" : "people"} in this call
              </div>
              <div className="text-muted small" data-testid="gemini4-disclosure-call">
                {GEMINI4_DISCLOSURE}
              </div>
            </div>
          )}

          {/* P0-4: hidden by default — ?debug=1 or 5 taps on the
            live pill. The pill is the human status line. */}
          {showDiag && (
            <div className="text-muted small mb-2" data-testid="call-diag">
              {mediaLabel} • {audioLabel} • {translationLabel} • {soundLabel}
              <br />
              Heard them: {heardAny ? "yes" : "no"} • Translation spoke: {spokeAny ? "yes" : "no"} • Audio:{" "}
              {audioLocked ? "locked — tap the screen" : "unlocked"}
              <br />
              <span data-testid="call-diag-media">
                Mic: {mediaDiag.mic}
                {mediaDiag.micLabel ? ` (${mediaDiag.micLabel})` : ""} rms {mediaDiag.localRms} • RTP{" "}
                {mediaDiag.rtpBytes.toLocaleString()} (+{mediaDiag.rtpDelta.toLocaleString()}
                {mediaDiag.rtpStalled ? " · stalled" : ""}) • Rx: {mediaDiag.rxTrack} • Play: {mediaDiag.play}
                {mediaDiag.playMuted ? " (muted)" : ""}
                {participants.length > 1 ? ` • Peers: ${participants.length}/4` : ""}
              </span>
              {participants.length > 2 && (
                <>
                  <br />
                  <span data-testid="call-diag-conference">
                    Conference fan-out: {fanoutRegistryRef.current.snapshot().translated} translated turns
                    {" · "}{fanoutRegistryRef.current.snapshot().received} received turns
                    {" · "}{fanoutRegistryRef.current.snapshot().duplicatesRefused} duplicates refused
                    {" · "}voice queue {confVoiceQueueRef.current.size}
                    {takeoverSpeakersRef.current.size > 0
                      ? ` · takeover active for ${takeoverSpeakersRef.current.size} speaker(s)`
                      : ""}
                    {/* D6: honest stage labels + speaker names, sorted —
                        never raw peer ids or a queue wait dressed as
                        speech-to-voice. */}
                    {Object.entries(confLatencyRef.current.summary())
                      .sort(([a], [b]) => a.localeCompare(b))
                      .slice(0, 6)
                      .map(([k, v]) => {
                        const m = /^(.*)->(hi|te|gu|en):(partial|final|voice|fanout)$/.exec(k);
                        const speakerName =
                          participants.find((pp) => pp.id === m?.[1])?.displayName ?? "speaker";
                        const stageLabel = m ? LATENCY_STAGE_LABELS[m[3] as LatencyStage] : k;
                        return (
                          <span key={k}>
                            {" · "}{speakerName}→{m?.[2] ?? "?"} {stageLabel} p50 {v.p50}ms p95 {v.p95}ms (n={v.count}
                            {v.dropped > 0 ? `, dropped ${v.dropped}` : ""})
                          </span>
                        );
                      })}
                  </span>
                </>
              )}
              <br />
              <span data-testid="call-diag-gemini4">
                Gemini 4: {gemini4InstrRef.current.sessionsStarted} session(s) established /{" "}
                {gemini4InstrRef.current.sessionsAttempted} attempted,{" "}
                {gemini4InstrRef.current.sessionsFailed} failed,{" "}
                {gemini4InstrRef.current.rateLimited} rate-limited,{" "}
                {gemini4InstrRef.current.goAways} GoAway,{" "}
                {gemini4InstrRef.current.resumptions} resumed
                {gemini4InstrRef.current.totalTokensReported !== null
                  ? ` · tokens reported ${gemini4InstrRef.current.totalTokensReported} (all sessions, cumulative)`
                  : " · tokens not reported by server"}
                {gemini4InstrRef.current.heldInputLostMs > 0
                  ? ` · held input lost ${gemini4InstrRef.current.heldInputLostMs}ms at cap`
                  : ""}
                {gemini4InstrRef.current.heldInputRescuedMs > 0
                  ? ` · held input rescued ${gemini4InstrRef.current.heldInputRescuedMs}ms into fallback`
                  : ""}
                {gemini4InstrRef.current.observedTokensPerMinute() !== null
                  ? ` · observed ~${gemini4InstrRef.current.observedTokensPerMinute()} tokens/min`
                  : ""}
                {Object.entries(gemini4InstrRef.current.summary()).map(([k, v]) => {
                  const stage = k.split(":").pop() as keyof typeof GEMINI4_STAGE_LABELS;
                  return (
                    <span key={k}>
                      {" · "}{k.split(":")[0]} {GEMINI4_STAGE_LABELS[stage] ?? stage} p50 {v.p50}ms p95 {v.p95}ms (n={v.count})
                    </span>
                  );
                })}
              </span>
            </div>
          )}

          {/* P2-5: offline — the call cannot start or survive
            without a connection, and "Connecting…" never says why. */}
          {!isOnline && (
            <div className="alert alert-danger" role="alert" data-testid="offline-banner">
              You&apos;re offline — check your connection. The call can&apos;t connect until you&apos;re
              back online.
            </div>
          )}

          {reconnecting && (
            <div className="alert alert-warning" role="status" data-testid="reconnecting-note">
              Connection wobbled — reconnecting… The call stays up while we retry.
            </div>
          )}

          {/* Dec 9 (V5 seamless fix): Hear translation / Take
            turns entered but no turn has arrived within 10 s —
            say so instead of silence. Replaces the old
            "translation is quiet" silence: the pipeline may be
            stalled, or nobody has spoken yet — either way the
            user is told the app is listening. Lives at the TOP
            of the call screen on purpose (Dec 9 UAT flag): it
            used to sit in the alerts block below the mode
            buttons, ~300 px below the fold on a phone, so a
            user staring at a silent translated-mode call never
            saw it. Same condition, same testid — new position. */}
          {listeningEmpty && (voiceMode === "translated" || voiceMode === "moderated") && (
            <div className="alert alert-info" role="status" data-testid="listening-empty-note">
              Listening — nothing to translate yet
            </div>
          )}

          {/* Dec 9 (P3, screen lock): the wake lock could not be
            held on this browser — say so plainly. The honest
            limit: audio cannot continue while the screen is
            locked; the promise is resume on unlock (the
            survivor-side recovery + 3-minute grace), not
            background calling. Shown only when the lock failed
            or is unsupported — never when it is held. */}
          {wakeLockNote && (
            <div className="alert alert-warning" role="status" data-testid="wake-lock-note">
              {wakeLockNote}
            </div>
          )}

          {/* P2-3: one-time earphone nudge, first connect in a
            translation mode. Dismissing remembers it per device. */}
          {earphoneNudge && (
            <div
              className="position-fixed top-0 start-0 w-100 h-100 d-flex align-items-center justify-content-center"
              style={{ background: "rgba(0,0,0,0.5)", zIndex: 1050 }}
              role="dialog"
              aria-modal="true"
              aria-label="Use earphones"
              data-testid="earphone-nudge-modal"
            >
              <div className="card mx-3" style={{ maxWidth: 360 }}>
                <div className="card-body text-center">
                  <div className="fs-4 mb-2">🎧 Use earphones</div>
                  <p className="mb-3">
                    For the clearest translation, use earphones — speakerphone can echo the
                    translation back into your mic.
                  </p>
                  <button
                    type="button"
                    className="btn btn-success w-100 fw-bold"
                    onClick={dismissEarphoneNudge}
                  >
                    Got it
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Dec 3 minimize fix (honest copy): on iPhone the
            system can end the call when the app is minimized —
            the app never ends it itself, and coming back rejoins,
            but keeping the app open is the sure way to stay in
            the call. Shown on iOS only. */}
          {isIOS && (
            <p className="text-muted small mb-3" data-testid="keep-open-note">
              Keep this app open during the call — on iPhone, minimizing can end the call. If
              you leave and come back, you rejoin the same room automatically.
            </p>
          )}

          {/* Dec 10 (phone-test-3, reference layout): mode pills.
            "Live Translation" IS the Read-translation behavior
            (hear them + read the translation). Hear translation
            has no pill in the reference — it lives in Settings
            (see the sheet below the flow bar), never dropped. */}
          <div className="ref-mode-pills" role="group" aria-label="Translation mode" data-testid="voice-mode-toggle">
            <button
              type="button"
              data-testid="voice-mode-translated-pill"
              className={`ref-mode-pill${voiceMode === "translated" ? " ref-mode-pill-active" : ""}`}
              aria-pressed={voiceMode === "translated"}
              disabled={callState === "connected" && jtceMode !== "speaker"}
              title={callState === "connected" && jtceMode !== "speaker" ? "Voice mode is picked once at join and locked for this call — end and rejoin to change" : "Hear the translated voice — switch any time in this call"}
              onClick={() => setVoiceMode("translated")}
            >
              <span aria-hidden="true">🔊</span> Hear translation
            </button>
            <button
              type="button"
              data-testid="voice-mode-text"
              className={`ref-mode-pill${voiceMode === "text" ? " ref-mode-pill-active" : ""}`}
              aria-pressed={voiceMode === "text"}
              disabled={callState === "connected" && jtceMode !== "speaker"}
              title={callState === "connected" && jtceMode !== "speaker" ? "Voice mode is picked once at join and locked for this call — end and rejoin to change" : "Switch any time in this call — no rejoin needed"}
              onClick={() => setVoiceMode("text")}
            >
              <span aria-hidden="true">🎧</span> Live Translation
            </button>
            <button
              type="button"
              data-testid="voice-mode-call"
              className={`ref-mode-pill${voiceMode === "call" ? " ref-mode-pill-active" : ""}`}
              aria-pressed={voiceMode === "call"}
              disabled={callState === "connected" && jtceMode !== "speaker"}
              title={callState === "connected" && jtceMode !== "speaker" ? "Voice mode is picked once at join and locked for this call — end and rejoin to change" : "Switch any time in this call — no rejoin needed"}
              onClick={() => setVoiceMode("call")}
            >
              <span aria-hidden="true">🎤</span> Original Voice
            </button>
            <button
              type="button"
              data-testid="voice-mode-moderated"
              className={`ref-mode-pill${voiceMode === "moderated" ? " ref-mode-pill-active" : ""}`}
              aria-pressed={voiceMode === "moderated"}
              disabled={callState === "connected" && jtceMode !== "speaker"}
              title={callState === "connected" && jtceMode !== "speaker" ? "Voice mode is picked once at join and locked for this call — end and rejoin to change" : "Switch any time in this call — no rejoin needed"}
              onClick={() => setVoiceMode("moderated")}
            >
              <span aria-hidden="true">👥</span> Take Turns
            </button>
            <button
              type="button"
              data-testid="settings-btn"
              className="ref-mode-pill"
              aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen((v) => !v)}
            >
              <span aria-hidden="true">⚙️</span> Settings
            </button>
          </div>
          {!modeSynced && (
            <p className="text-muted small text-center mt-1 mb-0" data-testid="mode-syncing-note">
              Syncing the room&apos;s mode…
            </p>
          )}
          {callState === "connected" && (
            <p className="text-muted small text-center mt-1 mb-0" data-testid="mode-switch-note">
              Tap Hear translation or Original voice above to switch in this call — no rejoin needed.
            </p>
          )}
          <p className="text-muted small text-center mt-1 mb-2" data-testid="mode-description">
            {voiceMode === "call"
              ? "A plain voice call — no text, no translation."
              : voiceMode === "text"
                ? inCallNonCore
                  ? "You hear their voice and read the translation. Captions run on Gemini Live Translate for this language pair — if it's busy they pause and retry; there is no backup engine for these languages."
                  : "You hear their voice and read the translation. Use this if the spoken translation sounds off."
                : voiceMode === "translated"
                  ? "You hear just the translated voice — the raw voice is muted. Cleanest when you talk over each other."
                  : "One person speaks at a time — your mic is held while you wait, and your turn comes only after their full translation has played. You hear only the translated voice."}
          </p>

          {/* Dec 10 (reference layout): language cards — the
            other party, a swap, and me. The chevron opens a
            language menu: mine changes my listening language
            (sessions restart with the new target); theirs is a
            local correction of the peer's declared language;
            the swap exchanges both at once. */}
          <div className="ref-lang-row">
            <div className="ref-lang-card" data-testid="lang-card-peer">
              <span className="ref-flag" aria-hidden="true">
                {primaryPeerCode && !isCoreLanguageCode(primaryPeerCode)
                  ? (justTalkLanguage(primaryPeerCode)?.flag ?? "🌐")
                  : cardPeerLang
                    ? LANG_FLAG_CALL[cardPeerLang]
                    : "🌐"}
              </span>
              <span className="ref-lang-text">
                <span className="ref-lang-who">{otherCardWho}</span>
                <span className="ref-lang-name">
                  {primaryPeerCode && !isCoreLanguageCode(primaryPeerCode)
                    ? (justTalkLanguage(primaryPeerCode)?.name ?? primaryPeerCode)
                    : cardPeerLang
                      ? LANG_NAME[cardPeerLang]
                      : "…"}
                </span>
                {otherParticipant?.speaking && (
                  <span className="ref-speaking-dot" data-testid="peer-speaking-dot">
                    ● Speaking
                  </span>
                )}
              </span>
              <button
                type="button"
                className="ref-lang-chevron"
                data-testid="peer-lang-btn"
                disabled={callState === "connected" && jtceMode !== "speaker"}
                title={callState === "connected" && jtceMode !== "speaker" ? "Language is picked once at join and locked for this call" : "Change language in this call — no rejoin needed"}
                aria-label="Change their language"
                aria-expanded={langMenuOpen === "peer"}
                onClick={() => setLangMenuOpen((v) => (v === "peer" ? null : "peer"))}
              >
                ⌄
              </button>
              {langMenuOpen === "peer" && (callState !== "connected" || jtceMode === "speaker") && (
                <div className="ref-lang-menu" role="menu" aria-label="Their language">
                  {LANGS.map((l) => (
                    <button
                      key={l.code}
                      type="button"
                      role="menuitem"
                      className="ref-lang-option"
                      onClick={() => {
                        changePeerLang(l.code);
                        setLangMenuOpen(null);
                      }}
                    >
                      {LANG_FLAG_CALL[l.code]} {l.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button
              type="button"
              className="ref-swap-btn"
              data-testid="swap-lang-btn"
              aria-label="Swap languages"
              title="Swap languages"
              disabled={(callState === "connected" && jtceMode !== "speaker") || !cardPeerLang || cardPeerLang === myLang}
              onClick={swapLanguages}
            >
              ⇄
            </button>
            <div className="ref-lang-card" data-testid="lang-card-mine">
              <span className="ref-flag" aria-hidden="true">
                {isCoreLanguageCode(myLangCode)
                  ? LANG_FLAG_CALL[myLang]
                  : (justTalkLanguage(myLangCode)?.flag ?? "🌐")}
              </span>
              <span className="ref-lang-text">
                <span className="ref-lang-who">{myCardWho}</span>
                <span className="ref-lang-name">{myLanguageName}</span>
                {meParticipant?.speaking && (
                  <span className="ref-speaking-dot" data-testid="my-speaking-dot">
                    ● Speaking
                  </span>
                )}
              </span>
              <button
                type="button"
                className="ref-lang-chevron"
                data-testid="my-lang-btn"
                disabled={callState === "connected" && jtceMode !== "speaker"}
                title={callState === "connected" && jtceMode !== "speaker" ? "Language is picked once at join and locked for this call" : "Change language in this call — no rejoin needed"}
                aria-label="Change my language"
                aria-expanded={langMenuOpen === "mine"}
                onClick={() => setLangMenuOpen((v) => (v === "mine" ? null : "mine"))}
              >
                ⌄
              </button>
              {langMenuOpen === "mine" && (callState !== "connected" || jtceMode === "speaker") && (
                <div className="ref-lang-menu" role="menu" aria-label="My language">
                  {LANGS.map((l) => (
                    <button
                      key={l.code}
                      type="button"
                      role="menuitem"
                      className="ref-lang-option"
                      onClick={() => {
                        changeMyLang(l.code);
                        setLangMenuOpen(null);
                      }}
                    >
                      {LANG_FLAG_CALL[l.code]} {l.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Dec 10 (reference layout): the toggle row — the
            "Show what they said" switch (moved here from the
            transcript panel head) and the feed filter. The
            reference shows the filter as a single "Last 5
            minutes" pill; the existing All / Last 5 minutes
            control is kept (same behavior, same testids) and
            styled compact — see the fix report deviation list. */}
          <div className="ref-toggle-row">
            <label className="ref-transcription-toggle">
              <span aria-hidden="true">👁</span>
              <span>Show what they said (Transcription)</span>
              <span className="form-check form-switch mb-0 d-inline-flex align-items-center">
                <input
                  type="checkbox"
                  className="form-check-input m-0"
                  role="switch"
                  data-testid="show-original-toggle"
                  checked={showOriginal}
                  onChange={(e) => setShowOriginal(e.target.checked)}
                />
              </span>
            </label>
            {renderFeedFilterToggle()}
          </div>


          {/* Group calls (3–4 people): who is in this call (host
            + guests, with a speaking indicator per participant).
            In 1:1 the language cards above name the two parties,
            so the card stays hidden there. Peers have no names
            (no accounts) — they are Host / Guest 1 / Guest 2,
            with their language. Speaking indicator (Dec 1): a
            pulsing ring + a "Speaking…" badge on the speaker's
            tile, obvious at a glance on a phone — driven by the
            remote-audio RMS on the incoming stream (measured
            BEFORE any muting, so it works in Translated /
            Moderated even though the raw playback is muted
            there), OR the peer's own data-channel signal. Your
            own tile shows your own mic level. In Moderated mode
            the floor holder's tile also carries a "Has the floor"
            badge. */}
          {participants.length >= 2 && (
            <div className="card mb-3" data-testid="participants-list">
              <div className="card-body py-2">
                <div className="text-muted small mb-1">In this call ({participants.length}/4)</div>
                {/* P1-6: on a phone the list collapses to an avatar
                  strip — one circle per person, green ring while
                  they speak. Tap to expand the full list; desktop
                  always shows the full list. */}
                <button
                  type="button"
                  className="btn p-0 border-0 bg-transparent d-lg-none mb-1"
                  data-testid="participants-strip"
                  aria-expanded={participantsExpanded}
                  aria-label={`${participants.length} people in this call — tap for details`}
                  onClick={() => setParticipantsExpanded((v) => !v)}
                >
                  <span className="d-flex gap-2 align-items-center">
                    {participants.map((p, i) => {
                      const label = p.isMe ? "You" : p.displayName;
                      return (
                        <span
                          key={p.id}
                          className={p.awayKind === "away" ? "participant-avatar-away" : ""}
                          title={
                            p.awayKind === "away"
                              ? `${label} (stepped away)`
                              : p.awayKind === "no-audio"
                                ? `${label} (waiting for audio)`
                                : label
                          }
                        >
                          <ParticipantAvatar
                            initials={p.initials}
                            color={p.color}
                            speaking={p.speaking}
                            size={36}
                            testId={`participant-avatar-${i}`}
                          />
                        </span>
                      );
                    })}
                    <span className="text-muted small">
                      {participantsExpanded ? "Hide details" : "Tap for details"}
                    </span>
                  </span>
                </button>
                <div className={participantsExpanded ? "" : "d-none d-lg-block"}>
                {participants.map((p, i) => {
                  const label = p.isMe ? "You" : p.displayName;
                  return (
                    <div
                      key={p.id}
                      className="d-flex justify-content-between align-items-center small py-1"
                      data-testid={`participant-row-${i}`}
                    >
                      <span className="d-flex align-items-center gap-2">
                        <ParticipantAvatar
                          initials={p.initials}
                          color={p.color}
                          speaking={p.speaking}
                          size={30}
                        />
                        <span>
                          {label}
                          {participantLanguageName(p.langCode, p.lang)
                            ? ` — ${participantLanguageName(p.langCode, p.lang)}`
                            : ""}
                          {p.isHost && !p.name ? " (Host)" : ""}
                          {p.muted ? " · Muted" : ""}
                        </span>
                      </span>
                      <span className="d-flex align-items-center gap-1">
                        {voiceMode === "moderated" && p.hasFloor && (
                          <span className="badge text-bg-warning" data-testid={`participant-floor-${i}`}>
                            Has the floor
                          </span>
                        )}
                        {/* Dec 5: an away peer is badged on their
                          row — before this a stepped-away peer
                          looked identical to a joined one, and the
                          head count read as a phantom third
                          person. Dec 5 follow-up: the badge names
                          the state — a peer whose audio never
                          arrived reads "Waiting for audio", not
                          "Away". */}
                        {p.awayKind === "away" && (
                          <span className="badge text-bg-secondary" data-testid={`participant-away-${i}`}>
                            Away
                          </span>
                        )}
                        {p.awayKind === "no-audio" && (
                          <span className="badge text-bg-secondary" data-testid={`participant-away-${i}`}>
                            Waiting for audio
                          </span>
                        )}
                        {p.speaking ? (
                          <span className="badge text-bg-success" data-testid={`participant-speaking-${i}`}>
                            Speaking…
                          </span>
                        ) : (
                          <span className="text-muted" data-testid={`participant-speaking-${i}`}>
                            ○
                          </span>
                        )}
                        {meParticipant?.isHost && !p.isMe && !p.muted && (
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-secondary"
                            aria-label={`Ask ${label} to mute`}
                            data-testid={`host-mute-${i}`}
                            onClick={() => {
                              if (!canHostControl(confParticipants(), myPeerIdRef.current, "mute-request", p.id)) return;
                              sendToAllDataConns({
                                type: "host-control",
                                action: "mute-request",
                                from: myPeerIdRef.current ?? "",
                                target: p.id,
                                at: Date.now(),
                              });
                              setHostNotice(`Asked ${label} to mute.`);
                            }}
                          >
                            Ask to mute
                          </button>
                        )}
                      </span>
                    </div>
                  );
                })}
                {meParticipant?.isHost && (
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-danger mt-2"
                    aria-label="End call for everyone"
                    data-testid="host-end-all-btn"
                    onClick={() => {
                      if (!canHostControl(confParticipants(), myPeerIdRef.current, "end-for-all")) return;
                      sendToAllDataConns({
                        type: "host-control",
                        action: "end-for-all",
                        from: myPeerIdRef.current ?? "",
                        at: Date.now(),
                      });
                      endCall("You ended the call for everyone.", { endForAll: true });
                    }}
                  >
                    End call for everyone
                  </button>
                )}
                </div>
              </div>
            </div>
          )}

          {/* Dec 10 (phone-test-3 regression fix): the away note
            lives OUTSIDE the group-only participants card above.
            The reference rebuild gated that card on
            participants.length > 2 ("in 1:1 the language cards
            name the two parties"), which silently hid the note
            in 1:1 calls — a backgrounded peer in a 1:1 call
            then showed nothing at all (1r). The LIST stays
            group-only; the NOTE renders whenever anyone is away,
            1:1 or group. Dec 3 minimize fix: a peer who
            backgrounded the app (minimize, WhatsApp share) is
            marked away until they come back — their socket may
            be dead, but the call is waiting for them (3-minute
            grace), not ended. Dec 5 follow-up: the note names
            the state — a peer whose audio never arrived is
            "waiting for audio", not "stepped away". */}
          {(() => {
            const stepped = participants
              .filter((p) => p.awayKind === "away")
              .map((p) => peerLabel(p.id));
            const waiting = participants
              .filter((p) => p.awayKind === "no-audio")
              .map((p) => peerLabel(p.id));
            if (stepped.length === 0 && waiting.length === 0) return null;
            return (
              <div className="text-muted small mt-1" data-testid="away-note">
                {stepped.length > 0 && (
                  <div>
                    {stepped.join(", ")} stepped away — waiting for them to come back…
                  </div>
                )}
                {waiting.length > 0 && (
                  <div>{waiting.join(", ")} — waiting for audio…</div>
                )}
              </div>
            );
          })()}

          {/* In-call invite (user, Dec 1): add someone to the LIVE
            call instead of sending links beforehand and waiting.
            Any participant can invite — not host-only. The room
            code is on screen so it can be read out loud; the
            button shares the joiner link (never ?host=1). At 4/4
            the call is full and the button is disabled. The
            pre-call share on the waiting screen is untouched. */}
          {/* Dec 9 (P2, side-by-side): the transcript panel —
            the call's dominant region. It replaces the
            translation card (big caption + 240px history
            strip), the desktop side panel and the phone
            slide-over drawer: one rendering, one store. The
            panel shows the Call-only copy in Call-only mode. */}
          {renderTranscriptPanel()}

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

          {/* Dec 6: a cloud leg failed and a later leg is serving
            the turn — said plainly, gone after 8 s. The outage
            died silently leg by leg with nothing on screen. */}
          {legNotice && (
            <div
              className="alert alert-info d-flex justify-content-between align-items-center"
              role="status"
              data-testid="fallback-leg-note"
            >
              <span className="fw-semibold">{legNotice}</span>
              <button
                type="button"
                className="btn-close"
                aria-label="Dismiss"
                onClick={() => {
                  if (legNoticeTimerRef.current) {
                    clearTimeout(legNoticeTimerRef.current);
                    legNoticeTimerRef.current = null;
                  }
                  setLegNotice(null);
                }}
              />
            </div>
          )}

          {/* Conversation repair (Dec 2): a peer asked me to
            repeat a turn — a small notice only, gone after 6 s.
            It interrupts nothing: no mute, no replay, no mic
            change. */}
          {peerNotice && (
            <div className="alert alert-info d-flex justify-content-between align-items-center" role="status" aria-live="polite" data-testid="peer-presence-notice">
              <span className="fw-semibold">{peerNotice}</span>
              <button type="button" className="btn-close" aria-label="Dismiss" onClick={() => setPeerNotice(null)} />
            </div>
          )}
          {hostNotice && (
            <div className="alert alert-warning d-flex justify-content-between align-items-center" role="status" data-testid="host-notice">
              <span className="fw-semibold">{hostNotice}</span>
              <button type="button" className="btn-close" aria-label="Dismiss" onClick={() => setHostNotice(null)} />
            </div>
          )}
          {clarifyNotice && (
            <div
              className="alert alert-info d-flex justify-content-between align-items-center"
              role="status"
              data-testid="clarify-notice"
            >
              <span className="fw-semibold">{clarifyNotice}</span>
              <button
                type="button"
                className="btn-close"
                aria-label="Dismiss"
                onClick={() => {
                  if (clarifyNoticeTimerRef.current) {
                    clearTimeout(clarifyNoticeTimerRef.current);
                    clarifyNoticeTimerRef.current = null;
                  }
                  setClarifyNotice(null);
                }}
              />
            </div>
          )}

          {/* P0-3: the joiner is retrying to reach the room — the
            host may still be creating it. */}
          {joinRetry > 0 && (
            <div className="alert alert-info" role="status" data-testid="still-finding-room-note">
              Still finding the room… (attempt {joinRetry} of 4) — if the code is wrong this stops with a plain message in a few seconds. — you are <strong>not in the call yet</strong>.
              This phone is joining room <strong>{roomCode.toUpperCase()}</strong>; the host screen must show the same code.
              If theirs differs, this is an old link — open the host&apos;s newest link.
            </div>
          )}

          {/* Dec 11 hold fix round 2 (D7): exactly ONE failure
            message. The old stack showed the retrying note +
            chain-dead card + live-error card + status banner
            all saying translation stopped. Now: chain-dead
            (priority) OR live-error (with retry count folded
            in), and the status banner below hides in failure
            state — the alert IS the banner, with the Retry. */}
          {/* Dec 5: every input engine is dead — say so in plain
            words, with the cause and a Retry. Before this the
            modes went silently dead (Dec 5 call: Groq 502 x3,
            then Web Speech "service-not-allowed", and nothing on
            screen said the modes had stopped listening). The
            Live card above only shows when liveFailed is set —
            in Text only Live never runs, so no card showed at
            all. Retry restarts the whole chain (Groq first in
            Text only, Live first in the spoken modes).
            Dec 6 UAT: the banner names the step that died —
            "Transcription stopped" when transcribe failed (the
            translate chain never ran), "Translation stopped"
            when the translate chain failed. The transcribe
            variants name Groq + Gemini only — ERNIE is a
            translate leg and never runs on a transcribe failure. */}
          {chainDead && voiceMode !== "call" && (
            <div className="alert alert-danger" role="alert" data-testid="chain-dead-note">
              {chainDeadStep === "transcribe"
                ? chainDead === "service-unavailable"
                  ? "Transcription stopped — this browser's speech service isn't available right now, and Groq and Gemini both failed too. You're hearing their original voice now. The call itself still works."
                  : chainDead === "unsupported"
                    ? "Transcription stopped — this browser has no speech recognition, and Groq and Gemini both failed too. You're hearing their original voice now. The call itself still works."
                    : "Transcription stopped — Groq and Gemini both failed, and this browser's speech service isn't available. You're hearing their original voice now. The call itself still works."
                : chainDead === "service-unavailable"
                  ? "Translation stopped — this browser's speech service isn't available right now, and Groq, ERNIE and Gemini all failed too. You're hearing their original voice now. The call itself still works."
                  : chainDead === "unsupported"
                    ? "Translation stopped — this browser has no speech recognition, and Groq, ERNIE and Gemini all failed too. You're hearing their original voice now. The call itself still works."
                    : "Translation stopped — Groq, ERNIE and Gemini all failed, and this browser's speech service isn't available. You're hearing their original voice now. The call itself still works."}{" "}
              <button
                type="button"
                data-testid="retry-translation-chain"
                className="btn btn-sm btn-danger ms-1"
                onClick={retryTranslation}
              >
                Retry translation
              </button>
            </div>
          )}

          {liveFailed && !chainDead && voiceMode !== "call" && (
            <div className="alert alert-warning" role="alert" data-testid="live-error">
              {liveFailed === "no-key"
                ? voiceMode === "translated" || voiceMode === "moderated"
                  ? "Translation is not set up on this site yet — in this mode you won't hear the other person's words at all (the raw voice is muted by design). Switch to Original voice to talk without translation."
                  : "Translation is not set up on this site yet — the call itself still works, but you will hear the other person untranslated."
                : liveFailed === "rate-limited"
                  ? "The free translation tier is busy right now. The call continues — tap Retry to restart translation."
                  : "Translation dropped. The call continues — tap Retry to restart translation."}
              {liveRetryCount > 0 ? ` Retrying (${liveRetryCount}/3).` : ""}{" "}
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

          {/* Dec 6 UAT: their voice has gone quiet in Original
            voice / Text only — they may have stepped away or
            their app went to the background. The call is still
            connected; the note clears when their sound returns. */}
          {remoteQuiet && !rawFallback && !liveFailed && !chainDead && (voiceMode === "call" || voiceMode === "text") && (
            <div
              className="alert alert-info d-flex justify-content-between align-items-center"
              role="status"
              data-testid="remote-quiet-note"
            >
              <span>
                Their voice has gone quiet — they may have stepped away or their app went to the
                background. The call is still connected.
              </span>
              <button
                type="button"
                className="btn-close"
                aria-label="Dismiss"
                onClick={() => {
                  remoteQuietDismissedRef.current = true;
                  remoteQuietRef.current = false;
                  setRemoteQuiet(false);
                }}
              />
            </div>
          )}

          {/* P1-1: speakerphone echo suspected (mic reads live,
            nothing audible leaves it) — Take turns is built for
            this. One tap switches; the × dismisses for this call. */}
          {echoSuggest && voiceMode !== "moderated" && (
            <div className="alert alert-info d-flex justify-content-between align-items-center" role="status" data-testid="echo-suggest-note">
              <span>
                <span className="fw-bold">Your mic sounds very quiet</span> — speakerphone echo can
                do this. <span className="fw-bold">Take turns</span> works better on speakerphone.
                <button
                  type="button"
                  className="btn btn-sm btn-info ms-2 fw-bold"
                  disabled={callState === "connected" && jtceMode !== "speaker"}
                  title={callState === "connected" && jtceMode !== "speaker" ? "Voice mode is picked once at join and locked for this call — end and rejoin to change" : "Switch any time in this call — no rejoin needed"}
                  onClick={() => {
                    setEchoSuggest(false);
                    setVoiceMode("moderated");
                  }}
                >
                  Switch to Take turns
                </button>
              </span>
              <button
                type="button"
                className="btn-close"
                aria-label="Dismiss"
                onClick={() => setEchoSuggest(false)}
              />
            </div>
          )}

          {/* P0-2: the call is up but this phone has no mic — the
            user hears the other side but cannot be heard. Retry
            re-requests the mic and re-dials with it. */}
          {micMissing && (
            <div className="alert alert-warning" role="alert" data-testid="mic-missing-note">
              <div className="fw-bold">They can&apos;t hear you — the mic is blocked.</div>
              <div>
                You can still hear them. Check the mic permission in your browser settings, or
                try again.
              </div>
              <div className="mt-2">
                <button type="button" className="btn btn-warning btn-sm fw-bold" onClick={() => void retryMic()}>
                  Try the mic again
                </button>
              </div>
            </div>
          )}

          {/* Dec 11 hold round: the quiet state renders in the
              single derived status banner below — no second,
              contradicting note. data-testid kept on the banner. */}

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
                  <div className="fs-3 fw-bold">
                    🎙️{" "}
                    {participants.length > 2 && floorHolderRef.current
                      ? `${participantLanguageName(participants.find((p) => p.id === floorHolderRef.current)?.langCode, participants.find((p) => p.id === floorHolderRef.current)?.lang) ?? "Peer"} speaker is talking`
                      : "They're talking"}{" "}
                    — please wait for your turn
                  </div>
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

          {/* Dec 10 (phone-test-3, reference layout): the status
            banner — mode-reflective (the reference's fixed text
            is only true in the live/hear modes) — then the call
            controls (Mute / End / Speaker), then the flow bar.
            The old sticky bar's mode grid is gone: the pills at
            the top replaced it. Mute / End keep their testids. */}
          {statusBanner.kind !== "failed" && (
            <div className="ref-status-banner" role="status" data-testid="mode-status-banner" data-banner-kind={statusBanner.kind} {...(statusBanner.kind === "quiet" ? { "data-quiet": "true" } : {})}>
              <span className="ref-status-check" aria-hidden="true">{statusBanner.kind === "quiet" ? "◐" : "✓"}</span>
              <span>{modeBannerText}</span>
            </div>
          )}

          <div className="ref-call-controls">
            <button
              type="button"
              data-testid="mute-btn"
              className="ref-ctrl-btn"
              onClick={toggleMute}
              disabled={callState !== "connected"}
              aria-pressed={muted}
            >
              <span className={`ref-ctrl-circle${muted ? " ref-ctrl-off" : ""}`} aria-hidden="true">
                {muted ? "🔇" : "🎙️"}
              </span>
              <span className="ref-ctrl-label">{muted ? "Unmute" : "Mute"}</span>
            </button>
            <button
              type="button"
              data-testid="end-btn"
              className="ref-ctrl-btn"
              onClick={() => endCall("You ended the call.")}
            >
              <span className="ref-ctrl-circle ref-ctrl-end" aria-hidden="true">📵</span>
              <span className="ref-ctrl-label">End Call</span>
            </button>
            <button
              type="button"
              data-testid="speaker-btn"
              className="ref-ctrl-btn"
              onClick={toggleSpeaker}
              aria-pressed={speakerOn}
            >
              <span className={`ref-ctrl-circle${speakerOn ? "" : " ref-ctrl-off"}`} aria-hidden="true">
                🔊
              </span>
              <span className="ref-ctrl-label">Speaker</span>
            </button>
          </div>
          <p className="text-muted small text-center mt-2 mb-2 jt-earphones-note">
            Earphones give the clearest translation — speakerphone can echo it back.
          </p>

          <div className="ref-flow-bar">
            <span className="ref-flow-step">
              <span className="ref-flow-icon" aria-hidden="true">📞</span>
              <span>
                <strong>1. Talk</strong>
                <br />
                in your language
              </span>
            </span>
            <span className="ref-flow-arrow" aria-hidden="true">→</span>
            <span className="ref-flow-step">
              <span className="ref-flow-icon" aria-hidden="true">A अ</span>
              <span>
                <strong>2. We translate</strong>
                <br />
                instantly
              </span>
            </span>
            <span className="ref-flow-arrow" aria-hidden="true">→</span>
            <span className="ref-flow-step">
              <span className="ref-flow-icon" aria-hidden="true">📄</span>
              <span>
                <strong>3. Hear &amp; read</strong>
                <br />
                the translation live
              </span>
            </span>
          </div>

          {/* Dec 10: the in-call invite moved here (below the
            flow bar) — the reference screen ends with the flow
            bar, and the invite must not sit between the toggle
            row and the feed. Same card, same testids. */}
          <div className="card mb-3" data-testid="in-call-invite">
            <div className="card-body py-2 text-center">
              <div className="small text-muted mb-2">
                <span className="jt-invite-label">Room code </span>
                <strong data-testid="in-call-room-code">{roomCode.toUpperCase()}</strong>
                <span className="jt-invite-hint"> — tell them the code, or share the link</span>
              </div>
              <button
                type="button"
                data-testid="add-someone-btn"
                className="btn btn-outline-success w-100"
                onClick={inviteInCall}
                disabled={participants.length >= 4}
              >
                ➕ Add someone
              </button>
              {/* P1-7: invite by SMS from inside the call too —
                same pre-filled text as the waiting screen. */}
              <button
                type="button"
                data-testid="add-someone-sms-btn"
                className="btn btn-outline-secondary w-100 mt-2"
                onClick={shareSms}
                disabled={participants.length >= 4}
              >
                Invite by SMS
              </button>
              {/* Dec 4 — Move to Safari, in-call: same as the
                waiting screen — the call keeps running while the
                user switches apps, which the in-app sheet cannot
                do (it is destroyed on swipe-down). */}
              <button
                type="button"
                data-testid="safari-move-btn"
                className="btn btn-outline-secondary w-100 mt-2"
                onClick={() => void copySafariMoveLink()}
              >
                {safariMoveCopied ? "✓ Link copied — paste it in Safari" : "Move call to Safari"}
              </button>
              {safariMoveCopied && (
                <div className="text-muted small mt-1" data-testid="safari-move-note">
                  Swipe this browser away first, then paste the link in Safari — the call keeps
                  running while you switch apps.
                </div>
              )}
              {participants.length < 4 && typeof window !== "undefined" && (
                <InviteQr link={shareLink()} />
              )}
              {participants.length >= 4 && (
                <div className="text-muted small mt-1" data-testid="call-full-note">
                  Call is full (4/4)
                </div>
              )}
              {inviteShared && (
                <div className="text-success small mt-1" data-testid="invite-shared-note">
                  ✓ Link shared — they join with the link or the room code
                </div>
              )}
              {inviteCopied && (
                <div className="text-success small mt-1" data-testid="invite-copied-note">
                  ✓ Link copied — send it to them, or read out room code {roomCode.toUpperCase()}
                </div>
              )}
            </div>
          </div>

          {/* Dec 10 (reference layout): Settings sheet — Hear
            translation lives here (the reference's pill row has
            no room for it). Tapping it switches mode and closes
            the sheet. */}
          {settingsOpen && (
            <div
              className="ref-settings-sheet"
              role="dialog"
              aria-modal="true"
              aria-label="Settings"
              data-testid="settings-sheet"
              // Dec 10 (phone-test-3 regression fix): the sheet is
              // a full-screen overlay, so it covers its own toggle
              // (settings-btn) — tapping the toggle again can never
              // close it. Tapping the backdrop closes it (standard
              // modal behaviour); the ✕ button is the other way.
              onClick={(e) => {
                if (e.target === e.currentTarget) setSettingsOpen(false);
              }}
            >
              <div className="ref-settings-card">
                <div className="ref-settings-head">
                  <strong>Settings</strong>
                  <button
                    type="button"
                    className="ref-settings-close"
                    aria-label="Close settings"
                    onClick={() => setSettingsOpen(false)}
                  >
                    ✕
                  </button>
                </div>
                <p className="text-muted small mb-2">
                  Current mode: <strong>{MODE_LABEL[voiceMode]}</strong>
                </p>
                <label className="small fw-semibold" htmlFor="conf-name-edit">Your name in this call</label>
                <input
                  id="conf-name-edit"
                  type="text"
                  data-testid="name-edit-input"
                  className="form-control mb-3 conf-name-input"
                  placeholder="Your name (optional)"
                  maxLength={24}
                  value={myName}
                  onChange={(e) => setMyNameBoth(e.target.value)}
                  onBlur={() => broadcastProfileRef.current()}
                  aria-label="Your name in this call"
                />
                <button
                  type="button"
                  data-testid="voice-mode-translated"
                  className={`btn btn-sm w-100 text-start ${voiceMode === "translated" ? "btn-success" : "btn-outline-secondary"}`}
                  aria-pressed={voiceMode === "translated"}
                  disabled={callState === "connected" && jtceMode !== "speaker"}
                  title={callState === "connected" && jtceMode !== "speaker" ? "Voice mode is picked once at join and locked for this call — end and rejoin to change" : "Switch any time in this call — no rejoin needed"}
                  onClick={() => {
                    setVoiceMode("translated");
                    setSettingsOpen(false);
                  }}
                >
                  <span className="d-block fw-bold">Hear translation</span>
                  <span className="d-block small fw-normal">{MODE_HINT.translated}</span>
                </button>
                <p className="text-muted small mt-2 mb-0">
                  Hear translation speaks the translation aloud and mutes the original voice. It is
                  the cleanest mode when both sides talk at once.
                </p>
              </div>
            </div>
          )}
          </div>
          {/* Dec 9 (P2): the desktop side panel is retired —
            the transcript panel above is the full-width
            section in the main column (>=992px it becomes a
            true two-column grid). */}
        </div>
        </div>
        </div>
      )}

      {/* Dec 9 (P2): the phone slide-over drawer is retired —
        the feed is inline now (the transcript panel above);
        the 📜 Feed button and feedOpen state are gone with it. */}

      {screen === "ended" && (
        <div className="jt-call-shell">
        <div className="jt-call-inner text-center">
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
        </div>
      )}
    </main>
  );
}
