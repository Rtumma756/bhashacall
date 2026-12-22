# JusTalk audit — QA report 2026-12-22

Status: **Preview only. NOT promotion-ready (builder does not self-certify;
independent tester follows separately). Voice NOT claimed fixed.**
Rakesh's realtime verdict on the Astra Preview
(https://bhashacall-7j3txlfp2-rtumma756.vercel.app @78180fa) is still
outstanding and that Preview was not touched/redeployed. Production
(https://bhashacall-one.vercel.app) untouched. JTCE flag-off/held-out
untouched.

## Base choice
Audit branch `justalk-audit-fix-20261222` off Astra commit `78180fa`
(branch justalk-hardening-20261220), in separate worktree
`~/workspace/bhashacall-audit-20261222`; main checkout dirt untouched.
Reasoning: whichever code eventually promotes must carry both the Astra
voice fix and these audit fixes, so one lineage avoids a later merge
conflict; the audit Preview is separate from the verdict Preview, and
voice/translation logic has **zero diff vs 78180fa** (proof below), so
Rakesh's verdict on voice behaviour still applies to this lineage.

## Changes (audit only)
- `next.config.ts`: security headers on all routes — CSP (no eval;
  `script-src 'self' 'unsafe-inline' blob:` — blob: REQUIRED because
  `AudioWorklet.addModule(blob:)` in call-live/call-groq/call-v4 is
  governed by script-src, not worker-src; missing it in 7b9260f
  silently degraded capture to the ScriptProcessor fallback vs
  78180fa — independent-tester defect, fixed in follow-up commit,
  regression assertion added to audit-guard test;
  `script-src 'unsafe-inline'` residual; broad `connect-src https: wss:`
  residual so PeerJS signaling/Gemini Live/Deepgram/TURN keep working;
  `media-src`/`worker-src` blob: for recorded/TTS audio + workers),
  X-Content-Type-Options, X-Frame-Options DENY + frame-ancestors 'none',
  Referrer-Policy, Permissions-Policy `microphone=(self), camera=(),
  geolocation=(), payment=(), usb=()`, HSTS, COOP same-origin,
  `poweredByHeader: false`.
- `proxy.ts` + `lib/audit-guard.ts`: CSRF + body caps on mutating
  `/api/*` only. Cross-site Sec-Fetch-Site or Origin/host mismatch → 403.
  No inbound webhooks/Bearer callers exist (guest join is PeerJS/WebRTC),
  so no exemptions. Body cap by Content-Length: JSON 256,000 B (matches
  existing /api/diag cap); audio multipart (transcribe/stt paths) 25 MB
  (Groq ceiling, far above a real utterance) → 413 above cap.
- `app/layout.tsx`: Beta in title/description + fixed non-interactive
  Beta badge.
- `app/globals.css`: `overflow-x: clip` guard; 44px min-height touch
  targets on coarse pointers.
- `tests/unit/audit-guard.test.mjs` (15 checks) added to `test:unit`.

## Zero voice-diff proof
`git diff 78180fa -- app/page.tsx app/api lib` is empty except the new
`lib/audit-guard.ts`; no route handler, page, or voice/translation lib
file modified. Full changed-file list: app/globals.css, app/layout.tsx,
next.config.ts, package.json, lib/audit-guard.ts (new), proxy.ts (new),
tests/unit/audit-guard.test.mjs (new), this report.

## Verification (builder)
- audit-guard unit: 15/15 passed.
- `npx tsc --noEmit`: clean.
- `npm run build`: green (Proxy recognized, all 20 API routes listed).
- Local runtime probes: `/` 200 with CSP/Permissions-Policy
  microphone=(self)/nosniff/DENY/HSTS, no X-Powered-By, Beta title+badge
  in HTML; cross-site POST → 403; 300 KB JSON POST → 413; same-origin
  small POST passed the guard (503 locally = no provider keys, not
  403/413).
- Full `test:unit`: exit 0 (379 `ok` lines, incl. new audit-guard 15).
- Live Preview probes (minimal, Fluid CPU): recorded in builder final report; Preview URL added below after deploy.
- Fix round (independent-tester CSP defect): `script-src` blob: added;
  audit-guard 15/15 (incl. new script-src blob: assertion), tsc clean,
  build green re-run locally; one Preview deploy + single live header
  GET to verify. Zero voice diff vs 78180fa unchanged. Voice still
  NOT claimed fixed — Rakesh realtime verdict remains the gate.

## Residuals / not tested
- CSP `script-src 'unsafe-inline' blob:` (blob: is load-bearing for
  AudioWorklet capture — see above; removing it reintroduces the
  silent capture degradation) and broad `connect-src https: wss:`
  (narrowing risks PeerJS/Gemini-Live/Deepgram/TURN; needs nonce plumbing
  + endpoint inventory, ideally after voice verdict).
- Body cap is Content-Length based; chunked bodies without it pass the
  proxy (route handlers still parse bounded fields).
- Requests with neither Origin nor Sec-Fetch-Site pass (non-browser
  probes); browsers always send Origin on POST.
- No live voice call tested by builder (Rakesh realtime verdict is the
  gate; CSP/console check on a real call is for independent tester).
- Rate limiting unchanged (existing provider-side/scheduler limits only).
- 44px rule is min-height on coarse pointers; dense in-call controls not
  visually re-verified at 390px by builder — tester to check.
