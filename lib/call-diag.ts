/**
 * Silent call diagnostics — backend-only capture for Muse triage.
 *
 * User-directed Dec 1, 2026 (supersedes the Nov 30 no-history rule):
 * every call is captured invisibly — NOTHING in the UI at all (no
 * history list, no diagnostics button, no export control, no label).
 * The log lives on-device first (localStorage, last 50 calls) and is
 * also POSTed turn-by-turn to the app's own first-party endpoint
 * POST /api/diag, which writes it to the Vercel runtime log for
 * realtime triage. Never sent to the peer, never to any third party.
 *
 * Best-effort and non-blocking by construction: every capture call
 * is a cheap in-memory append wrapped in try/catch; every send is
 * fire-and-forget (fetch with keepalive, errors swallowed); nothing
 * here awaits anything, touches audio, or changes call behaviour.
 * If storage or the endpoint is unavailable the call is unaffected
 * — the log simply stays in memory for the rest of the call.
 *
 * Retention: last 50 calls in localStorage key `bhashacall-diag-logs`
 * (a SEPARATE key from `bhashacall-session` — the suite's 32a3 check
 * asserts that key holds no transcript content). Per call the
 * transcript is capped at 200 lines and events at 300; oldest calls
 * drop only when the cap is hit.
 *
 * Turn accounting (paired in arrival order):
 *  - a heard turn = one final input-transcription turn (the peer's
 *    words, in their language);
 *  - a translated turn = one final output-transcription turn;
 *  - a heard turn with no translated turn by call end is MISSED
 *    (flagged gap "heard but not translated");
 *  - a heard turn arriving while an earlier heard turn is still
 *    untranslated is flagged live as "translation-lag";
 *  - a played turn = a voice-over that actually started speaking;
 *    its delay is measured from the translated text going final to
 *    the voice-over starting.
 */
export const DIAG_STORAGE_KEY = "bhashacall-diag-logs";
export const DIAG_MAX_CALLS = 50;
export const DIAG_MAX_LINES = 200;
export const DIAG_MAX_EVENTS = 300;
export const DIAG_MAX_LINE_CHARS = 500;
export const DIAG_ENDPOINT = "/api/diag";

export interface DiagLine {
  /** ms since call start. */
  at: number;
  kind: "heard" | "translated";
  text: string;
  /** Which peer's turn (short id) — group calls mix turns from
   * several peers; without this a missed translation cannot be
   * blamed on a peer. Undefined in 1:1 (single peer). */
  peer?: string;
  /** Dec 9 (phone-test #2, P0): the engine turn id (v4-N /
   * groq-N) this line belongs to. The feed already pairs by
   * id; the diag paired FIFO and mis-attributed every lagged
   * turn in the Dec 9 call (each host turn from 23:38:30 UTC
   * carried the NEXT turn's translation). Pairing by id makes
   * the diag agree with the feed. */
  turnId?: string;
}

