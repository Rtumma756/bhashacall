/**
 * Utterance registry — the single authoritative identity/ownership
 * boundary for one spoken utterance (Dec 26, 2026).
 *
 * Why this exists (live 3-person EN/Telugu, Dec 26 ~11:14 EST):
 * the same semantic turn was finalised under MULTIPLE turn ids
 * ("I am ready" heard-Telugu, then again ~9.4 s later as a
 * translated-only turn; "That one week" / "that one week" ~0.9 s
 * apart), the stale watchdog acted on both the local `v4-…` copy
 * and its `sync-…-v4-…` twin, and voice repeated because the local
 * engine TTS, the conference fan-out queue and rescue/late finals
 * each owned a separate dedup keyed on turn id alone. Turn ids are
 * minted per engine/session/translator, so id-keyed dedup cannot
 * express "one utterance".
 *
 * The invariant this module owns, at the page boundary every
 * writer crosses (local engine, turn-sync, fan-out, rescue, late
 * final, Web Speech):
 *   one utterance (speaker + canonical id) => one display row,
 *   one voice claim.
 *
 * Identity resolution, in order:
 *  1. Exact alias: `sync-<speaker>-<turnId>` and `<turnId>` are the
 *     same utterance (the sync copy of a turn I also translated
 *     locally under divergence/takeover).
 *  2. Final-semantic alias: a FINAL whose normalised heard and/or
 *     translated text equals a recent final from the SAME speaker,
 *     where at least one copy carries a structural duplicate marker
 *     (sync-vs-local copy, or a translated-only / heard-only half),
 *     resolves to that utterance instead of minting a second row /
 *     second voice. This is identity resolution for copies that
 *     arrived without a shared id (rescue row, second translator,
 *     late final), bounded to a near-time window.
 *  A genuine repeat — same words, same path, both sides present —
 *  is a NEW utterance, as is any repeat after the window, and any
 *  same words from a different speaker. Quote/overlap speech is
 *  untouched: only exact normalised equality aliases, never
 *  containment.
 *
 * Remaining structural work (named, not claimed here): true
 * cross-phone utterance identity needs the SPEAKER's phone to mint
 * a segment id (speaker-side VAD segment broadcast) that every
 * translator attaches to; until then, copies minted independently
 * by two translators with different wording cannot be proven to be
 * one utterance and are deliberately not merged.
 */

export const UTTERANCE_ALIAS_WINDOW_MS = 20_000;
export const VOICE_CLAIM_WINDOW_MS = 20_000;
/** Queued fan-out voice older than this is stale work: it is
 * cancelled instead of spoken minutes later over fresh turns. */
export const VOICE_QUEUE_MAX_AGE_MS = 30_000;

export type UtteranceSource = "local" | "sync" | "fanout" | "rescue" | "ws" | "unknown";

export function normalizeUtteranceText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** Strip the sync namespacing: sync-<speaker>-<turnId> -> <turnId>.
 * Speaker ids themselves contain dashes, so strip by known prefix. */
export function baseTurnId(speakerId: string, turnId: string): string {
  const prefix = `sync-${speakerId}-`;
  return turnId.startsWith(prefix) ? turnId.slice(prefix.length) : turnId;
}

export function isSyncTurnId(speakerId: string, turnId: string): boolean {
  return turnId.startsWith(`sync-${speakerId}-`);
}

interface UtteranceRecord {
  canonicalId: string;
  speakerId: string;
  heardNorm: string;
  translatedNorm: string;
  heardPresent: boolean;
  translatedPresent: boolean;
  /** Any alias arrived as a sync copy / any as a local copy. */
  sawSync: boolean;
  sawLocal: boolean;
  finalAt: number;
  voicedAt: number;
  voicedSource: UtteranceSource | null;
}

export interface ResolveResult {
  canonicalId: string;
  /** True when this final is another copy of an utterance that
   * already finalised — caller must not re-show or re-voice it. */
  duplicateFinal: boolean;
}

export class UtteranceRegistry {
  private byAlias = new Map<string, UtteranceRecord>();
  private records: UtteranceRecord[] = [];
  duplicatesSuppressed = 0;
  voiceClaimsSuppressed = 0;

  private aliasKey(speakerId: string, turnId: string): string {
    return `${speakerId}|${baseTurnId(speakerId, turnId)}`;
  }

