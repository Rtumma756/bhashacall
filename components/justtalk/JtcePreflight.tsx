"use client";

/**
 * JTCE-R5.7B0 founder-smoke preflight panel (Preview only,
 * `?jtce=1&jtce-preflight=1`). Consent screen first: nothing is
 * collected until the in-app consent tap — the URL alone never
 * authorizes. After consent: six conversation cards, the
 * five-question feedback form, and a one-tap diagnostic export
 * (no dev tools). Passive/shadow only; active recovery is
 * disabled; no audio/transcripts are saved.
 */
import { useEffect, useState } from "react";
import {
  CONVERSATION_CARDS, FEEDBACK_QUESTIONS,
  SEMANTIC_ELIGIBILITY_UNAVAILABLE,
  type CardProgress, type FeedbackAnswers, type SamplingSummary,
} from "@/lib/jtce/preflight";

export interface JtcePreflightProps {
  sessionId: string | null;
  /** Collection consent active for the current call. */
  consented: boolean;
  /** A call ended: consent cleared, evidence retained. */
  collectionEnded: boolean;
  onConsent: () => void;
  onDecline: () => void;
  onWithdraw: () => void;
  sampling: SamplingSummary | null;
  d6Decisions: number;
  exportStatus: string | null;
  onExport: () => void;
  onStateChange: (cards: CardProgress, feedback: FeedbackAnswers) => void;
}

const panelStyle: React.CSSProperties = {
  position: "fixed", left: 8, right: 8,
  bottom: "max(8px, env(safe-area-inset-bottom))",
  margin: "0 auto", maxWidth: 720, width: "calc(100vw - 16px)",
  boxSizing: "border-box", maxHeight: "72vh", overflowY: "auto",
  padding: "14px 16px", border: "2px solid #7c5cff",
  borderRadius: 16, background: "rgba(24,16,48,0.97)",
  color: "#fff", fontSize: 15, lineHeight: 1.5,
  zIndex: 2147483001, boxShadow: "0 8px 32px rgba(0,0,0,0.45)",
  wordBreak: "break-word",
};
const btnStyle: React.CSSProperties = {
  minHeight: 48, padding: "10px 18px", borderRadius: 999,
  border: "1px solid #7c5cff", fontSize: 15, cursor: "pointer",
};