export type DiagEventKind =
  | "speaking"
  | "interrupt"
  | "voice-over-queued"
  | "voice-over-cleared"
  // Dec 9 (V5 seamless fix): a voice-over actually started
  // audio — the audible proof for Hear translation.
  | "voice-over-started"
  | "queue-drop"
  | "buffer-drop"
  | "stale-flush"
  | "reconnect"
  | "resumption-retry"
  | "resumption-ok"
  | "quiet-note"
  | "live-failed"
  // V5 Phase 3 (S2): the recorder died mid-call (onerror, zero
  // blobs) while Live finals / RTP kept moving — a counted
  // capture-degraded signal, not a quiet note.
  | "capture-degraded"
  // V5 Phase 3 (D2): a turn reached a terminal outcome through
  // the outcome ledger. The detail names the outcome.
  | "turn-outcome"
  | "live-started"
  | "live-retry"
  | "stall-detected"
  | "text-modality-fallback"
  // Dec 2 round 2: the server refused a session as expired
  // (1008 "BidiGenerateContent session not found or expired") —
  // the detail says whether a resumption handle was presented
  // ("resume") or the connect was already fresh ("fresh"), so
  // triage can tell a dead handle from an upstream refusal.
  | "session-expired"
  // Dec 5: a resume was refused with 1008 "session is already
  // connected to an existing client" — the server still has the
  // old connection attached after a client-side 1006 drop, so
  // the handle is NOT dead: the reconnect loop retries the
  // resume (and only drops the handle when the server says the
  // session is gone). Distinct from session-expired so triage
  // can tell a transient collision from a dead handle.
  | "session-busy"
  // Dec 2 round 2: the Live socket's own close code/reason
  // (1011 server internal vs 1006 network vs 1000 clean) — the
  // close code was never captured, so the outage log could not
  // say WHY sessions died.
  | "live-close"
  | "mode"
  | "translation-lag"
  | "turn-missed"
  | "repair-repeat"
  | "repair-show-original"
  | "repair-ask-clarify"
  | "repair-clarify-received"
  // Dec 3: the host dropped and the survivors elected a new one.
  | "host-handover"
  // Dec 3: the Groq fallback engine failed.
  | "groq-failed"
  // Dec 3: a side backgrounded the app (minimize / WhatsApp
  // share) and told its peers, or a peer stepped away.
  | "backgrounded"
  // Dec 3: an open heard turn was translated through the Groq
  // route after its Live session ended, instead of being dropped.
  | "catch-up"
  // Dec 4: an open heard turn was translated through the Groq
  // route while its Live session was still up (lag watchdog).
  | "lag-rescue"
  // Dec 11 conference fix D3/D2 (see DiagEngineEventKind).
  | "conference-takeover"
  | "conference-prune"
  | "join-retry"
  | "join-failed"
  | "room-open"
  | "peer-disconnected"
  | "guest-arriving";

export interface DiagEvent {
  /** ms since call start. */
  at: number;
  kind: DiagEventKind;
  detail?: string;
  /** Which peer this event belongs to (short id), when it has one. */
  peer?: string;
}

/** Per-peer translation accounting (group calls): a peer whose
 * session never started, or whose heard turns never translate,
 * is visible here instead of hiding in the global counts. */
export interface DiagPeerStats {
  heard: number;
  translated: number;
  /** Live sessions started for this peer. */
  started: number;
  failures: string[];
}

export interface DiagSummary {
  turnsHeard: number;
  turnsTranslated: number;
  turnsPlayed: number;
  /** Heard turns with no translation by call end. */
  turnsMissed: number;
  /** Heard turns that arrived while an earlier turn was still untranslated. */
  translationLags: number;
  /** Voice-over turns dropped from the FIFO queue (cap 3). */
  queueDrops: number;
  /** Remote-audio chunks dropped from the gated input buffer (cap 30 s). */
  bufferDrops: number;
  /** Turns flushed by the 12 s stale-turn escape hatch. */
  staleFlushes: number;
  /** Times the peer talked over a spoken translation. */
  interrupts: number;
  /** Times a translation queued for the next pause. */
  voiceOverHolds: number;
  /** Live session reconnects (unexpected drop / resumption). */
  reconnects: number;
  /** Proactive resumptions that reconnected (9-minute timer / goAway). */
  resumptions: number;
  /** Resumption reconnect attempts retried inside the engine. */
  resumptionRetries: number;
  /** Times the server refused a session as expired (1008
   * "BidiGenerateContent session not found or expired") — a dead
   * resumption handle, or a fresh connect the server would not
   * create (see the session-expired events for which). */
  sessionExpired: number;
  /** Times the "translation is quiet right now" note fired. */
  quietNotes: number;
  /** Live failures, e.g. "no-key", "rate-limited", "unavailable". */
  failures: string[];
  /** Speaking transitions (local + per peer), count only. */
  speakingEvents: number;
  /** Voice-over delay, translated-final -> speaking, in ms. */
  voiceOverDelaysMs: number[];
  /** Per-turn translation latency, heard-final -> translated-final,
   * in ms (Dec 2, 2026 — the host-slowness fix's evidence): the
   * one number that says whether translation is keeping up with
   * the conversation, per turn. A turn whose heard-final has no
   * translated-final yet is exactly what the "translation-lag"
   * event flags live; this array is the measured backlog. The
   * paired heard/translated lines (with `at` + peer) already let
   * triage compute the same per peer — this is the at-a-glance
   * summary. Quality bar: p50 < 3 s, p95 < 6 s in a clean call. */
  translationLatenciesMs: number[];
  /** Receiver-measured speaking-signal latency (sender's `at` to
   * arrival), in ms — the indicator-lag evidence. */
  speakingLatenciesMs: number[];
  /** Per-peer Live session retries after a failed start. */
  retries: number;
  /** Conversation repair (Dec 2): how often each repair control
   * was used — the evidence for whether repair gets used at all. */
  repairs: {
    repeat: number;
    showOriginal: number;
    askClarify: number;
    clarifyReceived: number;
  };
  /** Per-peer accounting: heard/translated turns, sessions
   * started, failures. A peer with started 0 or heard > 0 and
   * translated 0 is the "translation never happened" signature. */
  peerStats: Record<string, DiagPeerStats>;
  /** Lines/events dropped by the per-call caps (0 = complete log). */
  truncatedLines: number;
  truncatedEvents: number;
}

