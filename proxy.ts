import { NextResponse, type NextRequest } from "next/server";
import { auditGuard } from "@/lib/audit-guard";

/**
 * Dec 22, 2026 audit proxy (Preview only): CSRF + body caps on
 * mutating /api/* routes. Same-origin app traffic passes unchanged;
 * no voice/translation route handler is modified.
 */
export function proxy(req: NextRequest) {
  const verdict = auditGuard({
    method: req.method,
    pathname: req.nextUrl.pathname,
    host: req.headers.get("host"),
    origin: req.headers.get("origin"),
    secFetchSite: req.headers.get("sec-fetch-site"),
    contentLength: req.headers.get("content-length"),
    contentType: req.headers.get("content-type"),
  });
  if (!verdict.ok) {
    return NextResponse.json({ error: verdict.error }, { status: verdict.status });
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/api/:path*"],
};
