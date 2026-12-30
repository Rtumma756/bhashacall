/**
 * JTCE vNext — live call session (fix round 1, Dec 30 2026).
 *
 * Pure: no DOM, no env, no provider. Unit-tested in node.
 *
 * One session = one call. The tester proved the previous
 * wiring kept ledger/generation/intents/timing for the life
 * of the TAB: call 2's same speaker + same turnId was dropped
 * as a duplicate of call 1. This class owns every piece of
 * JTCE state so create/join starts a fresh session (new or
 * link-carried generation) and End/teardown destroys it.
 *
 * Also owns the silence HOLD queue: a low-evidence heard
 * final is held pending corroboration (a second leg agreeing,
 * or an agreeing heard patch from another engine) — held is
 * NOT tombstoned. A genuine quiet "thank you" that expires
 * uncorroborated can still row when repeated; nothing is
 * permanently guard-dropped by the hold.
 */

import { PlaybackIntentRegistry, PlaybackScheduler, silenceGateDecision, textAgreement, SECOND_LEG_AGREEMENT_MIN } from "./gates";
import { JtceLedger, type LedgerVerdict } from "./ledger";
import { ClauseSegmenter } from "./segmenter";
import { DisplayHold, QuotaBudget, type UtteranceLatency } from "./quota-latency";
import { ContextEngine } from "./context-engine";
import { LegPool } from "./leg-pool";
import {
  ReceiverLedger, SpeakerIntentRegistry,
  type ClauseEnvelope, type ReceiverVerdict, type SpeakerEnvelope,
} from "./speaker";
import { mintRoomGeneration } from "./room";
import { SessionCoordinator } from "./coordinator";
import type { JtceLang } from "./envelope";

export interface HeldSilencePatch {
  key: string;
  speakerId: string;
  turnId?: string;
  heard: string;
  /** Tester R1 H5: bundled translation survives the hold. */
  translated?: string;
  translatedFinal?: boolean;
  heldAtMs: number;
  expiresAtMs: number;
  reason: string;
}

export const SILENCE_HOLD_MS = 6_000;

export class JtceCallSession {
  generation: string;
  /** Generation the invite link promised, if any. */
  readonly linkGeneration: string | null;
  /** True once a peer/host announcement confirmed generation. */
  generationConfirmed = false;
  /** Tester R1 S3: mismatch blocks rendering until fresh link. */
  generationMismatch = false;
  ledger: JtceLedger;
  intents = new PlaybackIntentRegistry();
  timing = new Map<string, UtteranceLatency>();
  quota: QuotaBudget;
  scheduler = new PlaybackScheduler();
  segmenter = new ClauseSegmenter();
  segmenterEvents = { onsets: 0, clauseCuts: 0, closes: 0, lastOnsetAtMs: 0 };
  /** Display hold per speaker box. */
  holds = new Map<string, DisplayHold>();
  /** Round 2: committed-only context ledger (entity pins). */
  contextEngine: ContextEngine;
  /** Round 2: speaker-owned receiver ledger (single writer
   *  for clause envelopes; legacy funnel ledger above stays
   *  for vnext/legacy speakers in mixed rooms). */
  receiver: ReceiverLedger;
  speakerIntents = new SpeakerIntentRegistry();
  /** Round 2 leg pools (Gemini primary, Groq fallback only). */
  translatePool: LegPool;
  asrPool: LegPool;
  /** Per-peer capabilities from hello/roster ("speaker1"). */
  peerCaps = new Map<string, string[]>();
  /** Option A SRC-f: cap staleness state per peer. Caps carry
   *  a sender epoch (per call-session incarnation) + monotonic
   *  seq (incremented on every cap-state change). A delayed
   *  speaker1 hello/roster arriving after a clear can no longer
   *  re-suppress engines (deafness race), and a delayed clear
   *  cannot resurrect duplicate writers. Retired epochs (peer
   *  rejoined under a new incarnation) stay rejected. */
  private peerCapKnown = new Set<string>();
  private peerCapStamps = new Map<string, {
    epoch: string | null; seq: number; retiredEpochs: string[];
  }>();
  /** Single-writer session coordinator (ChatGPT adopt). */
  coordinator: SessionCoordinator;
  /** R5 same-room strict: explicit user toggle (no reliable
   *  auto signal). Strict = floor tail 400 ms + peer playback
   *  intent blocks my TTS until it ends, so two phones in one
   *  room never sound together. Capture never gated. */
  roomMode: "remote" | "same-room" = "remote";
  myId = "";
  myLang: JtceLang = "en";
  private silenceHolds = new Map<string, HeldSilencePatch>();
  counters = {
    silenceHeld: 0,
    silenceCorroborated: 0,
    silenceExpired: 0,
    generationMismatches: 0,
  };