  /**
   * Resolve one patch to its canonical utterance. Call for every
   * writer at the boundary. `isFinal` = heard-final or
   * translated-final carrying text. Interim patches only resolve
   * exact aliases (never semantic-merge a still-forming turn).
   */
  resolve(args: {
    speakerId: string;
    turnId?: string;
    heard?: string;
    translated?: string;
    isFinal: boolean;
    source: UtteranceSource;
    nowMs?: number;
  }): ResolveResult {
    const now = args.nowMs ?? Date.now();
    const heardNorm = normalizeUtteranceText(args.heard ?? "");
    const translatedNorm = normalizeUtteranceText(args.translated ?? "");
    const syncCopy =
      args.source === "sync" || args.source === "fanout" ||
      (args.turnId ? isSyncTurnId(args.speakerId, args.turnId) : false);

    // 1. Exact alias (same base turn id, sync or local spelling).
    if (args.turnId) {
      const existing = this.byAlias.get(this.aliasKey(args.speakerId, args.turnId));
      if (existing) {
        // A copy minted under its own id (second translator /
        // rescue row) finalises here first: before this record
        // becomes final, check whether it is semantically the
        // same utterance as an already-final one.
        if (args.isFinal && (heardNorm || translatedNorm)) {
          const twin = this.semanticTwin(args.speakerId, heardNorm || existing.heardNorm, translatedNorm || existing.translatedNorm, syncCopy, now, existing, true);
          if (twin) {
            this.byAlias.set(this.aliasKey(args.speakerId, args.turnId), twin);
            this.absorb(twin, heardNorm, translatedNorm, syncCopy, true, now);
            this.duplicatesSuppressed += 1;
            return { canonicalId: twin.canonicalId, duplicateFinal: true };
          }
        }
        const duplicateFinal =
          args.isFinal && existing.finalAt > 0 &&
          ((heardNorm !== "" && heardNorm === existing.heardNorm) ||
            (translatedNorm !== "" && translatedNorm === existing.translatedNorm)) &&
          // A second final for the same id with NEW text is a
          // correction/reconcile, not a duplicate copy.
          !(heardNorm !== "" && existing.heardNorm !== "" && heardNorm !== existing.heardNorm) &&
          !(translatedNorm !== "" && existing.translatedNorm !== "" && translatedNorm !== existing.translatedNorm);
        this.absorb(existing, heardNorm, translatedNorm, syncCopy, args.isFinal, now);
        if (duplicateFinal) this.duplicatesSuppressed += 1;
        return { canonicalId: existing.canonicalId, duplicateFinal };
      }
    }

    // 2. Final-semantic alias (copies minted without a shared id).
    if (args.isFinal && (heardNorm || translatedNorm)) {
      const twin = this.semanticTwin(args.speakerId, heardNorm, translatedNorm, syncCopy, now, null, false);
      if (twin) {
        if (args.turnId) this.byAlias.set(this.aliasKey(args.speakerId, args.turnId), twin);
        this.absorb(twin, heardNorm, translatedNorm, syncCopy, true, now);
        this.duplicatesSuppressed += 1;
        return { canonicalId: twin.canonicalId, duplicateFinal: true };
      }
    }

    // New utterance.
    const canonicalId = args.turnId
      ? `${args.speakerId}|${baseTurnId(args.speakerId, args.turnId)}`
      : `${args.speakerId}|anon-${now.toString(36)}-${this.records.length}`;
    const record: UtteranceRecord = {
      canonicalId,
      speakerId: args.speakerId,
      heardNorm,
      translatedNorm,
      heardPresent: heardNorm !== "",
      translatedPresent: translatedNorm !== "",
      sawSync: syncCopy,
      sawLocal: !syncCopy,
      finalAt: args.isFinal ? now : 0,
      voicedAt: 0,
      voicedSource: null,
    };
    this.records.push(record);
    if (this.records.length > 500) this.records.splice(0, this.records.length - 500);
    if (args.turnId) {
      this.byAlias.set(this.aliasKey(args.speakerId, args.turnId), record);
      if (this.byAlias.size > 2000) {
        this.byAlias = new Map([...this.byAlias].slice(-1000));
      }
    }
    return { canonicalId, duplicateFinal: false };
  }

  private semanticTwin(
    speakerId: string,
    heardNorm: string,
    translatedNorm: string,
    syncCopy: boolean,
    now: number,
    exclude: UtteranceRecord | null,
    candidateHasRecord: boolean,
  ): UtteranceRecord | null {
    for (let i = this.records.length - 1; i >= 0; i--) {
      const r = this.records[i];
      if (r === exclude || r.speakerId !== speakerId || r.finalAt === 0) continue;
      if (now - r.finalAt > UTTERANCE_ALIAS_WINDOW_MS) continue;
      const heardMatch = heardNorm !== "" && heardNorm === r.heardNorm;
      const translatedMatch = translatedNorm !== "" && translatedNorm === r.translatedNorm;
      if (!heardMatch && !translatedMatch) continue;
      if (heardNorm && r.heardNorm && heardNorm !== r.heardNorm) continue;
      if (translatedNorm && r.translatedNorm && translatedNorm !== r.translatedNorm) continue;
      const marker = (syncCopy && r.sawLocal) || (!syncCopy && r.sawSync);
      // A final arriving with no prior record and only one side
      // is a half copy (translated-only late final). A candidate
      // WITH a record carries its accumulated sides above, so a
      // genuine repeat's single-side final is not a half copy.
      const halfCopy =
        (!candidateHasRecord && !heardNorm && translatedNorm !== "") ||
        (!r.heardPresent && r.translatedPresent);
      if (!marker && !halfCopy) continue;
      return r;
    }
    return null;
  }

