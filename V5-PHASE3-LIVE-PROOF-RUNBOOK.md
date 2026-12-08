# JusTalk V5 — Phase 3 Live-Proof Runbook

**Phase:** 3 — Recognition and language intelligence (directive §15)
**Proof:** Audit §9.4 item 1 / Architecture §9 Phase 3 exit criterion 1 —
real token minted via POST `/api/v4-live-token` opens a real
Transcribe Live session in a browser, then on a phone.
**Branch:** `justalk-v5` (created off `justalk-v4-trial` at `8435034`)
**Written:** Dec 8, 2026, ~5:00 p.m. EST, by Worker C (live-proof preparation)

## 0. Status — read this first

**Code path traced, NOT proven live.** Static verification only:
the full token path was traced file-by-file (see §2), the Preview
GET configured-check was verified live (§3), and no token was ever
minted — minting consumes the ~20/day free-tier budget and minting
*is* the proof. No simulated success is cited as evidence anywhere
in this runbook. The client-side Live session remains
**STUB-PROVEN only** (audit §5.1 row 1; `lib/call-v4.ts:38-54`)
until this procedure passes in a real browser and then on a phone.

**Do NOT run this procedure from the VM.** The VM egress proxy
blocks POST to Preview (audit §4.6: POST hung the full 20 s while
GETs return 200). The POST mint and the Live WebSocket open must
happen inside a real browser session (parent agent's live-browser
task) or on the user's phone. A curl POST from the VM proves
nothing and wastes nothing either — it will hang; do not retry it.

## 1. Prerequisites

| # | Prerequisite | How to confirm |
|---|---|---|
| P1 | Preview URL serving the proof code (§3) | Open the root URL in the browser; it must return HTTP 200 and load the call UI. Do NOT use `localhost` — the token route's origin check (§2) and the PeerJS mesh both need the real Preview origin. |
| P2 | Two call endpoints | Either two browser tabs/profiles on the same Preview URL, or two phones, or one phone + one browser tab. Each endpoint needs a working mic. The two endpoints must pick **different languages** (e.g. Tab A Hindi, Tab B English) so a V4 session starts on each side. |
| P3 | Translation mode ON | The V4 engine starts only when the voice mode is **not** "Call only" (`app/page.tsx:4799`, `maybeStartTranslatorFor` at `:5373-5381`). Use **Text only** for the first proof run — it exercises the same Live STT leg without the voice-over variable (voice-over is a Phase 5 proof, not this one). |
| P4 | No stub hooks installed | The browser must be a clean session: no `__CALL_V4_TEST__` hook, no Playwright stub transport. If `window.__CALL_V4_TEST__` exists in the console, the session is stubbed and any "success" is void — stop and report. |
| P5 | Token budget headroom | At least ~6 unused mints of the ~20/day budget (§9). If the day's budget is already spent, stop — do not burn the last mints on a retry loop. |
| P6 | Code-freeze check | Before starting, confirm `git diff justalk-v4-trial --stat` on `justalk-v5` shows **no tracked code changes** since this runbook was written — OR that a fresh Preview deploy from `justalk-v5` has been made (§3.2). If Worker A/B changed `lib/call-v4.ts`, `app/api/v4-live-token/route.ts`, `lib/rate-limit.ts`, or `app/page.tsx` after this runbook, the old Preview no longer represents the branch. |

## 2. The traced token path (static verification)

### 2.1 Server route — `app/api/v4-live-token/route.ts`

| Step | Code | What it does |
|---|---|---|
| Model lock | `:50` `TRANSCRIBE_MODEL = "gemini-3.5-transcribe-live"` | Token is locked to the transcribe-only Live model. |
| Upstream | `:51-53` `AUTH_TOKENS_URL` = `GEMINI_AUTH_TOKENS_URL` env override, else `https://generativelanguage.googleapis.com/v1beta/auth_tokens` | The Google AI Studio ephemeral-token endpoint. Test hook only — production uses the real endpoint. |
| POST entry | `:59` | `export async function POST(req)` |
| Origin guard | `:60-65` `isAllowedOrigin(req)` → else `403 { error: "forbidden", reason: "origin_not_allowed" }` | Same-origin browser fetch passes; a foreign Origin/Referer is rejected. No Origin header (curl, server-to-server) passes. Defined in `lib/rate-limit.ts`. |
| Rate guard | `:66-71` `checkRateLimit(req, "v4-live-token", 20)` → else `429 { error: "rate_limited", reason: "too_many_requests" }` | Per-IP fixed 1-hour window, 20 mints. Buckets live in module memory — per serverless instance, best-effort, not exact. |
| Key check | `:72-78` `process.env.GEMINI_API_KEY` missing → `503 { error: "not_configured", reason: "voice_key_missing" }` | The long-lived key lives **only** in server env. It is never sent to the browser, logged, or echoed. |
| Upstream call | `:85-101` `fetch(AUTH_TOKENS_URL, POST, x-goog-api-key, body)` | Body: `uses: 1`, `expireTime: now+30 min`, `newSessionExpireTime: now+1 min`, `fieldMask: "model,generationConfig.responseModalities"`, `bidiGenerateContentSetup: { model: "models/gemini-3.5-transcribe-live", generationConfig: { responseModalities: ["TEXT"] } }`. **TEXT only** — the transcribe model produces text, never audio. Any request body is ignored; modality is not caller-controlled. |
| Upstream unreachable | `:102-108` catch → `502 { error: "token_unavailable", reason: "upstream_unreachable" }` | Network failure to Google. |
| Upstream 429 | `:110-115` → `429 { error: "rate_limited", reason: "free_tier_unavailable" }` | Google free-tier busy. |
| Upstream other error | `:116-124` → `502 { error: "token_unavailable", reason: "upstream_error", upstreamStatus: <n> }` | Any other non-OK status, with the status echoed (no body, no key material). |
| Bad upstream JSON / missing token | `:126-143` → `502 { error: "token_unavailable", reason: "bad_upstream_response" }` | The route reads only the `name` field from Google's response and requires it to be a non-empty string. |
| Success | `:145` `return { token: name }` (HTTP 200) | `name` is the ephemeral token. **Single-use; expires 30 min after minting; a new session must start within 1 minute of minting.** |
| GET check | `:148-155` | `GET /api/v4-live-token` → `{ configured: boolean }`. Origin-checked like POST, **not rate-limited, mints nothing, calls no upstream**. This is the only check the VM can run. |

