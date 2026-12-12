/**
 * JusTalk conference core (Dec 11, 2026) — pure, testable logic for
 * 3–4 person rooms on top of the existing PeerJS mesh (max 4, every
 * client media+data connected to every other: 6 links at 4 people).
 *
 * The mesh, engines, hold semantics and voice watchdog already exist
 * (Dec 1 group + Dec 11 latency/hold rounds). This module adds what
 * conference was missing:
 *  - identity: a display name per person, initials, a stable colour
 *    per roster slot (same on every phone, because the roster order
 *    is host-broadcast and shared);
 *  - translation routing + fan-out dedup: for each speaker, listeners
 *    are grouped by target language and ONE designated listener per
 *    target language runs the translation engine for that speaker.
 *    The designated listener broadcasts the turn (heard + translated)
 *    to the room; same-target listeners render it and voice it
 *    locally, same-language listeners hear the original (no TTS).
 *    So a turn is translated once per target language, never once
 *    per listener — the free-tier budget scales with languages in
 *    the room (≤3 targets), not headcount;
 *  - a conference voice queue: translated finals from different
 *    speakers never talk over each other on one phone; the active
 *    speaker's turn barges ahead of queued turns from people who
 *    have stopped, and nothing is dropped (hold, no missed turns);
 *  - latency instrumentation per speaker→listener-language pair,
 *    with honest floors (free engines cannot beat them);
 *  - host-control + roster membership rules (join/leave/rejoin,
 *    language/name/mute changes) as a pure reducer for tests.
 *
 * 1:1 calls are deliberately untouched: with fewer than 3 people in
 * the roster every listener translates for themselves exactly as
 * before (including the same-language heard-only engine path).
 */
import type { Lang } from "./peer";

export const CONFERENCE_MIN_PEOPLE = 3;
export const CONFERENCE_MAX_PEOPLE = 4;

export type ConfParticipant = {
  id: string;
  lang: Lang | null;
  name?: string | null;
  muted?: boolean;
  isHost?: boolean;
  deviceId?: string | null;
};

/* ------------------------------------------------------------------ */
/* Identity                                                            */
/* ------------------------------------------------------------------ */

/** Distinct, colour-blind-safer slot colours (roster order). White
 * initials on each pass contrast at avatar size. */
export const AVATAR_COLORS = ["#0f766e", "#7c3aed", "#b45309", "#be185d"] as const;

export function sanitizeDisplayName(raw: unknown, fallback = ""): string {
  if (typeof raw !== "string") return fallback;
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return clean.slice(0, 24) || fallback;
}

/** Initials from a display name ("Rakesh Tumma" → "RT", "Ana" → "A").
 * Falls back to the role label's first letter (Host → "H"). */
export function initialsFor(name: string | null | undefined, fallbackLabel: string): string {
  const clean = sanitizeDisplayName(name ?? "");
  const source = clean || fallbackLabel;
  const words = source.split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  const first = [...words[0]][0] ?? "?";
  if (words.length === 1) return first.toUpperCase();
  const second = [...words[words.length - 1]][0] ?? "";
  return (first + second).toUpperCase();
}

/** Colour for a roster slot. Roster order is shared by every phone
 * (host broadcast), so the same person is the same colour everywhere.
 * Out-of-roster ids fall back to a stable hash of the id. */
