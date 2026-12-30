/**
 * JTCE vNext — single-writer utterance ledger (Dec 30, 2026).
 *
 * Pure: no DOM, no env, no provider. Unit-tested in node.
 *
 * One reducer is the ONLY writer of utterance state on a phone
 * (AUDIT-DESIGN §2.6). Engines never write UI state directly;
 * they emit candidate envelopes/patches and the ledger commits,
 * holds, retracts or drops-as-duplicate with a reason code.
 *
 * Invariants enforced here:
 *  - Same envelope applied twice = no-op (dedupe by ID).
 *  - Genuine repeat (new seq / new legacy turn id) always rows,
 *    even with identical words — text is never the dedupe key.
 *  - Interim text is monotonic: shown words never shrink, swap
 *    or rewrite; a final replaces the interim in place once,
 *    and a truncated translated final keeps the fuller shown
 *    translation.
 *  - Exactly one voice claim per (utterance, clause, listener
 *    language); a failed TTS releases it, a sounded one doesn't.
 *  - Retract only pre-commit, or force (echo/no-speech rows
 *    that were never the speaker's turn). Retracted ids are
 *    tombstoned: late copies cannot resurrect the row.
 *  - Room-end tombstones the generation: later utterance
 *    envelopes are rejected, never auto-rejoined.
 *  - Anti-entropy: `missingSince(vector)` replays committed
 *    clause finals a rejoiner has not seen.
 */

import {
  aliasKeyFor,
  validateEnvelope,
  type DeliveryReceiptEnvelope,
  type JtceEnvelope,
  type JtceLang,
  type PresenceState,
  type UtteranceEnvelope,
} from "./envelope";

export type LedgerAction =
  | "commit"
  | "update"
  | "duplicate"
  | "hold"
  | "retract"
  | "reject"
  | "unidentified";

export interface LedgerVerdict {
  action: LedgerAction;
  utteranceId?: string;
  reason?: string;
  /** Monotonic text the UI must show (fix round 1): the funnel
   *  rewrites the patch to these, so a truncated final or a
   *  bundled interim revision can never shrink/shake screen. */
  shownHeard?: string;
  shownTranslated?: string;
  /** Side withheld (revision/transliteration): keep prior UI. */
  heardWithheld?: boolean;
  translatedWithheld?: boolean;
  correction?: boolean;
  /** Tester R1 M5: heard correction invalidated the stale
   *  translation — caller must clear/retranslate, never show
   *  the old translation as final. */
  translatedInvalidated?: boolean;
  needsRetranslate?: boolean;
  /** Tester R1 M6 / Boost provisional: revision text shown
   *  labelled provisional only; committed text unchanged. */
  provisionalHeard?: string;
  provisionalTranslated?: string;
}

/** Serializable anti-entropy replay entry (envelope or legacy
 *  patch or tombstone), gap-safe by per-speaker seq sets. */
export type ReplayEntry =
  | { kind: "envelope"; envelope: UtteranceEnvelope }
  | {
      kind: "legacy";
      speakerId: string;
      turnId: string;
      seq: number;
      heard?: string;
      heardFinal?: boolean;
      translated?: string;
      translatedFinal?: boolean;
      speakerLang?: JtceLang;
      targetLang?: JtceLang;
      servedBy?: string;
      atMs: number;
    }
  | { kind: "tombstone"; utteranceId: string; speakerId: string; seq: number; reason: string };

export interface LedgerClause {
  clauseSeq: number;
  heard: string;
  heardFinal: boolean;
  translated: string;
  translatedFinal: boolean;
  /** Monotonic shown interim (heard side). */
  shownHeard: string;
  /** Monotonic shown translation; never shrinks. */
  shownTranslated: string;
  servedBy?: string;
  firstSeenAtMs: number;
  heardFinalAtMs?: number;
  translatedFinalAtMs?: number;
}

export interface LedgerUtterance {
  utteranceId: string;
  participantId: string;
  seq: number;
  speakerLang?: JtceLang;
  clauses: Map<number, LedgerClause>;
  committed: boolean;
  heldReason?: string;
  retractedReason?: string;
  onsetAtMs?: number;
  firstSeenAtMs: number;
  /** Legacy alias keys folded into this utterance. */
  aliases: Set<string>;
}