export function JtcePreflight(props: JtcePreflightProps) {
  const [open, setOpen] = useState(true);
  const [cards, setCards] = useState<CardProgress>({});
  const [feedback, setFeedback] = useState<FeedbackAnswers>({});

  useEffect(() => {
    props.onStateChange(cards, feedback);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards, feedback]);

  if (!props.consented && !props.collectionEnded) {
    return (
      <section data-testid="jtce-preflight-consent"
        aria-label="Research preflight consent" style={panelStyle}>
        <strong>Research preflight — your consent first</strong>
        <p>
          This is a passive research test. With your consent, this
          phone records <em>timings and counts only</em> (when speech
          starts/stops, overlaps, queue and playback metadata).
          <strong> No audio and no transcript text are saved or
          exported.</strong> Nothing changes in your call: no recovery
          or clarification prompt will ever be played, and no extra
          provider calls are made. You can stop at any time by ending
          the call or declining below.
        </p>
        <p data-testid="jtce-preflight-consent-scope">
          Consent applies to <strong>one call on this page
          load only</strong>. It is never stored: reloading this
          page, or ending the call, clears it and you will be
          asked to tap again before any further observation.
          Evidence already collected stays in memory on this
          phone for the export until you withdraw or reload.
        </p>
        <p data-testid="jtce-preflight-session-id">
          Session id (automatic, pseudonymous):{" "}
          <code>{props.sessionId ?? "…"}</code>
        </p>
        <p data-testid="jtce-preflight-semantic-unavailable">
          {SEMANTIC_ELIGIBILITY_UNAVAILABLE.label}
        </p>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <button type="button" data-testid="jtce-preflight-consent-button"
            onClick={props.onConsent}
            style={{ ...btnStyle, background: "#7c5cff", color: "#fff" }}>
            I consent — start observation
          </button>
          <button type="button" data-testid="jtce-preflight-decline"
            onClick={props.onDecline}
            style={{ ...btnStyle, background: "transparent", color: "#fff" }}>
            Not now
          </button>
        </div>
      </section>
    );
  }

  if (!open) {
    return (
      <button type="button" data-testid="jtce-preflight-open"
        aria-label="Show research preflight" aria-expanded={false}
        onClick={() => setOpen(true)}
        style={{ ...btnStyle, position: "fixed", left: 8,
          bottom: "max(8px, env(safe-area-inset-bottom))",
          background: "rgba(24,16,48,0.94)", color: "#fff",
          zIndex: 2147483001 }}>
        Preflight ▸
      </button>
    );
  }

  const s = props.sampling;
  return (
    <section data-testid="jtce-preflight-panel"
      aria-label="Research preflight" style={panelStyle}>
      <button type="button" data-testid="jtce-preflight-collapse"
        aria-label="Hide research preflight" aria-expanded={true}
        onClick={() => setOpen(false)}
        style={{ ...btnStyle, float: "right", minHeight: 44,
          background: "transparent", color: "#fff" }}>
        Hide ▾
      </button>
      <strong>Research preflight</strong> · passive only · session{" "}
      <code data-testid="jtce-preflight-session-id">
        {props.sessionId ?? "…"}
      </code>
      <p data-testid="jtce-preflight-sampling" style={{ margin: "6px 0" }}>
        Speech sampling: {s
          ? `${s.samples} samples · ${s.onsets} onsets · ${s.quiets} quiets · ` +
            `${s.samplesDuringPlayback} during playback ` +
            `(${s.onsetsDuringPlayback} onsets / ${s.quietsDuringPlayback} quiets)`
          : "starts with the call"}
        {" "}· D6 shadow decisions {props.d6Decisions} · executed prompts 0
      </p>
      <p data-testid="jtce-preflight-semantic-unavailable"
        style={{ margin: "6px 0" }}>
        {SEMANTIC_ELIGIBILITY_UNAVAILABLE.label}
      </p>
      {props.collectionEnded && !props.consented && (
        <div data-testid="jtce-preflight-collection-ended"
          style={{ margin: "10px 0", padding: "10px 12px",
            border: "1px solid rgba(255,255,255,0.4)",
            borderRadius: 12 }}>
          <p style={{ margin: "0 0 8px" }}>
            Call ended — observation stopped and consent
            cleared. Your cards, feedback and evidence from
            every call segment in this page load are retained
            below for the one-tap export. Tap consent again
            before rejoining or starting another call, or
            withdraw to delete everything.
          </p>
          <button type="button"
            data-testid="jtce-preflight-reconsent"
            onClick={props.onConsent}
            style={{ ...btnStyle, background: "#7c5cff",
              color: "#fff" }}>
            I consent again — observe the next call
          </button>
        </div>
      )}

      <h3 style={{ margin: "12px 0 6px" }}>Conversation cards</h3>
      {CONVERSATION_CARDS.map((c, i) => (
        <label key={c.id} data-testid={`jtce-preflight-card-${c.id}`}
          style={{ display: "block", padding: "10px 0",
            borderTop: "1px solid rgba(255,255,255,0.18)" }}>
          <span style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
            <input type="checkbox" checked={cards[c.id] === true}
              onChange={(e) =>
                setCards((prev) => ({ ...prev, [c.id]: e.target.checked }))}
              style={{ width: 24, height: 24, flex: "0 0 auto" }} />
            <span>
              <strong>{i + 1}. {c.title}</strong> · {c.minutes} min
              <br />Say: {c.say}
              <br />Check: {c.check}
            </span>
          </span>
        </label>
      ))}

      <h3 style={{ margin: "14px 0 6px" }}>Feedback — 5 questions</h3>
      {FEEDBACK_QUESTIONS.map((q, qi) => (
        <fieldset key={q.id} data-testid={`jtce-preflight-feedback-${q.id}`}
          style={{ border: "none", margin: 0, padding: "8px 0",
            borderTop: "1px solid rgba(255,255,255,0.18)" }}>
          <legend style={{ padding: 0 }}>
            {qi + 1}. {q.question}
          </legend>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap",
            marginTop: 6 }}>
            {q.options.map((opt) => (
              <label key={opt} style={{ display: "inline-flex",
                alignItems: "center", gap: 6, minHeight: 44,
                padding: "4px 10px", borderRadius: 999,
                border: "1px solid rgba(255,255,255,0.4)" }}>
                <input type="radio" name={`jtce-feedback-${q.id}`}
                  value={opt} checked={feedback[q.id] === opt}
                  onChange={() =>
                    setFeedback((prev) => ({ ...prev, [q.id]: opt }))} />
                {opt}
              </label>
            ))}
          </div>
        </fieldset>
      ))}

      <div style={{ marginTop: 14 }}>
        <button type="button" data-testid="jtce-preflight-export"
          onClick={props.onExport}
          style={{ ...btnStyle, width: "100%", minHeight: 56,
            background: "#7c5cff", color: "#fff", fontWeight: 700 }}>
          Export diagnostics (one tap)
        </button>
        <button type="button" data-testid="jtce-preflight-withdraw"
          onClick={props.onWithdraw}
          style={{ ...btnStyle, width: "100%", marginTop: 10,
            background: "transparent", color: "#fff" }}>
          Withdraw consent — stop observation &amp; delete session
        </button>
        {props.exportStatus && (
          <p data-testid="jtce-preflight-export-status"
            style={{ margin: "8px 0 0" }}>
            {props.exportStatus}
          </p>
        )}
      </div>
    </section>
  );
}
