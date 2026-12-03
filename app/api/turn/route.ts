import { NextResponse } from "next/server";
import { isAllowedOrigin, checkRateLimit } from "@/lib/rate-limit";

/**
 * GET /api/turn — short-lived Cloudflare Realtime TURN credentials.
 *
 * Cloudflare Realtime TURN: 1,000 GB/month free egress (shared with
 * the SFU), then $0.05/GB. Credentials are minted server-side so the
 * long-lived TURN key never reaches the browser.
 *
 * Setup (the user does this himself — the key is his Cloudflare
 * account's secret):
 *   1. Cloudflare dashboard → Realtime → TURN → Create TURN key
 *      (or POST /accounts/{id}/calls/turn_keys with an API token
 *      scoped "Calls: Edit"). Save the key ID + the secret — the
 *      secret is shown only once.
 *   2. Vercel project → Settings → Environment Variables (Production
 *      + Preview + Development):
 *        CF_TURN_KEY_ID=<the key's uid>
 *        CF_TURN_KEY_API_TOKEN=<the key secret>
 *   3. Redeploy.
 *
 * Unconfigured (or any failure: Cloudflare down, timeout, bad
 * response) the route answers {configured:false} and the client
 * falls back to the no-signup static-auth relay — call setup never
 * blocks on this route. Nothing secret is ever logged or returned:
 * only the short-lived iceServers array goes to the browser.
 *
 * Guards (Dec 3, SEC-2): origin check + per-IP bucket (30
 * credential sets / IP / hour) — a harvested credential is only
 * useful for 1 h now (TTL cut from 24 h), and the client caches
 * a set for 1 h anyway, so legit calls fetch a few times at
 * most. Rejected / over-limit requests degrade to
 * {configured:false} exactly like an unconfigured route, so the
 * client falls back to the no-signup relay — never an error.
 */
export const dynamic = "force-dynamic";

const CF_TURN_BASE = "https://rtc.live.cloudflare.com/v1/turn/keys";
const FETCH_TIMEOUT_MS = 4000;
const CREDENTIAL_TTL_S = 3600; // 1 h (Cloudflare max 48 h) — Dec 3: was 24 h

export async function GET(req: Request): Promise<NextResponse> {
  // SEC-2: cross-origin harvesters and over-limit callers get
  // the same unconfigured shape — nothing usable, no error.
  if (!isAllowedOrigin(req) || !checkRateLimit(req, "turn", 30).ok) {
    return NextResponse.json({ configured: false, iceServers: null });
  }
  const keyId = process.env.CF_TURN_KEY_ID;
  const token = process.env.CF_TURN_KEY_API_TOKEN;
  if (!keyId || !token) {
    return NextResponse.json({ configured: false, iceServers: null });
  }
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(
        `${CF_TURN_BASE}/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ttl: CREDENTIAL_TTL_S }),
          signal: ctrl.signal,
        },
      );
    } finally {
      clearTimeout(to);
    }
    if (res.status !== 201) {
      return NextResponse.json({ configured: false, iceServers: null });
    }
    const data: unknown = await res.json();
    const servers = (data as { iceServers?: unknown })?.iceServers;
    if (!Array.isArray(servers) || servers.length === 0) {
      return NextResponse.json({ configured: false, iceServers: null });
    }
    const valid = servers.filter(
      (s): s is { urls: string | string[]; username?: string; credential?: string } =>
        !!s && typeof s === "object" && "urls" in (s as Record<string, unknown>),
    );
    if (valid.length === 0) {
      return NextResponse.json({ configured: false, iceServers: null });
    }
    return NextResponse.json({ configured: true, iceServers: valid });
  } catch {
    // Any failure degrades to the no-signup relay — never break
    // call setup, never surface the failure to the client.
    return NextResponse.json({ configured: false, iceServers: null });
  }
}
