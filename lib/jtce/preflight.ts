/**
 * JTCE-R5.7B0 — founder-smoke preflight (2026-12-19).
 * Preview-only, flag-gated (`?jtce=1&jtce-preflight=1`),
 * passive/shadow only: active recovery DISABLED, zero extra
 * provider calls, no persisted audio/transcripts, free only,
 * production host never authorizes. Consent is scoped to ONE
 * page load and ONE call: it is held in memory only (never
 * stored), a reload requires a fresh tap, ending a call
 * clears collection consent, and no stored session can ever
 * bypass the consent screen. Evidence segments already
 * collected in this load are retained in memory for the
 * one-tap export until withdraw or reload.
 *
 * Honest labels: semantic eligibility is UNAVAILABLE live —
 * complete-unit boundary evidence and criticality evidence do
 * not exist in the live path (both false), and no PCM ring is
 * retained or claimed. Mechanical/passive evidence is not
 * semantic eligibility, not heard/understood, not benefit.
 */
import {
  DECLINE_CODES, isPseudonymousSessionId, parseResearchAuth,
  PRODUCTION_HOSTS, type ResearchAuth,
} from "./observer";
import {
  D6ClarificationShadow, D6_DECISION_KINDS,
  d6NoActionDecision,
  type D6ShadowEngineDecision, type D6ShadowInput,
} from "./d6-shadow";

/** Getter-safe read for sanitizers/prep: a throwing getter
 * or proxy trap is missing data, never an exception. */
const safeRead = (obj: unknown, key: string): unknown => {
  try {
    if (!obj || typeof obj !== "object") return undefined;
    return (obj as Record<string, unknown>)[key];
  } catch { return undefined; }
};

export const PREFLIGHT_PARAM = "jtce-preflight";
export const PREFLIGHT_SCHEMA_VERSION = "jtce-preflight/1";
export const PREFLIGHT_STORAGE_KEY = "jtce-preflight-session";

export const SEMANTIC_ELIGIBILITY_UNAVAILABLE = Object.freeze({
  semanticEligibility: "unavailable",
  boundaryAvailable: false,
  criticalityAvailable: false,
  pcmRingClaim: false,
  label:
    "Semantic eligibility unavailable — complete-unit boundary " +
    "and criticality evidence are not available live, and no PCM " +
    "ring is retained or claimed.",
});

/* ---------- preflight mode + consent authorization ---------- */

export interface PreflightMode {
  enabled: boolean;
  reasons: string[];
}

function hostDenial(hostname?: string | null): string | null {
  const host = (hostname ?? "").trim().toLowerCase();
  if (!host) return "host-missing";
  if (host.includes(":")) {
    return PRODUCTION_HOSTS.includes(host.split(":")[0])
      ? "production-host-never-authorizes" : "host-port-denied";
  }
  if (/[^a-z0-9.-]/.test(host)) return "host-invalid-denied";
  if (host.endsWith(".")) {
    return PRODUCTION_HOSTS.includes(host.slice(0, -1))
      ? "production-host-never-authorizes" : "host-trailing-dot-denied";
  }
  if (PRODUCTION_HOSTS.includes(host)) {
    return "production-host-never-authorizes";
  }
  return null;
}

/** Preflight UI mode: requires jtce=1 AND jtce-preflight=1 on a
 * non-production host. Duplicate params deny outright. Enabling
 * the UI authorizes NOTHING by itself — collection additionally
 * requires the in-app consent tap (see below). */
export function parsePreflightMode(
  searchParams?: string | null,
  hostname?: string | null,
): PreflightMode {
  const reasons: string[] = [];
  let p: URLSearchParams | null = null;
  try { p = new URLSearchParams(searchParams ?? ""); } catch { p = null; }
  for (const k of ["jtce", PREFLIGHT_PARAM]) {
    if (p && p.getAll(k).length > 1) reasons.push(`duplicate-${k}-param-denied`);
  }
  const jtce = p?.get("jtce");
  if (jtce !== "1" && jtce !== "true") reasons.push("jtce-flag-not-on");
  const pre = p?.get(PREFLIGHT_PARAM);
  if (pre !== "1" && pre !== "true") reasons.push("preflight-param-not-on");
  const hostReason = hostDenial(hostname);
  if (hostReason) reasons.push(hostReason);
  return { enabled: reasons.length === 0, reasons };
}

/** Pseudonymous session auto-id: `sess-` + 12 lowercase letters
 * (no digits, so it can never be phone-shaped; ~57 bits from a
 * CSPRNG). Injectable bytes for deterministic tests. */
