/**
 * Utterance registry — the single authoritative identity/ownership
 * boundary for one spoken utterance (Dec 26, 2026; fix round 2).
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
 * Fix round 2 (independent tester FAIL on abdf230) — three root
 * corrections:
 *
 * 1. PER-SIDE FINALS. Heard-final and translated-final are tracked
 *    separately (`heardFinalAt` / `translatedFinalAt`). The old
 *    single `finalAt` conflated them: heardFinal -> translated
 *    interim (equal text) -> translatedFinal (equal text) was
 *    misclassified duplicateFinal, so the row never closed and
 *    rescue re-spent on it. A patch is a duplicate final ONLY when
 *    every final side it carries was ALREADY final on that same
 *    side with equal text; a first final on either side always
 *    lands, in either order, even when its text equals the
 *    interim already shown.
 *
 * 2. COPY vs GENUINE REPEAT is decided by speech-window shape, not
 *    permanent markers. The old `sawLocal && sawSync` marker stayed
 *    true forever, so a genuine repeat 3 s after a local+sync pair
 *    (or after a translated-only first copy) was suppressed. Now:
 *    - A candidate whose own progression (first interim / heard
 *      patch) began AFTER the twin's speech window ended is a new
 *      utterance — the speaker spoke again. Always kept.
 *    - A candidate whose progression overlapped the twin's speech
 *      window is a concurrent second translator of the SAME
 *      speech. Aliased.
 *    - A candidate arriving as ONE final patch with no progression
 *      is copy-shaped: a translated-only half (late final) always
 *      aliases inside the window; a heard-only half or a both-sides
 *      patch aliases when it arrives on the other path or within
 *      the copy-lag window, and is a genuine repeat after that
 *      (the local+sync pair marker is consumed, not permanent).
 *    Quote/overlap speech is untouched: only exact normalised
 *    equality aliases, never containment, never another speaker.
 *
 * 3. VOICE CLAIM at the speak boundary, owner-keyed. The first
 *    path to actually speak (local engine gate, fan-out drain,
 *    Web Speech) claims the utterance; clause parts from the same
 *    turn continue under the same owner; another path for the same
 *    canonical utterance stands down. Text-only cross-path matching
 *    (no shared id) is bounded to a short window so a genuine
 *    repeat voiced via a different path seconds later still
 *    voices. A TTS failure releases the claim so the other path
 *    can still speak — a failed claim is never consumed forever.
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
/** Text-only cross-path voice matching window: a duplicate voice
 * copy sounds near-simultaneously with the first; a genuine repeat
 * seconds later must voice even via a different path. Canonical-id
 * matching is NOT bounded by this — only text-only matching is. */
export const VOICE_TEXT_CLAIM_WINDOW_MS = 2_500;
/** A one-patch final arriving this soon after the twin finalised
 * is a copy in flight (sync/fan-out lag), not a new utterance. */
export const UTTERANCE_COPY_LAG_MS = 2_500;
/** Candidate progression starting within this long after the
 * twin's heard-final still overlaps the same speech window
 * (second translator's STT finalising late). */
export const UTTERANCE_OVERLAP_MS = 750;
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
  /** The path the FIRST copy arrived on. */
  originSync: boolean;
  firstSeenAt: number;
  lastSeenAt: number;
  /** Per-side finals — never conflated (fix round 2 P0). */
  heardFinalAt: number;
  translatedFinalAt: number;
  voicedAt: number;
  voicedSource: UtteranceSource | null;
  /** Owner key of the voice claim: speaker|baseTurnId, so clause
   * parts of one turn continue while another turn/path stands
   * down. */
  voicedOwnerKey: string | null;
}

export interface ResolveResult {
  canonicalId: string;
  /** True when this patch is another copy of an utterance whose
   * carried final sides already finalised with equal text —
   * caller must not re-show or re-voice it. A patch bringing a
   * NEW final side (or a correction) is never a duplicate. */
  duplicateFinal: boolean;
}

interface FinalSides {
  heardFinal: boolean;
  translatedFinal: boolean;
}

export class UtteranceRegistry {
  private byAlias = new Map<string, UtteranceRecord>();
  private records: UtteranceRecord[] = [];
  duplicatesSuppressed = 0;
  voiceClaimsSuppressed = 0;

  private aliasKey(speakerId: string, turnId: string): string {
    return `${speakerId}|${baseTurnId(speakerId, turnId)}`;
  }