const SCRIPT_RANGES: Record<JtceLang, RegExp> = {
  en: /[A-Za-z]/,
  te: /[\u0C00-\u0C7F]/,
  hi: /[\u0900-\u097F]/,
  gu: /[\u0A80-\u0AFF]/,
};
const ROMANISED_MARKERS =
  /\b(nenu|meeru|undi|cheppandi|avunu|kaadu|enti|ela|ekkada|chala|bagundi|main|hai|nahi|kya|aap|mujhe|hu|nathi|kem|cho|tame)\b/gi;

/** Transliteration is a failure, never shown as translation:
 *  target te/hi/gu must carry target script; target en must
 *  not be Indic script or romanised source words. */
export function isTransliteration(
  translated: string,
  targetLang?: JtceLang,
  sourceLang?: JtceLang,
): boolean {
  if (!targetLang || !translated.trim()) return false;
  const text = translated.trim();
  if (targetLang !== "en") {
    return !SCRIPT_RANGES[targetLang].test(text) && /[A-Za-z]{3,}/.test(text);
  }
  if (/[\u0C00-\u0C7F\u0900-\u097F\u0A80-\u0AFF]/.test(text)) return true;
  if (sourceLang && sourceLang !== "en") {
    const markers = text.match(ROMANISED_MARKERS)?.length ?? 0;
    const words = text.split(/\s+/).filter(Boolean).length;
    if (markers >= 2 && markers >= words / 3) return true;
  }
  return false;
}

function norm(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ").replace(/[.!?…]+$/u, "");
}

/**
 * Monotonic interim merge: the shown prefix is never rewritten.
 * Accept `next` only if it extends (or equals) what is shown,
 * comparing on normalized words; otherwise keep shown. A final
 * is handled by the caller (replaces once).
 */
export function mergeInterim(shown: string, next: string): string {
  const nextTrim = next.trim();
  if (!nextTrim) return shown;
  if (!shown) return nextTrim;
  const shownNorm = norm(shown);
  const nextNorm = norm(nextTrim);
  if (nextNorm === shownNorm) return shown;
  if (nextNorm.startsWith(shownNorm)) return nextTrim;
  // Revision of earlier words: wait for clause-final; the
  // screen never shakes, swaps or shrinks shown text.
  return shown;
}

export class JtceLedger {
  readonly roomGeneration: string;
  private utterances = new Map<string, LedgerUtterance>();
  private aliasIndex = new Map<string, string>();
  private voiceClaims = new Set<string>();
  private voicedClaims = new Set<string>();
  private receipts = new Map<string, DeliveryReceiptEnvelope>();
  private presence = new Map<string, PresenceState>();
  private replayLog: ReplayEntry[] = [];
  private legacySeq = new Map<string, number>();
  private tombstones = new Set<string>();
  private presenceJoinedAt = new Map<string, number>();
  private idlessOpen = new Map<string, string>();
  private idlessFinals = new Map<string, number>();
  private idlessCounter = 0;
  private ended = false;

  counters = {
    applied: 0,
    commits: 0,
    updates: 0,
    duplicatesDropped: 0,
    holds: 0,
    retracts: 0,
    rejects: 0,
    unidentified: 0,
    voiceClaimsGranted: 0,
    voiceClaimsDenied: 0,
    receipts: 0,
    corrections: 0,
    transliterationHeld: 0,
  };

  constructor(roomGeneration: string) {
    this.roomGeneration = roomGeneration;
  }

  get roomEnded(): boolean {
    return this.ended;
  }

  private ensureUtterance(
    utteranceId: string,
    participantId: string,
    seq: number,
    atMs: number,
    speakerLang?: JtceLang,
    onsetAtMs?: number,
  ): { utt: LedgerUtterance; created: boolean } {
    let utt = this.utterances.get(utteranceId);
    if (utt) {
      if (speakerLang && !utt.speakerLang) utt.speakerLang = speakerLang;
      if (onsetAtMs && !utt.onsetAtMs) utt.onsetAtMs = onsetAtMs;
      return { utt, created: false };
    }
    utt = {
      utteranceId,
      participantId,
      seq,
      speakerLang,
      clauses: new Map(),
      committed: false,
      onsetAtMs,
      firstSeenAtMs: atMs,
      aliases: new Set(),
    };
    this.utterances.set(utteranceId, utt);
    return { utt, created: true };
  }

  private ensureClause(utt: LedgerUtterance, clauseSeq: number, atMs: number): LedgerClause {
    let clause = utt.clauses.get(clauseSeq);
    if (!clause) {
      clause = {
        clauseSeq,
        heard: "",
        heardFinal: false,
        translated: "",
        translatedFinal: false,
        shownHeard: "",
        shownTranslated: "",
        firstSeenAtMs: atMs,
      };
      utt.clauses.set(clauseSeq, clause);
    }
    return clause;
  }