### 2.2 Client consumption — `lib/call-v4.ts` (`CallV4Session`)

| Step | Code | What it does |
|---|---|---|
| Startup GET checks | `:513-519` `start()` fires four `configuredCheck` GETs in parallel (`/api/v4-live-token`, `/api/v4/stt-live`, `/api/v4/stt-openrouter`, `/api/v4/translate`) | `configuredCheck` (`:330-341`): non-OK GET → `null` (unknown, proceeds); `{configured:false}` → `false`. If **all** STT legs report `false`, session fails `no-key` at once (`:520-524`). A GET failure never blocks the session — the POST is the real test. |
| **Pill claims "live" early** | `:546` `this.setSttLeg("live")` in `start()`, **before** `:548` `void this.connectLive()` | **Known gap (audit §6.2): the pill reads "V4 · Transcribe Live" from session start, before any socket opens.** Pill alone is NEVER proof — see §6. |
| Mint | `:624-637` `fetchV4Token()` — `fetch("/api/v4-live-token", { method: "POST" })` | Maps HTTP status to engine errors: 503 → `no-key`, 429 → `rate-limited`, anything else non-OK or missing/empty `token` in JSON → `unavailable`. Network throw → `unavailable`. |
| Mint failure → session fails | `:653-670` `connectLive()` | `no-key` → `fail("no-key", …)`; `rate-limited` → `fail("rate-limited", …)`; else `fail("unavailable", …)`. **A mint failure fails the whole V4 session** — the page then falls back to Groq (`app/page.tsx` `startV4For` `onFailure`). There is no retry of the mint inside the engine; the page retries the whole session up to 3× (`LIVE_RETRY_MAX = 3`, `app/page.tsx:345`), each retry minting again. |
| Session open | `:717-729` `new GoogleGenAI({ apiKey: token, httpOptions: { apiVersion: "v1beta" } })` then `ai.live.connect({ model: "gemini-3.5-transcribe-live", config, callbacks })` | Real path — used only when no test hook / stub transport is installed (P4). If a stub hook exists (`__CALL_V4_TEST__.connect` or `liveTransport` opt), the stub runs instead and the proof is void. |
| Live config | `:673-684` | `responseModalities: ["TEXT"]`; `inputAudioTranscription: { languageCodes: [] }` (auto-detect — pinning did not rescue te, per the comment); server VAD `silenceDurationMs: 500` (`V4_SILENCE_MS`), `START_SENSITIVITY_HIGH` / `END_SENSITIVITY_LOW`, `prefixPaddingMs: 100`. Mirrors the proven server chunked route `lib/v4-live-chunk.ts:117-134` exactly. |
| **Socket open** | `:685-693` `onopen` | Sets `liveUp = true`, `liveDegraded = false`, `liveReconnects = 0`, `setSttLeg("live")`, flushes the buffered PCM (`flushPcmBuffer`, `:995-1001` — frames captured before the socket opened are sent now, not dropped), emits diag event `quiet-note / "v4 live session open"` (via `onDiagEvent` → page `noteEngineEvent`, `app/page.tsx:4912` / `:4754`). **This is the first moment "live" is true.** The event lands in the on-device diag log (see §2.3) — it is the primary socket-open evidence. |
| Partials | `:762-820` `handleLiveMessage` → `:805-808` | `serverContent.interimInputTranscription.text` → `livePartial`, shown via `emitHeardInterim` (`:827-833`, `onHeardText(text, isFinal=false)`). Partials are display-only; they never resolve a turn. |
| Finals | `:800-804` | `serverContent.inputTranscription.text` → pushed to `liveFinals`, `livePartial` cleared, `emitHeardInterim`. **A final counts whether or not `turnComplete` is set** (trial-route fix, `:796-799`). Fallback fields `outputTranscription` / `modelTurn.parts[].text` count as final only when `turnComplete === true` (`:810-818`), else as partial. |
| Socket error / close | `:694-708` `onerror` / `onclose` | Emits diag `live-close / "v4 live close code=<n>"` (code `?` if absent), then `handleLiveDrop`. |
| Drop → reconnect | `:739-761` `handleLiveDrop` | Socket down = degraded leg, not dead call. `liveDegraded = true`, pill flips to `live-chunk` (`setSttLeg("live-chunk")`). Reconnects on 1 s / 2 s / 4 s backoff, **max 3** — **each reconnect mints a fresh token** (`connectLive` → `fetchV4Token`). After 3, the engine stays on chunked legs for the rest of the call and emits `quiet-note / "v4 live reconnect budget spent"`. |
| Stall watchdog | `:834-855`, `V4_LIVE_WATCHDOG_MS = 8000` (`:174`) | Every 1 s: if the socket is up and not degraded, but no server message arrived for 8 s while audio flowed within the last 8 s → diag `stall-detected / "v4 live silent for 8 s while audio flowed"`, socket closed, `handleLiveDrop("stall")`. The watchdog has **never fired against a real socket**. |
| Turn resolution (chunked fallback) | `:1228-1231`, `:1295-1303` | If the Live leg yields no final, the turn resolves from the chunked legs and the pill/leg flips to `live-chunk` / `openrouter` / `groq-whisper`. A turn that resolves this way is **not** Live proof — it is proof the fallback works. |