export interface DiagCallLog {
  v: 1;
  callId: string;
  room: string;
  mode: string;
  myLang: string | null;
  peerLang: string | null;
  peerCount: number;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  endReason: string | null;
  summary: DiagSummary;
  /** Full transcript: what was heard + what was translated, in order. */
  lines: DiagLine[];
  /** Flagged gaps + pipeline events, in order. */
  events: DiagEvent[];
}

export interface DiagStartMeta {
  room: string;
  mode: string;
  myLang: string | null;
  peerLang: string | null;
}

export type DiagEngineEventKind =
  | "join-retry"
  | "join-failed"
  | "room-open"
  | "peer-disconnected"
  | "guest-arriving"
  | "queue-drop"
  | "buffer-drop"
  | "stale-flush"
  | "reconnect"
  | "resumption-retry"
  | "resumption-ok"
  | "quiet-note"
  | "live-failed"
  // V5 Phase 3 (S2): the recorder died mid-call (onerror, zero
  // blobs) while Live finals / RTP kept moving — a counted
  // capture-degraded signal, not a quiet note.
  | "capture-degraded"
  // V5 Phase 3 (D2): a turn reached a terminal outcome through
  // the outcome ledger. The detail names the outcome.
  | "turn-outcome"
  // Dec 9 (V5 seamless fix): a voice-over actually started
  // audio (not merely queued / gated) — the audible proof for
  // Hear translation. The detail carries the turn id; the page
  // counts these, and turnsPlayed must be > 0 in the next phone
  // test. Fires on utterance / buffer start, never on gate entry.
  | "voice-over-started"
  // Dec 2: a session that went silent while the peer kept
  // speaking, and the stall watchdog's proactive reconnect.
  | "stall-detected"
  // Dec 2: a TEXT connect was refused and fell back to AUDIO.
  | "text-modality-fallback"
  // Dec 2 round 2: the server refused a session as expired
  // (1008 "BidiGenerateContent session not found or expired").
  // The detail says whether a resumption handle was presented
  // ("resume") or the connect was already fresh ("fresh"), so
  // triage can tell a dead handle from an upstream refusal.
  | "session-expired"
  // Dec 5: a resume was refused with 1008 "session is already
  // connected to an existing client" — the server still has the
  // old connection attached after a client-side 1006 drop, so
  // the handle is NOT dead: the reconnect loop retries the
  // resume (and only drops the handle when the server says the
  // session is gone). Distinct from session-expired so triage
  // can tell a transient collision from a dead handle.
  | "session-busy"
  // Dec 3: the host dropped and the survivors elected a new
  // host (lowest peer id among the survivors) instead of
  // ending the call. The detail names the new host id.
  | "host-handover"
  // Dec 3: the Groq fallback engine failed (no-key /
  // rate-limited / unavailable). The detail names the step.
  | "groq-failed"
  // Dec 3: a side backgrounded the app (minimize / WhatsApp
  // share) and told its peers, or a peer stepped away. The
  // detail names the side / peer.
  | "backgrounded"
  // Dec 3: an open heard turn was translated through the Groq
  // route after its Live session ended (mode switch / failure),
  // instead of being silently dropped. The detail is the heard
  // text (truncated).
  | "catch-up"
  // Dec 4: an open heard turn was translated through the Groq
  // route while its Live session was STILL UP — the session was
  // alive but stalled (transcribing without completing a turn),
  // so the lag watchdog rescued it. The detail is the heard
  // text (truncated).
  | "lag-rescue"
  // Dec 2 round 2: the Live socket's own close code/reason
  // (1011 server internal vs 1006 network vs 1000 clean). The
  // close code was never captured, so the outage log could not
  // say WHY sessions died.
  | "live-close"
  // Dec 11 conference fix D3: a fan-out listener self-designated
  // after the designated translator stayed silent.
  | "conference-takeover"
  // Dec 11 conference fix D2: the host pruned a silent roster
  // peer (presence heartbeat missed / peer-unavailable evidence).
  | "conference-prune";