export function avatarColorFor(rosterIndex: number, id = ""): string {
  if (rosterIndex >= 0) return AVATAR_COLORS[rosterIndex % AVATAR_COLORS.length];
  let h = 0;
  for (const ch of id) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

/** What to call a participant: their chosen name if they gave one,
 * else the role label (Host / Guest N / You). A chosen name is
 * always suffixed by role for the host so authority stays visible. */
export function displayNameFor(
  p: ConfParticipant,
  roleLabel: string,
): string {
  const name = sanitizeDisplayName(p.name ?? "");
  if (!name) return roleLabel;
  if (p.isHost && !/\(host\)/i.test(name)) return `${name} (Host)`;
  return name;
}

/* ------------------------------------------------------------------ */
/* Translation routing + designated-translator election                */
/* ------------------------------------------------------------------ */

export type RoutingPlan = {
  speakerId: string;
  speakerLang: Lang | null;
  /** Distinct target languages that need a translation of this speaker. */
  targetLangs: Lang[];
  /** target lang → the one listener who runs the engine for it. */
  designated: Partial<Record<Lang, string>>;
  /** Listeners who hear the original voice (same language). */
  originalListeners: string[];
  /** Listeners who receive a fan-out translation (not designated). */
  fanoutListeners: string[];
};

/**
 * The routing plan for one speaker. Deterministic from the roster
 * alone (designated = lowest peer id among that language's
 * listeners), so every phone computes the same election with no
 * vote and no extra messages. When the designated listener leaves
 * or changes language, the next-lowest id is designated by the same
 * rule — takeover is just re-running this function on the new
 * roster.
 */
export function routingPlan(
  participants: ConfParticipant[],
  speakerId: string,
): RoutingPlan {
  const speaker = participants.find((p) => p.id === speakerId);
  const speakerLang = speaker?.lang ?? null;
  const designated: Partial<Record<Lang, string>> = {};
  const originalListeners: string[] = [];
  const fanoutListeners: string[] = [];
  const byLang = new Map<Lang, string[]>();
  for (const p of participants) {
    if (p.id === speakerId || !p.lang) continue;
    if (speakerLang && p.lang === speakerLang) {
      originalListeners.push(p.id);
      continue;
    }
    const list = byLang.get(p.lang) ?? [];
    list.push(p.id);
    byLang.set(p.lang, list);
  }
  for (const [lang, ids] of byLang) {
    const sorted = [...ids].sort();
    designated[lang] = sorted[0];
    fanoutListeners.push(...sorted.slice(1));
  }
  return {
    speakerId,
    speakerLang,
    targetLangs: [...byLang.keys()].sort(),
    designated,
    originalListeners,
    fanoutListeners,
  };
}

export type MyRoutingAction =
  | "translate" // I run the engine for this speaker (1:1, or designated)
  | "receive-fanout" // a same-language listener translates; I render + voice theirs
  | "original" // same language as the speaker: hear them, no TTS
  | "none"; // unknown speaker/language yet

export function myRoutingAction(
  participants: ConfParticipant[],
  myId: string | null,
  speakerId: string,
): { action: MyRoutingAction; designatedId: string | null; targetLang: Lang | null } {
  const me = participants.find((p) => p.id === myId);
  const speaker = participants.find((p) => p.id === speakerId);
  if (!me || !speaker || !me.lang || !speaker.lang) {
    return { action: "none", designatedId: null, targetLang: me?.lang ?? null };
  }
  // 1:1 (or roster not yet formed): legacy behaviour, untouched.
  if (participants.length < CONFERENCE_MIN_PEOPLE) {
    return { action: "translate", designatedId: myId, targetLang: me.lang };
  }
  if (me.lang === speaker.lang) {
    return { action: "original", designatedId: null, targetLang: me.lang };
  }
  const plan = routingPlan(participants, speakerId);
  const designatedId = plan.designated[me.lang] ?? null;
  return {
    action: designatedId === myId ? "translate" : "receive-fanout",
    designatedId,
    targetLang: me.lang,
  };
}

/** Every (speaker → targetLang → designated) triple in the room.
 * The total engine count a conference needs: at most one per
 * ordered language pair present, never one per listener. */
export function conferenceEnginePlan(
  participants: ConfParticipant[],
): Array<{ speakerId: string; targetLang: Lang; designatedId: string }> {
  const out: Array<{ speakerId: string; targetLang: Lang; designatedId: string }> = [];
  for (const p of participants) {
    const plan = routingPlan(participants, p.id);
    for (const lang of plan.targetLangs) {
      const designatedId = plan.designated[lang];
      if (designatedId) out.push({ speakerId: p.id, targetLang: lang, designatedId });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Fan-out dedup registry                                              */
/* ------------------------------------------------------------------ */

export function fanoutKey(speakerId: string, turnId: string, targetLang: Lang): string {
  return `${speakerId}|${turnId}|${targetLang}`;
}

/**
 * Counts translations actually performed, keyed by
 * (speaker, turn, target language). A second claim for the same key
 * is a duplicate translation of the same turn into the same
 * language — the exact waste fan-out dedup exists to prevent — and
 * is refused/counted so tests (and diagnostics) can prove the count
 * per turn equals the number of distinct target languages.
 */
export class FanoutRegistry {
  private claimed = new Set<string>();
  private perTarget = new Map<Lang, number>();
  duplicatesRefused = 0;
  received = 0;

  /** Claim the right to translate this turn into targetLang.
   * True = first claim (translate it); false = already claimed. */
  claim(speakerId: string, turnId: string, targetLang: Lang): boolean {
    const key = fanoutKey(speakerId, turnId, targetLang);
    if (this.claimed.has(key)) {
      this.duplicatesRefused += 1;
      return false;
    }
    this.claimed.add(key);
    this.perTarget.set(targetLang, (this.perTarget.get(targetLang) ?? 0) + 1);
    // Bounded memory over a long call: turn ids are unique, old
    // claims can never be re-claimed legitimately after ~500 turns.
    if (this.claimed.size > 2000) {
      const keep = [...this.claimed].slice(-1000);
      this.claimed = new Set(keep);
    }
    return true;
  }

  noteReceived(): void {
    this.received += 1;
  }

  snapshot(): { translated: number; byTarget: Record<string, number>; duplicatesRefused: number; received: number } {
    return {
      translated: [...this.perTarget.values()].reduce((a, b) => a + b, 0),
      byTarget: Object.fromEntries(this.perTarget),
      duplicatesRefused: this.duplicatesRefused,
      received: this.received,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Conference voice queue (no overlap chaos, barge-in, no drops)       */
/* ------------------------------------------------------------------ */

export type QueuedVoice = {
  turnId: string;
  speakerId: string;
  text: string;
  lang: Lang;
  at: number;
};

/**
 * Serialises translated voice on ONE phone across speakers.
 * Rules:
 *  - one utterance at a time (the caller drains serially);
 *  - barge-in: a turn from the participant who is speaking NOW
 *    jumps ahead of queued turns from people who have stopped —
 *    the live conversation outranks the backlog;
 *  - nothing is ever dropped for age or depth (hold semantics):
 *    a long backlog drains in order, it does not shed turns;
 *  - the same turn enqueued twice (fan-out re-delivery) voices once.
 */
export class ConferenceVoiceQueue {
  private items: QueuedVoice[] = [];
  private seen = new Set<string>();
  activeSpeakerId: string | null = null;

  enqueue(item: QueuedVoice): boolean {
    if (!item.text.trim()) return false;
    if (this.seen.has(item.turnId)) return false;
    this.seen.add(item.turnId);
    if (this.seen.size > 2000) this.seen = new Set([...this.seen].slice(-1000));
    this.items.push(item);
    return true;
  }

  setActiveSpeaker(id: string | null): void {
    this.activeSpeakerId = id;
  }

  /** Next turn to voice: active speaker's oldest first (barge-in),
   * else the oldest queued turn overall. */
  next(): QueuedVoice | null {
    if (this.items.length === 0) return null;
    let idx = 0;
    if (this.activeSpeakerId) {
      const activeIdx = this.items.findIndex((i) => i.speakerId === this.activeSpeakerId);
      if (activeIdx > 0) idx = activeIdx;
    }
    const [item] = this.items.splice(idx, 1);
    return item;
  }

  peekOrder(): string[] {
    const copy = [...this.items];
    const order: string[] = [];
    const active = this.activeSpeakerId;
    while (copy.length > 0) {
      let idx = 0;
      if (active) {
        const ai = copy.findIndex((i) => i.speakerId === active);
        if (ai > 0) idx = ai;
      }
      order.push(copy.splice(idx, 1)[0].turnId);
    }
    return order;
  }

  get size(): number {
    return this.items.length;
  }

  clear(): void {
    this.items = [];
    this.seen.clear();
    this.activeSpeakerId = null;
  }
}

/* ------------------------------------------------------------------ */
/* Latency instrumentation                                             */
/* ------------------------------------------------------------------ */

/**
 * Honest floors for the free-engine pipeline, from the Dec 11
 * latency round measurements: speculative partials land ~734 ms
 * (Hindi/English) after speech starts; a final translation + voice
 * start is ~1–2 s after the sentence ends. Conference adds one
 * data-channel hop for fan-out listeners (tens of ms on a healthy
 * link) — it does not remove the engine floor, and no UI copy may
 * claim otherwise.
 */
export const CONFERENCE_LATENCY_FLOORS = {
  speculativePartialMs: 700,
  finalTextMs: 1000,
  voiceStartMs: 1200,
  fanoutHopMs: 50,
} as const;

export type LatencyStage = "partial" | "final" | "voice" | "fanout";

export class ConferenceLatency {
  private samples = new Map<string, number[]>();

  static pairKey(speakerId: string, targetLang: Lang, stage: LatencyStage): string {
    return `${speakerId}->${targetLang}:${stage}`;
  }

  record(speakerId: string, targetLang: Lang, stage: LatencyStage, ms: number): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > 120_000) return;
    const key = ConferenceLatency.pairKey(speakerId, targetLang, stage);
    const list = this.samples.get(key) ?? [];
    list.push(ms);
    if (list.length > 200) list.splice(0, list.length - 200);
    this.samples.set(key, list);
  }

  summary(): Record<string, { count: number; p50: number; p95: number; max: number }> {
    const out: Record<string, { count: number; p50: number; p95: number; max: number }> = {};
    for (const [key, list] of this.samples) {
      const sorted = [...list].sort((a, b) => a - b);
      const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
      out[key] = {
        count: sorted.length,
        p50: Math.round(pick(0.5)),
        p95: Math.round(pick(0.95)),
        max: Math.round(sorted[sorted.length - 1]),
      };
    }
    return out;
  }
}

/* ------------------------------------------------------------------ */
/* Host controls + roster membership (pure rules)                      */
/* ------------------------------------------------------------------ */

export type HostAction = "mute-request" | "end-for-all" | "copy-link";

/** Minimal host controls: only the host may mute-request another
 * participant or end the call for everyone; anyone may copy the
 * invite link. A mute REQUEST is honoured by the target's own app
 * (a web page cannot force another phone's mic off) — the target
 * mutes itself and broadcasts its muted state. */
export function canHostControl(
  participants: ConfParticipant[],
  actorId: string | null,
  action: HostAction,
  targetId?: string,
): boolean {
  if (!actorId) return false;
  if (action === "copy-link") return participants.some((p) => p.id === actorId);
  const actor = participants.find((p) => p.id === actorId);
  if (!actor?.isHost) return false;
  if (action === "mute-request") return !!targetId && targetId !== actorId;
  return true; // end-for-all
}

export type RosterEvent =
  | { kind: "join"; participant: ConfParticipant }
  | { kind: "leave"; id: string }
  | { kind: "profile"; id: string; lang?: Lang | null; name?: string | null; muted?: boolean };

export type RosterResult = {
  participants: ConfParticipant[];
  /** Why a join was refused, when it was. */
  refused?: "full" | "duplicate";
  /** Id replaced by a same-device rejoin, when one happened. */
  replacedId?: string;
};

/**
 * Membership rules, mirroring the host roster in app/page.tsx:
 * cap 4; a rejoin from the same device replaces its stale entry
 * (never counts as a 5th person); leave removes; profile changes
 * (language/name/mute mid-call) update in place and propagate via
 * the next roster broadcast.
 */
export function applyRosterEvent(
  participants: ConfParticipant[],
  event: RosterEvent,
): RosterResult {
  if (event.kind === "leave") {
    return { participants: participants.filter((p) => p.id !== event.id) };
  }
  if (event.kind === "profile") {
    return {
      participants: participants.map((p) =>
        p.id === event.id
          ? {
              ...p,
              ...(event.lang !== undefined ? { lang: event.lang } : {}),
              ...(event.name !== undefined ? { name: sanitizeDisplayName(event.name ?? "") || null } : {}),
              ...(event.muted !== undefined ? { muted: event.muted } : {}),
            }
          : p,
      ),
    };
  }
  const incoming = event.participant;
  if (participants.some((p) => p.id === incoming.id)) {
    return { participants, refused: "duplicate" };
  }
  const stale = incoming.deviceId
    ? participants.find((p) => p.deviceId && p.deviceId === incoming.deviceId)
    : undefined;
  const base = stale ? participants.filter((p) => p.id !== stale.id) : participants;
  if (base.length >= CONFERENCE_MAX_PEOPLE) {
    return { participants, refused: "full" };
  }
  return {
    participants: [
      ...base,
      { ...incoming, name: sanitizeDisplayName(incoming.name ?? "") || null },
    ],
    ...(stale ? { replacedId: stale.id } : {}),
  };
}