  /**
   * Apply one clause's heard/translated sides. Returns whether
   * anything new landed, or the patch was wholly duplicate.
   */
  private applySides(
    clause: LedgerClause,
    sides: {
      heard?: string;
      heardFinal?: boolean;
      translated?: string;
      translatedFinal?: boolean;
      servedBy?: string;
      speakerLang?: JtceLang;
      targetLang?: JtceLang;
    },
    atMs: number,
  ): {
    result: "new" | "duplicate";
    correction: boolean;
    heardWithheld: boolean;
    translatedWithheld: boolean;
    translatedInvalidated: boolean;
    provisionalHeard?: string;
    provisionalTranslated?: string;
  } {
    let changed = false;
    let correction = false;
    let heardWithheld = false;
    let translatedWithheld = false;
    let translatedInvalidated = false;
    let provisionalHeard: string | undefined;
    let provisionalTranslated: string | undefined;
    if (sides.servedBy && clause.servedBy !== sides.servedBy) {
      clause.servedBy = sides.servedBy;
    }
    if (sides.heard !== undefined && sides.heard.trim()) {
      if (clause.heardFinal) {
        if (norm(sides.heard) === norm(clause.heard)) {
          // exact copy of a closed side: duplicate
        } else if (sides.heardFinal) {
          // Correction final under the same identity (fix
          // round 1: gate 15 -> 50): the corrected words win,
          // a wrong number must not stay on screen.
          clause.heard = sides.heard.trim();
          clause.shownHeard = clause.heard;
          clause.heardFinalAtMs = atMs;
          changed = true;
          correction = true;
          // M5: stale translation must not survive as final.
          // A bundled NEW translation in the same patch may
          // replace it below; a bundled copy of the old one
          // is invalidated with it.
          if (clause.translatedFinal && clause.translated &&
              (!sides.translated?.trim() ||
               norm(sides.translated) === norm(clause.translated))) {
            clause.translated = "";
            clause.shownTranslated = "";
            clause.translatedFinal = false;
            clause.translatedFinalAtMs = undefined;
            translatedInvalidated = true;
          }
        } else {
          heardWithheld = true; // late interim after final
        }
      } else if (sides.heardFinal) {
        clause.heard = sides.heard.trim();
        clause.shownHeard = clause.heard;
        clause.heardFinal = true;
        clause.heardFinalAtMs = atMs;
        changed = true;
      } else {
        const merged = mergeInterim(clause.shownHeard, sides.heard);
        if (merged !== clause.shownHeard) {
          clause.shownHeard = merged;
          clause.heard = merged;
          changed = true;
        } else if (norm(sides.heard) !== norm(clause.shownHeard)) {
          heardWithheld = true; // revision waits for final
          provisionalHeard = sides.heard.trim();
        }
      }
    }
    if (sides.translated !== undefined && sides.translated.trim()) {
      if (isTransliteration(sides.translated, sides.targetLang, sides.speakerLang)) {
        translatedWithheld = true;
        this.counters.transliterationHeld += 1;
      } else if (clause.translatedFinal) {
        if (norm(sides.translated) === norm(clause.translated)) {
          // exact copy
        } else if (
          sides.translatedFinal &&
          !(
            clause.shownTranslated &&
            norm(sides.translated).length < norm(clause.shownTranslated).length * 0.6 &&
            norm(clause.shownTranslated).startsWith(norm(sides.translated))
          )
        ) {
          clause.translated = sides.translated.trim();
          clause.shownTranslated = clause.translated;
          clause.translatedFinalAtMs = atMs;
          changed = true;
          correction = true;
        } else {
          translatedWithheld = true; // truncated copy never shrinks
        }
      } else if (sides.translatedFinal) {
        const finalText = sides.translated.trim();
        if (
          clause.shownTranslated &&
          norm(finalText).length < norm(clause.shownTranslated).length * 0.6 &&
          norm(clause.shownTranslated).startsWith(norm(finalText))
        ) {
          clause.translated = clause.shownTranslated;
          translatedWithheld = true;
        } else {
          clause.translated = finalText;
          clause.shownTranslated = finalText;
        }
        clause.translatedFinal = true;
        clause.translatedFinalAtMs = atMs;
        changed = true;
      } else {
        const merged = mergeInterim(clause.shownTranslated, sides.translated);
        if (merged !== clause.shownTranslated) {
          clause.shownTranslated = merged;
          clause.translated = merged;
          changed = true;
        } else if (norm(sides.translated) !== norm(clause.shownTranslated)) {
          translatedWithheld = true;
          provisionalTranslated = sides.translated.trim();
        }
      }
    }
    if (correction) this.counters.corrections += 1;
    return {
      result: changed ? "new" : "duplicate",
      correction,
      heardWithheld,
      translatedWithheld,
      translatedInvalidated,
      provisionalHeard,
      provisionalTranslated,
    };
  }

