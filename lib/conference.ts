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
  /** Full catalogue code for a non-core pick (Dec 12 hero);
   * routing still keys on the core `lang`, labels read this. */
  langCode?: string | null;
  name?: string | null;
  muted?: boolean;
  isHost?: boolean;
  deviceId?: string | null;
  /** Stable avatar colour slot, assigned by the host at join and
   * carried in the roster — leaving/rejoining never recolours
   * the people who stay (D9). */
  colorIndex?: number | null;
};

/* ------------------------------------------------------------------ */
/* Identity                                                            */
/* ------------------------------------------------------------------ */

/** Distinct, colour-blind-safer slot colours (roster order). White
 * initials on each pass contrast at avatar size. */
export const AVATAR_COLORS = ["#0f766e", "#7c3aed", "#b45309", "#be185d"] as const;

export function sanitizeDisplayName(raw: unknown, fallback = ""): string {
  if (typeof raw !== "string") return fallback;
  // D9: strip control chars, bidi overrides/isolates (U+202A-202E,
  // U+2066-2069, U+061C) and zero-width chars — a name must render
  // as typed, never reorder or hide the role suffix after it.
  let clean = raw
    .replace(/[\u0000-\u001f\u007f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // D9: role suffixes are the app's to add, never the guest's to
  // claim — "Ana (Host)" / "Ana (You)" sanitise to "Ana".
  for (;;) {
    const stripped = clean.replace(/\s*\((?:host|you)\)\s*$/i, "").trim();
    if (stripped === clean) break;
    clean = stripped;
  }
  return clean.slice(0, 24).trim() || fallback;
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
  // The tile chip already says "· Host" and the tile name adds
  // "(You)" for me — suffixing "(Host)" here too read as
  // "Rakesh Tumma (Host) (You) · Host" (D9). The name is the
  // name; authority shows in the chip / role label.
  return name;
}

/** Lowest free avatar colour slot (0..3) among the people already
 * in the room — assigned once at join, kept in the roster, so a
 * departure never recolours the survivors (D9). */
export function assignColorIndex(taken: Array<number | null | undefined>): number {
  const used = new Set(taken.filter((n): n is number => typeof n === "number"));
  for (let i = 0; i < AVATAR_COLORS.length; i++) if (!used.has(i)) return i;
  return taken.length % AVATAR_COLORS.length;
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
  // D9: unknown speaker language — no election yet. Electing
  // designated translators for a null-language speaker made every
  // listener translate until the language landed (dedup broken
  // exactly at join, when it matters most).
  if (!speakerLang) {
    return { speakerId, speakerLang, targetLangs: [], designated: {}, originalListeners: [], fanoutListeners: [] };
  }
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

/**
 * Dec 23: routing must see the people actually media-connected,
 * not only the host roster. A guest whose roster update lagged
 * still had both media peers, so confParticipants() said "2
 * people": its engine ran (1:1 rule) but sendTurnSync returned
 * early (2 peer records, not a conference) — the designated
 * translator's fan-out never reached the host, the host
 * self-designated a duplicate engine, and two engines burned
 * the shared free Groq/Gemini budget into 429s ("translation
 * is not coming up"). Union roster + media-connected peers
 * (roster entry wins; caller filters to media-connected records
 * and this caps at the room max so a turned-away 5th record can
 * never be elected designated translator).
 */
export function mergeConferenceParticipants(
  roster: ConfParticipant[],
  connected: ConfParticipant[],
  max: number = CONFERENCE_MAX_PEOPLE,
): ConfParticipant[] {
  const out = [...roster];
  const seen = new Set(out.map((p) => p.id));
  for (const p of connected) {
    if (out.length >= max) break;
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
  }
  return out;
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
  private claimed = new Map<string, string | null>();
  private perTarget = new Map<Lang, number>();
  private receivedKeys = new Set<string>();
  duplicatesRefused = 0;
  received = 0;

  /** Claim the right to translate this turn into targetLang.
   * True = first claim (translate it); false = already claimed.
   * D5: the designated translator claims on EVERY patch (interims
   * + final) — repeats by the SAME claimant are the same turn
   * still streaming, not duplicates, and must not inflate the
   * refused count the phone test reads. A claim by a DIFFERENT
   * claimant for the same (speaker, turn, target) is the real
   * duplicate (roster divergence electing two) and counts once
   * per extra claimant turn. Calls without a claimant keep the
   * old strict behaviour (any repeat is a duplicate). */
  claim(speakerId: string, turnId: string, targetLang: Lang, claimantId?: string | null): boolean {
    const key = fanoutKey(speakerId, turnId, targetLang);
    if (this.claimed.has(key)) {
      const owner = this.claimed.get(key);
      if (claimantId && owner === claimantId) return false; // own next patch
      if (claimantId && owner === null) {
        // First identified claimant adopts an anonymous claim.
        this.claimed.set(key, claimantId);
        return false;
      }
      this.duplicatesRefused += 1;
      return false;
    }
    this.claimed.set(key, claimantId ?? null);
    this.perTarget.set(targetLang, (this.perTarget.get(targetLang) ?? 0) + 1);
    // Bounded memory over a long call: turn ids are unique, old
    // claims can never be re-claimed legitimately after ~500 turns.
    if (this.claimed.size > 2000) {
      const keep = [...this.claimed.entries()].slice(-1000);
      this.claimed = new Map(keep);
    }
    return true;
  }

  /** D5: count a received fan-out TURN once, not every patch of
   * it. Keyed calls dedupe; keyless calls keep counting. */
  noteReceived(speakerId?: string, turnId?: string, targetLang?: Lang): void {
    if (speakerId && turnId && targetLang) {
      const key = fanoutKey(speakerId, turnId, targetLang);
      if (this.receivedKeys.has(key)) return;
      this.receivedKeys.add(key);
      if (this.receivedKeys.size > 2000) {
        this.receivedKeys = new Set([...this.receivedKeys].slice(-1000));
      }
    }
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
  /** Canonical utterance id (lib/utterance-registry) — the drain
   * claims voice by this, so a local-engine voicing of the same
   * utterance suppresses the queued fan-out copy. */
  canonicalId?: string;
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
    // D7: dedup by speaker+turn, never turn id alone — engine
    // epochs are ms-timestamp + per-page counter, so two phones
    // can mint identical turn ids in the same ms and one
    // speaker's final must not dedupe another's out of the queue.
    const key = `${item.speakerId}|${item.turnId}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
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

  /** The next turn WITHOUT removing it — the drain peeks first
   * and only dequeues when it can actually voice, so a mode /
   * speaker-off moment holds the turn instead of dropping it
   * (D7 no-drop drain). */
  peek(): QueuedVoice | null {
    if (this.items.length === 0) return null;
    let idx = 0;
    if (this.activeSpeakerId) {
      const activeIdx = this.items.findIndex((i) => i.speakerId === this.activeSpeakerId);
      if (activeIdx > 0) idx = activeIdx;
    }
    return this.items[idx];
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

  /** Dec 26 delay budget: cancel stale queued voice instead of
   * speaking it minutes later over fresh turns. Fresh items
   * (age <= maxAgeMs) are never pruned; returns how many stale
   * items were cancelled so the caller can diag it. */
  pruneStale(nowMs: number, maxAgeMs: number): number {
    const before = this.items.length;
    this.items = this.items.filter((i) => nowMs - i.at <= maxAgeMs);
    return before - this.items.length;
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

/** D6: what each stage actually measures, in plain words — the
 * diagnostics strip shows these labels, never the raw stage
 * name, so a queue wait can never be misread as speech→voice. */
export const LATENCY_STAGE_LABELS: Record<LatencyStage, string> = {
  // First heard interim seen on the designated phone -> first
  // translated interim it produced (once per turn).
  partial: "heard→translated interim",
  // First heard interim -> translated final (once per turn).
  final: "heard→translated final",
  // Fan-out final received (queued) -> TTS start on this phone.
  // Queue wait only — NOT speech→voice end to end.
  voice: "voice queue wait",
  // Designated phone send -> this phone receive, from the
  // sender's wall clock: indicative only (clock skew between
  // phones), recorded once per turn when plausible.
  fanout: "fan-out hop (clock-skew affected)",
};

export class ConferenceLatency {
  private samples = new Map<string, number[]>();
  private droppedCounts = new Map<string, number>();

  static pairKey(speakerId: string, targetLang: Lang, stage: LatencyStage): string {
    return `${speakerId}->${targetLang}:${stage}`;
  }

  record(speakerId: string, targetLang: Lang, stage: LatencyStage, ms: number): boolean {
    const key = ConferenceLatency.pairKey(speakerId, targetLang, stage);
    if (!Number.isFinite(ms) || ms < 0 || ms > 120_000) {
      // D6: implausible samples are counted as dropped, never
      // silently vanished — a skew-ridden fan-out hop shows up
      // as dropped, not as a fake fast p50.
      this.droppedCounts.set(key, (this.droppedCounts.get(key) ?? 0) + 1);
      return false;
    }
    const list = this.samples.get(key) ?? [];
    list.push(ms);
    if (list.length > 200) list.splice(0, list.length - 200);
    this.samples.set(key, list);
    return true;
  }

  summary(): Record<string, { count: number; p50: number; p95: number; max: number; dropped: number }> {
    const out: Record<string, { count: number; p50: number; p95: number; max: number; dropped: number }> = {};
    const keys = new Set([...this.samples.keys(), ...this.droppedCounts.keys()]);
    for (const key of keys) {
      const list = this.samples.get(key) ?? [];
      const sorted = [...list].sort((a, b) => a - b);
      // D6: interpolated percentiles — p50 of [700, 900] is 800,
      // not the upper pick 900 the old floor-index produced.
      const pick = (q: number) => {
        if (sorted.length === 0) return 0;
        const pos = q * (sorted.length - 1);
        const lo = Math.floor(pos);
        const hi = Math.ceil(pos);
        return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
      };
      out[key] = {
        count: sorted.length,
        p50: Math.round(pick(0.5)),
        p95: Math.round(pick(0.95)),
        max: sorted.length ? Math.round(sorted[sorted.length - 1]) : 0,
        dropped: this.droppedCounts.get(key) ?? 0,
      };
    }
    return out;
  }
}


/* ------------------------------------------------------------------ */
/* Sender verification (D1/D4) + designated-failure takeover (D3)     */
/* ------------------------------------------------------------------ */

/** D1: a host-control is honoured only when the DATA CONNECTION's
 * sender id (PeerJS conn.peer — set by the signalling server, not
 * by the message author) is the current host. The message's own
 * `from` field is self-asserted and must agree, never suffice. */
export function verifyHostControlSender(args: {
  connectionSenderId: string | null | undefined;
  claimedFrom: string | null | undefined;
  hostId: string | null | undefined;
  myId: string | null | undefined;
}): boolean {
  const { connectionSenderId, claimedFrom, hostId, myId } = args;
  if (!connectionSenderId || !hostId || !myId) return false;
  if (connectionSenderId !== hostId) return false;
  if (connectionSenderId === myId) return false;
  if (claimedFrom !== undefined && claimedFrom !== null && claimedFrom !== connectionSenderId) return false;
  return true;
}

export type FanoutVerdict =
  | { ok: true; via: "designated" | "takeover" }
  | { ok: false; reason: string };

/**
 * D4: a fan-out turn is accepted only from the designated
 * translator for its target language — verified against the
 * connection sender id, the roster (speaker exists, source
 * language matches the roster, sender is a same-target listener,
 * never the speaker) — or, D3, from a same-target listener who
 * took over because the designated translator has been silent
 * past the takeover timeout. A guest can no longer inject a
 * fake "translation" attributed to any speaker while the real
 * designated translator is healthy.
 */
export function verifyFanoutSender(args: {
  participants: ConfParticipant[];
  connectionSenderId: string | null | undefined;
  claimedFrom: string | null | undefined;
  speakerId: string;
  targetLang: Lang;
  sourceLang?: Lang | null;
  takeover?: boolean;
  /** When the designated translator last delivered a fan-out
   * patch for this speaker+target (receiver clock), 0 = never. */
  lastDesignatedFanoutAt?: number;
  now?: number;
  takeoverTimeoutMs?: number;
}): FanoutVerdict {
  const { participants, connectionSenderId, claimedFrom, speakerId, targetLang } = args;
  if (!connectionSenderId) return { ok: false, reason: "no connection sender" };
  if (claimedFrom && claimedFrom !== connectionSenderId) return { ok: false, reason: "from mismatch" };
  const speaker = participants.find((p) => p.id === speakerId);
  if (!speaker) return { ok: false, reason: "speaker not in roster" };
  if (!speaker.lang) return { ok: false, reason: "speaker language unknown" };
  if (args.sourceLang && args.sourceLang !== speaker.lang) return { ok: false, reason: "source language mismatch" };
  if (connectionSenderId === speakerId) return { ok: false, reason: "speaker cannot fan out own turn" };
  const sender = participants.find((p) => p.id === connectionSenderId);
  if (!sender) return { ok: false, reason: "sender not in roster" };
  if (sender.lang !== targetLang) return { ok: false, reason: "sender language is not the target" };
  const plan = routingPlan(participants, speakerId);
  const designatedId = plan.designated[targetLang] ?? null;
  if (!designatedId) return { ok: false, reason: "no designated translator for target" };
  if (connectionSenderId === designatedId) return { ok: true, via: "designated" };
  // D3 takeover copy: only while the designated translator is
  // demonstrably silent past the timeout on THIS receiver.
  if (args.takeover === true) {
    const now = args.now ?? Date.now();
    const timeout = args.takeoverTimeoutMs ?? DESIGNATED_TAKEOVER_TIMEOUT_MS;
    const last = args.lastDesignatedFanoutAt ?? 0;
    if (last === 0 || now - last >= timeout) return { ok: true, via: "takeover" };
    return { ok: false, reason: "designated translator is not silent" };
  }
  return { ok: false, reason: "sender is not the designated translator" };
}

/** How long a designated translator may stay silent while their
 * speaker is talking before a same-target listener self-elects
 * (D3). Speech-end + this, or continuous speech past the cap. */
export const DESIGNATED_TAKEOVER_TIMEOUT_MS = 6000;
export const DESIGNATED_TAKEOVER_SPEECH_CAP_MS = 15000;

/**
 * D3: should a fan-out listener self-designate for this speaker?
 * True when the speaker demonstrably spoke (speaking signal /
 * RMS) and no fan-out patch for them arrived during that speech
 * — the designated phone's engine died, it is stuck in Call-only
 * (mode sync missed), or its data channel is down. A fan-out
 * patch after speech start means the designated path is alive.
 */
export function shouldTakeoverDesignated(args: {
  now: number;
  speechStartedAt: number;
  lastSpeechAt: number;
  lastFanoutAt: number;
  timeoutMs?: number;
  speechCapMs?: number;
}): boolean {
  const { now, speechStartedAt, lastSpeechAt, lastFanoutAt } = args;
  if (!speechStartedAt || !lastSpeechAt) return false;
  if (lastFanoutAt >= speechStartedAt) return false; // designated delivered
  const timeout = args.timeoutMs ?? DESIGNATED_TAKEOVER_TIMEOUT_MS;
  const cap = args.speechCapMs ?? DESIGNATED_TAKEOVER_SPEECH_CAP_MS;
  const speechEndedAgo = now - lastSpeechAt;
  const speechSpan = lastSpeechAt - speechStartedAt;
  if (speechEndedAgo >= timeout && speechSpan >= 800) return true;
  if (now - speechStartedAt >= cap && speechEndedAgo < timeout) return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* Leave detection when the data channel is down (D2)                 */
/* ------------------------------------------------------------------ */

/** Guest presence heartbeat cadence (to the host) and the host's
 * prune threshold: ~4 missed beats. Presence rides the data
 * channel when open and a media-path return call when it is not,
 * so a dead data channel can no longer hide a leave. */
export const PRESENCE_HEARTBEAT_MS = 5000;
export const PRESENCE_PRUNE_MS = 20000;

/** D2: should the host prune this roster peer as gone? Only in a
 * conference (3+; 1:1 recovery graces are untouched), only after
 * the presence threshold, and never while the peer is in their
 * backgrounded grace (a minimised phone's timers are suspended —
 * that is stepped-away, not left). A wrongly pruned live peer
 * re-admits itself with its next presence beat. */
export function shouldPruneSilentPeer(args: {
  now: number;
  rosterSize: number;
  lastSeenAt: number;
  backgroundedAt?: number | null;
  backgroundedGraceMs?: number;
  pruneMs?: number;
}): boolean {
  if (args.rosterSize < CONFERENCE_MIN_PEOPLE) return false;
  if (!args.lastSeenAt) return false;
  if (args.now - args.lastSeenAt < (args.pruneMs ?? PRESENCE_PRUNE_MS)) return false;
  const bg = args.backgroundedAt ?? null;
  if (bg !== null && args.now - bg <= (args.backgroundedGraceMs ?? 180_000)) return false;
  return true;
}

/** PeerJS reports a dial to a gone peer as a peer-level
 * "peer-unavailable" error whose message names the peer:
 * "Could not connect to peer <id>". Parse it so the host's
 * roster heartbeat to a departed guest counts as leave evidence
 * instead of being ignored (D2). */
export function parsePeerUnavailableId(message: unknown): string | null {
  if (typeof message !== "string") return null;
  const m = /could not connect to peer\s+(\S+)/i.exec(message);
  return m ? m[1].replace(/[.,;]+$/, "") : null;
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
  // D9: exactly one host. A second join claiming isHost is
  // stripped (it must never gain end-for-all); a same-device
  // rejoin of the host KEEPS the host flag and colour slot (the
  // old reducer dropped both — hosts [] after a host rejoin).
  const existingHost = base.some((p) => p.isHost);
  const isHost = stale?.isHost === true || (incoming.isHost === true && !existingHost);
  return {
    participants: [
      ...base,
      {
        ...incoming,
        isHost,
        colorIndex: stale?.colorIndex ?? incoming.colorIndex ?? assignColorIndex(base.map((p) => p.colorIndex)),
        name: sanitizeDisplayName(incoming.name ?? "") || null,
      },
    ],
    ...(stale ? { replacedId: stale.id } : {}),
  };
}