  constructor(opts: { generation?: string; linkGeneration?: string | null; nowMs: number; participants?: number }) {
    this.linkGeneration = opts.linkGeneration ?? null;
    this.generation = opts.generation ?? opts.linkGeneration ?? mintRoomGeneration();
    this.ledger = new JtceLedger(this.generation);
    this.quota = new QuotaBudget(opts.nowMs, undefined, opts.participants ?? 1);
    this.contextEngine = new ContextEngine(this.generation);
    this.receiver = new ReceiverLedger({
      generation: this.generation, participantId: "", myLang: "en",
    });
    this.coordinator = new SessionCoordinator(this.generation);
    this.translatePool = LegPool.translate(opts.nowMs);
    this.asrPool = LegPool.asr(opts.nowMs);
  }

  /** Adopt/confirm a generation announced by the host/peer.
   *  Returns "confirmed" | "adopted" | "mismatch". A link
   *  generation that disagrees is a stale link — mismatch is
   *  surfaced plainly by the caller, never silently joined. */
  negotiateGeneration(
    announced: string,
    opts: { authoritative?: boolean } = {},
  ): "confirmed" | "adopted" | "mismatch" | "ignored" {
    if (!announced) return "mismatch";
    if (announced === this.generation) {
      this.generationConfirmed = true;
      this.generationMismatch = false;
      return "confirmed";
    }
    // Tester R1 S5: only the HOST announcement is
    // authoritative. A guest placeholder never moves a
    // joiner (then the host would look like a mismatch).
    if (!opts.authoritative) return "ignored";
    if (this.linkGeneration && announced !== this.linkGeneration) {
      this.counters.generationMismatches += 1;
      this.generationMismatch = true;
      return "mismatch";
    }
    if (this.ledger.snapshot().utterances === 0 && !this.generationConfirmed) {
      // Adopt host generation; EVERY per-call state resets
      // (tester R1 S2: holds/timing/intents/holds/scheduler
      // never carry across generation).
      this.generation = announced;
      this.ledger = new JtceLedger(announced);
      this.contextEngine = new ContextEngine(announced);
      this.receiver.reset(announced);
      this.intents.clear();
      this.speakerIntents = new SpeakerIntentRegistry();
      this.timing.clear();
      this.silenceHolds.clear();
      this.holds.clear();
      this.scheduler.clear();
      this.segmenter = new ClauseSegmenter();
      this.segmenterEvents = { onsets: 0, clauseCuts: 0, closes: 0, lastOnsetAtMs: 0 };
      this.coordinator.reset(announced);
      this.generationConfirmed = true;
      this.generationMismatch = false;
      return "adopted";
    }
    this.counters.generationMismatches += 1;
    this.generationMismatch = true;
    return "mismatch";
  }

