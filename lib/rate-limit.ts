/**
 * Server-side guards for the minting routes (Dec 3, SEC-1/SEC-2).
 *
 * /api/live-token mints ephemeral Gemini tokens — each mint burns
 * one of the ~20/day free-tier requests, so an unguarded route
 * lets anyone exhaust the quota by itself. /api/turn mints live
 * TURN credentials — unguarded, anyone can harvest them. Both
 * routes now require:
 *
 *  1. Origin check — a browser request whose Origin/Referer is
 *     present and foreign is rejected. Same-origin fetch from the
 *     app sends the site's own Origin (POST) or no Origin at all
 *     (same-origin GET), so legit calls pass. This stops another
 *     website minting tokens in the user's browser; it is not a
 *     defence against curl — nothing is, for a route the app
 *     itself must call — which is what the per-IP bucket is for.
 *  2. Per-IP token bucket — a fixed window (1 h) with a per-route
 *     cap. A legit call mints a handful of tokens (1 prefetch +
 *     1 per peer session + retries / mode-flip restarts); the caps
 *     leave headroom for that and still bound abuse. Exceeding the
 *     cap answers 429 with the same { error: "rate_limited" }
 *     shape the client already maps to its "free tier is busy"
 *     UI, so a legit user who trips it sees a retryable pause,
 *     not a crash.
 *
 * The buckets live in module memory: on Vercel serverless each
 * instance tracks its own counters (best-effort, not exact). That
 * is enough here — the quota itself is the hard backstop, and
 * these guards raise the cost of burning it from "one fetch" to
 * "one fetch per IP per instance per hour".
 *
 * ALLOWED_ORIGINS (comma-separated hosts or origins, optional):
 * extra origins allowed through the check — e.g. a second
 * deployment domain the app is served from.
 */

const WINDOW_MS = 60 * 60 * 1000; // 1 h fixed window

type Bucket = { count: number; windowStart: number };
const buckets = new Map<string, Bucket>();

function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const real = req.headers.get("x-real-ip")?.trim();
  if (real) return real;
  return "unknown";
}

/**
 * True when the request is allowed through the origin check:
 * no Origin/Referer (same-origin fetch, server-to-server, curl),
 * or an Origin/Referer whose host is the request's own host or
 * an ALLOWED_ORIGINS entry.
 */
export function isAllowedOrigin(req: Request): boolean {
  const origin = req.headers.get("origin") ?? req.headers.get("referer") ?? null;
  if (!origin) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  const host = req.headers.get("host") ?? "";
  if (host && originHost === host) return true;
  const allow = (process.env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const entry of allow) {
    try {
      if (new URL(entry).host === originHost) return true;
    } catch {
      if (entry === originHost) return true;
    }
  }
  return false;
}

/**
 * Fixed-window per-IP bucket for one route (`key`). Returns
 * { ok, remaining }. Callers answer 429 when !ok.
 */
export function checkRateLimit(
  req: Request,
  key: string,
  limit: number,
): { ok: boolean; remaining: number } {
  const bucketKey = `${key}:${clientIp(req)}`;
  const now = Date.now();
  const existing = buckets.get(bucketKey);
  if (!existing || now - existing.windowStart >= WINDOW_MS) {
    buckets.set(bucketKey, { count: 1, windowStart: now });
    return { ok: true, remaining: limit - 1 };
  }
  if (existing.count >= limit) return { ok: false, remaining: 0 };
  existing.count += 1;
  return { ok: true, remaining: limit - existing.count };
}
