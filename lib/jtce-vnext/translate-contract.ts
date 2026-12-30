/**
 * JTCE Option A (TESTER-R3 §5 item 1) — page↔route translate
 * contract, shared by app/page.tsx (the speaker translateMulti
 * leg) and the contract E2E test, so the exact body the page
 * sends and the exact response shape it reads are one code
 * path, never two copies that can drift.
 *
 * Contract: POST /api/groq-translate with jtce:"speaker" and
 * tos=[...] (1 target = every 2-person call, 2 = 3-person)
 * returns { translations: { <lang>: text, ... }, via,
 * multiTarget: true, missing?: [<lang>...] }. Partial is a
 * success shape: langs the provider did not return (or that
 * failed meaning checks) are named in `missing`, the langs it
 * did return are usable. The legacy single-target shape
 * { translated, via } is still accepted by the parser as a
 * belt-and-braces fallback for tos[0] — a shape mismatch must
 * degrade to a translation, never to silent "delayed" forever.
 */

import type { JtceLang } from "./envelope";

export interface TranslateMultiRequestBody {
  text: string;
  from: JtceLang;
  to: JtceLang;
  tos: JtceLang[];
  context: string[];
  speakerLang: JtceLang;
  jtce: "speaker";
  speakerId: string;
}

export function buildTranslateMultiBody(input: {
  text: string;
  from: JtceLang;
  tos: JtceLang[];
  context: string[];
  speakerId: string;
}): TranslateMultiRequestBody {
  return {
    text: input.text,
    from: input.from,
    to: input.tos[0],
    tos: [...input.tos],
    context: input.context,
    speakerLang: input.from,
    jtce: "speaker",
    speakerId: input.speakerId,
  };
}

export interface TranslateMultiParsed {
  translations: Partial<Record<JtceLang, string>>;
  servedBy: string;
  /** R5 QUOTA: server retry-after hint (ms), honoured by the
   *  page retry timer instead of ignored. */
  retryAfterMs?: number;
  /** Requested langs with no usable translation in the reply. */
  missing: JtceLang[];
}

export function parseTranslateMultiResponse(
  data: unknown,
  tos: JtceLang[],
): TranslateMultiParsed {
  const obj = (data && typeof data === "object" ? data : {}) as {
    translations?: unknown;
    translated?: unknown;
    via?: unknown;
    retryAfterMs?: unknown;
  };
  const translations: Partial<Record<JtceLang, string>> = {};
  if (obj.translations && typeof obj.translations === "object") {
    // R5 A6: provider lang keys may arrive uppercase ("TE").
    const byLower = new Map<string, unknown>();
    for (const [k, v] of Object.entries(
      obj.translations as Record<string, unknown>)) {
      byLower.set(k.toLowerCase(), v);
    }
    for (const to of tos) {
      const v = byLower.get(to);
      if (typeof v === "string" && v.trim()) translations[to] = v.trim();
    }
  }
  // Legacy single-target shape: map onto the first requested
  // target rather than dropping a real translation on the floor.
  if (!Object.keys(translations).length &&
      typeof obj.translated === "string" && obj.translated.trim() &&
      tos.length > 0) {
    translations[tos[0]] = obj.translated.trim();
  }
  return {
    translations,
    servedBy: typeof obj.via === "string" && obj.via ? obj.via : "translate-multi",
    missing: tos.filter((to) => !translations[to]),
    ...(typeof obj.retryAfterMs === "number" &&
        Number.isFinite(obj.retryAfterMs) && obj.retryAfterMs > 0
      ? { retryAfterMs: Math.min(obj.retryAfterMs, 300_000) } : {}),
  };
}