  /** Apply a vNext envelope (speaker-owned identity). */
  applyEnvelope(raw: unknown): LedgerVerdict {
    const validated = validateEnvelope(raw, this.roomGeneration);
    if (validated.ok === false) {
      this.counters.rejects += 1;
      return { action: "reject", reason: validated.reason };
    }
    const env = validated.envelope;
    this.counters.applied += 1;
    switch (env.kind) {
      case "presence": {
        this.presence.set(env.participantId, env.state);
        if (env.state === "joined" && !this.presenceJoinedAt.has(env.participantId)) {
          this.presenceJoinedAt.set(env.participantId, env.atMs);
        }
        return { action: "update", reason: `presence:${env.state}` };
      }
      case "room-end": {
        this.ended = true;
        this.presence.set(env.participantId, "ended");
        return { action: "update", reason: "room-ended" };
      }
      case "delivery-receipt": {
        // Receipt for a nonexistent utterance is rejected,
        // never counted (fix round 1).
        if (!this.utterances.has(env.utteranceId)) {
          this.counters.rejects += 1;
          return { action: "reject", utteranceId: env.utteranceId, reason: "receipt-unknown-utterance" };
        }
        const key = `${env.utteranceId}|${env.clauseSeq}|${env.participantId}`;
        if (!this.receipts.has(key)) this.counters.receipts += 1;
        this.receipts.set(key, env);
        return { action: "update", reason: "receipt" };
      }
      case "playback-intent": {
        // Intents live in the echo gate; the ledger only counts
        // them so diag can prove pre-registration happened.
        return { action: "update", reason: "playback-intent" };
      }
      case "utterance-clause":
      case "utterance-final": {
        if (this.ended) {
          this.counters.rejects += 1;
          return { action: "reject", utteranceId: env.utteranceId, reason: "room-ended" };
        }
        const existing = this.utterances.get(env.utteranceId);
        if (existing?.retractedReason || this.tombstones.has(env.utteranceId)) {
          this.counters.rejects += 1;
          return { action: "reject", utteranceId: env.utteranceId, reason: "retracted" };
        }
        const { utt, created } = this.ensureUtterance(
          env.utteranceId,
          env.participantId,
          env.seq,
          env.atMs,
          env.speakerLang,
          env.onsetAtMs,
        );
        const clause = this.ensureClause(utt, env.clauseSeq, env.atMs);
        const applied = this.applySides(clause, env, env.atMs);
        if (applied.result === "duplicate") {
          this.counters.duplicatesDropped += 1;
          return {
            action: "duplicate", utteranceId: env.utteranceId, reason: "same-id",
            shownHeard: clause.shownHeard, shownTranslated: clause.shownTranslated,
            heardWithheld: applied.heardWithheld,
            translatedWithheld: applied.translatedWithheld,
            translatedInvalidated: applied.translatedInvalidated,
            needsRetranslate: applied.translatedInvalidated,
            provisionalHeard: applied.provisionalHeard,
            provisionalTranslated: applied.provisionalTranslated,
          };
        }
        const wasCommitted = utt.committed;
        if (clause.heardFinal || clause.translatedFinal) {
          utt.committed = true;
          utt.heldReason = undefined;
          this.replayLog.push({ kind: "envelope", envelope: env });
          if (this.replayLog.length > 500) this.replayLog = this.replayLog.slice(-400);
        }
        if (created || !wasCommitted) this.counters.commits += 1;
        else this.counters.updates += 1;
        return {
          action: created || !wasCommitted ? "commit" : "update",
          utteranceId: env.utteranceId,
          shownHeard: clause.shownHeard,
          shownTranslated: clause.shownTranslated,
          heardWithheld: applied.heardWithheld,
          translatedWithheld: applied.translatedWithheld,
          correction: applied.correction,
          translatedInvalidated: applied.translatedInvalidated,
          needsRetranslate: applied.translatedInvalidated,
          provisionalHeard: applied.provisionalHeard,
          provisionalTranslated: applied.provisionalTranslated,
        };
      }
    }
  }