export function generatePseudonymousSessionId(
  randomBytes?: Uint8Array,
): string {
  let bytes = randomBytes;
  if (!bytes || bytes.length < 12) {
    bytes = new Uint8Array(12);
    const c = (globalThis as { crypto?: Crypto }).crypto;
    if (c?.getRandomValues) c.getRandomValues(bytes);
    else for (let i = 0; i < 12; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let suffix = "";
  for (let i = 0; i < 12; i++) {
    suffix += String.fromCharCode(97 + (bytes[i] % 26));
  }
  return `sess-${suffix}`;
}

/**
 * R5.7B0 research authorization. The URL alone is NEVER
 * sufficient — not even a full legacy
 * `jtce=1&jtce-research=…&jtce-consent=1` URL. Collection
 * requires ALL of: preflight mode on a non-production host,
 * an explicit in-app consent tap on this device, and a
 * pseudonymous auto-generated session id. Any URL-supplied
 * session id is ignored (auto-id only, so a name/phone in a
 * link can never become the session identity).
 */
export function resolvePreflightResearchAuth(input: {
  searchParams?: string | null;
  hostname?: string | null;
  inAppConsent: boolean;
  autoSessionId?: string | null;
}): ResearchAuth {
  const reasons: string[] = [];
  const mode = parsePreflightMode(input.searchParams, input.hostname);
  reasons.push(...mode.reasons);
  if (input.inAppConsent !== true) {
    reasons.push("in-app-consent-required-url-alone-insufficient");
  }
  const sessionId = input.autoSessionId ?? null;
  if (!sessionId) reasons.push("auto-session-id-missing");
  else if (!isPseudonymousSessionId(sessionId)) {
    reasons.push("auto-session-id-not-pseudonymous");
  }
  const authorized = reasons.length === 0;
  return { authorized, sessionId: authorized ? sessionId : null, reasons };
}

/** Any `jtce-preflight` param at all — valid, invalid or
 * duplicated. Its mere presence means this load was offered
 * the preflight consent screen, so legacy URL auth must
 * never silently take over (see below). */
export function hasPreflightParam(
  searchParams?: string | null,
): boolean {
  try {
    return new URLSearchParams(searchParams ?? "")
      .getAll(PREFLIGHT_PARAM).length > 0;
  } catch { return false; }
}

/**
 * Page-level research authorization (re-QA residual fix).
 * Exactly one of three outcomes:
 * - preflight mode established at load: in-app consent +
 *   auto-id only (resolvePreflightResearchAuth against the
 *   established mode, since create/join rewrites may drop
 *   the param from the URL mid-load);
 * - legacy R5.7A URL auth, ONLY when no `jtce-preflight`
 *   param is present and the decline/withdraw latch is not
 *   set — a valid or duplicated preflight param, or a
 *   decline/withdraw earlier in this load, blocks legacy
 *   auth for the REST of the load, even after URL rewrites
 *   drop the preflight param;
 * - otherwise denied, reason named.
 * Declining the consent screen can therefore never fall
 * through to collecting under a legacy
 * `jtce-research`+`jtce-consent` URL riding in the link.
 */
export function resolvePageResearchAuth(input: {
  searchParams?: string | null;
  hostname?: string | null;
  preflightEnabled: boolean;
  inAppConsent: boolean;
  autoSessionId?: string | null;
  legacyAuthBlocked: boolean;
}): ResearchAuth {
  if (input.preflightEnabled) {
    return resolvePreflightResearchAuth({
      searchParams: `?jtce=1&${PREFLIGHT_PARAM}=1`,
      hostname: input.hostname,
      inAppConsent: input.inAppConsent,
      autoSessionId: input.autoSessionId,
    });
  }
  if (input.legacyAuthBlocked ||
      hasPreflightParam(input.searchParams)) {
    return { authorized: false, sessionId: null, reasons: [
      "legacy-auth-blocked-preflight-presence-or-decline"] };
  }
  return parseResearchAuth(input.searchParams, input.hostname);
}

/* ---------- segment lifecycle (one consent, one segment) ---------- */

export interface PreflightFinalizeResult {
  /** An active segment was finalized by this call. False on
   * every repeat call (idempotent): endCall's finalize plus
   * the teardown 900 ms later can never double-add a
   * segment. */
  finalized: boolean;
  /** Clear collection consent. True ONLY when the finalized
   * segment is the one the current consent authorized: a
   * reconsent tapped after endCall (inside the 900 ms
   * teardown window) or a pre-call consent no segment has
   * consumed yet is never cleared by a teardown. */
  clearConsent: boolean;
}

/**
 * Consent/segment state machine for one page load. Each
 * consent tap mints a new generation; a segment binds to
 * the generation that authorized it; finalizing clears
 * consent only if no newer tap has superseded it. Pure and
 * timer-free so every termination path (endCall, teardown-
 * only room-full / join-failure / data-connection error,
 * failed rejoin) shares the same idempotent finalize.
 */
export class PreflightSegmentLifecycle {
  private generation = 0;
  private activeGeneration: number | null = null;
  private consent = false;
  get consentActive(): boolean { return this.consent; }
  get segmentActive(): boolean {
    return this.activeGeneration !== null;
  }
  get consentGeneration(): number { return this.generation; }
  /** In-app consent tap (first consent or reconsent). */
  noteConsent(): number {
    this.generation++;
    this.consent = true;
    return this.generation;
  }
  /** A consented observer segment starts collecting. False
   * when a segment is already active (never double-bind) or
   * no consent is active. */
  beginSegment(): boolean {
    if (!this.consent || this.activeGeneration !== null) {
      return false;
    }
    this.activeGeneration = this.generation;
    return true;
  }
  /** Finalize the active segment, if any. Idempotent. */
  finalizeSegment(): PreflightFinalizeResult {
    if (this.activeGeneration === null) {
      return { finalized: false, clearConsent: false };
    }
    const clearConsent =
      this.activeGeneration === this.generation && this.consent;
    this.activeGeneration = null;
    if (clearConsent) this.consent = false;
    return { finalized: true, clearConsent };
  }
  /** Decline/withdraw: no segment, no consent. The
   * generation counter stays monotonic so a stale finalize
   * can never alias a later tap. (The legacy-auth latch is
   * separate and is NOT reset here — it holds for the rest
   * of the load.) */
  reset(): void {
    this.activeGeneration = null;
    this.consent = false;
  }
}

/* ---------- independent continuous speech sampling loop ---------- */

export interface SpeechSample {
  active: boolean;
  /** Translated playback audibly sounding at sample time. */
  playbackActive: boolean;
}
export interface SamplingSummary {
  running: boolean;
  intervalMs: number;
  samples: number;
  unavailableSamples: number;
  onsets: number;
  quiets: number;
  samplesDuringPlayback: number;
  onsetsDuringPlayback: number;
  quietsDuringPlayback: number;
  maxGapMs: number;
  lastSampleMonoMs: number | null;
  /** By construction: the loop needs no queue/provider event. */
  queueEventsRequired: 0;
  providerEventsRequired: 0;
  providerCalls: 0;
}

/**
 * Independent continuous research speech sampling loop.
 * Driven ONLY by its own timer: each tick reads the local-mic
 * analyser boolean (+ audible-playback boolean) through the
 * `sample` callback and forwards the frame. It never waits
 * for a queue event, a provider event, or the translation
 * engine's pause gate — so onset/quiet are observed
 * throughout uninterrupted playback, which is exactly when
 * gate-driven sampling could go silent. Retains counters
 * only; no audio, no transcript.
 */
export class SpeechSamplingLoop {
  private timer: unknown = null;
  private lastActive: boolean | null = null;
  private lastMono: number | null = null;
  samples = 0;
  unavailableSamples = 0;
  onsets = 0;
  quiets = 0;
  samplesDuringPlayback = 0;
  onsetsDuringPlayback = 0;
  quietsDuringPlayback = 0;
  maxGapMs = 0;

  constructor(private opts: {
    intervalMs?: number;
    now: () => number;
    sample: () => SpeechSample | null;
    onFrame: (frame: SpeechSample & { monoMs: number }) => void;
    setIntervalFn?: (fn: () => void, ms: number) => unknown;
    clearIntervalFn?: (t: unknown) => void;
  }) {}
  get intervalMs(): number {
    const v = this.opts.intervalMs;
    return typeof v === "number" && Number.isFinite(v)
      ? Math.min(1000, Math.max(10, Math.floor(v))) : 50;
  }
  get running(): boolean { return this.timer !== null; }

  start(): boolean {
    if (this.timer !== null) return false;
    // New call segment: counters accumulate across segments,
    // but the transition baseline resets — speech already
    // active on the first sample of a segment is an onset,
    // and the between-segment gap is not a sampling gap.
    this.lastActive = null;
    this.lastMono = null;
    const setFn = this.opts.setIntervalFn ??
      ((fn: () => void, ms: number) => setInterval(fn, ms));
    this.timer = setFn(() => this.tick(), this.intervalMs);
    return true;
  }
  stop(): boolean {
    if (this.timer === null) return false;
    const clearFn = this.opts.clearIntervalFn ??
      ((t: unknown) => clearInterval(t as ReturnType<typeof setInterval>));
    clearFn(this.timer);
    this.timer = null;
    return true;
  }
  /** One sampling tick (public so tests can drive it with a
   * fake clock and zero queue/provider events). */
  tick(): boolean {
    const monoMs = this.opts.now();
    if (this.lastMono !== null && monoMs > this.lastMono) {
      this.maxGapMs = Math.max(this.maxGapMs, monoMs - this.lastMono);
    }
    this.lastMono = monoMs;
    let s: SpeechSample | null = null;
    try { s = this.opts.sample(); } catch { s = null; }
    if (!s || typeof s.active !== "boolean") {
      // Analyser unavailable: counted, no frame fabricated.
      this.unavailableSamples++;
      return false;
    }
    this.samples++;
    if (s.playbackActive) this.samplesDuringPlayback++;
    // Initial-active counts as an onset (speech was already
    // sounding when sampling began); initial-quiet does not.
    if ((this.lastActive === null && s.active) ||
        (this.lastActive !== null && this.lastActive !== s.active)) {
      if (s.active) {
        this.onsets++;
        if (s.playbackActive) this.onsetsDuringPlayback++;
      } else {
        this.quiets++;
        if (s.playbackActive) this.quietsDuringPlayback++;
      }
    }
    this.lastActive = s.active;
    this.opts.onFrame({ monoMs, active: s.active,
      playbackActive: s.playbackActive === true });
    return true;
  }
  summary(): SamplingSummary {
    return {
      running: this.running,
      intervalMs: this.intervalMs,
      samples: this.samples,
      unavailableSamples: this.unavailableSamples,
      onsets: this.onsets,
      quiets: this.quiets,
      samplesDuringPlayback: this.samplesDuringPlayback,
      onsetsDuringPlayback: this.onsetsDuringPlayback,
      quietsDuringPlayback: this.quietsDuringPlayback,
      maxGapMs: this.maxGapMs,
      lastSampleMonoMs: this.lastMono,
      queueEventsRequired: 0,
      providerEventsRequired: 0,
      providerCalls: 0,
    };
  }
}

/* ---------- six conversation cards ---------- */

export interface ConversationCard {
  id: string;
  title: string;
  minutes: number;
  say: string;
  check: string;
}
/** Six founder-smoke conversation cards (25 min total with the
 * feedback form). `say` is a prompt to speak aloud, never a
 * stored transcript; only done/not-done per card is exported. */
export const CONVERSATION_CARDS: readonly ConversationCard[] = [
  { id: "normal", title: "Normal conversation", minutes: 3,
    say: "Talk naturally: greetings, your day, one longer story each.",
    check: "Translation arrives, holds on screen, sounds natural." },
  { id: "hallucination", title: "Silence / hallucination check", minutes: 3,
    say: "Stay silent 30 seconds each. Then cough, tap the table, play room noise — no words.",
    check: "Silence produces nothing. No invented words appear." },
  { id: "interruption", title: "Interruption", minutes: 4,
    say: "One person talks long; the other interrupts mid-sentence, twice each way.",
    check: "Interrupting speech is heard and translated, not lost." },
  { id: "simultaneous", title: "Simultaneous speech", minutes: 4,
    say: "Both speak at the same time for ~10 seconds, twice. Then take clean turns.",
    check: "Both sides recover; neither session drops or sticks." },
  { id: "corrections", title: "Corrections & numbers", minutes: 4,
    say: "Say: “Please send 15 boxes to warehouse 14, gate 3. " +
      "Do not unload them yet.” Then correct yourself: " +
      "“Correction: 40 boxes, not 15. Warehouse 40, not 14. " +
      "Gate 3 stays the same. Do not unload until I authorize it.” " +
      "Then say the same back in the other language.",
    check: "Comprehension: quantity 40 boxes, warehouse 40 " +
      "(not 14), gate 3, do not unload — all four survive " +
      "in both directions." },
  { id: "lifecycle", title: "Lifecycle: drop, rejoin, end", minutes: 4,
    say: "One person leaves and rejoins. Then end the call properly with End.",
    check: "Rejoin works; End truly ends — no stale session reopens." },
];

/* ---------- five-question feedback form ---------- */

export interface FeedbackQuestion {
  id: string;
  question: string;
  options: readonly string[];
}
/** Categorical answers only — no free text, so the export can
 * never carry transcript content. */
export const FEEDBACK_QUESTIONS: readonly FeedbackQuestion[] = [
  { id: "understood", question: "Did you understand each other?",
    options: ["yes-easily", "mostly", "partly", "no"] },
  { id: "delay", question: "How was the delay?",
    options: ["felt-instant", "acceptable", "too-slow", "unusable"] },
  { id: "interruptions",
    question: "When you interrupted or spoke together, what happened?",
    options: ["worked", "some-speech-lost", "session-broke", "not-tried"] },
  { id: "hallucination",
    question: "Did words appear that nobody spoke?",
    options: ["never", "once", "a-few-times", "often"] },
  { id: "use-again", question: "Would you use this for a real call?",
    options: ["yes", "yes-with-fixes", "not-yet", "no"] },
];

export type FeedbackAnswers = Record<string, string>;
export type CardProgress = Record<string, boolean>;

/** Whitelist feedback to known questions + known options. */
export function sanitizeFeedback(
  answers: FeedbackAnswers | null | undefined,
): { answers: FeedbackAnswers; answered: number; total: number;
     complete: boolean } {
  const out: FeedbackAnswers = {};
  for (const q of FEEDBACK_QUESTIONS) {
    const v = safeRead(answers, q.id);
    if (typeof v === "string" && q.options.includes(v)) out[q.id] = v;
  }
  const answered = Object.keys(out).length;
  return { answers: out, answered, total: FEEDBACK_QUESTIONS.length,
    complete: answered === FEEDBACK_QUESTIONS.length };
}

export function sanitizeCardProgress(
  progress: CardProgress | null | undefined,
): { cards: CardProgress; done: number; total: number;
     complete: boolean } {
  const cards: CardProgress = {};
  for (const c of CONVERSATION_CARDS) {
    cards[c.id] = safeRead(progress, c.id) === true;
  }
  const done = Object.values(cards).filter(Boolean).length;
  return { cards, done, total: CONVERSATION_CARDS.length,
    complete: done === CONVERSATION_CARDS.length };
}

/* ---------- D6 clarification shadow prep ---------- */

export type D6ShadowState =
  | "not-observed"
  | "observed-overlap-semantic-unavailable"
  | "observed-overlap-clock-uncertain"
  | "observed-overlap-echo-suspected"
  | "declined-terminated";

export interface D6ShadowDecision {
  state: D6ShadowState;
  /** Observable evidence only — no semantic inference. */
  basis: "observable-evidence-only";
  semanticEligibility: "unavailable";
  boundaryAvailable: false;
  criticalityAvailable: false;
  /** Shadow prep executes nothing, ever. */
  executedPrompts: 0;
  /** A specific clarification prompt would need semantic
   * evidence we do not have: unsupported, count stays 0. */
  unsupportedSpecificPrompts: 0;
  prompt: null;
  reasons: string[];
}

/**
 * D6 shadow prep: classify what a clarification *would* have
 * faced, from observable evidence only (overlap timing, clock
 * uncertainty, echo suspicion, termination). It never builds
 * a specific prompt (that needs unavailable semantic
 * evidence) and never executes one.
 */
export function evaluateD6ShadowPrep(input: {
  overlapMs?: number;
  clockUncertaintyMs?: number;
  clockLimitMs?: number;
  echoSuspected?: boolean;
  terminated?: boolean;
}): D6ShadowDecision {
  const reasons: string[] = [];
  let state: D6ShadowState;
  const overlapRaw = safeRead(input, "overlapMs");
  const overlapMs = typeof overlapRaw === "number" &&
    Number.isFinite(overlapRaw) ? overlapRaw : 0;
  const clockUncRaw = safeRead(input, "clockUncertaintyMs");
  const clockLimitRaw = safeRead(input, "clockLimitMs");
  // Caller clock limit is capped; it cannot widen the gate
  // beyond the default limit.
  const clockLimit = Math.min(
    typeof clockLimitRaw === "number" &&
      Number.isFinite(clockLimitRaw) ? clockLimitRaw : 60, 60);
  if (safeRead(input, "terminated")) {
    state = "declined-terminated";
    reasons.push("session-terminated");
  } else if (overlapMs <= 0) {
    state = "not-observed";
    reasons.push("no-overlap-observed");
  } else if (safeRead(input, "echoSuspected")) {
    state = "observed-overlap-echo-suspected";
    reasons.push("echo-or-false-speech-suspected");
  } else if (typeof clockUncRaw === "number" &&
      Number.isFinite(clockUncRaw) &&
      clockUncRaw > clockLimit) {
    state = "observed-overlap-clock-uncertain";
    reasons.push("clock-uncertainty-over-limit");
  } else {
    state = "observed-overlap-semantic-unavailable";
    reasons.push("overlap-observed");
  }
  reasons.push("semantic-eligibility-unavailable",
    "boundary-unavailable", "criticality-unavailable",
    "specific-prompt-unsupported", "shadow-only-not-executed");
  return {
    state,
    basis: "observable-evidence-only",
    semanticEligibility: "unavailable",
    boundaryAvailable: false,
    criticalityAvailable: false,
    executedPrompts: 0,
    unsupportedSpecificPrompts: 0,
    prompt: null,
    reasons,
  };
}

/** D6 states the live wiring can actually produce: completed
 * overlaps (semantic-unavailable / clock-uncertain /
 * echo-suspected via the echo guard), an overlap still open
 * when the call ends (declined-terminated), and a consented
 * segment that ends with no overlap (not-observed). */
export const D6_LIVE_REACHABLE_STATES: readonly D6ShadowState[] = [
  "not-observed",
  "observed-overlap-semantic-unavailable",
  "observed-overlap-clock-uncertain",
  "observed-overlap-echo-suspected",
  "declined-terminated",
];

export class D6ShadowPrepTracker {
  private counts: Record<string, number> = {};
  private engine = new D6ClarificationShadow();
  decisions = 0;
  /** Withdraw: delete every recorded decision. */
  clear(): void {
    this.counts = {};
    this.decisions = 0;
    this.engine.clear();
  }
  /** Full D6 clarification shadow engine (observable-only,
   * shadow only, executed prompts 0). Prep classification
   * above stays backward compatible; engine decisions are
   * tracked per listener with dedupe/cooldown/invalidation
   * and a bounded hash-chained audit log.
   *
   * Consent gate: recording requires explicit consent for
   * this call — `true`, `{ authorized: true }` or
   * `{ consent: true }`. Without it the input is not read
   * at all, engine state is untouched, and NO_ACTION is
   * returned. */
  recordEngine(
    input: D6ShadowInput,
    consent?: boolean | { authorized?: boolean;
      consent?: boolean },
  ): D6ShadowEngineDecision {
    const consented = consent === true ||
      (typeof consent === "object" && consent !== null &&
        (safeRead(consent, "authorized") === true ||
          safeRead(consent, "consent") === true));
    if (!consented) {
      return d6NoActionDecision("consent-not-granted");
    }
    return this.engine.evaluate(input);
  }
  engineSummary(): Record<string, unknown> {
    return this.engine.summary();
  }
  record(input: Parameters<typeof evaluateD6ShadowPrep>[0]):
    D6ShadowDecision {
    const d = evaluateD6ShadowPrep(input);
    this.decisions++;
    this.counts[d.state] = (this.counts[d.state] ?? 0) + 1;
    return d;
  }
  summary(): Record<string, unknown> {
    return {
      decisions: this.decisions,
      byState: { ...this.counts },
      basis: "observable-evidence-only",
      semanticEligibility: "unavailable",
      liveReachableStates: [...D6_LIVE_REACHABLE_STATES],
      executedPrompts: 0,
      unsupportedSpecificPrompts: 0,
      engine: this.engine.summary(),
    };
  }
}

/* ---------- evidence segments (lifecycle accumulation) ---------- */

export const PREFLIGHT_SEGMENT_OUTCOMES = [
  "ended", "ended-for-all", "host-ended", "left",
  "dropped-or-quiet-end", "setup-failed", "in-progress",
] as const;

export interface PreflightSegmentInput {
  outcome: string;
  observerExport?: Record<string, unknown> | null;
  sampling?: SamplingSummary | null;
}

/**
 * In-memory evidence accumulator for one page load: every
 * call segment (drop / leave / rejoin / end) is preserved as
 * its own segment so the 25-minute session export shows the
 * whole lifecycle instead of only the last call. Nothing is
 * persisted; withdraw/reload deletes everything.
 */
export class PreflightEvidenceAccumulator {
  private segments: PreflightSegmentInput[] = [];
  get count(): number { return this.segments.length; }
  addSegment(segment: PreflightSegmentInput): number {
    this.segments.push({
      outcome: (PREFLIGHT_SEGMENT_OUTCOMES as readonly string[])
        .includes(segment.outcome) ? segment.outcome : "ended",
      observerExport: segment.observerExport ?? null,
      sampling: segment.sampling ?? null,
    });
    return this.segments.length;
  }
  clear(): void { this.segments = []; }
  /** Sanitized segment list for the diagnostic export. */
  exportSegments(): Record<string, unknown>[] {
    return this.segments.map((seg, i) => ({
      segmentIndex: i + 1,
      outcome: seg.outcome,
      sampling: sanitizeSamplingSummary(seg.sampling),
      observer: sanitizeObserverExport(seg.observerExport),
    }));
  }
  summary(): Record<string, unknown> {
    const byOutcome: Record<string, number> = {};
    for (const seg of this.segments) {
      byOutcome[seg.outcome] = (byOutcome[seg.outcome] ?? 0) + 1;
    }
    return { segments: this.segments.length, byOutcome };
  }
}

/** Per-segment sampling delta from cumulative loop counters. */
export function samplingDelta(
  end: SamplingSummary | null | undefined,
  start: SamplingSummary | null | undefined,
): SamplingSummary | null {
  if (!end) return null;
  const d = (a: number, b?: number) =>
    Math.max(0, a - (typeof b === "number" && Number.isFinite(b) ? b : 0));
  return {
    running: end.running,
    intervalMs: end.intervalMs,
    samples: d(end.samples, start?.samples),
    unavailableSamples: d(end.unavailableSamples,
      start?.unavailableSamples),
    onsets: d(end.onsets, start?.onsets),
    quiets: d(end.quiets, start?.quiets),
    samplesDuringPlayback: d(end.samplesDuringPlayback,
      start?.samplesDuringPlayback),
    onsetsDuringPlayback: d(end.onsetsDuringPlayback,
      start?.onsetsDuringPlayback),
    quietsDuringPlayback: d(end.quietsDuringPlayback,
      start?.quietsDuringPlayback),
    maxGapMs: end.maxGapMs,
    lastSampleMonoMs: end.lastSampleMonoMs,
    queueEventsRequired: 0,
    providerEventsRequired: 0,
    providerCalls: 0,
  };
}

/* ---------- export whitelists (injected keys stripped) ---------- */

const isObj = (v: unknown): v is Record<string, unknown> => {
  try {
    return typeof v === "object" && v !== null &&
      !Array.isArray(v);
  } catch { return false; }
};
/** Sanitized numbers are always finite, nonnegative and
 * capped; counts additionally integer-clamped to a bounded
 * maximum. Negative/huge/injected counts never survive. */
const MAX_SANITIZED_NUM = 1e12;
const MAX_SANITIZED_COUNT = 1000000;
const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.min(MAX_SANITIZED_NUM, Math.max(0, v)) : null;
const countNum = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.min(MAX_SANITIZED_COUNT,
        Math.max(0, Math.floor(v))) : null;
const str = (v: unknown, max = 96): string | null =>
  typeof v === "string" ? v.slice(0, max) : null;
const pickNums = (src: unknown, keys: readonly string[]):
  Record<string, number> => {
  const out: Record<string, number> = {};
  if (!isObj(src)) return out;
  for (const k of keys) {
    const v = num(safeRead(src, k));
    if (v !== null) out[k] = v;
  }
  return out;
};
const pickCounts = (src: unknown, keys: readonly string[]):
  Record<string, number> => {
  const out: Record<string, number> = {};
  if (!isObj(src)) return out;
  for (const k of keys) {
    const v = countNum(safeRead(src, k));
    if (v !== null) out[k] = v;
  }
  return out;
};
const pickCountMap = (src: unknown, keys: readonly string[]):
  Record<string, number> => pickCounts(src, keys);
/** Getter-safe bounded array snapshot. */
const safeArray = (v: unknown, max: number): unknown[] => {
  try {
    if (!Array.isArray(v)) return [];
  } catch { return []; }
  const lenRaw = safeRead(v, "length");
  const len = typeof lenRaw === "number" &&
      Number.isFinite(lenRaw)
    ? Math.min(max, Math.max(0, Math.floor(lenRaw))) : 0;
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) out.push(safeRead(v, String(i)));
  return out;
};

export function sanitizeSamplingSummary(
  input: SamplingSummary | Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!isObj(input)) return null;
  return {
    running: safeRead(input, "running") === true,
    intervalMs: num(safeRead(input, "intervalMs")) ?? 50,
    ...pickCounts(input, ["samples", "unavailableSamples",
      "onsets", "quiets", "samplesDuringPlayback",
      "onsetsDuringPlayback", "quietsDuringPlayback"]),
    ...pickNums(input, ["maxGapMs"]),
    lastSampleMonoMs: num(safeRead(input, "lastSampleMonoMs")),
    queueEventsRequired: 0,
    providerEventsRequired: 0,
    providerCalls: 0,
  };
}

