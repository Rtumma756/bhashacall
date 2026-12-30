/**
 * JTCE vNext — utterance envelope + identity (Dec 30, 2026).
 *
 * Pure: no DOM, no env, no provider. Unit-tested in node
 * (tests/unit/jtce-vnext-core.test.mjs).
 *
 * The inversion (AUDIT-DESIGN §2.1/§2.6): identity is minted
 * ONCE, at speech onset, by the speaker's phone —
 * `utteranceId = roomGeneration:participantId:seq`. Every
 * clause, interim, final, translation, voice claim and delivery
 * receipt keys off it. Dedupe is by ID; text similarity is a
 * diagnostic, never the dedupe key, so a genuine repeat (new
 * seq) always rows and plays.
 *
 * Legacy interop: today's receiver-side engines mint turn ids
 * per engine per phone, and turn-sync copies ride as
 * `sync-<speaker>-<turnId>`. `aliasKeyFor` folds those spellings
 * of ONE legacy utterance to one alias key WITHOUT looking at
 * text: same speaker + same base turn id = same utterance;
 * different turn id = different utterance even if the words are
 * identical. That is the strongest identity the legacy wire
 * carries; speaker-owned onset minting replaces it when the
 * capture inversion lands (see BUILD-REPORT residuals).
 */

export type JtceLang = "en" | "te" | "hi" | "gu";

export type EnvelopeKind =
  | "utterance-clause"
  | "utterance-final"
  | "playback-intent"
  | "delivery-receipt"
  | "presence"
  | "room-end";

export interface UtteranceEnvelope {
  kind: "utterance-clause" | "utterance-final";
  /** `gen:participant:seq` — minted at onset by the speaker. */
  utteranceId: string;
  roomGeneration: string;
  participantId: string;
  /** Monotonic per participant, from 1. */
  seq: number;
  /** 0-based clause within the utterance. */
  clauseSeq: number;
  /** True when this clause closes the utterance. */
  finalClause: boolean;
  speakerLang: JtceLang;
  /** Original-language text (interim or clause-final). */
  heard?: string;
  heardFinal?: boolean;
  /** Translated text for `targetLang` when already known. */
  translated?: string;
  translatedFinal?: boolean;
  targetLang?: JtceLang;
  /** Engine/leg that actually served this envelope (diag pill). */
  servedBy?: string;
  /** Speech onset on the speaker phone (epoch ms). */
  onsetAtMs?: number;
  atMs: number;
}

export interface PlaybackIntentEnvelope {
  kind: "playback-intent";
  roomGeneration: string;
  /** Phone that is about to play TTS audio. */
  participantId: string;
  utteranceId: string;
  clauseSeq: number;
  /** Exact text about to be spoken — known BEFORE first audio. */
  text: string;
  lang: JtceLang;
  /** Scheduled playback start (epoch ms, sender clock). */
  startsAtMs: number;
  /** Receiver-relative start (round 2): sender clock skew and
   *  transit delay both cancel when this is present. */
  startsInMs?: number;
  estimatedDurationMs: number;
  atMs: number;
}

export interface DeliveryReceiptEnvelope {
  kind: "delivery-receipt";
  roomGeneration: string;
  /** Listener acknowledging. */
  participantId: string;
  utteranceId: string;
  clauseSeq: number;
  renderedAtMs?: number;
  voicedAtMs?: number;
  voiceSkippedReason?: string;
  atMs: number;
}

export type PresenceState = "joined" | "away" | "left" | "ended";

export interface PresenceEnvelope {
  kind: "presence";
  roomGeneration: string;
  participantId: string;
  state: PresenceState;
  atMs: number;
}

export interface RoomEndEnvelope {
  kind: "room-end";
  roomGeneration: string;
  /** Host who ended the call for everyone. */
  participantId: string;
  atMs: number;
}

export type JtceEnvelope =
  | UtteranceEnvelope
  | PlaybackIntentEnvelope
  | DeliveryReceiptEnvelope
  | PresenceEnvelope
  | RoomEndEnvelope;

/** Mint the speaker-owned utterance identity at speech onset. */
export function mintUtteranceId(
  roomGeneration: string,
  participantId: string,
  seq: number,
): string {
  return `${roomGeneration}:${participantId}:${seq}`;
}

