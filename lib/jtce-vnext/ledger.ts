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
}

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
  private replayLog: UtteranceEnvelope[] = [];
  private legacySeq = new Map<string, number>();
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
    },
    atMs: number,
  ): "new" | "duplicate" {
    let changed = false;
    if (sides.servedBy && clause.servedBy !== sides.servedBy) {
      clause.servedBy = sides.servedBy;
    }
    if (sides.heard !== undefined && sides.heard.trim()) {
      if (clause.heardFinal) {
        // Heard side already closed: a copy (same words) or a
        // late revision of a closed side never re-rows.
        if (norm(sides.heard) !== norm(clause.heard)) {
          // Different words under a closed identity: still not
          // a new utterance — identity, not text, decides.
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
        }
      }
    }
    if (sides.translated !== undefined && sides.translated.trim()) {
      if (clause.translatedFinal) {
        // Closed side: duplicate copy, never re-show/re-voice.
      } else if (sides.translatedFinal) {
        const finalText = sides.translated.trim();
        // Truncated final keeps the fuller meaning already on
        // screen (skill: shown translation never shrinks).
        if (
          clause.shownTranslated &&
          norm(finalText).length < norm(clause.shownTranslated).length * 0.6 &&
          norm(clause.shownTranslated).startsWith(norm(finalText))
        ) {
          clause.translated = clause.shownTranslated;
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
        }
      }
    }
    return changed ? "new" : "duplicate";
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
        return { action: "update", reason: `presence:${env.state}` };
      }
      case "room-end": {
        this.ended = true;
        this.presence.set(env.participantId, "ended");
        return { action: "update", reason: "room-ended" };
      }
      case "delivery-receipt": {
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
        if (existing?.retractedReason) {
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
        const result = this.applySides(clause, env, env.atMs);
        if (result === "duplicate") {
          this.counters.duplicatesDropped += 1;
          return { action: "duplicate", utteranceId: env.utteranceId, reason: "same-id" };
        }
        const wasCommitted = utt.committed;
        if (clause.heardFinal || clause.translatedFinal) {
          utt.committed = true;
          utt.heldReason = undefined;
          this.replayLog.push(env);
          if (this.replayLog.length > 500) this.replayLog = this.replayLog.slice(-400);
        }
        if (created || !wasCommitted) this.counters.commits += 1;
        else this.counters.updates += 1;
        return {
          action: created || !wasCommitted ? "commit" : "update",
          utteranceId: env.utteranceId,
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
    servedBy?: string;
    atMs: number;
  }): LedgerVerdict {
    this.counters.applied += 1;
    if (this.ended) {
      this.counters.rejects += 1;
      return { action: "reject", reason: "room-ended" };
    }
    const alias = aliasKeyFor(patch.speakerId, patch.turnId);
    if (!alias) {
      this.counters.unidentified += 1;
      return { action: "unidentified", reason: "no-turn-id" };
    }
    let utteranceId = this.aliasIndex.get(alias);
    let created = false;
    if (!utteranceId) {
      const seq = (this.legacySeq.get(patch.speakerId) ?? 0) + 1;
      this.legacySeq.set(patch.speakerId, seq);
      utteranceId = `legacy:${alias}`;
      this.aliasIndex.set(alias, utteranceId);
      const { utt } = this.ensureUtterance(
        utteranceId,
        patch.speakerId,
        seq,
        patch.atMs,
        patch.speakerLang,
      );
      utt.aliases.add(alias);
      created = true;
    }
    const utt = this.utterances.get(utteranceId)!;
    if (utt.retractedReason) {
      this.counters.rejects += 1;
      return { action: "reject", utteranceId, reason: "retracted" };
    }
    const clause = this.ensureClause(utt, 0, patch.atMs);
    const result = this.applySides(clause, patch, patch.atMs);
    if (result === "duplicate") {
      this.counters.duplicatesDropped += 1;
      return { action: "duplicate", utteranceId, reason: "same-identity" };
    }
    const wasCommitted = utt.committed;
    if (clause.heardFinal || clause.translatedFinal) {
      utt.committed = true;
      utt.heldReason = undefined;
    }
    if (created || !wasCommitted) this.counters.commits += 1;
    else this.counters.updates += 1;
    return { action: created || !wasCommitted ? "commit" : "update", utteranceId };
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
    if (!utt) return { action: "reject", utteranceId, reason: "unknown" };
    if (utt.committed && !force) {
      return { action: "reject", utteranceId, reason: "committed-needs-force" };
    }
    utt.retractedReason = reason;
    utt.committed = false;
    this.counters.retracts += 1;
    return { action: "retract", utteranceId, reason };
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

  /** Per-speaker max committed seq — the anti-entropy vector. */
  vector(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const utt of this.utterances.values()) {
      if (!utt.committed) continue;
      out[utt.participantId] = Math.max(out[utt.participantId] ?? 0, utt.seq);
    }
    return out;
  }

  /** Committed clause finals a rejoiner (with `theirVector`)
   *  has not seen, for replay after drop/rejoin. */
  missingSince(theirVector: Record<string, number>): UtteranceEnvelope[] {
    return this.replayLog.filter(
      (env) => env.seq > (theirVector[env.participantId] ?? 0),
    );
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
        let delivered = 0;
        for (const clauseKey of committedClauses) {
          const receipt = this.receipts.get(`${clauseKey}|${listener}`);
          if (receipt && (receipt.renderedAtMs || receipt.voicedAtMs)) delivered += 1;
        }
        matrix[speaker][listener] = { committed: committedClauses.length, delivered };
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