  /** Context lines for translate legs: ContextEngine window
   *  (committed-only, entity glossary last). Rebuilt from the
   *  ledger after drop/rejoin replay if the engine is empty
   *  but the ledger has committed utterances. */
  contextLines(myId?: string): string[] {
    // R3: rebuild from ReceiverLedger replay too (speaker
    // envelopes), not only the legacy ledger.
    if (this.contextEngine.snapshot().turns === 0) {
      for (const clause of this.receiver.committedClauses()) {
        this.contextEngine.append({
          utteranceId: `${clause.id}#${clause.clauseSeq}`,
          speakerId: clause.participantId,
          speakerLang: clause.speakerLang, heard: clause.heard,
          translated: clause.translations[this.myLang],
          generation: this.generation, status: "committed",
          atMs: clause.committedAtMs,
        });
      }
    }
    if (this.contextEngine.snapshot().turns === 0) {
      for (const utt of this.ledger.committedUtterances()) {
        const clauses = [...utt.clauses.values()]
          .sort((a, b) => a.clauseSeq - b.clauseSeq);
        const heard = clauses.map((c) => c.heard).filter(Boolean).join(" ").trim();
        const translated = clauses.map((c) => c.translated)
          .filter(Boolean).join(" ").trim();
        if (!heard) continue;
        this.contextEngine.append({
          utteranceId: utt.utteranceId, speakerId: utt.participantId,
          speakerLang: utt.speakerLang, heard,
          translated: translated || undefined,
          generation: this.generation, status: "committed",
          atMs: utt.firstSeenAtMs,
        });
      }
    }
    return this.contextEngine.lines(myId ?? this.myId);
  }

  /** Feed a committed turn into the context ledger. Provisional
   *  / held / echo turns are refused by the engine itself. */
  noteCommitted(input: {
    utteranceId: string; speakerId: string; speakerLang?: JtceLang;
    heard: string; translated?: string; atMs: number;
  }): string {
    return this.contextEngine.append({
      ...input, generation: this.generation, status: "committed",
    });
  }

  /** Speaker-owned envelope entry: receiver ledger verdict +
   *  committed context feed. Sender must own the envelope. */
  applySpeakerEnvelope(
    env: SpeakerEnvelope, senderId: string, nowMs: number,
  ): ReceiverVerdict {
    // Attempt fencing PER CLAUSE (R3 FENCE1): stale revision
    // attempts never commit; clause1 rev1 after clause0 rev2
    // is a different fence and lands.
    if (env.kind === "clause" &&
        !this.coordinator.fence(env.id, this.myId || senderId, env.revision, env.clauseSeq)) {
      return { action: "duplicate", reason: "attempt-fenced" };
    }
    // Semantic commit LIVE (R3 wire-or-remove): provisional
    // interim displays only; committed meaning enters context.
    const semantic = this.coordinator.semanticCommit({
      heardFinal: env.kind === "clause",
      translatedFinal: env.kind === "clause" &&
        (env as ClauseEnvelope).translationState !== "delayed",
      sameLanguage: env.kind === "clause" &&
        (env as ClauseEnvelope).speakerLang === this.myLang,
      provisional: env.kind === "interim",
    });
    const verdict = this.receiver.apply(env, senderId, nowMs);
    // Per-recipient queue LIVE: committed clause queued for
    // me until voiced/receipted (page dequeues).
    if (env.kind === "clause" && semantic === "committed" &&
        (verdict.action === "commit" || verdict.action === "correction")) {
      this.coordinator.enqueue({
        utteranceId: env.id, clauseSeq: env.clauseSeq,
        revision: env.revision, recipientId: this.myId || senderId,
        enqueuedAtMs: nowMs,
      });
    }
    if (env.kind === "clause" && semantic === "committed" &&
        (verdict.action === "commit" || verdict.action === "correction")) {
      const clause = env as ClauseEnvelope;
      this.noteCommitted({
        utteranceId: `${clause.id}#${clause.clauseSeq}`,
        speakerId: clause.participantId,
        speakerLang: clause.speakerLang,
        heard: clause.heard,
        translated: clause.translations[this.myLang],
        atMs: nowMs,
      });
    }
    return verdict;
  }