### 2.3 Pill + diagnostics — `app/page.tsx`, `lib/v4-routing.ts`

- Pill label: `app/page.tsx:10217-10220` — a V4 session wins and the pill reads
  `` `V4 · ${V4_STT_LEG_LABEL[v4Peer.v4SttLeg ?? "live"]}` ``.
  Labels (`lib/v4-routing.ts:35-41`): `live` → **"Transcribe Live"**,
  `live-chunk` → "Transcribe Live (chunked)", `openrouter` → "OpenRouter",
  `groq-whisper` → "Groq Whisper".
- The leg value arrives via `onSttLeg` (`app/page.tsx:4926-4929` →
  `rec.v4SttLeg`). It is set to `"live"` at session creation
  (`app/page.tsx:4958`, **before `session.start()` is even called**)
  and again in `start()` (`call-v4.ts:546`, before `connectLive()`).
  **Two sites claim "live" before any socket opens** — see §2.2 and §6.
- Diagnostics panel: hidden by default; show with `?debug=1` or by
  tapping the live pill **5 times within 2 s** (`app/page.tsx:707`,
  `:10886` `data-testid="live-pill"`, `:10910-10920` `data-testid="call-diag"`).
  The panel shows summary lines (mic/RTP, "Heard them: yes/no",
  "Translation spoke: yes/no"). The **event list itself is not
  rendered on screen** — it lives in the on-device diag log:
  `localStorage` key **`bhashacall-diag-logs`** (last 50 calls;
  `lib/call-diag.ts:19,37,732`), also POSTed to `/api/diag` at call
  end (`call-diag.ts:695-737`). After the call, read it in the
  console with
  `JSON.parse(localStorage.getItem("bhashacall-diag-logs"))` and look
  for the engine events below. That stored log — not the screen —
  is where `v4 live session open` is verifiable.
  Engine events to watch: `quiet-note / "v4 live session open"`,
  `live-close / "v4 live close code=<n>"`,
  `stall-detected / "v4 live silent for 8 s while audio flowed"`,
  `quiet-note / "v4 live reconnect budget spent"`.
  (`lib/call-diag.ts:227-281` event kinds; `noteEngineEvent`
  `:658-677` appends each event via `addEvent`.)
- **No console access to the live session in a clean run.**
  `window.__CALL_V4_SESSION__` (and its `debug()` — `liveUp`,
  `liveFinals`, `liveReconnects`) is exposed **only when the
  `__CALL_V4_TEST__` stub hook is installed**
  (`lib/call-v4.ts:542-543`; `getV4LiveTestHook` `:288-293`). In a
  clean browser run the object is `undefined` — and installing the
  hook would void the proof (P4). The browser task must therefore
  prove the session from the **outside**: Network-tab POST status,
  pill text, feed/caption partials and finals, diagnostics summary,
  and the stored diag-log event list. Do NOT report
  `__CALL_V4_SESSION__` as missing-evidence — its absence is
  expected.

### 2.4 Legacy prefetch — still present, Worker A owns the deletion

- **Location:** `app/page.tsx:379-418` `fetchLiveToken()` (POST
  `/api/live-token`, legacy `gemini-3.8-live`, AUDIO) and
  `:4390-4398` `prefetchLiveToken()` — mints **one legacy token
  speculatively at join/create time**; called at `:9080` (host
  create path) and `:9296` (join path). Single-use, freshness-checked
  at 45 s (`:5016-5028`), consumed by the first legacy Live session.