  /**
   * Legacy funnel adapter: today's engines + turn-sync copies.
   * Identity = speaker + base turn id (aliasKeyFor); text never
   * decides. Id-less patches are `unidentified` — the caller
   * lets the legacy path handle them (counted, never guessed).
   */
  applyLegacyPatch(patch: {
    speakerId: string;
    turnId?: string | null;
    heard?: string;
    heardFinal?: boolean;
    translated?: string;
    translatedFinal?: boolean;
    speakerLang?: JtceLang;
    targetLang?: JtceLang;
    servedBy?: string;
    atMs: number;
  }): LedgerVerdict {
    this.counters.applied += 1;
    if (this.ended) {
      this.counters.rejects += 1;
      return { action: "reject", reason: "room-ended" };
    }
    let alias = aliasKeyFor(patch.speakerId, patch.turnId);
    let syntheticTurnId: string | null = null;
    if (!alias) {
      // Id-less writers (fix round 1): identity is minted by
      // the ledger — interims attach to the speaker's open
      // id-less utterance, a final closes it. An identical
      // id-less final inside 1.5 s is a copy, not a repeat
      // (tester R1 M4: genuine repeat at 3 s rows)
      // (the only text-keyed net, and only where the wire
      // carries no identity at all).
      const finalText = patch.heardFinal
        ? patch.heard
        : patch.translatedFinal
          ? patch.translated
          : undefined;
      if (finalText?.trim()) {
        const key = `${patch.speakerId}|${norm(finalText)}`;
        const seenAt = this.idlessFinals.get(key);
        if (seenAt !== undefined && patch.atMs - seenAt < 1_500) {
          this.counters.duplicatesDropped += 1;
          return { action: "duplicate", reason: "idless-final-copy" };
        }
        this.idlessFinals.set(key, patch.atMs);
      }
      syntheticTurnId =
        this.idlessOpen.get(patch.speakerId) ??
        `idless-${++this.idlessCounter}`;
      this.idlessOpen.set(patch.speakerId, syntheticTurnId);
      if (patch.heardFinal || patch.translatedFinal) {
        this.idlessOpen.delete(patch.speakerId);
      }
      alias = aliasKeyFor(patch.speakerId, syntheticTurnId);
      this.counters.unidentified += 1;
    }
    let utteranceId = this.aliasIndex.get(alias!);
    let created = false;
    if (!utteranceId) {
      const seq = (this.legacySeq.get(patch.speakerId) ?? 0) + 1;
      this.legacySeq.set(patch.speakerId, seq);
      utteranceId = `legacy:${alias}`;
      this.aliasIndex.set(alias!, utteranceId);
      const { utt } = this.ensureUtterance(
        utteranceId,
        patch.speakerId,
        seq,
        patch.atMs,
        patch.speakerLang,
      );
      utt.aliases.add(alias!);
      created = true;
    }
    let utt = this.utterances.get(utteranceId)!;
    // Tester R1 M3: same turnId reused for a genuinely new
    // utterance long after final (low overlap) is a NEW row,
    // not a correction overwriting the first.
    {
      const clause0 = utt.clauses.get(0);
      if (clause0?.heardFinal && patch.heardFinal && patch.heard?.trim() &&
          clause0.heardFinalAtMs !== undefined &&
          patch.atMs - clause0.heardFinalAtMs > 30_000 &&
          norm(patch.heard) !== norm(clause0.heard)) {
        const a = new Set(norm(patch.heard).split(" "));
        const b = new Set(norm(clause0.heard).split(" "));
        const overlap = [...a].filter((w) => b.has(w)).length /
          Math.max(1, Math.max(a.size, b.size));
        if (overlap < 0.5) {
          const seq = (this.legacySeq.get(patch.speakerId) ?? 0) + 1;
          this.legacySeq.set(patch.speakerId, seq);
          utteranceId = `legacy:${alias}#r${patch.atMs}`;
          const made = this.ensureUtterance(
            utteranceId, patch.speakerId, seq, patch.atMs, patch.speakerLang);
          made.utt.aliases.add(alias!);
          utt = made.utt;
          created = true;
        }
      }
    }
    if (utt.retractedReason || this.tombstones.has(utteranceId)) {
      this.counters.rejects += 1;
      return { action: "reject", utteranceId, reason: "retracted" };
    }
    const clause = this.ensureClause(utt, 0, patch.atMs);
    const applied = this.applySides(clause, patch, patch.atMs);
    if (applied.result === "duplicate") {
      this.counters.duplicatesDropped += 1;
      return {
        action: "duplicate", utteranceId, reason: "same-identity",
        shownHeard: clause.shownHeard, shownTranslated: clause.shownTranslated,
        heardWithheld: applied.heardWithheld,
        translatedWithheld: applied.translatedWithheld,
        translatedInvalidated: applied.translatedInvalidated,
        needsRetranslate: applied.translatedInvalidated,
        provisionalHeard: applied.provisionalHeard,
        provisionalTranslated: applied.provisionalTranslated,
      };
    }
    const wasCommitted = utt.committed;
    if (clause.heardFinal || clause.translatedFinal) {
      utt.committed = true;
      utt.heldReason = undefined;
      // Anti-entropy replay log now records LIVE legacy
      // traffic too (fix round 1: replay was 0 on live path).
      this.replayLog.push({
        kind: "legacy",
        speakerId: patch.speakerId,
        turnId: patch.turnId ?? syntheticTurnId ?? utteranceId,
        seq: utt.seq,
        heard: clause.shownHeard || undefined,
        heardFinal: clause.heardFinal || undefined,
        translated: clause.shownTranslated || undefined,
        translatedFinal: clause.translatedFinal || undefined,
        speakerLang: patch.speakerLang,
        targetLang: patch.targetLang,
        servedBy: patch.servedBy,
        atMs: patch.atMs,
      });
      if (this.replayLog.length > 500) this.replayLog = this.replayLog.slice(-400);
    }
    if (created || !wasCommitted) this.counters.commits += 1;
    else this.counters.updates += 1;
    return {
      action: created || !wasCommitted ? "commit" : "update",
      utteranceId,
      shownHeard: clause.shownHeard,
      shownTranslated: clause.shownTranslated,
      heardWithheld: applied.heardWithheld,
      translatedWithheld: applied.translatedWithheld,
      correction: applied.correction,
      translatedInvalidated: applied.translatedInvalidated,
      needsRetranslate: applied.translatedInvalidated,
      provisionalHeard: applied.provisionalHeard,
      provisionalTranslated: applied.provisionalTranslated,
    };
  }