const D6_STATES: readonly string[] = [
  "not-observed", "observed-overlap-semantic-unavailable",
  "observed-overlap-clock-uncertain",
  "observed-overlap-echo-suspected", "declined-terminated",
];
export function sanitizeD6Summary(
  input: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const byState = isObj(input)
    ? pickCountMap(safeRead(input, "byState"), D6_STATES) : {};
  const engineRaw = isObj(input) ? safeRead(input, "engine") : null;
  const engine = isObj(engineRaw) ? engineRaw : null;
  const auditRaw = engine ? safeRead(engine, "audit") : null;
  const audit = isObj(auditRaw) ? auditRaw : null;
  const hashStr = (v: unknown): string | null =>
    typeof v === "string" && /^[0-9a-f]{8}$/.test(v) ? v : null;
  return {
    decisions: isObj(input)
      ? countNum(safeRead(input, "decisions")) ?? 0 : 0,
    byState,
    engine: {
      epoch: engine
        ? countNum(safeRead(engine, "epoch")) ?? 0 : 0,
      decisions: engine
        ? countNum(safeRead(engine, "decisions")) ?? 0 : 0,
      byDecision: engine
        ? pickCountMap(safeRead(engine, "byDecision"),
            D6_DECISION_KINDS)
        : {},
      ...pickCounts(engine, ["suppressedDuplicates",
        "invalidations", "unresolvedCount",
        "unresolvedListeners"]),
      audit: {
        epoch: audit
          ? countNum(safeRead(audit, "epoch")) ?? 0 : 0,
        length: audit
          ? countNum(safeRead(audit, "length")) ?? 0 : 0,
        capacity: audit
          ? countNum(safeRead(audit, "capacity")) ?? 0 : 0,
        evictions: audit
          ? countNum(safeRead(audit, "evictions")) ?? 0 : 0,
        checkpointSeq: audit
          ? countNum(safeRead(audit, "checkpointSeq")) ?? 0 : 0,
        headHash: audit ? hashStr(safeRead(audit, "headHash")) : null,
        chainBaseHash: audit
          ? hashStr(safeRead(audit, "chainBaseHash")) : null,
        commitmentHash: audit
          ? hashStr(safeRead(audit, "commitmentHash")) : null,
        label: "tamper-evident-not-security",
      },
      basis: "observable-evidence-only",
      semanticEligibility: "unavailable",
      semanticConfidence: null,
      executedPrompts: 0,
      unsupportedSpecificPrompts: 0,
      providerCalls: 0,
      physicalPrecisionRecall: "reserved-not-claimed",
      label: "shadow-only-not-executed",
    },
    basis: "observable-evidence-only",
    semanticEligibility: "unavailable",
    liveReachableStates: [...D6_LIVE_REACHABLE_STATES],
    executedPrompts: 0,
    unsupportedSpecificPrompts: 0,
  };
}