  /**
   * Record a peer's caps from hello (direct) or roster (host
   * relay). Returns true when the announcement was applied.
   *
   * - caps === undefined means ABSENT (legacy host roster that
   *   carries no cap field, old client): unknown, never a
   *   clear — SRC-d: a legacy host's roster must not wipe caps
   *   learned directly from the peer's hello. Only an explicit
   *   [] (capture failure / not speaker) clears.
   * - Stamped announcements (epoch+seq) apply only when newer
   *   than the last applied stamp for that peer; a new epoch
   *   (rejoin incarnation) retires the old one.
   * - Unstamped announcements (old clients) apply only while
   *   no stamped state exists for the peer.
   */
  notePeerCaps(
    peerId: string,
    caps: string[] | undefined,
    stamp?: { seq?: number; epoch?: string },
  ): boolean {
    if (caps === undefined) return false;
    const seqRaw = typeof stamp?.seq === "number" && Number.isFinite(stamp.seq)
      ? stamp.seq : null;
    const epochRaw = typeof stamp?.epoch === "string" && stamp.epoch
      ? stamp.epoch : null;
    // R5 B1/B2: a PARTIAL stamp (only seq or only epoch) is
    // not a stamp — the r4+ wire always sends both. Partial
    // shapes fall through to the unstamped rule and can never
    // rewind stamped state or mint a half-stamp.
    const stamped = seqRaw !== null && epochRaw !== null;
    const seq = stamped ? seqRaw : null;
    const epoch = stamped ? epochRaw : null;
    const prev = this.peerCapStamps.get(peerId);
    if (stamped) {
      if (prev) {
        if (epoch !== null && prev.retiredEpochs.includes(epoch)) return false;
        if (epoch !== null && prev.epoch !== null && epoch !== prev.epoch) {
          // New incarnation: retire the old epoch, accept.
          this.peerCapStamps.set(peerId, {
            epoch, seq: seq ?? 0,
            retiredEpochs: [...prev.retiredEpochs, prev.epoch].slice(-32), // R5 B3: was 4 — replay after 5 incarnations slipped through
          });
        } else if (seq !== null && seq <= prev.seq && prev.epoch === epoch) {
          return false; // stale / duplicate announcement
        } else {
          this.peerCapStamps.set(peerId, {
            epoch: epoch ?? prev.epoch, seq: seq ?? prev.seq,
            retiredEpochs: prev.retiredEpochs,
          });
        }
      } else {
        this.peerCapStamps.set(peerId, {
          epoch, seq: seq ?? 0, retiredEpochs: [],
        });
      }
    } else if (prev && (prev.epoch !== null || prev.seq > 0)) {
      return false; // unstamped cannot override stamped state
    }
    this.peerCapKnown.add(peerId);
    if (caps.length > 0) this.peerCaps.set(peerId, [...caps]);
    else this.peerCaps.delete(peerId);
    return true;
  }
  peerIsSpeakerOwned(peerId: string): boolean {
    return (this.peerCaps.get(peerId) ?? []).includes("speaker1");
  }
  /** R5 B5: distinguish "cap known cleared" (legacy engines
   *  resumed — envelope must not also write) from "unknown"
   *  (no announcement yet — accept, mixed-room shape). */
  peerSpeakerState(peerId: string): "speaker" | "cleared" | "unknown" {
    if (this.peerIsSpeakerOwned(peerId)) return "speaker";
    return this.peerCapKnown.has(peerId) ? "cleared" : "unknown";
  }

  displayHoldFor(speakerId: string): DisplayHold {
    let hold = this.holds.get(speakerId);
    if (!hold) {
      hold = new DisplayHold();
      this.holds.set(speakerId, hold);
    }
    return hold;
  }

  /**
   * Silence gate for a heard final. Returns deliver / hold /
   * drop. Hold stores the patch for corroboration; it is NOT
   * added to any tombstone set.
   */
  silenceDecision(input: {
    speakerId: string;
    turnId?: string;
    heard: string;
    translated?: string;
    translatedFinal?: boolean;
    turnRms?: number;
    confidence?: number;
    secondLegText?: string | null;
    atMs: number;
  }): { action: "deliver" | "hold" | "drop"; reason: string } {
    const evidence =
      input.turnRms !== undefined && Number.isFinite(input.turnRms)
        ? {
            turnRms: input.turnRms,
            gate: 0.004,
            speechMs: input.turnRms < 0.004 ? 0 : 1000,
            peakRms: input.turnRms,
          }
        : // Missing RMS evidence: unknown, not clear. Stock
          // phrases hold; clear non-stock text is judged by
          // the classifier with no-energy evidence.
          { turnRms: 0, gate: 0.004, speechMs: 0, peakRms: 0 };
    const verdict = silenceGateDecision({
      text: input.heard,
      evidence,
      confidence: input.confidence,
      secondLegText: input.secondLegText,
    });
    if (verdict.action === "hold") {
      const key = `${input.speakerId}|${input.turnId ?? input.heard.trim().toLowerCase()}`;
      this.silenceHolds.set(key, {
        key,
        speakerId: input.speakerId,
        turnId: input.turnId,
        heard: input.heard,
        translated: input.translated,
        translatedFinal: input.translatedFinal,
        heldAtMs: input.atMs,
        expiresAtMs: input.atMs + SILENCE_HOLD_MS,
        reason: verdict.reason,
      });
      this.counters.silenceHeld += 1;
    }
    return verdict;
  }

