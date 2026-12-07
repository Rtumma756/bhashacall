import { NextResponse } from "next/server";

/**
 * POST /api/diag — silent call-diagnostics sink (Dec 1, 2026).
 *
 * Same-origin, first-party only: the JusTalk client POSTs a per-call
 * summary + transcript log (see lib/call-diag.ts) so Muse can triage
 * call quality in realtime from the server log. No new paid service,
 * no new account, no database — the payload is written to the Vercel
 * runtime log (stdout) and nothing is stored server-side.
 *
 * Kinds:
 *  - "turn": one completed translated turn (heard + translated text
 *    + running counts) — arrives during the call, as it happens.
 *  - "event": one pipeline event (interrupt, queue-drop, buffer-drop,
 *    stale-flush, reconnect, live-failed).
 *  - "call-end": the full per-call log (summary + transcript lines +
 *    flagged gaps) at call end.
 *
 * Reading the logs (realtime triage):
 *  - Vercel dashboard → project → Logs (runtime logs, Hobby plan:
 *    retained 1 hour) — filter for "[diag]".
 *  - Or `vercel logs` once the Vercel account is connected.
 *  - The durable copy is on-device: localStorage key
 *    `bhashacall-diag-logs` (last 50 calls), readable from the
 *    phone's browser during a triage session.
 *
 * Guards: same-origin only (an Origin header whose host differs
 * from the request host is rejected), 256 KB body cap, strict shape
 * validation. Nothing secret is ever accepted or logged: the payload
 * carries no tokens, no keys, no peer addresses — room code + call
 * text only.
 */
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 256_000;
const MAX_LOGGED_LINES = 200;