const OBSERVER_EVENT_KINDS = [
  "speech-frame", "speech-onset", "speech-quiet", "overlap",
  "queue", "ring-coverage", "boundary", "revision",
  "shadow-decision", "clock", "scheduled-range",
  "rendered-quantum", "chunk-end-ack", "cancelled-range",
  "observer-gap", "outcome", "generic", "evidence-unavailable",
  "pcm-received",
] as const;
const AVAILABILITY_FIELDS = [
  "chunkEdgeBoundary", "sourceTurnBoundary",
  "completeUnitBoundary", "unspecifiedBoundary",
  "chunkRevision", "supersededRevision", "sourceTurnRevision",
  "unspecifiedRevision", "decisionRevision", "cancelledRange",
  "chunkEndAck", "clock", "confidence", "criticality",
  "nativeChunkReceived", "nativeOverlapCoordinates", "outcome",
  "overlap", "queueAge", "ringCoverage", "scheduledRange",
  "shadowDecision", "unknown-field",
] as const;
const MISSING_FIELDS = [
  "buildCommit", "languagePair", "deviceClass", "monoMs",
  "boundaryProvenance", "boundaryAvailability",
  "revisionStaleFlag", "queueAgeMs", "clockUncertaintyMs",
] as const;
const INCOMPLETE_REASONS = [
  "not-authorized", "ended-without-finalize", "missing-events",
  "duplicate-sequence", "observer-gaps",
  "non-monotonic-timestamps", "descriptor-evictions",
  "checkpoint-evictions", "range-evictions", "stripped-fields",
  "missing-metadata", "open-speech-at-finalize",
] as const;