  /** Hold a low-evidence utterance uncommitted (silence/echo/
   *  coverage) pending corroboration. Held ≠ shown ≠ voiced. */
  hold(utteranceId: string, reason: string): LedgerVerdict {
    const utt = this.utterances.get(utteranceId);
    if (!utt) return { action: "reject", utteranceId, reason: "unknown" };
    if (utt.committed) return { action: "reject", utteranceId, reason: "already-committed" };
    utt.heldReason = reason;
    this.counters.holds += 1;
    return { action: "hold", utteranceId, reason };
  }

  /** Retract pre-commit, or force-remove an echo/no-speech row
   *  that was never the speaker's turn. Tombstones the id. */
  retract(utteranceId: string, reason: string, force = false): LedgerVerdict {
    const utt = this.utterances.get(utteranceId);
    if (!utt) {
      // Tombstone-first (replay order): a retracted id can
      // never resurrect when its copy arrives later.
      if (force) {
        this.tombstones.add(utteranceId);
        this.counters.retracts += 1;
        return { action: "retract", utteranceId, reason };
      }
      return { action: "reject", utteranceId, reason: "unknown" };
    }
    if (utt.committed && !force) {
      return { action: "reject", utteranceId, reason: "committed-needs-force" };
    }
    utt.retractedReason = reason;
    utt.committed = false;
    this.tombstones.add(utteranceId);
    this.replayLog.push({
      kind: "tombstone",
      utteranceId,
      speakerId: utt.participantId,
      seq: utt.seq,
      reason,
    });
    this.counters.retracts += 1;
    return { action: "retract", utteranceId, reason };
  }

  /** Record a listener receipt for a known utterance (live
   *  hearing matrix). Unknown utterance = rejected. */
  recordReceipt(input: {
    utteranceId: string;
    clauseSeq?: number;
    participantId: string;
    renderedAtMs?: number;
    voicedAtMs?: number;
    atMs: number;
  }): LedgerVerdict {
    return this.applyEnvelope({
      kind: "delivery-receipt",
      roomGeneration: this.roomGeneration,
      participantId: input.participantId,
      utteranceId: input.utteranceId,
      clauseSeq: input.clauseSeq ?? 0,
      renderedAtMs: input.renderedAtMs,
      voicedAtMs: input.voicedAtMs,
      atMs: input.atMs,
    });
  }