  /**
   * Corroboration check: an agreeing heard text for the same
   * speaker (second engine leg / repeat) releases the held
   * patch. Returns released holds (caller delivers them).
   */
  corroborate(speakerId: string, heardText: string, atMs: number): HeldSilencePatch[] {
    const released: HeldSilencePatch[] = [];
    for (const hold of [...this.silenceHolds.values()]) {
      if (hold.speakerId !== speakerId) continue;
      if (atMs > hold.expiresAtMs) continue;
      if (textAgreement(hold.heard, heardText) >= SECOND_LEG_AGREEMENT_MIN) {
        this.silenceHolds.delete(hold.key);
        this.counters.silenceCorroborated += 1;
        released.push(hold);
      }
    }
    return released;
  }

  /** Expire holds past their window. Expired ≠ tombstoned:
   *  the same words spoken again are judged fresh. */
  expireSilenceHolds(atMs: number): HeldSilencePatch[] {
    const expired: HeldSilencePatch[] = [];
    for (const hold of [...this.silenceHolds.values()]) {
      if (atMs > hold.expiresAtMs) {
        this.silenceHolds.delete(hold.key);
        this.counters.silenceExpired += 1;
        expired.push(hold);
      }
    }
    return expired;
  }

  get silenceHoldCount(): number {
    return this.silenceHolds.size;
  }

  /** Funnel entry: ledger verdict with monotonic shown text. */
  applyPatch(patch: {
    speakerId: string;
    turnId?: string | null;
    heard?: string;
    heardFinal?: boolean;
    translated?: string;
    translatedFinal?: boolean;
    speakerLang?: JtceLang;
    targetLang?: JtceLang;
    servedBy?: string;
    sameLanguage?: boolean;
    atMs: number;
  }): LedgerVerdict {
    const verdict = this.ledger.applyLegacyPatch(patch);
    // Tester R1 C1: context is COMMITTED-ONLY — both sides
    // final (or same-language heard-only). Provisional heard
    // with an early translatedFinal never enters context.
    // C2: translation travels with heard in the context line.
    if ((verdict.action === "commit" || verdict.action === "update") &&
        verdict.utteranceId) {
      const utt = this.ledger.getUtterance(verdict.utteranceId);
      const clause = utt?.clauses.get(0);
      if (clause?.heardFinal && clause.heard.trim() &&
          (clause.translatedFinal || patch.sameLanguage)) {
        this.noteCommitted({
          utteranceId: verdict.utteranceId, speakerId: patch.speakerId,
          speakerLang: patch.speakerLang, heard: clause.heard,
          translated: clause.translated || undefined, atMs: patch.atMs,
        });
      }
    }
    return verdict;
  }

  snapshot(): Record<string, unknown> {
    return {
      generation: this.generation,
      generationConfirmed: this.generationConfirmed,
      ledger: this.ledger.snapshot(),
      intents: { ...this.intents.counters },
      quota: { ...this.quota.counters, participants: this.quota.participants },
      scheduler: { ...this.scheduler.counters },
      segmenter: { ...this.segmenterEvents },
      silenceHolds: this.silenceHolds.size,
      counters: { ...this.counters },
      context: this.contextEngine.snapshot(),
      receiver: this.receiver.snapshot(),
      peerCaps: Object.fromEntries(this.peerCaps),
      coordinator: this.coordinator.snapshot(),
    };
  }
}