const PROVENANCE_ALLOW = new Set([
  "superseded-after-render", "live-chunk-scheduled-boundary",
  "live-chunk-revision-at-scheduling", "start-failed",
  "playback-stopped",
  "stop-cleared-queued-or-pending-without-scheduled-range",
  "no-retained-pcm-ring-live", "jtce-snapshot-unavailable",
  "no-clock-estimate-yet",
]);
const isKnownProvenance = (v: string): boolean =>
  PROVENANCE_ALLOW.has(v) ||
  /^source-turn:[a-z0-9:._/-]{1,80}$/.test(v);
const isKnownRangeId = (v: string): boolean =>
  /^live-[a-z0-9]+-seg-\d+$/.test(v) ||
  /^[a-z]{1,16}-?\d{1,12}$/.test(v);

function sanitizeProvenanceCounts(src: unknown):
  Record<string, number> {
  const out: Record<string, number> = {};
  if (!isObj(src)) return out;
  let entries: [string, unknown][] = [];
  try {
    entries = Object.keys(src).slice(0, 16)
      .map((k) => [k, safeRead(src, k)] as [string, unknown]);
  } catch { return out; }
  for (const [k, v] of entries) {
    // Provenance labels are known categorical values only.
    const n = countNum(v);
    if (isKnownProvenance(k) && n !== null) out[k] = n;
  }
  return out;
}

