/**
 * Dec 22, 2026 audit guard tests: CSRF + body caps classification,
 * plus static assertions on headers/Beta label. No network, no
 * provider calls, synthetic inputs only.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "audit-guard");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/audit-guard.ts",
  "--target", "es2022", "--module", "nodenext",
  "--moduleResolution", "nodenext", "--outDir", outDir],
  { cwd: ROOT, stdio: "inherit" });
const { auditGuard, JSON_BODY_CAP_BYTES, AUDIO_BODY_CAP_BYTES } =
  await import(join(outDir, "audit-guard.js"));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log("ok -", name); };
const base = {
  method: "POST", pathname: "/api/groq-translate", host: "example.test",
  origin: "https://example.test", secFetchSite: "same-origin",
  contentLength: "100", contentType: "application/json",
};

check("same-origin JSON POST passes", () =>
  assert.deepEqual(auditGuard(base), { ok: true }));
check("cross-site Sec-Fetch-Site blocked 403", () =>
  assert.equal(auditGuard({ ...base, secFetchSite: "cross-site" }).status, 403));
check("cross-origin Origin blocked 403", () =>
  assert.equal(auditGuard({ ...base, origin: "https://evil.test", secFetchSite: null }).status, 403));
check("invalid Origin blocked 403", () =>
  assert.equal(auditGuard({ ...base, origin: "not a url" }).status, 403));
check("no Origin/Sec-Fetch (probe) passes", () =>
  assert.deepEqual(auditGuard({ ...base, origin: null, secFetchSite: null }), { ok: true }));
check("GET never blocked", () =>
  assert.deepEqual(auditGuard({ ...base, method: "GET", secFetchSite: "cross-site", contentLength: "99999999" }), { ok: true }));
check("non-API POST never blocked", () =>
  assert.deepEqual(auditGuard({ ...base, pathname: "/join", secFetchSite: "cross-site" }), { ok: true }));
check("oversized JSON blocked 413", () =>
  assert.equal(auditGuard({ ...base, contentLength: String(JSON_BODY_CAP_BYTES + 1) }).status, 413));
check("JSON at cap passes", () =>
  assert.deepEqual(auditGuard({ ...base, contentLength: String(JSON_BODY_CAP_BYTES) }), { ok: true }));
check("audio upload above JSON cap passes", () =>
  assert.deepEqual(auditGuard({ ...base, pathname: "/api/groq-transcribe", contentType: "multipart/form-data; boundary=x", contentLength: String(2 * 1024 * 1024) }), { ok: true }));
check("audio upload above 25MB blocked 413", () =>
  assert.equal(auditGuard({ ...base, pathname: "/api/groq-transcribe", contentType: "multipart/form-data", contentLength: String(AUDIO_BODY_CAP_BYTES + 1) }).status, 413));
check("stt route gets audio cap", () =>
  assert.deepEqual(auditGuard({ ...base, pathname: "/api/v4/stt-live", contentType: "multipart/form-data", contentLength: String(5 * 1024 * 1024) }), { ok: true }));

const cfg = readFileSync(join(ROOT, "next.config.ts"), "utf8");
check("CSP + headers configured, mic allowed, poweredBy off", () => {
  for (const s of ["Content-Security-Policy", "microphone=(self)",
    "X-Content-Type-Options", "frame-ancestors 'none'",
    "poweredByHeader: false", "worker-src 'self' blob:",
    // AudioWorklet.addModule(blob:) is governed by script-src, not
    // worker-src — regression guard for Dec 22 tester defect.
    "script-src 'self' 'unsafe-inline' blob:",
    "media-src 'self' blob: data:"]) assert.ok(cfg.includes(s), s);
  assert.ok(!cfg.includes("'unsafe-eval'"));
});
const layout = readFileSync(join(ROOT, "app/layout.tsx"), "utf8");
check("Beta label in title + badge", () => {
  assert.ok(layout.includes("JusTalk (Beta)"));
  assert.ok(layout.includes("jt-beta-badge"));
});
const css = readFileSync(join(ROOT, "app/globals.css"), "utf8");
check("overflow guard + 44px coarse touch", () => {
  assert.ok(css.includes("overflow-x: clip"));
  assert.ok(css.includes("min-height: 44px"));
});

console.log(`audit-guard: ${passed} passed`);