  private absorb(
    r: UtteranceRecord,
    heardNorm: string,
    translatedNorm: string,
    syncCopy: boolean,
    isFinal: boolean,
    now: number,
  ): void {
    if (heardNorm && !r.heardNorm) { r.heardNorm = heardNorm; r.heardPresent = true; }
    if (translatedNorm && !r.translatedNorm) { r.translatedNorm = translatedNorm; r.translatedPresent = true; }
    if (syncCopy) r.sawSync = true; else r.sawLocal = true;
    if (isFinal && r.finalAt === 0) r.finalAt = now;
  }

  /**
   * The one voice claim per utterance. First claim wins; a claim
   * for the same canonical utterance — or the same speaker+text
   * from a DIFFERENT voice path (local engine vs fan-out queue vs
   * Web Speech) inside the window — is suppressed. The same path
   * voicing the same words again is a genuine repeat and passes.
   * `registerOnly` records a voice that already sounded (local
   * engine TTS cannot be pre-claimed) so other paths stand down.
   */
  claimVoice(args: {
    speakerId: string;
    canonicalId?: string;
    text: string;
    source: UtteranceSource;
    nowMs?: number;
    registerOnly?: boolean;
  }): boolean {
    const now = args.nowMs ?? Date.now();
    const textNorm = normalizeUtteranceText(args.text);
    if (!textNorm) return false;
    for (let i = this.records.length - 1; i >= 0; i--) {
      const r = this.records[i];
      if (r.speakerId !== args.speakerId || r.voicedAt === 0) continue;
      if (now - r.voicedAt > VOICE_CLAIM_WINDOW_MS) continue;
      const sameUtterance = args.canonicalId !== undefined && r.canonicalId === args.canonicalId;
      const sameTextOtherPath = r.translatedNorm === textNorm && r.voicedSource !== args.source;
      if (sameUtterance || sameTextOtherPath) {
        if (!args.registerOnly) this.voiceClaimsSuppressed += 1;
        return false;
      }
    }
    // Record on the canonical record when known, else a voice-only
    // record so a later path for the same words stands down.
    let record = args.canonicalId
      ? this.records.find((r) => r.canonicalId === args.canonicalId)
      : undefined;
    if (!record) {
      record = {
        canonicalId: args.canonicalId ?? `${args.speakerId}|voice-${now.toString(36)}-${this.records.length}`,
        speakerId: args.speakerId,
        heardNorm: "",
        translatedNorm: textNorm,
        heardPresent: false,
        translatedPresent: true,
        sawSync: args.source === "sync" || args.source === "fanout",
        sawLocal: args.source === "local",
        finalAt: 0,
        voicedAt: 0,
        voicedSource: null,
      };
      this.records.push(record);
      if (this.records.length > 500) this.records.splice(0, this.records.length - 500);
    }
    if (record.voicedAt === 0 || now - record.voicedAt > VOICE_CLAIM_WINDOW_MS) {
      record.voicedAt = now;
      record.voicedSource = args.source;
      if (!record.translatedNorm) record.translatedNorm = textNorm;
    }
    return true;
  }

  /** Has this utterance (by alias id) already finalised? Rescue /
   * watchdog stale-work cancellation checks this before spending
   * a provider call on a copy that already landed. */
  alreadyFinal(speakerId: string, turnId: string): boolean {
    const r = this.byAlias.get(this.aliasKey(speakerId, turnId));
    return r !== undefined && r.finalAt > 0;
  }

  snapshot(): { utterances: number; duplicatesSuppressed: number; voiceClaimsSuppressed: number } {
    return {
      utterances: this.records.length,
      duplicatesSuppressed: this.duplicatesSuppressed,
      voiceClaimsSuppressed: this.voiceClaimsSuppressed,
    };
  }

  clear(): void {
    this.byAlias.clear();
    this.records = [];
    this.duplicatesSuppressed = 0;
    this.voiceClaimsSuppressed = 0;
  }
}
