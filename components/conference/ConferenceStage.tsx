"use client";

/**
 * Conference stage (Dec 11, 2026) — small identifiable avatars
 * replacing the holograms. One tile per participant (1:1 shows the
 * two people too): initials in their roster-slot colour, name +
 * language chip, speaking ring, muted/away badges, and their
 * latest translation bubble under the tile. Pure render consumer —
 * no engine calls, no state of its own.
 */
import { renderSVG } from "uqr";

export type ConferenceTile = {
  id: string;
  displayName: string;
  initials: string;
  color: string;
  langName: string | null;
  speaking: boolean;
  muted: boolean;
  isMe: boolean;
  isHost: boolean;
  awayKind: "away" | "no-audio" | null;
  /** Latest turn lines for this speaker (heard, translated). */
  heardLine?: string;
  translatedLine?: string;
  translating?: boolean;
};

export function ParticipantAvatar({
  initials,
  color,
  speaking,
  size = 44,
  testId,
}: {
  initials: string;
  color: string;
  speaking?: boolean;
  size?: number;
  testId?: string;
}) {
  return (
    <span
      className={`conf-avatar${speaking ? " conf-avatar-speaking" : ""}`}
      style={{
        backgroundColor: color,
        width: size,
        height: size,
        fontSize: Math.max(12, Math.round(size * 0.36)),
        // Speaking ring in the person's own colour.
        ["--conf-ring" as string]: color,
      }}
      data-testid={testId}
      data-speaking={speaking ? "true" : "false"}
      aria-hidden="true"
    >
      {initials}
    </span>
  );
}

export function ConferenceStage({ tiles }: { tiles: ConferenceTile[] }) {
  if (tiles.length === 0) return null;
  return (
    <div
      className="conf-stage"
      data-testid="conference-stage"
      data-count={tiles.length}
      role="group"
      aria-label="People in this call"
    >
      {tiles.map((t) => (
        <div
          key={t.id}
          className={`conf-tile${t.speaking ? " conf-tile-speaking" : ""}`}
          data-testid="conference-tile"
          data-participant-id={t.id}
          data-speaking={t.speaking ? "true" : "false"}
        >
          <ParticipantAvatar
            initials={t.initials}
            color={t.color}
            speaking={t.speaking}
            testId="conference-avatar"
          />
          <div className="conf-tile-name" data-testid="conference-tile-name">
            {t.displayName}
            {t.isMe ? " (You)" : ""}
          </div>
          <div className="conf-tile-chip" data-testid="conference-tile-chip">
            {t.langName ?? "…"}
            {t.isHost ? " · Host" : ""}
            {t.muted ? " · Muted" : ""}
            {t.awayKind === "away" ? " · Away" : t.awayKind === "no-audio" ? " · Waiting for audio" : ""}
          </div>
          {(t.heardLine || t.translatedLine || t.translating) && (
            <div className="conf-tile-bubble" data-testid="conference-tile-bubble">
              {t.heardLine && <div className="conf-tile-heard">{t.heardLine}</div>}
              {t.translatedLine ? (
                <div className="conf-tile-translated">{t.translatedLine}</div>
              ) : t.translating ? (
                <div className="conf-tile-translated">Translating…</div>
              ) : null}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/** Invite QR for the join link — generated locally (uqr, MIT), no
 * third-party QR service ever sees the room link. */
export function InviteQr({ link }: { link: string }) {
  if (!link) return null;
  let svg = "";
  try {
    svg = renderSVG(link, { border: 2 });
  } catch {
    return null;
  }
  return (
    <div className="conf-qr" data-testid="invite-qr" aria-label="QR code to join this call">
      <div
        className="conf-qr-svg"
        // uqr renders a static SVG string from the link text only.
        dangerouslySetInnerHTML={{ __html: svg }}
      />
      <div className="text-muted small">Scan to join</div>
    </div>
  );
}