type DiagPayload = {
  kind?: unknown;
  callId?: unknown;
  seq?: unknown;
  at?: unknown;
  heard?: unknown;
  translated?: unknown;
  turnsHeard?: unknown;
  turnsTranslated?: unknown;
  turnsPlayed?: unknown;
  event?: unknown;
  detail?: unknown;
  log?: unknown;
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function asStr(v: unknown, max = 500): string | null {
  return typeof v === "string" && v.length > 0 ? v.slice(0, max) : null;
}

function asNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ ok: true, endpoint: "diag" });
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    // Same-origin only: a cross-origin POST is not this app's client.
    const origin = req.headers.get("origin");
    if (origin) {
      let originHost: string | null = null;
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = null;
      }
      const host = req.headers.get("host");
      if (!originHost || !host || originHost !== host) {
        return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
      }
    }
    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) {
      return NextResponse.json({ ok: false, error: "too-large" }, { status: 413 });
    }
    let data: unknown;
    try {
      data = JSON.parse(text) as DiagPayload;
    } catch {
      return NextResponse.json({ ok: false, error: "bad-json" }, { status: 400 });
    }
    if (!isPlainObject(data)) {
      return NextResponse.json({ ok: false, error: "bad-shape" }, { status: 400 });
    }
    const kind = data.kind;
    // "turn" / "event" carry the call id at the top level; the
    // "call-end" payload carries the whole log, whose own callId
    // is the authority (the client sends no top-level callId there).
    const callId =
      kind === "call-end" && isPlainObject(data.log)
        ? asStr(data.log.callId, 80)
        : asStr(data.callId, 80);
    if (!callId) {
      return NextResponse.json({ ok: false, error: "bad-call" }, { status: 400 });
    }
    if (kind === "turn") {
      console.log(
        "[diag]",
        JSON.stringify({
          callId,
          kind: "turn",
          seq: asNum(data.seq),
          at: asNum(data.at),
          peer: asStr(data.peer, 40),
          heard: asStr(data.heard),
          translated: asStr(data.translated),
          turnsHeard: asNum(data.turnsHeard),
          turnsTranslated: asNum(data.turnsTranslated),
          turnsPlayed: asNum(data.turnsPlayed),
        }),
      );
      return NextResponse.json({ ok: true });
    }
    if (kind === "event") {
      console.log(
        "[diag]",
        JSON.stringify({
          callId,
          kind: "event",
          seq: asNum(data.seq),
          at: asNum(data.at),
          event: asStr(data.event, 40),
          detail: asStr(data.detail, 200),
          peer: asStr(data.peer, 40),
        }),
      );
      return NextResponse.json({ ok: true });
    }
    if (kind === "call-end") {
      const log = isPlainObject(data.log) ? data.log : null;
      if (!log) {
        return NextResponse.json({ ok: false, error: "bad-log" }, { status: 400 });
      }
      const summary = isPlainObject(log.summary) ? log.summary : {};
      console.log(
        "[diag]",
        JSON.stringify({
          callId,
          kind: "call-end",
          room: asStr(log.room, 12),
          mode: asStr(log.mode, 20),
          myLang: asStr(log.myLang, 10),
          peerLang: asStr(log.peerLang, 10),
          durationMs: asNum(log.durationMs),
          endReason: asStr(log.endReason, 80),
          summary: {
            turnsHeard: asNum(summary.turnsHeard),
            turnsTranslated: asNum(summary.turnsTranslated),
            turnsPlayed: asNum(summary.turnsPlayed),
            turnsMissed: asNum(summary.turnsMissed),
            translationLags: asNum(summary.translationLags),
            queueDrops: asNum(summary.queueDrops),
            bufferDrops: asNum(summary.bufferDrops),
            staleFlushes: asNum(summary.staleFlushes),
            interrupts: asNum(summary.interrupts),
            voiceOverHolds: asNum(summary.voiceOverHolds),
            reconnects: asNum(summary.reconnects),
            failures: Array.isArray(summary.failures)
              ? (summary.failures as unknown[]).filter((f) => typeof f === "string").slice(0, 10)
              : [],
            speakingEvents: asNum(summary.speakingEvents),
            voiceOverDelaysMs: Array.isArray(summary.voiceOverDelaysMs)
              ? (summary.voiceOverDelaysMs as unknown[]).filter((n) => typeof n === "number").slice(0, 100)
              : [],
            translationLatenciesMs: Array.isArray(summary.translationLatenciesMs)
              ? (summary.translationLatenciesMs as unknown[]).filter((n) => typeof n === "number").slice(0, 100)
              : [],
            groqLatenciesMs: Array.isArray(summary.groqLatenciesMs)
              ? (summary.groqLatenciesMs as unknown[]).filter((n) => typeof n === "number").slice(0, 100)
              : [],
            liveLatenciesMs: Array.isArray(summary.liveLatenciesMs)
              ? (summary.liveLatenciesMs as unknown[]).filter((n) => typeof n === "number").slice(0, 100)
              : [],
            fastPathLatenciesMs: Array.isArray(summary.fastPathLatenciesMs)
              ? (summary.fastPathLatenciesMs as unknown[]).filter((n) => typeof n === "number").slice(0, 100)
              : [],
            speakingLatenciesMs: Array.isArray(summary.speakingLatenciesMs)
              ? (summary.speakingLatenciesMs as unknown[]).filter((n) => typeof n === "number").slice(0, 100)
              : [],
            retries: asNum(summary.retries),
            peerStats: isPlainObject(summary.peerStats) ? summary.peerStats : {},
          },
        }),
      );
      const lines = Array.isArray(log.lines) ? log.lines : [];
      for (const line of lines.slice(0, MAX_LOGGED_LINES)) {
        if (!isPlainObject(line)) continue;
        console.log(
          `[diag:${callId}]`,
          JSON.stringify({
            at: asNum(line.at),
            kind: asStr(line.kind, 12),
            peer: asStr(line.peer, 40),
            text: asStr(line.text),
          }),
        );
      }
      const events = Array.isArray(log.events) ? log.events : [];
      for (const ev of events.slice(0, MAX_LOGGED_LINES)) {
        if (!isPlainObject(ev)) continue;
        console.log(
          `[diag:${callId}]`,
          JSON.stringify({
            at: asNum(ev.at),
            kind: "event",
            event: asStr(ev.kind, 40),
            detail: asStr(ev.detail, 200),
            peer: asStr(ev.peer, 40),
          }),
        );
      }
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ ok: false, error: "bad-kind" }, { status: 400 });
  } catch {
    return NextResponse.json({ ok: false, error: "failed" }, { status: 500 });
  }
}
