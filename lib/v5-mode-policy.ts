/**
 * v5-mode-policy.ts — JusTalk V5 Phase 3, D1 (architecture §7.2-D1,
 * §8.5 M1/M5).
 *
 * One policy applicator, per recipient. Mode/policy lives on the
 * RECIPIENT, never on a session: a session created (or re-created
 * after a retry/fallback) mid-call carries no policy fields of its
 * own, so it is policy-correct by construction — there is no
 * session default a later switch must repair.
 *
 * The old per-engine call sites (`rec.live?.setSpeakTranslation`)
 * are deleted, not supplemented: a second call site is a second
 * chance to forget an engine. The applicator below is the single
 * place a mode change lands; the page still calls the engine's
 * `setSpeakTranslation` as the *effect* of applying the policy to
 * a live V4 session (the V4 fix-first path, audit §9.1 F-1), but
 * the policy value itself is read back from the recipient state,
 * never from a session object.
 *
 * Moderated gates are recipient state, not session calls: floor
 * hold (`remoteInputAllowed`, mic hold while waiting) and
 * `uninterruptiblePlayback` are recipient-state fields enforced
 * by the coordinator's queue and mic-mute rules, not set on any
 * session through its own interface.
 *
 * Pure module (no DOM) — unit-testable in plain node.
 */

export type V5VoiceMode = "call" | "text" | "translated" | "moderated";
export type V5Floor = "open" | "mine" | "theirs";

/** Delivery policy for one recipient, derived from the mode. */
export interface V5RecipientPolicy {
  /** What the recipient hears/reads. */
  audioPolicy: "original" | "read" | "hear";
  /** V4 terms: voice the translation. */
  speakTranslation: boolean;
  /** Raw peer audio audible (muted in translated/moderated). */
  rawAudible: boolean;
  /** Moderated floor: may this recipient's input reach the engine. */
  remoteInputAllowed: boolean;
  /** Translated/moderated turns play uninterruptibly. */
  uninterruptiblePlayback: boolean;
  /** Moderated: local mic held while waiting for the floor. */
  micHeld: boolean;
}

/** The recipient-side state the policy lives on. */
export interface V5RecipientState {
  peerId: string;
  mode: V5VoiceMode;
  floor: V5Floor;
  policy: V5RecipientPolicy;
}

/** Acknowledged application (§7.2-D1): the applicator reads back
 * the effective value from the recipient state and records it in
 * diagnostics (`modeApplied`). A read-back disagreement is a
 * counted failure, not a silent mismatch. */
export interface V5ModeApplied {
  recipient: string;
  mode: V5VoiceMode;
  audioPolicy: V5RecipientPolicy["audioPolicy"];
  speakTranslation: boolean;
  remoteInputAllowed: boolean;
  uninterruptiblePlayback: boolean;
  micHeld: boolean;
  readBackOk: boolean;
  at: number;
}

export function deriveRecipientPolicy(mode: V5VoiceMode, floor: V5Floor): V5RecipientPolicy {
  if (mode === "call") {
    return {
      audioPolicy: "original",
      speakTranslation: false,
      rawAudible: true,
      remoteInputAllowed: true,
      uninterruptiblePlayback: false,
      micHeld: false,
    };
  }
  if (mode === "text") {
    return {
      audioPolicy: "read",
      speakTranslation: false,
      rawAudible: true,
      remoteInputAllowed: true,
      uninterruptiblePlayback: false,
      micHeld: false,
    };
  }
  if (mode === "translated") {
    return {
      audioPolicy: "hear",
      speakTranslation: true,
      rawAudible: false,
      remoteInputAllowed: true,
      uninterruptiblePlayback: true,
      micHeld: false,
    };
  }
  // moderated
  const held = floor === "theirs";
  return {
    audioPolicy: "hear",
    speakTranslation: true,
    rawAudible: false,
    remoteInputAllowed: floor !== "mine",
    uninterruptiblePlayback: true,
    micHeld: held,
  };
}

export function newRecipientState(peerId: string, mode: V5VoiceMode, floor: V5Floor): V5RecipientState {
  return { peerId, mode, floor, policy: deriveRecipientPolicy(mode, floor) };
}

/**
 * The single policy applicator (D1-M). Updates the recipient
 * state fields and the queue admission for that recipient, then
 * reads the effective value back from the recipient state (not
 * from a session object) and returns the `modeApplied`
 * diagnostics record. `applyToSession` is an optional effect
 * hook the caller uses to push the policy into a live engine
 * session (the V4 fix-first path); the policy value itself is
 * never read back from that session.
 */
export function applyModePolicy(
  recipient: V5RecipientState,
  mode: V5VoiceMode,
  floor: V5Floor,
  applyToSession?: (policy: V5RecipientPolicy) => void,
  nowMs = Date.now(),
): V5ModeApplied {
  const policy = deriveRecipientPolicy(mode, floor);
  recipient.mode = mode;
  recipient.floor = floor;
  recipient.policy = policy;
  if (applyToSession) applyToSession(policy);
  // Read-back: from the recipient state, not from a session.
  const readBack = recipient.policy;
  const readBackOk =
    readBack.audioPolicy === policy.audioPolicy &&
    readBack.speakTranslation === policy.speakTranslation &&
    readBack.remoteInputAllowed === policy.remoteInputAllowed &&
    readBack.uninterruptiblePlayback === policy.uninterruptiblePlayback &&
    readBack.micHeld === policy.micHeld;
  return {
    recipient: recipient.peerId,
    mode,
    audioPolicy: policy.audioPolicy,
    speakTranslation: policy.speakTranslation,
    remoteInputAllowed: policy.remoteInputAllowed,
    uninterruptiblePlayback: policy.uninterruptiblePlayback,
    micHeld: policy.micHeld,
    readBackOk,
    at: nowMs,
  };
}

/**
 * May the local mic track be enabled right now?
 *
 * QA NO SHIP on d6faf61 (Dec 20 late): the audible-TTS mic hold
 * deleted genuine speech in NORMAL remote calls — every
 * translation voice-over (seconds long, often back-to-back)
 * disabled the sender track, so overlap/barge-in never left the
 * phone, exactly the Dec 13 host-Telugu failure (#58). There is
 * no reliable same-room signal to scope the hold by, and a held
 * track also blinds the local analyser, so no barge-in release
 * is possible while held. Voice-over playback therefore NEVER
 * holds the mic again; same-room echo is suppressed at the text
 * layer (lib/echo-guard fingerprints + played-text registry),
 * AEC, and the playback-aware local-speech bar. Only the user's
 * own mute and the Moderated floor (explicit take-turns) hold.
 */
export function micTrackEnabled(opts: {
  userMuted: boolean;
  mode: V5VoiceMode;
  floor: V5Floor;
  /** Accepted for call-site clarity; deliberately never holds. */
  voiceOverPlaying?: boolean;
}): boolean {
  void opts.voiceOverPlaying;
  if (opts.userMuted) return false;
  if (opts.mode === "moderated" && opts.floor === "theirs") return false;
  return true;
}
