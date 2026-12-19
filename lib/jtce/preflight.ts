/**
 * JTCE-R5.7B0 — founder-smoke preflight (2026-12-19).
 * Preview-only, flag-gated (`?jtce=1&jtce-preflight=1`),
 * passive/shadow only: active recovery DISABLED, zero extra
 * provider calls, no persisted audio/transcripts, free only,
 * production host never authorizes.
 *
 * Honest labels: semantic eligibility is UNAVAILABLE live —
 * complete-unit boundary evidence and criticality evidence do
 * not exist in the live path (both false), and no PCM ring is
 * retained or claimed. Mechanical/passive evidence is not
 * semantic eligibility, not heard/understood, not benefit.
 */
import {
  isPseudonymousSessionId, PRODUCTION_HOSTS,
  type ResearchAuth,
} from "./observer";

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
    if (this.lastActive !== null && this.lastActive !== s.active) {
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
    say: "Say the warehouse script, then correct yourself: “15 boxes — sorry, 40 boxes, gate 3.”",
    check: "Quantity, warehouse, gate and do-not-unload all survive." },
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
    const v = answers?.[q.id];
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
  for (const c of CONVERSATION_CARDS) cards[c.id] = progress?.[c.id] === true;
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
  const overlapMs = typeof input?.overlapMs === "number" &&
    Number.isFinite(input.overlapMs) ? input.overlapMs : 0;
  if (input?.terminated) {
    state = "declined-terminated";
    reasons.push("session-terminated");
  } else if (overlapMs <= 0) {
    state = "not-observed";
    reasons.push("no-overlap-observed");
  } else if (input?.echoSuspected) {
    state = "observed-overlap-echo-suspected";
    reasons.push("echo-or-false-speech-suspected");
  } else if (typeof input?.clockUncertaintyMs === "number" &&
      Number.isFinite(input.clockUncertaintyMs) &&
      input.clockUncertaintyMs > (input.clockLimitMs ?? 60)) {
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

export class D6ShadowPrepTracker {
  private counts: Record<string, number> = {};
  decisions = 0;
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
      executedPrompts: 0,
      unsupportedSpecificPrompts: 0,
    };
  }
}

/* ---------- one-tap diagnostic export ---------- */

export const PREFLIGHT_EXPORT_MAX_BYTES = 131072;

/**
 * Mobile one-tap diagnostic export payload (no dev tools):
 * consent/session provenance, sampling-loop counters, card
 * progress, categorical feedback, D6 shadow summary and the
 * observer's own hard-bounded metadata export. Whitelisted by
 * construction — no audio/transcript keys can enter.
 */
export function buildPreflightDiagnostic(input: {
  sessionId: string | null;
  consented: boolean;
  buildCommit?: string | null;
  generatedAtMonoMs: number;
  sampling?: SamplingSummary | null;
  cards?: CardProgress | null;
  feedback?: FeedbackAnswers | null;
  d6?: Record<string, unknown> | null;
  observerExport?: Record<string, unknown> | null;
  maxBytes?: number;
}): Record<string, unknown> {
  const maxBytes = typeof input.maxBytes === "number" &&
    Number.isFinite(input.maxBytes)
    ? Math.max(1024, Math.floor(input.maxBytes))
    : PREFLIGHT_EXPORT_MAX_BYTES;
  const base: Record<string, unknown> = {
    schemaVersion: PREFLIGHT_SCHEMA_VERSION,
    sessionId: input.sessionId &&
      isPseudonymousSessionId(input.sessionId) ? input.sessionId : null,
    consentedInApp: input.consented === true,
    buildCommit: typeof input.buildCommit === "string"
      ? input.buildCommit.slice(0, 96) : null,
    generatedAtMonoMs: input.generatedAtMonoMs,
    label: "passive-shadow-only; mechanical-not-semantic; " +
      "not-heard-or-understood",
    semanticEligibility: SEMANTIC_ELIGIBILITY_UNAVAILABLE,
    activeRecoveryEnabled: false,
    executedInterventions: 0,
    executedPrompts: 0,
    unsupportedSpecificPrompts: 0,
    extraProviderCalls: 0,
    mediaBytesRetained: 0,
    sampling: input.sampling ?? null,
    conversationCards: sanitizeCardProgress(input.cards),
    feedback: sanitizeFeedback(input.feedback),
    d6ShadowPrep: input.d6 ?? new D6ShadowPrepTracker().summary(),
  };
  const byteLength = (v: unknown) =>
    new TextEncoder().encode(JSON.stringify(v)).length;
  let payload: Record<string, unknown> = {
    ...base, observer: input.observerExport ?? null,
    observerOmitted: input.observerExport ? false : true, maxBytes,
  };
  if (byteLength(payload) <= maxBytes) return payload;
  // Observer detail is the only unbounded part: drop it to its
  // summary, then omit it (counted/labelled), never exceed.
  const obs = input.observerExport as
    { summary?: unknown; provenance?: unknown } | null;
  payload = { ...base,
    observer: obs ? { provenance: obs.provenance ?? null,
      summary: obs.summary ?? null, truncated: true } : null,
    observerOmitted: false, observerTruncated: true, maxBytes };
  if (byteLength(payload) <= maxBytes) return payload;
  payload = { ...base, observer: null, observerOmitted: true,
    observerTruncated: true, maxBytes };
  if (byteLength(payload) <= maxBytes) return payload;
  return { schemaVersion: PREFLIGHT_SCHEMA_VERSION,
    sessionId: base.sessionId, truncated: true, maxBytes };
}
