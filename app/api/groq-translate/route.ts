import { NextResponse } from "next/server";
import {
  GROQ_LANGS,
  GROQ_LANG_NAME,
  groqApiKey,
  groqNotConfigured,
  groqUnreachable,
  groqUpstreamError,
} from "@/lib/groq-server";
import {
  planLegTimeoutMs, TRANSLATE_CHAIN_BUDGET_MS,
  TRANSLATE_MIN_LEG_SLICE_MS, translateWithFallback,
} from "@/lib/translate-chain";
import { buildInterpreterPrompt } from "@/lib/v5-latency";
import { coverageValidation, guardTranslation, speakerGender, stripStrayTrailingToken } from "@/lib/translation-quality";
import { buildMeaningPromptSplit, checkMeaning } from "@/lib/jtce-vnext/context-engine";
import { LegPool } from "@/lib/jtce-vnext/leg-pool";
import type { JtceLang } from "@/lib/jtce-vnext/envelope";
import type { Lang } from "@/lib/peer";

/**
 * POST /api/groq-translate — JusTalk text translation (Dec 3, 2026).
 *
 * Chain (lib/translate-chain.ts — one fallback here covers both
 * callers, the Groq session AND the lag rescue, since both hit
 * this route):
 *   1. Groq gpt-oss-120b over the Whisper transcript.
 *   2. OpenRouter ERNIE 5.5 Flash (free, 1,000/day) — the Dec 5
 *      phase-2 verified base: 6/6 clean meaning-based
 *      Telugu/Hindi turns at max_tokens 1000. Engages only when
 *      Groq fails AND OPENROUTER_API_KEY is set in the Vercel env
 *      (read from env, never hardcoded, never logged).
 *   3. Gemini 3.5 Flash-Lite (Dec 6) — the separate-provider leg, on
 *      the Live session's GEMINI_API_KEY (same key, no new key).
 *      Free of charge on the Gemini API free tier; reported
 *      limits ~5 RPM / 20 RPD, so it sits last and only fires
 *      when Groq + ERNIE fail. TRANSLATE_FORCE_GEMINI=1 skips
 *      legs 1–2 (UAT only) so a live turn proves via Gemini.
 *   4. (Client) Web Speech — this route answers 429/502 and the
 *      page advances the chain.
 *
 * Body (JSON): { text, from, to, context? } — from/to are one of
 * hi/te/gu/en, or from is "auto" (detect the spoken language —
 * the peer may speak a different language than declared, and may
 * mix languages mid-sentence). context is an optional array of
 * recent turn summaries ("heard => translated") so a fragment
 * translates with the sentence and conversation behind it, not in
 * isolation. Returns { translated, via } — via is "groq" or
 * "ernie", so the caller (and the live suite) can see which
 * engine served the turn.
 *
 * The prompt is meaning-first (the same bar as the Live
 * instruction): preserve the meaning and essence, not
 * word-for-word; keep the speaker's tone and intent; output
 * ONLY the translation. A fragment is translated as a fragment
 * unless the context resolves it; non-speech input returns an
 * empty string.
 *
 * No leg has a key -> 503 { error: "not_configured" }. Rate-limited
 * (any layer) -> 429 { error: "rate_limited" }. Any other
 * upstream failure -> 502.
 */
export const dynamic = "force-dynamic";

/** Dec 6 UAT: after Gemini answers 429, its leg is skipped for
 * this long — a throttled leg re-429s on every turn and burns
 * the thin free quota (~5 RPM / 20 RPD) for nothing. Best-effort
 * per-instance guard (module state survives across requests on
 * one warm serverless instance); the chain still falls back to
 * Groq + ERNIE in the meantime, and the leg rejoins when the
 * window ends. Only a Gemini 429 cools the Gemini leg — a Groq
 * or ERNIE 429 leaves it alone (the chain reports which leg was
 * throttled). */
const GEMINI_COOLDOWN_MS = 60_000;
let geminiCoolUntilMs = 0;

/** JTCE round 2 server leg pool (opt-in via body.jtce only;
 *  legacy callers keep Groq-first order). Gemini primary,
 *  ERNIE rotation, Groq fallback-only reserve (Boost B daily
 *  cap reconciliation — see lib/jtce-vnext/leg-pool.ts).
 *  Authoritative-ish per warm instance; client pool mirrors. */
const jtcePool = LegPool.translate(Date.now());