export interface ParsedUtteranceId {
  roomGeneration: string;
  participantId: string;
  seq: number;
}

/** Parse `gen:participant:seq`; participant ids may contain
 *  dashes but never colons (PeerJS ids are [a-z0-9-]). */
export function parseUtteranceId(id: string): ParsedUtteranceId | null {
  if (typeof id !== "string") return null;
  const parts = id.split(":");
  if (parts.length !== 3) return null;
  const [roomGeneration, participantId, seqText] = parts;
  if (!roomGeneration || !participantId) return null;
  if (!/^\d+$/.test(seqText)) return null;
  const seq = Number(seqText);
  if (!Number.isSafeInteger(seq) || seq < 1) return null;
  return { roomGeneration, participantId, seq };
}

/**
 * Per-participant onset minter. One instance per phone (own mic
 * only): seq is monotonic and never reused, so a genuine repeat
 * of identical words is a NEW utterance by construction.
 */
export class UtteranceMinter {
  private seq = 0;
  constructor(
    readonly roomGeneration: string,
    readonly participantId: string,
  ) {}
  /** Call at VAD onset, before any ASR sees audio. */
  mintAtOnset(): { utteranceId: string; seq: number } {
    this.seq += 1;
    return {
      utteranceId: mintUtteranceId(this.roomGeneration, this.participantId, this.seq),
      seq: this.seq,
    };
  }
  get lastSeq(): number {
    return this.seq;
  }
}

/**
 * Legacy alias key: fold the spellings of one legacy utterance
 * (local engine id, `sync-<speaker>-<id>` copy, fan-out copy)
 * to one key using IDENTITY ONLY — speaker + base turn id.
 * Returns null for id-less patches (identity unknown; the
 * ledger then cannot dedupe and must not guess from text).
 */
export function aliasKeyFor(speakerId: string, turnId?: string | null): string | null {
  if (!speakerId || !turnId) return null;
  let base = turnId;
  const syncPrefix = `sync-${speakerId}-`;
  if (base.startsWith(syncPrefix)) base = base.slice(syncPrefix.length);
  else if (base.startsWith("sync-")) {
    // sync-<otherSpeaker>-<id>: strip speaker segment if present.
    const rest = base.slice("sync-".length);
    const dash = rest.indexOf("-");
    // Engine ids look like v4-e1-5 / groq-3; a speaker segment
    // is a peer id (bc-...). Only strip a bc- segment.
    if (rest.startsWith("bc-") && dash > 2) {
      const secondDash = rest.indexOf("-", dash + 1);
      if (secondDash > 0) base = rest.slice(secondDash + 1);
    }
  }
  if (!base) return null;
  return `${speakerId}|${base}`;
}

const LANGS: ReadonlySet<string> = new Set(["en", "te", "hi", "gu"]);

/**
 * Schema validation for envelopes arriving off the wire.
 * Rejects malformed shapes and foreign room generations — a
 * stale link from an earlier call must never inject turns into
 * this one (AUDIT-DESIGN §2.7).
 */