  /** Exactly one voice claim per utterance+clause+language. */
  claimVoice(utteranceId: string, clauseSeq: number, listenerLang: string): boolean {
    const key = `${utteranceId}|${clauseSeq}|${listenerLang}`;
    if (this.voiceClaims.has(key)) {
      this.counters.voiceClaimsDenied += 1;
      return false;
    }
    this.voiceClaims.add(key);
    this.counters.voiceClaimsGranted += 1;
    return true;
  }

  /** TTS actually sounded: the claim can never be released. */
  markVoiced(utteranceId: string, clauseSeq: number, listenerLang: string): void {
    this.voicedClaims.add(`${utteranceId}|${clauseSeq}|${listenerLang}`);
  }

  /** TTS failed before sounding: release so a copy may voice. */
  releaseVoiceClaim(utteranceId: string, clauseSeq: number, listenerLang: string): boolean {
    const key = `${utteranceId}|${clauseSeq}|${listenerLang}`;
    if (this.voicedClaims.has(key)) return false;
    return this.voiceClaims.delete(key);
  }

  getUtterance(utteranceId: string): LedgerUtterance | undefined {
    return this.utterances.get(utteranceId);
  }

  /** Committed utterances for one speaker's box, in seq order.
   *  A box only ever contains its owner's utterances. */
  boxUtterances(participantId: string): LedgerUtterance[] {
    return [...this.utterances.values()]
      .filter((u) => u.participantId === participantId && !u.retractedReason)
      .sort((a, b) => a.seq - b.seq || a.firstSeenAtMs - b.firstSeenAtMs);
  }

  /** All committed utterances, chronological across speakers
   *  (conversation-context source; identical on every phone). */
  committedUtterances(): LedgerUtterance[] {
    return [...this.utterances.values()]
      .filter((u) => u.committed && !u.retractedReason)
      .sort((a, b) => a.firstSeenAtMs - b.firstSeenAtMs || a.seq - b.seq);
  }