function sanitizeAggregates(src: unknown): Record<string, unknown> {
  if (!isObj(src)) return {};
  const scopeAgg = (v: unknown, keys: readonly string[],
    scopes: readonly string[]) => {
    const out: Record<string, unknown> = {};
    if (!isObj(v)) return out;
    for (const scope of scopes) {
      const scoped = safeRead(v, scope);
      if (isObj(scoped)) {
        out[scope] = {
          ...pickNums(scoped, keys),
          availabilityRate: num(safeRead(scoped,
            "availabilityRate")),
          unavailableRate: num(safeRead(scoped,
            "unavailableRate")),
          staleRate: num(safeRead(scoped, "staleRate")),
        };
      }
    }
    return out;
  };
  const boundaryRaw = safeRead(src, "boundary");
  const boundary = isObj(boundaryRaw) ? boundaryRaw : {};
  const revisionRaw = safeRead(src, "revision");
  const revision = isObj(revisionRaw) ? revisionRaw : {};
  const queueRaw = safeRead(src, "queue");
  const queue = isObj(queueRaw) ? queueRaw : {};
  const scheduledRaw = safeRead(src, "scheduled-range");
  const scheduled = isObj(scheduledRaw) ? scheduledRaw : {};
  const ackRaw = safeRead(src, "chunk-end-ack");
  const ack = isObj(ackRaw) ? ackRaw : {};
  const cusRaw = safeRead(boundary, "completeUnitSources");
  const cus = isObj(cusRaw) ? cusRaw : {};
  return {
    boundary: {
      ...pickNums(boundary, ["total", "retainedSamples",
        "provenanceOverflow"]),
      byScope: scopeAgg(safeRead(boundary, "byScope"),
        ["total", "available", "unavailable", "durationCount",
          "durationSumMs", "durationMaxMs"],
        ["chunk-edge", "source-turn", "complete-unit",
          "unspecified"]),
      completeUnitSources: pickNums(cus, ["boundaryEvents",
        "shadowDecisions", "shadowAvailable", "shadowUnavailable"]),
      provenanceCounts: sanitizeProvenanceCounts(
        safeRead(boundary, "provenanceCounts")),
    },
    revision: {
      ...pickNums(revision, ["total", "retainedSamples",
        "provenanceOverflow"]),
      byScope: scopeAgg(safeRead(revision, "byScope"),
        ["total", "stale", "current", "unknown"],
        ["chunk", "superseded-after-render", "source-turn",
          "unspecified"]),
      provenanceCounts: sanitizeProvenanceCounts(
        safeRead(revision, "provenanceCounts")),
    },
    queue: {
      ...pickNums(queue, ["total", "depthSum", "depthMax",
        "depthLast", "ageCount", "ageSumMs", "ageMaxMs",
        "gapCount", "gapSumMs", "gapMaxMs", "retainedSamples"]),
      depthHistogram: safeArray(
        safeRead(queue, "depthHistogram"), 16)
        .map((v) => countNum(v) ?? 0),
      depthMean: num(safeRead(queue, "depthMean")),
      ageMeanMs: num(safeRead(queue, "ageMeanMs")),
      gapMeanMs: num(safeRead(queue, "gapMeanMs")),
    },
    "scheduled-range": pickNums(scheduled,
      ["total", "samples", "retainedSamples", "rangesTracked"]),
    "chunk-end-ack": {
      ...pickNums(ack, ["total", "retainedSamples",
        "ackedRangesTracked"]),
      ackAloneProvesRendered: false,
    },
  };
}

export function sanitizeObserverSummary(
  src: unknown,
): Record<string, unknown> | null {
  if (!isObj(src)) return null;
  const get = (k: string) => safeRead(src, k);
  const histRaw = get("histograms");
  const hist = isObj(histRaw) ? histRaw : {};
  const histArr = (v: unknown) =>
    safeArray(v, 16).map((x) => countNum(x) ?? 0);
  const availability: Record<string, unknown> = {};
  const availRaw = get("availability");
  if (isObj(availRaw)) {
    for (const f of AVAILABILITY_FIELDS) {
      const a = safeRead(availRaw, f);
      if (isObj(a)) {
        availability[f] = {
          ...pickCounts(a, ["available", "unavailable"]),
          rate: num(safeRead(a, "rate")),
          unavailableRate: num(safeRead(a, "unavailableRate")),
        };
      }
    }
  }
  const commit = str(get("buildCommit"));
  const langPair = str(get("languagePair"), 16);
  const schemaVersion = get("schemaVersion");
  const sessionId = get("sessionId");
  const deviceClass = get("deviceClass");
  const outcome = get("outcome");
  const d6Raw = get("d6Shadow");
  return {
    schemaVersion: typeof schemaVersion === "string" &&
      /^jtce-observer\/[0-9]+$/.test(schemaVersion)
      ? schemaVersion : null,
    sessionId: typeof sessionId === "string" &&
      isPseudonymousSessionId(sessionId) ? sessionId : null,
    buildCommit: commit && /^[a-z0-9._-]{1,96}$/.test(commit)
      ? commit : null,
    languagePair: langPair && /^[a-z]{2}-[a-z]{2}$/.test(langPair)
      ? langPair : null,
    deviceClass: ["ios", "android", "desktop"]
      .includes(deviceClass as string) ? deviceClass : null,
    authorized: get("authorized") === true,
    completeness: get("completeness") === "complete"
      ? "complete" : "incomplete",
    incompleteReasons: safeArray(get("incompleteReasons"), 32)
      .filter((r) => (INCOMPLETE_REASONS as readonly string[])
        .includes(r as string)),
    outcome: (PREFLIGHT_SEGMENT_OUTCOMES as readonly string[])
      .includes(outcome as string) ? outcome : "unknown",
    label: "mechanical-not-semantic; passive-not-heard",
    executedInterventions: 0,
    providerCalls: 0,
    mediaBytesRetained: 0,
    ...pickCounts(src, ["totalEvents", "renderedQuanta",
      "renderedQuantumSamples", "checkpoints",
      "descriptorsRetained", "descriptorCapacity", "rangesTracked",
      "coalescedRetainedSamples"]),
    counts: pickCountMap(get("counts"), OBSERVER_EVENT_KINDS),
    declineCounts: pickCountMap(get("declineCounts"),
      DECLINE_CODES),
    primaryCounts: pickCountMap(get("primaryCounts"),
      DECLINE_CODES),
    coalesced: pickCountMap(get("coalesced"),
      OBSERVER_EVENT_KINDS),
    histograms: {
      durationMs: histArr(safeRead(hist, "durationMs")),
      confidence: histArr(safeRead(hist, "confidence")),
      queueDepth: histArr(safeRead(hist, "queueDepth")),
      uncertaintyMs: histArr(safeRead(hist, "uncertaintyMs")),
    },
    speech: {
      ...pickCounts(get("speech"), ["onsets", "quiets"]),
      ...pickNums(get("speech"), ["totalSpeechMs"]),
    },
    overlap: {
      ...pickCounts(get("overlap"), ["events"]),
      ...pickNums(get("overlap"), ["totalMs"]),
    },
    shadow: pickCounts(get("shadow"),
      ["decisions", "mechanicallyEligible"]),
    d6Shadow: sanitizeD6Summary(
      isObj(d6Raw)
        ? { decisions: safeRead(d6Raw, "decisions"),
            engine: d6Raw }
        : null).engine,
    counters: {
      ...pickCounts(get("counters"), ["evictions",
        "checkpointEvictions", "rangeEvictions", "missingEvents",
        "duplicateSeq", "nonMonotonic", "gapCount",
        "strippedFields", "unauthorizedAttempts",
        "postFinalizeAttempts"]),
      ...pickNums(get("counters"), ["totalGapMs"]),
    },
    missing: safeArray(get("missing"), 32).flatMap((m) => {
      const field = isObj(m) ? safeRead(m, "field") : null;
      return isObj(m) &&
        (MISSING_FIELDS as readonly string[])
          .includes(field as string)
        ? [{ field, count: countNum(safeRead(m, "count")) ?? 0 }]
        : [];
    }),
    availability,
    aggregates: sanitizeAggregates(get("aggregates")),
    nativeChunks: pickCounts(get("nativeChunks"),
      ["chunks", "nativeSamples"]),
  };
}