export function validateEnvelope(
  raw: unknown,
  expectedGeneration?: string,
): { ok: true; envelope: JtceEnvelope } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "not-object" };
  const o = raw as Record<string, unknown>;
  const kind = o.kind;
  if (
    kind !== "utterance-clause" &&
    kind !== "utterance-final" &&
    kind !== "playback-intent" &&
    kind !== "delivery-receipt" &&
    kind !== "presence" &&
    kind !== "room-end"
  ) {
    return { ok: false, reason: "bad-kind" };
  }
  if (typeof o.roomGeneration !== "string" || !o.roomGeneration) {
    return { ok: false, reason: "bad-generation" };
  }
  if (expectedGeneration && o.roomGeneration !== expectedGeneration) {
    return { ok: false, reason: "foreign-generation" };
  }
  if (typeof o.participantId !== "string" || !o.participantId) {
    return { ok: false, reason: "bad-participant" };
  }
  if (typeof o.atMs !== "number" || !Number.isFinite(o.atMs)) {
    return { ok: false, reason: "bad-at" };
  }
  if (kind === "utterance-clause" || kind === "utterance-final") {
    if (typeof o.utteranceId !== "string") return { ok: false, reason: "bad-utterance-id" };
    const parsed = parseUtteranceId(o.utteranceId);
    if (!parsed) return { ok: false, reason: "bad-utterance-id" };
    if (parsed.roomGeneration !== o.roomGeneration) {
      return { ok: false, reason: "generation-mismatch" };
    }
    if (parsed.participantId !== o.participantId) {
      // Only the speaker's phone can mint its envelopes — a box
      // can only ever contain its owner's utterances.
      return { ok: false, reason: "speaker-mismatch" };
    }
    if (o.seq !== parsed.seq) return { ok: false, reason: "seq-mismatch" };
    if (typeof o.clauseSeq !== "number" || !Number.isInteger(o.clauseSeq) || o.clauseSeq < 0) {
      return { ok: false, reason: "bad-clause-seq" };
    }
    if (typeof o.speakerLang !== "string" || !LANGS.has(o.speakerLang)) {
      return { ok: false, reason: "bad-speaker-lang" };
    }
    if (o.heard !== undefined && typeof o.heard !== "string") {
      return { ok: false, reason: "bad-heard" };
    }
    if (o.translated !== undefined && typeof o.translated !== "string") {
      return { ok: false, reason: "bad-translated" };
    }
    if (o.targetLang !== undefined && (typeof o.targetLang !== "string" || !LANGS.has(o.targetLang))) {
      return { ok: false, reason: "bad-target-lang" };
    }
    if (typeof o.finalClause !== "boolean") return { ok: false, reason: "bad-final-clause" };
    if (kind === "utterance-final" && o.finalClause !== true) {
      return { ok: false, reason: "final-not-final-clause" };
    }
    for (const key of ["heardFinal", "translatedFinal"] as const) {
      if (o[key] !== undefined && typeof o[key] !== "boolean") {
        return { ok: false, reason: `bad-${key}` };
      }
    }
    if (o.onsetAtMs !== undefined && (typeof o.onsetAtMs !== "number" || !Number.isFinite(o.onsetAtMs))) {
      return { ok: false, reason: "bad-onset" };
    }
  }
  if (kind === "playback-intent") {
    if (typeof o.text !== "string" || !o.text.trim()) return { ok: false, reason: "bad-text" };
    if (typeof o.startsAtMs !== "number" || !Number.isFinite(o.startsAtMs)) {
      return { ok: false, reason: "bad-starts-at" };
    }
    if (typeof o.lang !== "string" || !LANGS.has(o.lang)) return { ok: false, reason: "bad-lang" };
    if (typeof o.clauseSeq !== "number" || !Number.isInteger(o.clauseSeq) || o.clauseSeq < 0) {
      return { ok: false, reason: "bad-clause-seq" };
    }
    if (
      typeof o.estimatedDurationMs !== "number" ||
      !Number.isFinite(o.estimatedDurationMs) || o.estimatedDurationMs < 0
    ) {
      return { ok: false, reason: "bad-duration" };
    }
    if (typeof o.utteranceId !== "string" || !o.utteranceId) {
      return { ok: false, reason: "bad-utterance-id" };
    }
  }
  if (kind === "delivery-receipt") {
    if (typeof o.utteranceId !== "string" || !o.utteranceId) {
      return { ok: false, reason: "bad-utterance-id" };
    }
    if (typeof o.clauseSeq !== "number" || !Number.isInteger(o.clauseSeq) || o.clauseSeq < 0) {
      return { ok: false, reason: "bad-clause-seq" };
    }
  }
  if (kind === "presence") {
    if (
      o.state !== "joined" && o.state !== "away" &&
      o.state !== "left" && o.state !== "ended"
    ) {
      return { ok: false, reason: "bad-presence-state" };
    }
  }
  return { ok: true, envelope: raw as JtceEnvelope };
}

/** Total order for clauses: (participant, seq, clauseSeq). */
export function compareUtteranceOrder(
  a: { participantId: string; seq: number; clauseSeq: number },
  b: { participantId: string; seq: number; clauseSeq: number },
): number {
  if (a.participantId !== b.participantId) {
    return a.participantId < b.participantId ? -1 : 1;
  }
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.clauseSeq - b.clauseSeq;
}