  /** Per-speaker max committed seq — legacy anti-entropy
   *  vector (kept for compat; gap-safe form is seenSeqs). */
  vector(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const utt of this.utterances.values()) {
      if (!utt.committed) continue;
      out[utt.participantId] = Math.max(out[utt.participantId] ?? 0, utt.seq);
    }
    return out;
  }

  /** Gap-safe seen set (fix round 1): max-seq vectors lose a
   *  gap (seq2 arriving after vector=3 was never replayed). */
  seenSeqs(): Record<string, number[]> {
    const out: Record<string, number[]> = {};
    for (const utt of this.utterances.values()) {
      if (!utt.committed && !utt.retractedReason) continue;
      (out[utt.participantId] ??= []).push(utt.seq);
    }
    return out;
  }

  /** Replay entries a rejoiner has not seen, by seq SET. */
  missingSinceSeen(seen: Record<string, number[]>): ReplayEntry[] {
    const seenSets = new Map(
      Object.entries(seen).map(([k, v]) => [k, new Set(v)]),
    );
    return this.replayLog.filter((entry) => {
      if (entry.kind === "envelope") {
        return !seenSets.get(entry.envelope.participantId)?.has(entry.envelope.seq);
      }
      return !seenSets.get(entry.speakerId)?.has(entry.seq);
    });
  }

  /** Stable anti-entropy identity (tester R1 A1): speaker +
   *  turn/utterance id — NEVER per-phone arrival seq, which
   *  differs across phones and lost/duplicated replay. */
  seenUtteranceKeys(): string[] {
    const keys: string[] = [];
    for (const utt of this.utterances.values()) {
      if (!utt.committed && !utt.retractedReason) continue;
      keys.push(utt.utteranceId);
      for (const alias of utt.aliases) keys.push(`legacy:${alias}`);
    }
    return [...new Set(keys)];
  }

  private entryKey(entry: ReplayEntry): string {
    if (entry.kind === "envelope") return entry.envelope.utteranceId;
    if (entry.kind === "tombstone") return entry.utteranceId;
    return `legacy:${aliasKeyFor(entry.speakerId, entry.turnId) ?? entry.turnId}`;
  }

  /** Missing replay by stable identity, paginated (A3: no
   *  oldest-100 starvation — caller pages until hasMore
   *  false; newest are never starved by the cap). */
  missingSinceKeys(
    seenKeys: string[],
    opts: { limit?: number; offset?: number } = {},
  ): { entries: ReplayEntry[]; total: number; hasMore: boolean; nextOffset: number } {
    const seen = new Set(seenKeys);
    const missing = this.replayLog.filter((e) => !seen.has(this.entryKey(e)));
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 200));
    const offset = Math.max(0, opts.offset ?? 0);
    const entries = missing.slice(offset, offset + limit);
    return {
      entries,
      total: missing.length,
      hasMore: offset + entries.length < missing.length,
      nextOffset: offset + entries.length,
    };
  }

  /** Committed finals a rejoiner (max-seq vector) has not
   *  seen. Prefer missingSinceSeen — this form cannot see
   *  gaps below the max. */
  missingSince(theirVector: Record<string, number>): ReplayEntry[] {
    return this.replayLog.filter((entry) => {
      if (entry.kind === "envelope") {
        return entry.envelope.seq > (theirVector[entry.envelope.participantId] ?? 0);
      }
      return entry.seq > (theirVector[entry.speakerId] ?? 0);
    });
  }

  /** Apply one replay entry (rejoin anti-entropy). Tombstones
   *  apply even before their utterance arrives. */
  applyReplayEntry(entry: ReplayEntry): LedgerVerdict {
    if (entry.kind === "envelope") return this.applyEnvelope(entry.envelope);
    if (entry.kind === "tombstone") {
      return this.retract(entry.utteranceId, entry.reason, true);
    }
    return this.applyLegacyPatch({
      speakerId: entry.speakerId,
      turnId: entry.turnId,
      heard: entry.heard,
      heardFinal: entry.heardFinal,
      translated: entry.translated,
      translatedFinal: entry.translatedFinal,
      speakerLang: entry.speakerLang,
      targetLang: entry.targetLang,
      servedBy: entry.servedBy,
      atMs: entry.atMs,
    });
  }

  presenceOf(participantId: string): PresenceState | undefined {
    return this.presence.get(participantId);
  }

  /**
   * Hearing matrix as data: for each speaker×listener pair,
   * committed clauses vs receipts (rendered or voiced).
   */
  hearingMatrix(participantIds: string[]): Record<
    string,
    Record<string, { committed: number; delivered: number }>
  > {
    const matrix: Record<string, Record<string, { committed: number; delivered: number }>> = {};
    for (const speaker of participantIds) {
      matrix[speaker] = {};
      const committedClauses: string[] = [];
      for (const utt of this.utterances.values()) {
        if (utt.participantId !== speaker || !utt.committed) continue;
        for (const clause of utt.clauses.values()) {
          if (clause.heardFinal || clause.translatedFinal) {
            committedClauses.push(`${utt.utteranceId}|${clause.clauseSeq}`);
          }
        }
      }
      for (const listener of participantIds) {
        if (listener === speaker) continue;
        // Late joiner (fix round 1): clauses committed before
        // they joined are not counted against them forever.
        const joinedAt = this.presenceJoinedAt.get(listener);
        const eligible =
          joinedAt === undefined
            ? committedClauses
            : committedClauses.filter((clauseKey) => {
                const uttId = clauseKey.slice(0, clauseKey.lastIndexOf("|"));
                const utt = this.utterances.get(uttId);
                return !utt || utt.firstSeenAtMs >= joinedAt;
              });
        let delivered = 0;
        for (const clauseKey of eligible) {
          const receipt = this.receipts.get(`${clauseKey}|${listener}`);
          if (receipt && (receipt.renderedAtMs || receipt.voicedAtMs)) delivered += 1;
        }
        matrix[speaker][listener] = { committed: eligible.length, delivered };
      }
    }
    return matrix;
  }

  /** Diag snapshot: counts only, never transcript text. */
  snapshot(): Record<string, number | boolean> {
    let committed = 0;
    let held = 0;
    let retracted = 0;
    for (const utt of this.utterances.values()) {
      if (utt.committed) committed += 1;
      if (utt.heldReason) held += 1;
      if (utt.retractedReason) retracted += 1;
    }
    return {
      ...this.counters,
      utterances: this.utterances.size,
      committed,
      held,
      retracted,
      roomEnded: this.ended,
    };
  }
}
