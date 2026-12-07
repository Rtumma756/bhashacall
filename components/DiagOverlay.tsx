/**
 * TEST-VARIANT ONLY diagnostics overlay (user, Dec 6, 2026).
 *
 * Visible on-screen panel so a screenshot during a test carries
 * everything triage needs: variant + commit + deployment host,
 * room, mode, languages, session state, errors, turn counts,
 * legs, mic, token status, page load time.
 *
 * Display-only: it reads a snapshot through the `read` prop on a
 * 1 s tick. It makes no network calls, touches no audio, changes
 * no call behaviour, and never auto-retries anything. Values that
 * do not exist in this variant are shown as "n/a", never invented.
 *
 * NEVER port to main/production: the Dec 1 rule (diagnostics
 * backend-only, never frontend) still stands there.
 */
"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";

export interface DiagOverlayError {
  code: string;
  atMs: number; // wall clock ms
}

export interface DiagOverlayData {
  variant: string;
  commit: string;
  deployHost: string;
  room: string;
  modeLabel: string;
  myLang: string;
  peerLang: string;
  session: string;
  liveState: string;
  pill: string;
  elapsedSec: number;
  sessionAgeSec: number | null;
  lastStateChangeMs: number | null;
  errors: DiagOverlayError[];
  heard: number;
  played: number;
  translated: number;
  missed: number;
  lags: number;
  lastHeardMs: number | null;
  lastTranslatedMs: number | null;
  lastLatencyMs: number | null;
  p50LatencyMs: number | null;
  /** Dec 6 V2 near-real-time (QA fix): per-path p50s — the fast
   * Groq text leg vs the Live fallback vs the end-to-end fast
   * path (pause -> translated-final). The overlay previously
   * showed only the blended p50, so a phone test could not tell
   * whether the fast path was actually fast. */
  groqP50LatencyMs: number | null;
  liveP50LatencyMs: number | null;
  fastPathP50LatencyMs: number | null;
  resumptions: number;
  reconnects: number;
  retries: number;
  sessionExpired: number;
  legs: string;
  legDetail: string;
  mic: string;
  micRms: number;
  rtp: string;
  rxTrack: string;
  play: string;
  muted: boolean;
  token: string;
  loadMs: number | null;
}

/** Wall-clock HH:MM:SS local time, or "n/a". */
export function diagClock(ms: number | null): string {
  if (ms === null || ms === undefined || ms <= 0) return "n/a";
  return new Date(ms).toLocaleTimeString("en-CA", { hour12: false });
}

function fmtSecs(s: number | null): string {
  if (s === null || s === undefined || s < 0) return "n/a";
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function fmtMs(ms: number | null): string {
  if (ms === null || ms === undefined) return "n/a";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

const PANEL: CSSProperties = {
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
  fontSize: 11,
  lineHeight: 1.5,
  background: "#111827",
  color: "#e5e7eb",
  border: "1px solid #374151",
  borderRadius: 8,
  padding: "8px 10px",
  marginBottom: 8,
  overflowWrap: "anywhere",
  wordBreak: "break-word",
};

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div>
      <span style={{ color: "#9ca3af" }}>{k} </span>
      <span>{v}</span>
    </div>
  );
}

export default function DiagOverlay({ read }: { read: () => DiagOverlayData }) {
  const readRef = useRef(read);
  readRef.current = read;
  const [hidden, setHidden] = useState(false);
  const [data, setData] = useState<DiagOverlayData | null>(null);
  const [updatedMs, setUpdatedMs] = useState(0);

  useEffect(() => {
    const tick = () => {
      try {
        setData(readRef.current());
        setUpdatedMs(Date.now());
      } catch {
        /* display-only: never break the call */
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);

  if (hidden) {
    return (
      <button
        type="button"
        className="btn btn-sm btn-outline-secondary mb-2"
        data-testid="diag-overlay-show"
        onClick={() => setHidden(false)}
      >
        Show diag
      </button>
    );
  }
  if (!data) return null;
  const d = data;
  return (
    <div style={PANEL} data-testid="diag-overlay" aria-label="Test diagnostics overlay">
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
        <strong style={{ color: "#fbbf24" }}>TEST DIAG · {d.variant}</strong>
        <button
          type="button"
          onClick={() => setHidden(true)}
          data-testid="diag-overlay-hide"
          aria-label="Hide diagnostics overlay"
          style={{
            background: "transparent",
            border: "1px solid #4b5563",
            color: "#e5e7eb",
            borderRadius: 4,
            fontSize: 11,
            padding: "0 6px",
            cursor: "pointer",
            flex: "0 0 auto",
          }}
        >
          Hide
        </button>
      </div>
      <Row k="build" v={`${d.commit} · ${d.deployHost}`} />
      <Row
        k="room"
        v={`${d.room ? d.room.toUpperCase() : "n/a"} · ${d.modeLabel} · ${d.myLang} → ${d.peerLang || "n/a"}`}
      />
      <Row k="session" v={`${d.session} (${d.liveState}) · ${d.pill}`} />
      <Row
        k="age"
        v={`${fmtSecs(d.sessionAgeSec)} · elapsed ${fmtSecs(d.elapsedSec)} · state since ${diagClock(d.lastStateChangeMs)}`}
      />
      <Row
        k="errors"
        v={d.errors.length ? d.errors.map((e) => `${e.code} ${diagClock(e.atMs)}`).join(" | ") : "none"}
      />
      <Row
        k="turns"
        v={`heard ${d.heard} · played ${d.played} · translated ${d.translated} · missed ${d.missed} · lag ${d.lags}`}
      />
      <Row
        k="last"
        v={`heard ${diagClock(d.lastHeardMs)} · translated ${diagClock(d.lastTranslatedMs)} · lat ${fmtMs(d.lastLatencyMs)} (p50 ${fmtMs(d.p50LatencyMs)})`}
      />
      <Row
        k="lat-path"
        v={`groq p50 ${fmtMs(d.groqP50LatencyMs)} · live p50 ${fmtMs(d.liveP50LatencyMs)} · fast p50 ${fmtMs(d.fastPathP50LatencyMs)}`}
      />
      <Row
        k="sess"
        v={`resum ${d.resumptions} · reconn ${d.reconnects} · retries ${d.retries} · expired ${d.sessionExpired}`}
      />
      <Row k="legs" v={d.legs} />
      <Row k="leg" v={d.legDetail} />
      <Row
        k="mic"
        v={`${d.mic} rms ${d.micRms} · RTP ${d.rtp} · Rx ${d.rxTrack} · play ${d.play}${d.muted ? " · MUTED" : ""}`}
      />
      <Row k="token" v={`${d.token} · load ${d.loadMs === null ? "n/a" : `${d.loadMs}ms`}`} />
      <Row k="updated" v={diagClock(updatedMs)} />
    </div>
  );
}
