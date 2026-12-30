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
import { ConversationContext, contextFromLedger } from "./context";
import { mintRoomGeneration } from "./room";
import type { JtceLang } from "./envelope";

export interface HeldSilencePatch {
  key: string;
  speakerId: string;
  turnId?: string;
  heard: string;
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
  ledger: JtceLedger;
  intents = new PlaybackIntentRegistry();
  timing = new Map<string, UtteranceLatency>();
  quota: QuotaBudget;
  scheduler = new PlaybackScheduler();
  segmenter = new ClauseSegmenter();
  segmenterEvents = { onsets: 0, clauseCuts: 0, closes: 0, lastOnsetAtMs: 0 };
  /** Display hold per speaker box. */
  holds = new Map<string, DisplayHold>();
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
  }

  /** Adopt/confirm a generation announced by the host/peer.
   *  Returns "confirmed" | "adopted" | "mismatch". A link
   *  generation that disagrees is a stale link — mismatch is
   *  surfaced plainly by the caller, never silently joined. */
  negotiateGeneration(announced: string): "confirmed" | "adopted" | "mismatch" {
    if (!announced) return "mismatch";
    if (announced === this.generation) {
      this.generationConfirmed = true;
      return "confirmed";
    }
    if (this.linkGeneration && announced !== this.linkGeneration) {
      this.counters.generationMismatches += 1;
      return "mismatch";
    }
    if (this.ledger.snapshot().utterances === 0 && !this.generationConfirmed) {
      // Joiner minted a placeholder before hearing the host:
      // adopt the room's real generation while ledger is empty.
      this.generation = announced;
      this.ledger = new JtceLedger(announced);
      this.generationConfirmed = true;
      return "adopted";
    }
    this.counters.generationMismatches += 1;
    return "mismatch";
  }

  contextLines(): string[] {
    const ctx: ConversationContext = contextFromLedger(this.ledger);
    return ctx.lines();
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
    atMs: number;
  }): LedgerVerdict {
    return this.ledger.applyLegacyPatch(patch);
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
    };
  }
}