  private static finalAt(r: UtteranceRecord): number {
    return Math.max(r.heardFinalAt, r.translatedFinalAt);
  }

  /** End of the speech window: when the original finished being
   * spoken (heard-final), or the translated-final when no heard
   * side ever landed (translated-only copy). */
  private static speechEndAt(r: UtteranceRecord): number {
    return r.heardFinalAt || r.translatedFinalAt;
  }

  /**
   * Resolve one patch to its canonical utterance. Call for every
   * writer at the boundary. Per-side final flags are authoritative;
   * legacy `isFinal` applies to whichever sides carry text.
   * Interim patches only resolve exact aliases (never
   * semantic-merge a still-forming turn).
   */
  resolve(args: {
    speakerId: string;
    turnId?: string;
    heard?: string;
    translated?: string;
    heardFinal?: boolean;
    translatedFinal?: boolean;
    isFinal?: boolean;
    source: UtteranceSource;
    nowMs?: number;
  }): ResolveResult {
    const now = args.nowMs ?? Date.now();
    const heardNorm = normalizeUtteranceText(args.heard ?? "");
    const translatedNorm = normalizeUtteranceText(args.translated ?? "");
    const sides: FinalSides = {
      heardFinal: args.heardFinal ?? (args.isFinal === true && heardNorm !== ""),
      translatedFinal: args.translatedFinal ?? (args.isFinal === true && translatedNorm !== ""),
    };
    // A final flag with no text on that side (same-language close)
    // still finalises the side when the record already holds it.
    const hasFinal = sides.heardFinal || sides.translatedFinal;
    const syncCopy =
      args.source === "sync" || args.source === "fanout" ||
      (args.turnId ? isSyncTurnId(args.speakerId, args.turnId) : false);

    // 1. Exact alias (same base turn id, sync or local spelling).
    if (args.turnId) {
      const existing = this.byAlias.get(this.aliasKey(args.speakerId, args.turnId));
      if (existing) {
        // A copy minted under its own id (second translator /
        // rescue row) finalising a NEW side here: before this
        // record closes, check whether it is semantically the
        // same utterance as an already-final one.
        const newFinalSide =
          (sides.heardFinal && existing.heardFinalAt === 0) ||
          (sides.translatedFinal && existing.translatedFinalAt === 0);
        if (hasFinal && newFinalSide && (heardNorm || translatedNorm || existing.heardNorm || existing.translatedNorm)) {
          const twin = this.semanticTwin({
            speakerId: args.speakerId,
            heardNorm: heardNorm || existing.heardNorm,
            translatedNorm: translatedNorm || existing.translatedNorm,
            sides,
            syncCopy,
            now,
            candidate: existing,
          });
          if (twin) {
            this.byAlias.set(this.aliasKey(args.speakerId, args.turnId), twin);
            const duplicateFinal = this.isDuplicateFinal(twin, heardNorm, translatedNorm, sides);
            this.absorb(twin, heardNorm, translatedNorm, syncCopy, sides, now);
            if (duplicateFinal) this.duplicatesSuppressed += 1;
            return { canonicalId: twin.canonicalId, duplicateFinal };
          }
        }
        const duplicateFinal = this.isDuplicateFinal(existing, heardNorm, translatedNorm, sides);
        this.absorb(existing, heardNorm, translatedNorm, syncCopy, sides, now);
        if (duplicateFinal) this.duplicatesSuppressed += 1;
        return { canonicalId: existing.canonicalId, duplicateFinal };
      }
    }

    // 2. Final-semantic alias (copies minted without a shared id).
    if (hasFinal && (heardNorm || translatedNorm)) {
      const twin = this.semanticTwin({
        speakerId: args.speakerId,
        heardNorm,
        translatedNorm,
        sides,
        syncCopy,
        now,
        candidate: null,
      });
      if (twin) {
        if (args.turnId) this.byAlias.set(this.aliasKey(args.speakerId, args.turnId), twin);
        const duplicateFinal = this.isDuplicateFinal(twin, heardNorm, translatedNorm, sides);
        this.absorb(twin, heardNorm, translatedNorm, syncCopy, sides, now);
        if (duplicateFinal) this.duplicatesSuppressed += 1;
        return { canonicalId: twin.canonicalId, duplicateFinal };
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
      originSync: syncCopy,
      firstSeenAt: now,
      lastSeenAt: now,
      heardFinalAt: sides.heardFinal ? now : 0,
      translatedFinalAt: sides.translatedFinal ? now : 0,
      voicedAt: 0,
      voicedSource: null,
      voicedOwnerKey: null,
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

  /** Duplicate ONLY when every final side carried was already
   * final on that side with equal text. A first final on a side
   * (even with text equal to the shown interim) and a corrected
   * final (different text) are never duplicates. */
  private isDuplicateFinal(
    r: UtteranceRecord,
    heardNorm: string,
    translatedNorm: string,
    sides: FinalSides,
  ): boolean {
    if (!sides.heardFinal && !sides.translatedFinal) return false;
    if (sides.heardFinal) {
      if (r.heardFinalAt === 0) return false;
      if (heardNorm !== "" && heardNorm !== r.heardNorm) return false;
      if (heardNorm === "" && r.heardNorm === "") return false;
    }
    if (sides.translatedFinal) {
      if (r.translatedFinalAt === 0) return false;
      if (translatedNorm !== "" && translatedNorm !== r.translatedNorm) return false;
      if (translatedNorm === "" && r.translatedNorm === "") return false;
    }
    return true;
  }

  private semanticTwin(args: {
    speakerId: string;
    heardNorm: string;
    translatedNorm: string;
    sides: FinalSides;
    syncCopy: boolean;
    now: number;
    candidate: UtteranceRecord | null;
  }): UtteranceRecord | null {
    const { speakerId, heardNorm, translatedNorm, sides, syncCopy, now, candidate } = args;
    for (let i = this.records.length - 1; i >= 0; i--) {
      const r = this.records[i];
      if (r === candidate || r.speakerId !== speakerId) continue;
      const twinFinalAt = UtteranceRegistry.finalAt(r);
      if (twinFinalAt === 0) continue;
      if (now - twinFinalAt > UTTERANCE_ALIAS_WINDOW_MS) continue;
      const heardMatch = heardNorm !== "" && heardNorm === r.heardNorm;
      const translatedMatch = translatedNorm !== "" && translatedNorm === r.translatedNorm;
      if (!heardMatch && !translatedMatch) continue;
      if (heardNorm && r.heardNorm && heardNorm !== r.heardNorm) continue;
      if (translatedNorm && r.translatedNorm && translatedNorm !== r.translatedNorm) continue;

      const speechEnd = UtteranceRegistry.speechEndAt(r);
      if (candidate) {
        // Candidate has its own progression. Began after the
        // twin's speech ended => the speaker spoke again: a
        // genuine repeat, whatever paths the twin absorbed.
        // Overlapped the twin's speech window => a concurrent
        // second translator of the same speech: a copy.
        if (candidate.firstSeenAt > speechEnd + UTTERANCE_OVERLAP_MS) continue;
        return r;
      }
      // One-patch final, no progression: copy-shaped arrivals.
      const halfTranslated = sides.translatedFinal && !heardNorm;
      const halfHeard = sides.heardFinal && !translatedNorm;
      const withinCopyLag = now - twinFinalAt <= UTTERANCE_COPY_LAG_MS;
      // The local+sync pair marker is CONSUMED once both copies
      // landed: after the copy lag, a further arrival is the
      // speaker repeating themselves, on either path.
      const pairComplete = r.sawSync && r.sawLocal;
      if (halfTranslated) {
        // Translated-only late final: a genuine repeat carries
        // its heard progression; this shape never does.
        return r;
      }
      if (halfHeard) {
        // Heard-only late copy aliases (completing a
        // translated-only twin, or the sync copy of a closed
        // row). A local heard-final after the copy lag is the
        // start of a genuine repeat — its translation follows.
        if (!r.heardPresent || syncCopy || withinCopyLag) {
          if (pairComplete && !withinCopyLag && r.heardPresent) continue;
          return r;
        }
        continue;
      }
      // Both sides in one patch (enriched sync final / second
      // translator closing at once).
      if (withinCopyLag) return r;
      if (pairComplete) continue;
      if (syncCopy !== r.originSync) return r;
      if (!r.heardPresent || !r.translatedPresent) return r;
      // Same path, both sides, after the copy lag: genuine repeat.
      continue;
    }
    return null;
  }

  private absorb(
    r: UtteranceRecord,
    heardNorm: string,
    translatedNorm: string,
    syncCopy: boolean,
    sides: FinalSides,
    now: number,
  ): void {
    // A final side's text is authoritative: a corrected final
    // replaces the interim/earlier wording. An interim only fills
    // an empty side (never rewrites a final).
    if (heardNorm && (!r.heardNorm || sides.heardFinal)) {
      r.heardNorm = heardNorm;
      r.heardPresent = true;
    }
    if (translatedNorm && (!r.translatedNorm || sides.translatedFinal)) {
      r.translatedNorm = translatedNorm;
      r.translatedPresent = true;
    }
    if (syncCopy) r.sawSync = true; else r.sawLocal = true;
    r.lastSeenAt = now;
    if (sides.heardFinal && r.heardFinalAt === 0) r.heardFinalAt = now;
    if (sides.translatedFinal && r.translatedFinalAt === 0) r.translatedFinalAt = now;
  }

  private findRecord(speakerId: string, canonicalId?: string, turnId?: string): UtteranceRecord | undefined {
    if (turnId) {
      const byTurn = this.byAlias.get(this.aliasKey(speakerId, turnId));
      if (byTurn) return byTurn;
    }
    if (canonicalId) {
      const exact = this.records.find((r) => r.canonicalId === canonicalId);
      if (exact) return exact;
      // canonicalId is speaker|baseTurnId: resolve through the
      // alias map so a copy aliased to a twin finds the twin.
      const sep = canonicalId.indexOf("|");
      if (sep > 0) {
        const byCanonicalTurn = this.byAlias.get(
          this.aliasKey(speakerId, canonicalId.slice(sep + 1)),
        );
        if (byCanonicalTurn) return byCanonicalTurn;
      }
    }
    return undefined;
  }

  private ownerKey(
    speakerId: string,
    source: UtteranceSource,
    canonicalId?: string,
    turnId?: string,
  ): string | null {
    // Source-scoped: the fan-out copy and the local engine carry
    // the same base turn id but are DIFFERENT voice owners —
    // only clause parts from the same path+turn continue.
    if (turnId) return `${source}|${this.aliasKey(speakerId, turnId)}`;
    if (canonicalId) return `${source}|${canonicalId}`;
    return null;
  }

  /**
   * The one voice claim per utterance, taken at the speak
   * boundary. First claim wins; clause parts from the same turn
   * (same owner key) continue; another path/turn for the same
   * canonical utterance stands down; text-only cross-path copies
   * stand down inside the short text window, while a genuine
   * repeat seconds later voices on any path. `registerOnly`
   * records a voice that already sounded (streamed Live audio
   * cannot be pre-claimed) so other paths stand down.
   */
  claimVoice(args: {
    speakerId: string;
    canonicalId?: string;
    turnId?: string;
    text: string;
    source: UtteranceSource;
    nowMs?: number;
    registerOnly?: boolean;
  }): boolean {
    const now = args.nowMs ?? Date.now();
    const textNorm = normalizeUtteranceText(args.text);
    if (!textNorm) return false;
    const target = this.findRecord(args.speakerId, args.canonicalId, args.turnId);
    const owner = this.ownerKey(args.speakerId, args.source, args.canonicalId, args.turnId);
    for (let i = this.records.length - 1; i >= 0; i--) {
      const r = this.records[i];
      if (r.speakerId !== args.speakerId || r.voicedAt === 0) continue;
      if (now - r.voicedAt > VOICE_CLAIM_WINDOW_MS) continue;
      const sameOwner = owner !== null && r.voicedOwnerKey === owner;
      if (sameOwner) continue;
      const sameUtterance =
        (target !== undefined && r === target) ||
        (args.canonicalId !== undefined && r.canonicalId === args.canonicalId);
      const sameTextOtherPath =
        r.translatedNorm === textNorm &&
        r.voicedSource !== args.source &&
        now - r.voicedAt <= VOICE_TEXT_CLAIM_WINDOW_MS;
      if (sameUtterance || sameTextOtherPath) {
        if (!args.registerOnly) this.voiceClaimsSuppressed += 1;
        return false;
      }
    }
    let record = target;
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
        originSync: args.source === "sync" || args.source === "fanout",
        firstSeenAt: now,
        lastSeenAt: now,
        heardFinalAt: 0,
        translatedFinalAt: 0,
        voicedAt: 0,
        voicedSource: null,
        voicedOwnerKey: null,
      };
      this.records.push(record);
      if (this.records.length > 500) this.records.splice(0, this.records.length - 500);
    }
    if (record.voicedAt === 0 || now - record.voicedAt > VOICE_CLAIM_WINDOW_MS) {
      record.voicedAt = now;
      record.voicedSource = args.source;
      record.voicedOwnerKey = owner;
      if (!record.translatedNorm) record.translatedNorm = textNorm;
    }
    return true;
  }

  /** Release a voice claim after a TTS failure: the claim must
   * not be consumed permanently when nothing sounded, so the
   * other path can still speak the utterance. Only the claiming
   * source/owner can release its own claim. */
  releaseVoiceClaim(args: {
    speakerId: string;
    canonicalId?: string;
    turnId?: string;
    /** Text-only claims (Web Speech) release by voiced text. */
    text?: string;
    source: UtteranceSource;
  }): boolean {
    const owner = this.ownerKey(args.speakerId, args.source, args.canonicalId, args.turnId);
    const record = this.findRecord(args.speakerId, args.canonicalId, args.turnId);
    const candidates = record ? [record] : this.records;
    for (const r of candidates) {
      if (r.speakerId !== args.speakerId || r.voicedAt === 0) continue;
      if (r.voicedSource !== args.source) continue;
      if (owner !== null && r.voicedOwnerKey !== null && r.voicedOwnerKey !== owner) continue;
      if (args.text && r.translatedNorm !== normalizeUtteranceText(args.text)) continue;
      r.voicedAt = 0;
      r.voicedSource = null;
      r.voicedOwnerKey = null;
      return true;
    }
    return false;
  }

  /** Peek (no claim taken): has another path already claimed this
   * utterance's voice? Fan-out enqueue/drain ordering checks. */
  voiceClaimedByOther(args: {
    speakerId: string;
    canonicalId?: string;
    turnId?: string;
    text: string;
    source: UtteranceSource;
    nowMs?: number;
  }): boolean {
    const now = args.nowMs ?? Date.now();
    const textNorm = normalizeUtteranceText(args.text);
    const target = this.findRecord(args.speakerId, args.canonicalId, args.turnId);
    const owner = this.ownerKey(args.speakerId, args.source, args.canonicalId, args.turnId);
    for (let i = this.records.length - 1; i >= 0; i--) {
      const r = this.records[i];
      if (r.speakerId !== args.speakerId || r.voicedAt === 0) continue;
      if (now - r.voicedAt > VOICE_CLAIM_WINDOW_MS) continue;
      if (owner !== null && r.voicedOwnerKey === owner) continue;
      const sameUtterance =
        (target !== undefined && r === target) ||
        (args.canonicalId !== undefined && r.canonicalId === args.canonicalId);
      const sameTextOtherPath =
        textNorm !== "" &&
        r.translatedNorm === textNorm &&
        r.voicedSource !== args.source &&
        now - r.voicedAt <= VOICE_TEXT_CLAIM_WINDOW_MS;
      if (sameUtterance || sameTextOtherPath) return true;
    }
    return false;
  }

  /** Has this utterance (by alias id) already closed its
   * TRANSLATED side? Rescue / watchdog stale-work cancellation
   * checks this before spending a provider call on a copy whose
   * translation already landed. Heard-final alone is NOT closed:
   * that is exactly the rescuable state. */
  alreadyFinal(speakerId: string, turnId: string): boolean {
    const r = this.byAlias.get(this.aliasKey(speakerId, turnId));
    return r !== undefined && r.translatedFinalAt > 0;
  }

  /** Rescue stale-skip for a NON-final copy whose twin already
   * finalised: true when this turn's alias record closed, or a
   * same-heard-text twin closed its translated side and this
   * copy's progression overlapped that speech window (concurrent
   * copy). A genuine repeat's progression starts after the
   * twin's speech ended and is never skipped. */
  alreadyFinalForTurn(speakerId: string, turnId: string, heardText?: string): boolean {
    if (this.alreadyFinal(speakerId, turnId)) return true;
    const candidate = this.byAlias.get(this.aliasKey(speakerId, turnId));
    const heardNorm = normalizeUtteranceText(heardText ?? candidate?.heardNorm ?? "");
    if (!heardNorm) return false;
    for (let i = this.records.length - 1; i >= 0; i--) {
      const r = this.records[i];
      if (r === candidate || r.speakerId !== speakerId) continue;
      if (r.translatedFinalAt === 0 || r.heardNorm !== heardNorm) continue;
      if (!candidate) return true;
      if (candidate.firstSeenAt <= UtteranceRegistry.speechEndAt(r) + UTTERANCE_OVERLAP_MS) {
        return true;
      }
    }
    return false;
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