- **Status:** STILL PRESENT on `justalk-v5` (verified Dec 8, ~5 p.m.).
  Deletion is audit fix F-5, assigned to Worker A — **do not delete
  it here; this runbook only records it for coordination.**
- **Budget impact on this proof:** every join mints **1 legacy token
  that the V4 engine never uses** (the V4 engine mints its own via
  `/api/v4-live-token`). Until F-5 lands, each proof call costs the
  legacy mint too (§9). If Worker A has deleted the prefetch by proof
  time, the legacy mint drops to zero — confirm in the browser log
  (a POST to `/api/live-token` at join = prefetch still present).

## 3. Preview deployment state (verified Dec 8, ~5:00 p.m. EST)

### 3.1 What serves `justalk-v4-trial` now

| Deployment | State | Branch @ commit | Created | URL |
|---|---|---|---|---|
| `dpl_DYoHGP9naEoNEYC7DyRiz75exFRG` | **READY** | `justalk-v4-trial` @ `843503478` | Dec 8, 17:40 UTC (12:40 p.m. EST) | https://bhashacall-jw0231dc6-rtumma756.vercel.app |
| `dpl_FjTYR6DiCRhLeeCeTgJ2cBdgdMxZ` | READY (superseded) | `justalk-v4-trial` @ `323020b26` | Dec 8, 14:16 UTC | https://bhashacall-rgr44tzi7-rtumma756.vercel.app |

- The audit report's "live deployment" (`dpl_FjTY…`, `323020b`) is
  **no longer the newest** — a newer READY deployment at the branch
  point commit `8435034` was built after the audit.
- **Use the branch alias URL for the proof:**
  **https://bhashacall-git-justalk-v4-trial-rtumma756.vercel.app**
  — it always serves the newest `justalk-v4-trial` deployment.
  Verified: root → HTTP 200; GET `/api/v4-live-token` → HTTP 200
  `{"configured":true}` (1.6 s).

### 3.2 GET configured-check — verified live (VM, Dec 8, ~5:00 p.m.)

| Check | Result |
|---|---|
| GET `https://bhashacall-jw0231dc6-rtumma756.vercel.app/api/v4-live-token` | **HTTP 200 `{"configured":true}`** in 2.1 s |
| GET `https://bhashacall-git-justalk-v4-trial-rtumma756.vercel.app/api/v4-live-token` | **HTTP 200 `{"configured":true}`** in 1.6 s |
| GET `…/api/live-token` (legacy) | **HTTP 200 `{"configured":true}`** in 1.1 s |
| GET `…/` (root) | **HTTP 200** in 1.2 s |

`configured: true` means `GEMINI_API_KEY` is set in the Preview
environment. It proves **nothing** about minting: no token was
minted, no upstream call was made, and the key's validity, the
`auth_tokens` wire shape, and the TEXT-modality acceptance are all
still unproven. POST was **not** attempted from the VM (egress-blocked;
it would hang — audit §4.6 — and a hung POST is not evidence of
anything).

### 3.3 `justalk-v5` has NO Preview deployment (and needs none yet)

- `justalk-v5` has **no upstream and was never pushed**
  (`git ls-remote --heads origin justalk-v5` → empty; no
  `justalk-v5` deployment in the 20 newest `bhashacall` deployments —
  all are `justalk-v4-trial`, `justalk-v3-openrouter`, or
  `justalk-v2-multimodel`). Vercel builds from Git pushes, so no
  push means no deployment can exist.
- **No new deploy is needed for this proof right now:** `git diff
  justalk-v4-trial --stat` on `justalk-v5` is **empty for tracked
  files** — the branch is byte-identical to `justalk-v4-trial` at
  `8435034`. The code the proof exercises is the code already live
  on the Preview above. Re-check P6 at proof time; if Worker A/B
  have changed tracked code, the proof must wait for a fresh deploy.
- **If a fresh Preview deploy from `justalk-v5` is needed** (parent's
  call — do NOT deploy from this task): push the branch, then deploy
  from it with the Vercel `create_deployment` API (per AGENTS.md:
  git push alone does NOT deploy this project — it is not linked to
  Git in Vercel; deploy via `create_deployment`, uploading the file
  at BOTH `index.html` and `src/index.html` where that pattern
  applies — for this Next.js repo use the project's established
  `create_deployment` flow and confirm the returned URL + READY
  state before reporting it live). **Never deploy to production.**
  Production / `main` / V1 / V2 / V3 are untouched by this work.

## 4. Browser-task procedure (parent agent's live-browser task)

Run against the branch-alias Preview URL (§3.1). Two tabs in the
same browser (two profiles if the browser shares mic/camera state
aggressively) or two separate browsers. **Text only mode** for the
first run.

### Step 0 — Pre-flight (no token spent)

1. Open Tab A: `https://bhashacall-git-justalk-v4-trial-rtumma756.vercel.app/`
   with `?debug=1` appended (shows the diagnostics panel without
   pill-tapping). Confirm the page loads (HTTP 200, call UI visible).
2. In Tab A's console, confirm `window.__CALL_V4_TEST__` is
   `undefined`. If it is set, STOP — the session would be stubbed.