function emptySummary(): DiagSummary {
  return {
    turnsHeard: 0,
    turnsTranslated: 0,
    turnsPlayed: 0,
    turnsMissed: 0,
    translationLags: 0,
    queueDrops: 0,
    bufferDrops: 0,
    staleFlushes: 0,
    interrupts: 0,
    voiceOverHolds: 0,
    reconnects: 0,
    resumptions: 0,
    resumptionRetries: 0,
    sessionExpired: 0,
    quietNotes: 0,
    failures: [],
    speakingEvents: 0,
    voiceOverDelaysMs: [],
    translationLatenciesMs: [],
    speakingLatenciesMs: [],
    retries: 0,
    repairs: { repeat: 0, showOriginal: 0, askClarify: 0, clarifyReceived: 0 },
    peerStats: {},
    truncatedLines: 0,
    truncatedEvents: 0,
  };
}

function safeJsonParse(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export class CallDiag {
  private log: DiagCallLog | null = null;
  private startedAtWall = 0;
  /** Heard-final turns still awaiting their translation (pairing),
   * per peer — Dec 9 (P0): keyed by engine turn id, the same
   * rule as the feed. A translated turn pairs with the pending
   * heard turn carrying the SAME id from the SAME peer, never
   * the oldest pending turn (the old FIFO rule mis-paired every
   * lagged turn when the V4 session and the Groq fallback ran
   * concurrently on one peer). Id-less writers (Web Speech,
   * ws-text) keep the FIFO fallback. */
  private pendingHeard: { text: string; at: number; peer?: string; turnId?: string }[] = [];
  /** Last speaking state per source ("me" / peer id) — transitions only. */
  private lastSpeaking = new Map<string, boolean>();
  private finalized = false;
  private seq = 0;

  /** Read the stored last-50 logs (test hook + triage read path). */
  static readStoredLogs(): DiagCallLog[] {
    try {
      const parsed = safeJsonParse(
        typeof localStorage !== "undefined" ? localStorage.getItem(DIAG_STORAGE_KEY) : null,
      );
      return Array.isArray(parsed) ? (parsed as DiagCallLog[]) : [];
    } catch {
      return [];
    }
  }

  /** Dec 9 (P3): the current call's id (null before start) —
   * the backgrounded beacon needs it to post an "event" to
   * /api/diag (the route rejects a payload without one). */
  get callId(): string | null {
    return this.log?.callId ?? null;
  }

  start(meta: DiagStartMeta): void {
    try {
      this.startedAtWall = Date.now();
      this.log = {
        v: 1,
        callId: `${meta.room || "noroom"}-${this.startedAtWall.toString(36)}-${Math.random()
          .toString(36)
          .slice(2, 6)}`,
        room: meta.room,
        mode: meta.mode,
        myLang: meta.myLang,
        peerLang: meta.peerLang,
        peerCount: 1,
        startedAt: this.startedAtWall,
        endedAt: null,
        durationMs: null,
        endReason: null,
        summary: emptySummary(),
        lines: [],
        events: [],
      };
      this.pendingHeard = [];
      this.lastSpeaking.clear();
      this.finalized = false;
      this.seq = 0;
    } catch {
      this.log = null;
    }
  }

  get active(): boolean {
    return this.log !== null && !this.finalized;
  }

  private at(): number {
    return this.log ? Date.now() - this.startedAtWall : 0;
  }

  private addEvent(kind: DiagEventKind, detail?: string, peer?: string): void {
    if (!this.log) return;
    try {
      if (this.log.events.length >= DIAG_MAX_EVENTS) {
        this.log.summary.truncatedEvents++;
        return;
      }
      this.log.events.push({ at: this.at(), kind, detail, peer });
    } catch {
      /* capture only — never break the call */
    }
  }

  private addLine(kind: "heard" | "translated", text: string, peer?: string, turnId?: string): void {
    if (!this.log) return;
    try {
      const clean = (text ?? "").trim().slice(0, DIAG_MAX_LINE_CHARS);
      if (!clean) return;
      if (this.log.lines.length >= DIAG_MAX_LINES) {
        this.log.summary.truncatedLines++;
        return;
      }
      this.log.lines.push({ at: this.at(), kind, text: clean, peer, turnId });
    } catch {
      /* capture only — never break the call */
    }
  }

  /** Per-peer stats bucket (created on first use). */
  private peerStats(peer?: string): DiagPeerStats | null {
    if (!this.log || !peer) return null;
    const stats = this.log.summary.peerStats;
    if (!stats[peer]) stats[peer] = { heard: 0, translated: 0, started: 0, failures: [] };
    return stats[peer];
  }

  /** Update meta that arrives after the call starts (peer language). */
  noteMeta(meta: Partial<Pick<DiagStartMeta, "peerLang" | "myLang" | "room">>): void {
    if (!this.log) return;
    try {
      if (meta.peerLang !== undefined) this.log.peerLang = meta.peerLang;
      if (meta.myLang !== undefined) this.log.myLang = meta.myLang;
      if (meta.room !== undefined) this.log.room = meta.room;
    } catch {
      /* ignore */
    }
  }

  noteMode(mode: string): void {
    if (!this.log) return;
    try {
      if (this.log.mode === mode) return;
      this.log.mode = mode;
      this.addEvent("mode", mode);
    } catch {
      /* ignore */
    }
  }

  /** One Live callback turn. Only FINAL text is stored — interim
   * updates are cumulative repeats of the same turn, not new words.
   * Per-peer: a heard turn pairs with a translated turn from the
   * SAME peer only. Dec 9 (P0): `turnId` is the engine turn id
   * (v4-N / groq-N) — carried through so the translation pairs
   * by id, the same rule as the feed. */
  noteHeard(text: string, isFinal: boolean, peer?: string, turnId?: string): void {
    if (!this.log || !isFinal) return;
    try {
      const clean = (text ?? "").trim();
      if (!clean) return;
      const stats = this.peerStats(peer);
      if (stats) stats.heard++;
      const samePeerPending = this.pendingHeard.some((p) => p.peer === peer);
      if (samePeerPending) {
        // An earlier heard turn from THIS peer is still
        // untranslated when this one lands — flag it live (the
        // translation is lagging behind the conversation); the
        // missed verdict comes at finalize, when pairing is
        // complete.
        this.log.summary.translationLags++;
        const first = this.pendingHeard.find((p) => p.peer === peer);
        this.addEvent("translation-lag", first?.text.slice(0, 120), peer);
      }
      this.log.summary.turnsHeard++;
      this.pendingHeard.push({ text: clean, at: this.at(), peer, turnId });
      this.addLine("heard", clean, peer, turnId);
      this.persist();
    } catch {
      /* ignore */
    }
  }

  noteTranslated(text: string, isFinal: boolean, peer?: string, turnId?: string): void {
    if (!this.log || !isFinal) return;
    try {
      const clean = (text ?? "").trim();
      if (!clean) return;
      const stats = this.peerStats(peer);
      if (stats) stats.translated++;
      this.log.summary.turnsTranslated++;
      // Dec 9 (P0): pair BY ENGINE TURN ID (same rule as the
      // feed), never FIFO — the V4 session and the Groq
      // fallback run concurrently on one peer, so a translation
      // for turn N+1 can arrive before turn N's heard-final is
      // even noted; FIFO attached it to the oldest still-open
      // turn and every lagged turn in the Dec 9 call was
      // triaged as the wrong pair. With an id, only the pending
      // heard turn carrying that id pairs — a translation whose
      // id has no pending heard pairs with NOTHING (no latency
      // entry, heard null in the post): it must never steal
      // another turn's original. Id-less writers keep the old
      // FIFO fallback (oldest pending heard from the same peer).
      // Record the turn's translation latency (heard-final ->
      // translated-final): the regression signal for the Dec 2
      // host-slowness fix — if this array's p50/p95 climbs, the
      // pipeline is falling behind the conversation again.
      // Dec 3: the realtime turn post below must carry THIS
      // paired heard text — the old code read the LATEST heard
      // line for the peer, which under lag is the NEXT turn's
      // original, so every lagged turn was logged (and triaged)
      // as the wrong pair (live call e6e826: "Mom." logged
      // against "Tell me").
      const idx =
        turnId !== undefined
          ? this.pendingHeard.findIndex((p) => p.peer === peer && p.turnId === turnId)
          : this.pendingHeard.findIndex((p) => p.peer === peer);
      let pairedHeard: string | null = null;
      if (idx >= 0) {
        const latencyMs = this.at() - this.pendingHeard[idx].at;
        if (latencyMs >= 0 && latencyMs < 600_000) {
          this.log.summary.translationLatenciesMs.push(Math.round(latencyMs));
        }
        pairedHeard = this.pendingHeard[idx].text;
        this.pendingHeard.splice(idx, 1);
      }
      this.addLine("translated", clean, peer, turnId);
      this.persist();
      // Realtime triage: a completed turn goes to the endpoint now,
      // so Muse sees each turn as it happens, not only at call end.
      // Dec 9 (P0): an unpaired translation posts heard null —
      // never another turn's text (the old latest-heard-line
      // fallback mis-paired lagged turns in the post too).
      this.post({
        kind: "turn",
        callId: this.log.callId,
        seq: ++this.seq,
        at: this.startedAtWall + this.at(),
        peer: peer ?? null,
        turnId: turnId ?? null,
        heard: pairedHeard,
        translated: clean,
        turnsHeard: this.log.summary.turnsHeard,
        turnsTranslated: this.log.summary.turnsTranslated,
        turnsPlayed: this.log.summary.turnsPlayed,
      });
    } catch {
      /* ignore */
    }
  }

  /** A peer's Live session reached listening — the pipeline for
   * that peer is alive. A peer with no live-started event is the
   * "translation never happened" signature. */
  noteSessionStart(peer: string, from: string, to: string): void {
    if (!this.log) return;
    try {
      const stats = this.peerStats(peer);
      if (stats) stats.started++;
      this.addEvent("live-started", `${from}->${to}`, peer);
      this.persist();
    } catch {
      /* ignore */
    }
  }

  /** A failed per-peer session is being retried (page-level retry —
   * the engine's fail() is terminal). */
  noteSessionRetry(peer: string, attempt: number, kind: string): void {
    if (!this.log) return;
    try {
      this.log.summary.retries++;
      this.addEvent("live-retry", `attempt ${attempt} after ${kind}`, peer);
      this.postEvent("live-retry", `attempt ${attempt} after ${kind}`, peer);
      this.persist();
    } catch {
      /* ignore */
    }
  }

  /** A turn's voice-over started playing. delayMs is measured by
   * the page from the translated text going final to playback. */
  noteTurnPlayed(_text: string, delayMs?: number): void {
    if (!this.log) return;
    try {
      this.log.summary.turnsPlayed++;
      if (typeof delayMs === "number" && delayMs >= 0 && delayMs < 600_000) {
        this.log.summary.voiceOverDelaysMs.push(Math.round(delayMs));
      }
      this.persist();
    } catch {
      /* ignore */
    }
  }

  noteInterrupt(): void {
    if (!this.log) return;
    try {
      this.log.summary.interrupts++;
      this.addEvent("interrupt");
      this.postEvent("interrupt");
      this.persist();
    } catch {
      /* ignore */
    }
  }

  /** A translation queued for the next pause (true) or cleared (false). */
  noteQueued(queued: boolean): void {
    if (!this.log) return;
    try {
      if (queued) {
        this.log.summary.voiceOverHolds++;
        this.addEvent("voice-over-queued");
      } else {
        this.addEvent("voice-over-cleared");
      }
    } catch {
      /* ignore */
    }
  }

  /** Conversation repair (Dec 2): one repair control used — a
   * repeat, an original revealed, a clarify asked, or a clarify
   * request received. Counted per action so the next real call's
   * log shows whether repair gets used at all. */
  noteRepair(
    action: "repeat" | "show-original" | "ask-clarify" | "clarify-received",
    peer?: string,
  ): void {
    if (!this.log) return;
    try {
      const key =
        action === "repeat"
          ? "repeat"
          : action === "show-original"
            ? "showOriginal"
            : action === "ask-clarify"
              ? "askClarify"
              : "clarifyReceived";
      this.log.summary.repairs[key]++;
      this.addEvent(
        action === "repeat"
          ? "repair-repeat"
          : action === "show-original"
            ? "repair-show-original"
            : action === "ask-clarify"
              ? "repair-ask-clarify"
              : "repair-clarify-received",
        undefined,
        peer,
      );
      this.persist();
    } catch {
      /* ignore */
    }
  }

  /** Speaking transitions only (the page already debounces).
   * latencyMs is the receiver-measured signal latency (sender's
   * `at` to arrival) — the indicator-lag evidence. */
  noteSpeaking(from: string, speaking: boolean, latencyMs?: number): void {
    if (!this.log) return;
    try {
      if (this.lastSpeaking.get(from) === speaking) return;
      this.lastSpeaking.set(from, speaking);
      this.log.summary.speakingEvents++;
      if (typeof latencyMs === "number" && latencyMs >= 0 && latencyMs < 60_000) {
        this.log.summary.speakingLatenciesMs.push(Math.round(latencyMs));
      }
      this.addEvent("speaking", `${from}:${speaking ? "start" : "stop"}${typeof latencyMs === "number" ? ` ${Math.round(latencyMs)}ms` : ""}`, from === "me" ? undefined : from);
    } catch {
      /* ignore */
    }
  }

  /** Pipeline events from the Live engine (queue/buffer drops,
   * stale flush, reconnect, live failure). peer attributes the
   * event to the session it came from. */
  noteEngineEvent(kind: DiagEngineEventKind, detail?: string, peer?: string): void {
    if (!this.log) return;
    try {
      const s = this.log.summary;
      if (kind === "queue-drop") s.queueDrops++;
      if (kind === "buffer-drop") s.bufferDrops++;
      if (kind === "stale-flush") s.staleFlushes++;
      if (kind === "reconnect") s.reconnects++;
      if (kind === "resumption-ok") s.resumptions++;
      if (kind === "resumption-retry") s.resumptionRetries++;
      if (kind === "session-expired") s.sessionExpired++;
      if (kind === "quiet-note") s.quietNotes++;
      if (kind === "live-failed" && detail) {
        s.failures.push(detail);
        const stats = this.peerStats(peer);
        if (stats) stats.failures.push(detail);
      }
      this.addEvent(kind, detail, peer);
      this.postEvent(kind, detail, peer);
      this.persist();
    } catch {
      /* ignore */
    }
  }

  /** Current log snapshot (test hook + triage read path). */
  snapshot(): DiagCallLog | null {
    if (!this.log) return null;
    try {
      return JSON.parse(JSON.stringify(this.log)) as DiagCallLog;
    } catch {
      return null;
    }
  }

  /**
   * Finalize at call end: pair off the remaining heard turns as
   * missed, persist to localStorage (last 50), and POST the full
   * log to /api/diag. Idempotent — the first end wins. Fire-and-
   * forget: never throws, never blocks the teardown.
   */
  finalize(reason: string, useBeacon = false): DiagCallLog | null {
    if (!this.log || this.finalized) return this.log;
    this.finalized = true;
    try {
      const log = this.log;
      log.endedAt = Date.now();
      log.durationMs = log.endedAt - log.startedAt;
      log.endReason = reason;
      // Heard turns still waiting for a translation are missed.
      for (const p of this.pendingHeard) {
        log.summary.turnsMissed++;
        this.addEvent("turn-missed", p.text.slice(0, 120), p.peer);
      }
      this.pendingHeard = [];
      this.persist();
      this.post({ kind: "call-end", callId: log.callId, log }, useBeacon);
      return log;
    } catch {
      return this.log;
    }
  }

  /** Persist the current log into the last-50 store (best-effort). */
  private persist(): void {
    if (!this.log) return;
    try {
      const stored = CallDiag.readStoredLogs();
      const idx = stored.findIndex((l) => l.callId === this.log!.callId);
      const copy = JSON.parse(JSON.stringify(this.log)) as DiagCallLog;
      if (idx >= 0) stored[idx] = copy;
      else stored.push(copy);
      while (stored.length > DIAG_MAX_CALLS) stored.shift();
      try {
        localStorage.setItem(DIAG_STORAGE_KEY, JSON.stringify(stored));
      } catch {
        // Quota: drop the oldest call and retry once.
        stored.shift();
        try {
          localStorage.setItem(DIAG_STORAGE_KEY, JSON.stringify(stored));
        } catch {
          /* storage unavailable — the in-memory log survives the call */
        }
      }
    } catch {
      /* ignore */
    }
  }

  /** Fire-and-forget POST to the app's own endpoint. */
  private post(payload: Record<string, unknown>, useBeacon = false): void {
    try {
      const body = JSON.stringify(payload);
      if (useBeacon && typeof navigator !== "undefined" && navigator.sendBeacon) {
        try {
          navigator.sendBeacon(
            DIAG_ENDPOINT,
            new Blob([body], { type: "application/json" }),
          );
          return;
        } catch {
          /* fall through to fetch */
        }
      }
      void fetch(DIAG_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
      }).catch(() => {
        /* endpoint down — the on-device log is the fallback */
      });
    } catch {
      /* ignore */
    }
  }

  private postEvent(kind: string, detail?: string, peer?: string): void {
    if (!this.log) return;
    try {
      this.post({
        kind: "event",
        callId: this.log.callId,
        seq: ++this.seq,
        at: Date.now(),
        event: kind,
        detail: detail ?? null,
        peer: peer ?? null,
      });
    } catch {
      /* ignore */
    }
  }
}