/** r4 evidence logging: one line per request — status, latency,
 *  language pair only. Never text, context, keys or audio (the
 *  Jan 1 r3 phone test left zero server evidence because this
 *  route, unlike groq-transcribe, never logged). Pair is
 *  allowlist-checked before logging (no log injection). */
export async function POST(req: Request): Promise<NextResponse> {
  const t0 = Date.now();
  let pair = "??";
  try {
    const b = (await req.clone().json()) as { from?: unknown; to?: unknown };
    const ok = (v: unknown) => v === "auto" || (typeof v === "string" && GROQ_LANGS.has(v));
    if (ok(b?.from) && ok(b?.to)) pair = `${String(b.from)}>${String(b.to)}`;
  } catch { /* pair stays ?? */ }
  const res = await postInner(req);
  console.log(`[groq-translate] status=${res.status} ms=${Date.now() - t0} pair=${pair}`);
  return res;
}

async function postInner(req: Request): Promise<NextResponse> {
  const apiKey = groqApiKey();
  // The ERNIE layer is dormant until this is set on the project
  // (Production + Preview). The key lives in the Vercel env only.
  const openRouterKey = process.env.OPENROUTER_API_KEY ?? null;
  // The Gemini leg (Dec 6) reuses the Live session's key — the
  // same GEMINI_API_KEY the /api/live-token route already reads.
  // No new key, no user action. A leg with no key is skipped
  // inside the chain, never called with an empty key. While the
  // leg cools down from a 429 it is passed as null, so the chain
  // skips it instead of re-429ing (see GEMINI_COOLDOWN_MS above).
  const geminiKey =
    Date.now() < geminiCoolUntilMs ? null : (process.env.GEMINI_API_KEY ?? null);
  // UAT only: TRANSLATE_FORCE_GEMINI=1 skips Groq + ERNIE so a
  // live turn proves via Gemini without waiting for the earlier
  // legs to fail. Off by default; never leave it on outside a
  // UAT window — it burns the thin Gemini free quota
  // (~20 req/day reported) on every turn.
  const forceGemini = process.env.TRANSLATE_FORCE_GEMINI === "1";
  // No leg has a key at all — nothing can serve the turn.
  if (!apiKey && !openRouterKey && !geminiKey) return groqNotConfigured();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad_request", reason: "json_required" }, { status: 400 });
  }
  const text =
    body && typeof body === "object" && "text" in body
      ? (body as { text?: unknown }).text
      : undefined;
  const from =
    body && typeof body === "object" && "from" in body
      ? (body as { from?: unknown }).from
      : undefined;
  const to =
    body && typeof body === "object" && "to" in body ? (body as { to?: unknown }).to : undefined;
  if (typeof text !== "string" || !text.trim() || text.length > 2000) {
    return NextResponse.json({ error: "bad_request", reason: "text_required" }, { status: 400 });
  }
  if (
    typeof from !== "string" ||
    (from !== "auto" && !GROQ_LANGS.has(from)) ||
    typeof to !== "string" ||
    !GROQ_LANGS.has(to)
  ) {
    return NextResponse.json({ error: "bad_request", reason: "lang_required" }, { status: 400 });
  }
  // Optional conversation context: recent turns ("heard =>
  // translated") so a fragment translates with the sentence and
  // conversation behind it. Bounded — a caller sending the whole
  // call history would blow the token budget.
  const context =
    body && typeof body === "object" && "context" in body
      ? (body as { context?: unknown }).context
      : undefined;
  const jtceMode =
    body && typeof body === "object" && "jtce" in body
      ? (body as { jtce?: unknown }).jtce
      : undefined;
  const jtce = jtceMode === "speaker" || jtceMode === "vnext";
  const contextLines = Array.isArray(context)
    ? context
        .filter((c): c is string => typeof c === "string" && !!c.trim())
        .slice(jtce ? -9 : -7)
        .map((c) => c.trim().slice(0, jtce && c.startsWith("[Names/numbers:") ? 500 : 220))
    : [];
  const contextBlock =
    contextLines.length > 0
      ? `\nConversation so far (for context only — translate ONLY the new input below, never repeat these lines):\n${contextLines.join("\n")}`
      : "";
  // Same-language echo: no engine runs, so no `via` — the
  // caller gets its own text back, exactly as before.
  if (from === to) return NextResponse.json({ translated: text });

  // Dec 13 translation-quality: speaker's selected language
  // anchors the prompt under "auto" detection; stray-token
  // guard on the input, output guard on every leg (see
  // lib/translation-quality.ts).
  const speakerLang =
    body && typeof body === "object" && "speakerLang" in body
      ? (body as { speakerLang?: unknown }).speakerLang
      : undefined;
  const speakerName =
    typeof speakerLang === "string" && GROQ_LANGS.has(speakerLang)
      ? GROQ_LANG_NAME[speakerLang]
      : null;
  const cleanText = stripStrayTrailingToken(text);
  const fromName =
    from === "auto"
      ? (speakerName ?? "whatever language was spoken (it may mix languages)")
      : GROQ_LANG_NAME[from];
  const toName = GROQ_LANG_NAME[to];
  // Dec 11: same compact code-mix interpreter prompt as the V4
  // route (one shared builder — the routes cannot drift).
  // JTCE round 2 (opt-in): system/user split — rules in
  // system, conversation as delimited DATA in user (context
  // out of the system role closes the injection surface);
  // checkMeaning composed into validate; leg-pool rotation.
  const jtceSource = (from !== "auto" ? from : speakerName ? speakerLang : undefined) as JtceLang | undefined;
  const jtcePrompt = jtce && jtceSource
    ? buildMeaningPromptSplit({
        heard: cleanText, sourceLang: jtceSource, targetLang: to as JtceLang,
        contextLines, speakerGender: speakerGender(cleanText),
      })
    : null;
  const systemPrompt = jtcePrompt
    ? jtcePrompt.system
    : buildInterpreterPrompt(fromName, toName, contextBlock);
  const userText = jtcePrompt ? jtcePrompt.user : cleanText;
  const jtceDispatch = jtce
    ? jtcePool.dispatch({
        speakerId: typeof (body as { speakerId?: unknown }).speakerId === "string"
          ? (body as { speakerId: string }).speakerId : "room",
        nowMs: Date.now(),
      })
    : null;
  // R3 QUOTA: buckets are a real cap. Empty/cooled = explicit
  // 429 degrade (client publishes heard+delayed and retries);
  // never dispatch-anyway. NOTE named limit: this pool is
  // per-warm-serverless-instance and speakerId is client-
  // asserted — aggregate is bounded per instance, not global.
  if (jtce && !jtceDispatch) {
    return NextResponse.json(
      { error: "quota-delayed", retryAfterMs: jtcePool.earliestWaitMs(Date.now()) },
      { status: 429 },
    );
  }
  // R5 QUOTA-d in-call reroute: the dispatched leg serves
  // first (bucket spent = leg that serves, Groq reserve
  // correct); on failure/shape-reject/429 the SAME request
  // reroutes to the next pool leg (spending its bucket, max
  // 3 legs) instead of returning delayed and waiting for the
  // client retry tick. Gemini primary by pool order. Failure
  // cools the leg so the next dispatch differs. Exhaustion
  // returns retryAfterMs = earliest pool wait (client honours
  // it, R5 QUOTA-e).
  const jtceSpeakerId = typeof (body as { speakerId?: unknown }).speakerId === "string"
    ? (body as { speakerId: string }).speakerId : "room";
  type LegName = "gemini" | "ernie" | "groq";
  const jtceTranslateWithReroute = async (
    args: Omit<Parameters<typeof translateWithFallback>[0],
      "legOrder" | "onLegOutcome">,
  ) => {
    let leg = jtceDispatch!.leg as LegName;
    let last: Awaited<ReturnType<typeof translateWithFallback>> | null = null;
    // R15: reroute budget — all attempts together fit inside
    // the 8 s client abort (was 3 x 4 s = 12 s server; leg 3
    // could start after the client gave up). Each attempt's
    // slice reserves time for later legs; no next leg is
    // dispatched (bucket spent) once the budget cannot answer.
    const deadlineMs = Date.now() + TRANSLATE_CHAIN_BUDGET_MS;
    for (let attempt = 0; attempt < 3; attempt++) {
      const remainingMs = deadlineMs - Date.now();
      const sliceMs = planLegTimeoutMs({
        remainingMs, legsAfter: 2 - attempt,
      });
      if (sliceMs < TRANSLATE_MIN_LEG_SLICE_MS) break;
      const result = await translateWithFallback({
        ...args, legOrder: [leg],
        legTimeoutMs: sliceMs, totalBudgetMs: sliceMs,
      });
      last = result;
      if (result.ok) {
        jtcePool.recordSuccess(leg);
        return { result, retryAfterMs: undefined as number | undefined };
      }
      jtcePool.recordFailure(leg, Date.now(), {
        status: result.error === "rate_limited" ? 429 : 502,
      });
      if (result.error === "rate_limited" &&
          result.rateLimitedLeg === "gemini") {
        geminiCoolUntilMs = Date.now() + GEMINI_COOLDOWN_MS;
      }
      if (attempt >= 2 ||
          deadlineMs - Date.now() < TRANSLATE_MIN_LEG_SLICE_MS) break;
      const next = jtcePool.dispatch({
        speakerId: jtceSpeakerId, nowMs: Date.now(),
      });
      if (!next) break;
      leg = next.leg as LegName;
    }
    return {
      result: last!,
      retryAfterMs: jtcePool.earliestWaitMs(Date.now()),
    };
  };

  // JTCE multi-target: ONE provider call returns JSON for all
  // listener languages (1 quota unit per clause, not per lang).
  // Option A / TESTER-R3 QUOTA-g: tos=1 (every 2-person call)
  // is a multi call too — the page always sends tos and reads
  // `translations`; gating on tos.length > 1 made the core
  // 2-person path return {translated} the page never read, so
  // every clause landed delayed with no translation/voice.
  // QUOTA-h: partial is success — langs present + meaning-ok
  // are returned, missing/failed langs are named in `missing`
  // for the client's bounded retry; one bad lang never kills
  // the others.
  const tosRaw = body && typeof body === "object" && "tos" in body
    ? (body as { tos?: unknown }).tos : undefined;
  const tos = jtce && Array.isArray(tosRaw)
    ? [...new Set(tosRaw.filter((t): t is string =>
        typeof t === "string" && GROQ_LANGS.has(t) && t !== from))]
        .slice(0, 3)
    : [];
  if (jtce && jtceSource && tos.length >= 1) {
    const multi = buildMeaningPromptSplit({
      heard: cleanText, sourceLang: jtceSource,
      targetLang: tos[0] as JtceLang, contextLines,
      speakerGender: speakerGender(cleanText),
    });
    const langList = tos.map((t) => `${t} (${GROQ_LANG_NAME[t]})`).join(", ");
    const parseMulti = (raw: string): Record<string, unknown> | null => {
      // R5 A5/A6: providers wrap JSON in fences/prose and use
      // uppercase lang keys despite the prompt. Extract the
      // first balanced {...} object anywhere in the reply and
      // lowercase its keys — a usable translation must not die
      // on wrapping. (A4 plain text handled in usableLangs.)
      const text = String(raw ?? "");
      const start = text.indexOf("{");
      if (start < 0) return null;
      let depth = 0, inStr = false, esc = false;
      for (let i = start; i < text.length; i++) {
        const c = text[i];
        if (esc) { esc = false; continue; }
        if (c === "\\" && inStr) { esc = true; continue; }
        if (c === '"') inStr = !inStr;
        else if (!inStr && c === "{") depth++;
        else if (!inStr && c === "}") {
          depth--;
          if (depth === 0) {
            try {
              const parsed = JSON.parse(text.slice(start, i + 1)) as unknown;
              if (!parsed || typeof parsed !== "object" ||
                  Array.isArray(parsed)) return null;
              const out: Record<string, unknown> = {};
              for (const [k, v] of Object.entries(
                parsed as Record<string, unknown>)) {
                out[k.toLowerCase()] = v;
              }
              return out;
            } catch { return null; }
          }
        }
      }
      return null;
    };
    // Langs usable from one provider reply: present, non-empty,
    // meaning check passes, guard does not empty it.
    const usableLangs = (raw: string): Record<string, string> => {
      const parsed = parseMulti(raw);
      const out: Record<string, string> = {};
      if (!parsed) {
        // R5 A4: plain-text reply on a SINGLE-target call is
        // the translation (2-person shape) if it passes the
        // same meaning + guard checks — never a 502 for shape
        // alone. Multi-target plain text cannot be split and
        // still rejects (reroute tries the next leg).
        if (tos.length === 1) {
          const v = String(raw ?? "").replace(/^```[a-z]*|```$/g, "").trim();
          const t = tos[0];
          if (v && checkMeaning({
            heard: cleanText, sourceLang: jtceSource,
            targetLang: t as JtceLang, candidate: v,
          }).ok) {
            const guarded = guardTranslation(v, cleanText, t as Lang);
            if (guarded.trim()) out[t] = guarded;
          }
        }
        return out;
      }
      for (const t of tos) {
        const v = parsed[t];
        if (typeof v !== "string" || !v.trim()) continue;
        const meaning = checkMeaning({
          heard: cleanText, sourceLang: jtceSource,
          targetLang: t as JtceLang, candidate: v,
        });
        if (!meaning.ok) continue;
        const guarded = guardTranslation(v, cleanText, t as Lang);
        if (guarded.trim()) out[t] = guarded;
      }
      return out;
    };
    let multiResult;
    let multiRetryAfterMs: number | undefined;
    try {
      const routed = await jtceTranslateWithReroute({
        systemPrompt: `${multi.system} Translate into EACH of these languages: ${langList}. Output ONLY a JSON object mapping each language code to its translation, e.g. {"en":"...","hi":"..."}. No other text.`,
        userText: multi.user,
        groqKey: apiKey, openRouterKey, geminiKey,
        speakerLang: typeof speakerLang === "string" ? speakerLang : undefined,
        forceGemini,
        validate: (translated: string) => {
          // At least one usable lang = accept (partial ok,
          // plain-text tos=1 included); zero usable = hard
          // reject -> in-call reroute, never an empty success.
          return Object.keys(usableLangs(translated)).length > 0
            ? null : "multi-no-valid-lang";
        },
        fetchFn: fetch,
      });
      multiResult = routed.result;
      multiRetryAfterMs = routed.retryAfterMs;
    } catch { return groqUnreachable(); }
    if (!multiResult.ok) {
      const status = multiResult.error === "rate_limited" ? 429 : 502;
      return NextResponse.json(
        { error: status === 429 ? "rate_limited" : "upstream",
          retryAfterMs: multiRetryAfterMs ?? 4000 },
        { status });
    }
    const translations = usableLangs(multiResult.translated);
    const missing = tos.filter((t) => !translations[t]);
    return NextResponse.json({
      translations, via: multiResult.via, multiTarget: true,
      ...(missing.length ? { missing } : {}),
    });
  }

  let result;
  let singleRetryAfterMs: number | undefined;
  try {
    const singleArgs = {
      systemPrompt,
      userText,
      groqKey: apiKey,
      openRouterKey,
      geminiKey,
      speakerLang: typeof speakerLang === "string" ? speakerLang : undefined,
      forceGemini,
      validate: (translated: string) => {
        const guarded = guardTranslation(translated, cleanText, to as Lang);
        if (jtce && jtceSource) {
          const meaning = checkMeaning({
            heard: cleanText, sourceLang: jtceSource,
            targetLang: to as JtceLang, candidate: guarded,
          });
          if (!meaning.ok) {
            return { reason: `meaning:${meaning.violations.join(",")}`,
              score: Number.POSITIVE_INFINITY, hard: true };
          }
        }
        return coverageValidation(
          guarded, cleanText, to as Lang,
          (from !== "auto" ? from : speakerName ? speakerLang : undefined) as Lang | undefined);
      },
      fetchFn: fetch,
    };
    if (jtce && jtceDispatch) {
      const routed = await jtceTranslateWithReroute(singleArgs);
      result = routed.result;
      singleRetryAfterMs = routed.retryAfterMs;
    } else {
      result = await translateWithFallback(singleArgs);
    }
  } catch {
    return groqUnreachable();
  }
  if (!result.ok) {
    if (jtce) {
      const status = result.error === "rate_limited" ? 429 : 502;
      return NextResponse.json(
        { error: status === 429 ? "rate_limited" : "upstream",
          retryAfterMs: singleRetryAfterMs ?? 4000 },
        { status });
    }
    if (result.error === "rate_limited") {
      if (result.rateLimitedLeg === "gemini") {
        geminiCoolUntilMs = Date.now() + GEMINI_COOLDOWN_MS;
      }
      return groqUpstreamError(429);
    }
    return groqUpstreamError(502);
  }
  return NextResponse.json({
    translated: guardTranslation(result.translated, cleanText, to as Lang),
    via: result.via,
    ...(result.coverageFallback
      ? { coverageFallback: result.coverageFallback.reason }
      : {}),
  });
}