3. GET check (optional, no mint): open
   `…/api/v4-live-token` in a third tab — expect
   `{"configured":true}`. If `{"configured":false}`, STOP and report
   (key missing on Preview — a deployment/env problem, not a proof
   failure of the token path).

### Step 1 — Create the call (Tab A, host)

4. Create a room on Tab A. Pick a language (e.g. **Hindi**) and a
   translation mode (**Text only**). Note the room code + URL.
5. Watch the Network tab for the join-time POSTs and record them:
   - POST `/api/live-token` at join = **legacy prefetch still
     present** (§2.4) — 1 mint spent, V4 does not use it.
   - No POST to `/api/v4-live-token` should fire at join (the V4
     mint happens per peer session, step 2).
6. Screenshot the pill + diagnostics now (baseline: pill should NOT
   yet claim a Live leg for any peer — no remote peer is connected).

### Step 2 — Join (Tab B, second endpoint)

7. Open the same Preview URL in Tab B (fresh profile / second
   browser). Join the room code from step 1. Pick the **other**
   language (e.g. **English**), same mode (**Text only**). Allow the
   mic when prompted.
8. Watch Tab B's Network tab: on peer connect, Tab B's V4 engine
   starts for Tab A's stream (`startV4For`, `maybeStartTranslatorFor`).
   Expect, in order:
   - 4× GET configured-checks (`/api/v4-live-token`,
     `/api/v4/stt-live`, `/api/v4/stt-openrouter`, `/api/v4/translate`)
     — no mints.
   - **1× POST `/api/v4-live-token`** — **this is mint #1 (V4)**.
     Record its HTTP status and response body shape
     (`{token: "…"}` — record only that a non-empty `token` field
     was present; **never paste the token value into any log, note,
     or report**).
   - Tab A does the mirror image for Tab B's stream (its own POST
     `/api/v4-live-token` — mint #2).
9. **Socket-open check (Tab B, then Tab A):** within ~2 s of the
   POST, the pill on the listener tab must read
   **"V4 · Transcribe Live"** — but note it reads that from session
   creation (§2.3), so it is **not** socket-open evidence. The
   socket-open evidence is the diag-log event: after the call ends,
   the stored log (`localStorage` key `bhashacall-diag-logs`, §2.3)
   must contain `quiet-note / "v4 live session open"` for each tab.
   During the call, the live signal is the feed: partial text
   appearing while the speaker talks (step 3) can only come from an
   open socket. If the POST returned 200 but no partials ever appear
   and no `onopen` event is in the log, record it as
   **socket-never-opens** (§7) — do NOT refresh yet.

### Step 3 — Speak and observe partials

10. On Tab A, speak one short Hindi sentence clearly (e.g. a
    3–5-word sentence), then stop and stay silent.
11. On Tab B, watch **in this order** and timestamp each:
    - The live caption / open turn shows interim (partial) text
      **while Tab A is still speaking** — partials arriving.
      (First partial = the §2.4 Clock A event; note the
      wall-clock time from speech onset to first partial text.)
    - The heard-final lands (the turn's heard text stops changing
      and is marked final) — finals arriving.
    - The pill on Tab B reads **"V4 · Transcribe Live"** and
      **stays** on it through the turn (it may have read that from
      session start — §2.3 — so the pill reading alone proves
      nothing; the partials + finals + `onopen` event are the proof).
    - The translated text appears (B→D chain) — confirms the turn
      resolved end-to-end, but translation is NOT the Live proof;
      a turn can translate via the chunked fallback with the pill
      flipped to "Transcribe Live (chunked)".
12. Screenshot Tab B: pill + diagnostics + feed showing the heard
    text (partial, then final) + translated text.
13. Repeat steps 10–12 for **2 more turns** (3 turns total), then
    reverse direction: speak English on Tab B, observe on Tab A
    (partials + final + pill stays `live`). Total: ≥3 turns in each
    direction is ideal; **minimum pass is 2 turns in one direction
    + 1 in the other** with partials and finals on the `live` leg.

### Step 4 — Close out (no extra mints)

14. End the call from both tabs. **Then read the stored diag log
    on each tab** (console:
    `JSON.parse(localStorage.getItem("bhashacall-diag-logs"))` —
    take the newest entry) and record: whether
    `quiet-note / "v4 live session open"` is present, and whether
    any `live-close` / `stall-detected` / reconnect event appears.
    Note in the log: total POST `/api/v4-live-token` count (expect 2
    — one per tab — unless a reconnect fired; §9), total POST
    `/api/live-token` count (expect 2 while the prefetch lives, 0
    after F-5).
15. Save: browser session log (console + network, HAR if available),
    the diagnostics screenshots from steps 6 / 9 / 12, and the
    pill state at each step. File them under
    `~/workspace/bhashacall/v5-live-proof/` with the date in the name.

## 5. Evidence to capture (all required — a verbal "it worked" is not evidence)