const DESCRIPTOR_NUM_KEYS = [
  "seq", "monoMs", "confidence", "durationMs", "startMs",
  "endMs", "nativeStartSample", "nativeEndSample", "nativeRate",
  "queueDepth", "queueAgeMs", "queueGapMs", "coverageMs",
  "capacityMs", "evictedMs", "uncertaintyMs", "startSample",
  "endSample", "sampleRate",
] as const;
function sanitizeDescriptor(src: unknown): Record<string, unknown> | null {
  if (!isObj(src)) return null;
  const get = (k: string) => safeRead(src, k);
  const kind = get("kind");
  if (!(OBSERVER_EVENT_KINDS as readonly string[])
    .includes(kind as string)) return null;
  const out: Record<string, unknown> = {
    kind, ...pickNums(src, DESCRIPTOR_NUM_KEYS),
  };
  for (const k of ["clamped", "active", "discontinuity",
    "available", "stale"]) {
    const v = get(k);
    if (typeof v === "boolean") out[k] = v;
  }
  const seqSource = get("seqSource");
  if (seqSource === "internal" || seqSource === "external") {
    out.seqSource = seqSource;
  }
  const scope = str(get("scope"), 32);
  if (scope && ["chunk-edge", "source-turn", "complete-unit",
    "unspecified", "chunk", "superseded-after-render"]
    .includes(scope)) out.scope = scope;
  out.codes = safeArray(get("codes"), 16).filter((c) =>
    (DECLINE_CODES as string[]).includes(c as string));
  const primary = get("primary");
  out.primary = (DECLINE_CODES as string[])
    .includes(primary as string) ? primary : null;
  // Known categorical values only: free text (e.g. a
  // transcript) can never ride along in a string field.
  const prov = str(get("provenance"));
  if (prov && isKnownProvenance(prov)) out.provenance = prov;
  const evidence = get("evidence");
  if ((AVAILABILITY_FIELDS as readonly string[])
    .includes(evidence as string)) out.evidence = evidence;
  const rangeId = str(get("rangeId"), 128);
  if (rangeId && isKnownRangeId(rangeId)) out.rangeId = rangeId;
  const outcome = get("outcome");
  if ((PREFLIGHT_SEGMENT_OUTCOMES as readonly string[])
    .includes(outcome as string)) out.outcome = outcome;
  return out;
}

function sanitizeRange(src: unknown): Record<string, unknown> | null {
  if (!isObj(src)) return null;
  const get = (k: string) => safeRead(src, k);
  const intervals = (v: unknown) =>
    safeArray(v, 20).flatMap((iv) => {
      const a = num(safeRead(iv, "0"));
      const b = num(safeRead(iv, "1"));
      return a !== null && b !== null ? [[a, b]] : [];
    });
  const rangeId = str(get("rangeId"), 128);
  const classification = get("classification");
  return {
    rangeId: rangeId && isKnownRangeId(rangeId) ? rangeId : null,
    scheduled: intervals(get("scheduled")),
    renderedContiguous: intervals(get("renderedContiguous")),
    renderedAll: intervals(get("renderedAll")),
    cancelled: intervals(get("cancelled")),
    unknown: intervals(get("unknown")),
    holes: intervals(get("holes")),
    chunkEndAcked: get("chunkEndAcked") === true,
    ...pickCounts(src, ["contiguousSamples", "renderedSamples",
      "cancelledSamples", "renderedCancelledSamples"]),
    classification: ["rendered", "partial-unknown", "cancelled",
      "unknown", "rendered-cancelled"]
      .includes(classification as string)
      ? classification : "unknown",
  };
}

export function sanitizeObserverExport(
  src: unknown,
): Record<string, unknown> | null {
  if (!isObj(src)) return null;
  const get = (k: string) => safeRead(src, k);
  const provRaw = get("provenance");
  const prov = isObj(provRaw) ? provRaw : {};
  const pget = (k: string) => safeRead(prov, k);
  const schemaVersion = pget("schemaVersion");
  const buildCommit = pget("buildCommit");
  const sessionId = pget("sessionId");
  const languagePair = pget("languagePair");
  const deviceClass = pget("deviceClass");
  return {
    provenance: {
      schemaVersion: typeof schemaVersion === "string" &&
        /^jtce-observer\/[0-9]+$/.test(schemaVersion)
        ? schemaVersion : null,
      buildCommit: typeof buildCommit === "string" &&
        /^[a-z0-9._-]{1,96}$/.test(buildCommit)
        ? buildCommit : null,
      generatedAtMonoMs: num(pget("generatedAtMonoMs")),
      completeness: pget("completeness") === "complete"
        ? "complete" : "incomplete",
      incompleteReasons: safeArray(pget("incompleteReasons"), 32)
        .filter((r) => (INCOMPLETE_REASONS as readonly string[])
          .includes(r as string)),
      sessionId: typeof sessionId === "string" &&
        isPseudonymousSessionId(sessionId) ? sessionId : null,
      languagePair: typeof languagePair === "string" &&
        /^[a-z]{2}-[a-z]{2}$/.test(languagePair)
        ? languagePair : null,
      deviceClass: ["ios", "android", "desktop"]
        .includes(deviceClass as string) ? deviceClass : null,
      label: "mechanical-not-semantic; " +
        "simulation/passive-not-live-or-heard",
    },
    summary: sanitizeObserverSummary(get("summary")),
    ranges: safeArray(get("ranges"), 100)
      .map(sanitizeRange).filter(Boolean),
    rangesOmitted: countNum(get("rangesOmitted")) ?? 0,
    intervalsOmitted: countNum(get("intervalsOmitted")) ?? 0,
    descriptors: safeArray(get("descriptors"), 5000)
      .map(sanitizeDescriptor).filter(Boolean),
    descriptorsOmitted: countNum(get("descriptorsOmitted")) ?? 0,
    maxBytes: num(get("maxBytes")),
  };
}