| # | Evidence | Where / how |
|---|---|---|
| E1 | POST `/api/v4-live-token` → HTTP 200 + non-empty `token` field (token value itself NEVER recorded) | Network tab, both tabs |
| E2 | Diag-log event `quiet-note / "v4 live session open"` present for each tab | Stored log `localStorage["bhashacall-diag-logs"]`, newest entry, after call end (§2.3) |
| E3 | Partials + finals observed live in the feed (see E4/E5) — no console probe exists in a clean run (`__CALL_V4_SESSION__` is test-only, §2.3) | Feed/caption screenshots during speech |
| E4 | Partial text visible while the speaker is still speaking (≥1 turn per direction) | Screenshot + feed; note speech-onset → first-partial time |
| E5 | Heard-final text correct for the spoken sentence (≥2 turns one direction + ≥1 the other), pill reading "V4 · Transcribe Live" throughout | Screenshot; quote the heard-final text verbatim |
| E6 | No `live-chunk` / `openrouter` / `groq-whisper` leg serving any counted turn (a turn served by a fallback leg does not count toward the Live proof — pill flip to "Transcribe Live (chunked)" / "OpenRouter" / "Groq Whisper" during a turn disqualifies it) | Pill text per turn + diag log (no `live-close` / `stall-detected` before the turn's final) |
| E7 | Full browser session log (console + network) saved to `~/workspace/bhashacall/v5-live-proof/` | HAR / console export |
| E8 | Pill state recorded at each step (baseline, after join, during speech, after final) | Screenshots with timestamps |

## 6. Pass / fail criteria

**PASS (all must hold):**
- P-1: POST `/api/v4-live-token` returns 200 with a token on both
  tabs (E1).
- P-2: `v4 live session open` diag-log event present for both tabs
  (E2).
- P-3: Partials arrive while the speaker is still speaking, in both
  directions (E4).
- P-4: Finals arrive and are correct for the spoken sentences
  (≥2 + ≥1 turns), with the pill on `live` throughout (E5, E6).
- P-5: No fallback leg served a counted turn (E6).

**FAIL (any one fails the proof — record which, with the §7 row):**
- F-1: Token POST is not 200 (4xx/5xx) or returns no token.
- F-2: Token POST is 200 but no `v4 live session open` within 10 s.
- F-3: Session opens but no partials arrive during speech.
- F-4: Partials arrive but no final arrives for a turn (turn
  resolves only via a fallback leg, or not at all).
- F-5: Pill flips to `live-chunk` / `openrouter` / `groq-whisper`
  for a counted turn (fallback carried the turn — Live leg did not).
- F-6: Session opens, partials/finals arrive, but only in one
  direction and the reverse direction fails F-1–F-5 (partial proof
  — report as such, do not round up to PASS).

**NOT proof:** the pill reading "V4 · Transcribe Live" on its own
(it reads that from session start, before the socket opens —
§2.2/§2.3); the GET `{"configured":true}` check; any stubbed or
Playwright-driven session; a turn translated via the chunked
fallback.

## 7. Failure-escalation table

| Symptom (what you see) | What it most likely means | Record (exact values) and do |
|---|---|---|
| POST `/api/v4-live-token` → **403** `{error:"forbidden", reason:"origin_not_allowed"}` | Request came from a foreign origin — the browser did not open the app from the Preview origin itself (e.g. wrong URL, file://, proxied view). Not a token-path defect. | The URL in the address bar + the `Origin` header sent. Re-run from the §3.1 branch-alias URL. |
| POST → **429** `{error:"rate_limited", reason:"too_many_requests"}` | Per-IP 20/hour bucket tripped (route `:66-71`). | Time + count of POSTs in the last hour from this IP. Wait out the hour; do NOT hammer retries. |
| POST → **429** `{error:"rate_limited", reason:"free_tier_unavailable"}` | Google's `auth_tokens` endpoint returned 429 (route `:110-115`) — free-tier busy / daily budget spent. | Time + response body. Stop for the day if the ~20/day budget is gone (§9); report the budget state. |
| POST → **503** `{error:"not_configured", reason:"voice_key_missing"}` | `GEMINI_API_KEY` not set in the Preview env (route `:72-78`). Contradicts the GET check if GET said `configured:true` — record both. | GET result + POST result + deployment id. Escalate: env/deployment problem, not a code problem. |
| POST → **502** `{error:"token_unavailable", reason:"upstream_unreachable"}` | Preview server could not reach Google (route `:102-108`). | Time + deployment id. Retry once after 60 s; if it persists, it is a network/upstream outage, not the token path. |
| POST → **502** `reason:"upstream_error", upstreamStatus: <n>` | Google rejected the mint (route `:116-124`). `upstreamStatus` 400 = malformed request (fieldMask / setup shape wrong); 401/403 = key invalid/revoked; 404 = model name wrong. | The `upstreamStatus` number exactly. Do NOT retry more than once — each retry is a mint attempt. |
| POST → **502** `reason:"bad_upstream_response"` | Google answered OK but without a usable `name` field, or with unparseable JSON (route `:126-143`). The assumed wire shape is wrong. | Full response status + (redacted) body shape — field names present, no values. Escalate to Worker A / parent: the route's `name`-field assumption needs revisiting. |
| POST → 200 with token, **no `v4 live session open` within 10 s** | Token minted but the Live WebSocket never opened. Causes: token expired before use (1-min `newSessionExpireTime` — slow network / tab throttled), SDK connect rejected, or the model refused the setup (e.g. TEXT modality refused — the legacy 3.8-live model refused TEXT with code 1007; the transcribe model's TEXT acceptance is **unproven**). | Stored diag log (newest entry — is the event absent?) + console errors verbatim (esp. any 1007 / setup error) + time from POST to the failed open. Do NOT refresh-and-retry more than once (each retry mints). |
| Session opens, **no partials during speech** | Audio is not reaching the socket (capture path), or the server is not emitting interim transcriptions. Check the speaker tab's mic is live and the listener tab shows audio flowing. | Whether the speaker's mic meter moves + any `stall-detected` events in the stored diag log. If the 8 s stall watchdog fires, that is itself the evidence — record it. |
| Session opens, partials arrive, **no final** | The server never finalised (VAD/endpointing not firing, or finals arriving on a field the client does not read). The turn will fall to the chunked legs — the pill flipping to `live-chunk` confirms it. | The last partial text + whether a `live-chunk` turn resolved + whether the stored diag log shows a `live-close` / `stall-detected` before the fallback turn. |
| Pill flips to **"Transcribe Live (chunked)" / "OpenRouter" / "Groq Whisper"** mid-turn | The Live leg dropped or stalled and the fallback carried the turn (`handleLiveDrop`, `:739-761`; turn resolution `:1228-1303`). Check for a preceding `live-close` (note the close code) or `stall-detected`. | The diag-log event sequence with timestamps + close code. A single drop + clean reconnect is a recoverable event, not a pass — the counted turns must be on `live`. |
| **No V4 session starts at all** (no POST, no GET checks) | The engine never started: mode is "Call only", no remote audio track, or no AudioContext (audio not unlocked). | Voice mode + whether a remote stream exists + any `fail("unsupported" / "no-key")` diag. Fix the setup and re-run; this is not a token failure. |
| **Legacy POST `/api/live-token` fires but no V4 POST** | The join prefetch ran (F-5 still present) but the V4 engine did not start for the peer — see the row above. | Same as above. Do not mistake the legacy mint for the V4 mint. |

**Retry discipline (budget protection):** at most **one** re-run of a
failed step, and never more than **one extra full call** after a
failure. Every retry mints again (§9). If the second attempt fails
the same way, stop and report — do not loop.

## 8. Phone variant (the proof for live items)

Same steps as §4, with these substitutions:

- **Devices:** the user's phone (real Safari — never the in-app
  webview; per AGENTS.md, iOS in-app browsers get killed
  mid-download/session) + one desktop browser tab, or two phones.
  Open the §3.1 branch-alias URL in real Safari via long-press →
  Open in Safari if the link arrives in chat.
- **Modes/languages:** same as §4 (Text only first; Hindi ↔ English).
- **Mic:** allow the mic when Safari prompts. If Safari blocks the
  mic, that is a setup failure, not a token failure — record the
  exact prompt/behaviour.
- **Diagnostics:** `?debug=1` in the URL works on the phone too; if
  the panel is cramped at 390 px, screenshot the pill + the feed and
  note the diagnostics lines verbatim instead.
- **Console probe:** no console on the phone — rely on the pill,
  the feed, and the diagnostics panel; the desktop tab's stored
  diag log (read from its console after the call, §2.3) covers the
  other direction.
- **Pass bar:** identical to §6. A browser PASS without a phone PASS
  is a **partial proof** — the phase exit criterion needs both
  (architecture §9 Phase 3: "in a browser, then on a phone").
- **Budget:** the phone run is a second full call — count its mints
  in §9 (expect +2 V4 mints, +2 legacy mints while the prefetch lives).

## 9. Token-budget accounting

- **Budget:** ~20 ephemeral-token mints/day on the free tier
  (legacy route comment; the v4 route guards the endpoint itself at
  20 mints/IP/hour — the daily quota is the hard backstop). Treat
  every POST to either token route as one mint, whether it succeeds
  or fails upstream (a 403/429/503 from our own guards spends
  nothing upstream; a POST that reaches Google spends one).
- **Planned cost of this procedure (browser run):**
  | Mint | Count | Notes |
  |---|---|---|
  | POST `/api/v4-live-token` (V4 sessions) | **2** | One per tab (one per listener device). |
  | POST `/api/live-token` (legacy prefetch) | **2 while F-5 is open, 0 after** | One per join. Verify in the Network tab; if F-5 has landed, this row is 0. |
  | Reconnect mints | **0 planned; max +3 per session** | Each socket drop re-mints (`handleLiveDrop` → `connectLive`). Budget for +1 in practice. |
  | Page-level retries | **0 planned; max +3 per peer** | `onFailure` rate-limited/unavailable retries (`LIVE_RETRY_MAX = 3`). Only on failure. |
  | **Total planned** | **4 mints (2 V4 + 2 legacy) while F-5 is open; 2 after** | Plus at most one re-run under §7 discipline (+4). |
- **Phone run:** +2 V4 mints (+2 legacy while F-5 is open).
- **Hard stop:** if the running total reaches **15 mints in a day**,
  stop all further proof attempts and report — the remaining budget
  is reserved for the user's own calls. Never run the bench rerun
  and the live proof back-to-back without re-checking the budget.
- **GET checks cost nothing** — use them freely.

## 10. Known gaps in the path (found in static verification)

1. **Pill claims "live" before the socket opens — at two sites**
   (audit §6.2; `app/page.tsx:4958` sets `rec.v4SttLeg = "live"` at
   session creation, before `start()`; `lib/call-v4.ts:546` sets it
   again in `start()` before `connectLive()` at `:548`). The pill is
   honest only after the `onopen` diag event. The runbook's pass
   criteria require the event + partials + finals, never the pill
   alone. (Fix is a D3 / Phase 7 matter — not this proof's job.)
2. **TEXT-modality acceptance is assumed, not proven.** The route
   locks `responseModalities: ["TEXT"]` because the transcribe model
   "produces text only" (route header). The legacy 3.8-live model
   refused TEXT setups with code 1007 — if the transcribe model
   behaves the same way, `ai.live.connect` will fail at setup even
   with a valid token. Watch for a 1007/setup error in §7.
3. **Upstream wire shape is assumed.** The route reads only the
   `name` field from Google's `auth_tokens` response. If Google
   returns a different shape, every mint fails with
   `bad_upstream_response` (502). The fieldMask discipline
   (`model,generationConfig.responseModalities`) is copied from the
   legacy route, which was verified on IndiaInvest for the 3.8-live
   model — not for the transcribe model.
4. **1-minute session-start window.** `newSessionExpireTime: now+1
   min` — a token minted but not used within 60 s is dead. The
   client mints then connects immediately, so this only bites on a
   stalled/slow network or a throttled background tab. A
   token-then-no-open failure with a >60 s gap is this, not a model
   refusal — record the timing.
5. **Reconnects and page retries multiply mints.** Worst case per
   peer: 1 + 3 engine reconnects + 3 page retries = 7 mints for one
   broken session. The §7 retry discipline exists because of this.
6. **Rate-limit buckets are per-instance, not exact**
   (`lib/rate-limit.ts` — module-memory buckets on serverless).
   The 20/hour guard can be bypassed across instances; the daily
   quota is the only hard backstop.
7. **GET `configured:true` proves only that the env var is set.**
   It says nothing about the key's validity, the model name, or the
   wire shape. Do not report it as progress toward the proof.
8. **Bench page cannot run this proof.** `public/v4-bench.html`
   has no Live-session affordance: it runs bench rows via
   `/api/v4-trial/*` (Run bench button `:35`, auto-run on load
   `:558`), never mints a token, never opens a Live session. The
   proof must use the real call UI (§4), not the bench page.
9. **No `justalk-v5` Preview deployment exists yet** (§3.3). The
   proof runs on the `justalk-v4-trial` Preview only because the
   branch is currently byte-identical to it (P6). Any tracked code
   change on `justalk-v5` invalidates that until a fresh deploy.
10. **No live session state is readable from the console in a clean
    run** (§2.3). `__CALL_V4_SESSION__` / `debug()` exist only with
    the test hook installed, and installing it voids the proof. The
    only socket-open evidence available to the browser task is the
    stored diag-log event list — which is why E2 is written that
    way. If the diag log is empty/missing after a call, that is
    itself a finding to report, not a reason to install the hook.

## 11. What is still owed (for the parent agent to arrange)

1. **Live-browser task** to run §4 (browser proof) — subagents
   cannot operate a live browser. Needs: the §3.1 Preview URL, two
   tabs, Text only mode, Hindi ↔ English.
2. **Phone test** (§8) — the user's phone, real Safari. The phone
   test is the proof for live items; a browser PASS alone is partial.
3. **Token-budget confirmation** — confirm ≥6 unused mints before
   starting (§9). If Worker A has deleted the legacy prefetch (F-5)
   by then, the planned cost drops from 4 to 2 mints.
4. **Fresh Preview deploy from `justalk-v5`** — only if P6 fails
   (tracked code changed since this runbook). Parent's call; never
   to production.
5. **Filing the evidence** — browser session log + diagnostics
   screenshots + pill states into
   `~/workspace/bhashacall/v5-live-proof/`; report PASS/FAIL per §6
   with the §7 row for any failure.

## Sources (all read Dec 8, 2026)

- `V5-ARCHITECTURE.md` §1.2 (token route row), §2.2 stage 3,
  §9 Phase 3 exit criteria, §10.1 Q13, §10.3 Q1
- `V5-AUDIT-REPORT.md` §5.1 row 1, §9.4 item 1, §4.6, §6.2
- `V5-PHASE3-PLAN.md` (exit criteria, F-5, worker split)
- Code as traced in §2 (line refs verified against the working tree
  on `justalk-v5` at `8435034`, tracked tree identical to
  `justalk-v4-trial`)