/* ---------- one-tap diagnostic export ---------- */

export const PREFLIGHT_EXPORT_MAX_BYTES = 131072;

/** Byte length of the PRETTY-printed download (JSON.stringify
 * with 2-space indent — exactly what the one-tap export
 * writes to the file). The bound is guaranteed on these
 * downloaded bytes, not on a compact encoding. */
export function preflightExportByteLength(payload: unknown): number {
  return new TextEncoder()
    .encode(JSON.stringify(payload, null, 2)).length;
}

/**
 * Mobile one-tap diagnostic export payload (no dev tools):
 * consent/session provenance, sampling-loop counters, card
 * progress, categorical feedback, D6 shadow summary, every
 * lifecycle segment, and the observer's metadata export.
 * Whitelisted by construction — sampling/D6/observer
 * summaries are rebuilt from known keys only, so injected
 * keys (audio/transcript/anything) are stripped. The pretty
 * downloaded bytes are hard-bounded to maxBytes by shrinking
 * observer detail (labelled), never by exceeding the bound.
 */
export function buildPreflightDiagnostic(input: {
  sessionId: string | null;
  /** Consented at least once in this page load. */
  consented: boolean;
  /** Collection consent active right now (false after end). */
  collectionConsentActive?: boolean;
  buildCommit?: string | null;
  generatedAtMonoMs: number;
  sampling?: SamplingSummary | null;
  cards?: CardProgress | null;
  feedback?: FeedbackAnswers | null;
  d6?: Record<string, unknown> | null;
  observerExport?: Record<string, unknown> | null;
  segments?: Record<string, unknown>[] | null;
  maxBytes?: number;
}): Record<string, unknown> {
  const get = (k: string) => safeRead(input, k);
  const maxBytesRaw = get("maxBytes");
  const maxBytes = typeof maxBytesRaw === "number" &&
    Number.isFinite(maxBytesRaw)
    ? Math.max(1024, Math.min(16777216,
        Math.floor(maxBytesRaw)))
    : PREFLIGHT_EXPORT_MAX_BYTES;
  const segments = safeArray(get("segments"), 1000)
    .map((seg, i) => {
      const outcome = safeRead(seg, "outcome");
      return {
        segmentIndex: countNum(safeRead(seg, "segmentIndex"))
          ?? i + 1,
        outcome: (PREFLIGHT_SEGMENT_OUTCOMES as readonly string[])
          .includes(outcome as string) ? outcome : "ended",
        sampling: sanitizeSamplingSummary(
          safeRead(seg, "sampling") as
            Record<string, unknown> | null),
        observer: sanitizeObserverExport(
          safeRead(seg, "observer")),
      };
    });
  const sessionId = get("sessionId");
  const buildCommit = get("buildCommit");
  const base: Record<string, unknown> = {
    schemaVersion: PREFLIGHT_SCHEMA_VERSION,
    sessionId: typeof sessionId === "string" &&
      isPseudonymousSessionId(sessionId) ? sessionId : null,
    consentedInApp: get("consented") === true,
    collectionConsentActive:
      get("collectionConsentActive") === true,
    consentScope: "one-page-load-one-call; reload-or-end-" +
      "requires-fresh-consent-tap; never-stored",
    buildCommit: typeof buildCommit === "string" &&
      /^[a-z0-9._-]{1,96}$/.test(buildCommit)
      ? buildCommit : null,
    generatedAtMonoMs: num(get("generatedAtMonoMs")),
    label: "passive-shadow-only; mechanical-not-semantic; " +
      "not-heard-or-understood",
    semanticEligibility: SEMANTIC_ELIGIBILITY_UNAVAILABLE,
    activeRecoveryEnabled: false,
    executedInterventions: 0,
    executedPrompts: 0,
    unsupportedSpecificPrompts: 0,
    extraProviderCalls: 0,
    mediaBytesRetained: 0,
    sampling: sanitizeSamplingSummary(
      get("sampling") as SamplingSummary | null),
    conversationCards: sanitizeCardProgress(
      get("cards") as CardProgress | null),
    feedback: sanitizeFeedback(
      get("feedback") as FeedbackAnswers | null),
    d6ShadowPrep: sanitizeD6Summary(
      get("d6") as Record<string, unknown> | null),
    evidenceSegments: segments.length,
    maxBytes,
  };
  const observer = sanitizeObserverExport(get("observerExport"));
  const fits = (p: Record<string, unknown>) =>
    preflightExportByteLength(p) <= maxBytes;

  // Level 0: everything, whitelisted.
  let payload: Record<string, unknown> = { ...base,
    segments, observer,
    observerOmitted: observer === null, observerTruncated: false };
  if (fits(payload)) return payload;
  // Level 1: observer detail -> provenance+summary, per segment
  // and top-level (segment summaries always preserved).
  const summaryOnly = (o: Record<string, unknown> | null) => o
    ? { provenance: o.provenance, summary: o.summary,
        truncated: true } : null;
  payload = { ...base,
    segments: segments.map((s) => ({ ...s,
      observer: summaryOnly(s.observer) })),
    observer: summaryOnly(observer),
    observerOmitted: observer === null, observerTruncated: true };
  if (fits(payload)) return payload;
  // Level 2: top-level observer omitted; segment summaries kept.
  payload = { ...base,
    segments: segments.map((s) => ({ ...s,
      observer: summaryOnly(s.observer) })),
    observer: null, observerOmitted: true, observerTruncated: true };
  if (fits(payload)) return payload;
  // Level 3: segment observers -> compact summary subset.
  const compact = (o: Record<string, unknown> | null) => {
    if (!o) return null;
    const sum = isObj(o.summary) ? o.summary : {};
    return { truncated: true, summary: {
      completeness: sum.completeness ?? "incomplete",
      outcome: sum.outcome ?? "unknown",
      totalEvents: num(sum.totalEvents) ?? 0,
      counts: isObj(sum.counts) ? sum.counts : {},
      speech: isObj(sum.speech) ? sum.speech : {},
      overlap: isObj(sum.overlap) ? sum.overlap : {},
    } };
  };
  payload = { ...base,
    segments: segments.map((s) => ({ ...s,
      observer: compact(s.observer) })),
    observer: null, observerOmitted: true, observerTruncated: true };
  if (fits(payload)) return payload;
  // Level 4: keep every segment's identity/outcome/sampling,
  // drop segment observer detail entirely (counted).
  payload = { ...base,
    segments: segments.map((s) => ({ segmentIndex: s.segmentIndex,
      outcome: s.outcome, sampling: s.sampling, observer: null })),
    segmentObserversOmitted: segments.length,
    observer: null, observerOmitted: true, observerTruncated: true };
  if (fits(payload)) return payload;
  // Level 5: pathological segment count — aggregate outcomes,
  // label how many segment records were omitted. Bound wins.
  const byOutcome: Record<string, number> = {};
  for (const s of segments) {
    byOutcome[s.outcome as string] =
      (byOutcome[s.outcome as string] ?? 0) + 1;
  }
  payload = { ...base, segments: [], segmentsOmitted: segments.length,
    segmentOutcomes: byOutcome,
    observer: null, observerOmitted: true, observerTruncated: true };
  if (fits(payload)) return payload;
  return { schemaVersion: PREFLIGHT_SCHEMA_VERSION,
    sessionId: base.sessionId, truncated: true, maxBytes };
}
