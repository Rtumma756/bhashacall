/**
 * validation-gateway.ts — Astra fix Dec 20, 2026 (22:11 EST).
 *
 * ONE gateway every interim AND final text passes before it is
 * shown, synced, or voiced — heard side and translated side.
 * Before this, the checks were scattered per engine callback:
 * finals got repetition/credit/script nets, interims got only
 * some of them (a stock/repetition interim displayed and synced
 * as live speech, a script-leaking interim fused source tail
 * into the translation bubble — Dec 20 21:19 screenshot), and
 * each engine path (V4 / Groq / Live / Gemini 4 / sync) wired a
 * slightly different subset.
 *
 * Rules (deterministic, free, no provider call):
 * - Echo fingerprint: the caller supplies the registry verdict
 *   (lib/echo-guard — near-verbatim concurrent voice only, voice
 *   modes only, never self; QA NO SHIP d6faf61 narrowing kept).
 *   Suppress = withhold interim, reject final.
 * - Script leakage (translated side): interim display is pure
 *   target script (foreign Indic tokens stripped; all-foreign
 *   withholds — empty reads as Translating/Delayed, never as a
 *   translation). A final that is ALL foreign script is
 *   rejected so rescue re-translates; a final with a quoted
 *   foreign word inside target text stands (QA D3).
 * - Repetition x2 (exact, unit >=3 words, 100% coverage):
 *   interim displays one unit; final rejects — except the V4
 *   heard path, where the engine's confirm leg already judged
 *   it (classifyHeardRisk confirm: second leg agreed on the
 *   doubled words), so the caller passes x2Final:"pass".
 * - Repetition loop (>=3) / subtitle-credit: withhold interim,
 *   reject final, both sides.
 * - Stock hallucination (heard side): a short stock phrase
 *   interim is withheld until the final (genuine "thank you"
 *   lands ~400 ms later on silence; an invented one over
 *   ambient energy never flashes as live speech). Stock finals
 *   are NOT rejected here — the engine's evidence guard
 *   (classifyHeardRisk: ambient band + corroboration) owns that
 *   decision; clear-energy genuine stock speech must pass.
 *   Translated-side stock is a legitimate rendering of a stock
 *   source and is never withheld.
 *
 * Pure: no DOM, no env — unit-tested in node
 * (tests/unit/astra-dec20.test.mjs).
 */
import {
  dedupeRepetitionX2,
  isCreditPhrase,
  isExactRepetitionX2,
  isRepetitionLoop,
  isStockPhrase,
} from "./hallucination-guard";
import { enforceTargetScript } from "./translation-quality";
import type { Lang } from "./peer";

export type GatewayAction = "pass" | "withhold" | "reject";

export interface GatewayVerdict {
  action: GatewayAction;
  /** Text to display/sync when action is "pass" (deduped /
   * script-cleaned); "" otherwise. */
  text: string;
  reasons: string[];
}

const pass = (text: string, reasons: string[] = []): GatewayVerdict => ({
  action: "pass",
  text,
  reasons,
});
const withhold = (reasons: string[]): GatewayVerdict => ({
  action: "withhold",
  text: "",
  reasons,
});
const reject = (reasons: string[]): GatewayVerdict => ({
  action: "reject",
  text: "",
  reasons,
});

export function validateHeardText(
  text: string,
  opts: {
    isFinal: boolean;
    /** EchoGuardRegistry verdict for this text/turn. */
    echoSuppress?: boolean;
    /** "pass" only where an engine confirm leg already judged
     * an exact x2 final (V4 deliverHeardTurn). Default reject. */
    x2Final?: "reject" | "pass";
  },
): GatewayVerdict {
  const t = (text ?? "").trim();
  if (!t) return pass(text ?? "");
  if (opts.echoSuppress) {
    return opts.isFinal ? reject(["echo-fingerprint"]) : withhold(["echo-fingerprint"]);
  }
  if (isCreditPhrase(t)) {
    return opts.isFinal ? reject(["credit-phrase"]) : withhold(["credit-phrase"]);
  }
  if (isRepetitionLoop(t)) {
    return opts.isFinal ? reject(["repetition-loop"]) : withhold(["repetition-loop"]);
  }
  if (isExactRepetitionX2(t)) {
    if (!opts.isFinal) return pass(dedupeRepetitionX2(t), ["repetition-x2-deduped"]);
    return opts.x2Final === "pass" ? pass(t) : reject(["repetition-x2"]);
  }
  if (!opts.isFinal && isStockPhrase(t)) {
    return withhold(["stock-interim"]);
  }
  return pass(text);
}

export function validateTranslatedText(
  text: string,
  opts: {
    isFinal: boolean;
    targetLang: Lang;
    echoSuppress?: boolean;
  },
): GatewayVerdict {
  const t = (text ?? "").trim();
  if (!t) return pass(text ?? "");
  if (opts.echoSuppress) {
    return opts.isFinal ? reject(["echo-fingerprint"]) : withhold(["echo-fingerprint"]);
  }
  if (isCreditPhrase(t)) {
    return opts.isFinal ? reject(["credit-phrase"]) : withhold(["credit-phrase"]);
  }
  if (isRepetitionLoop(t)) {
    return opts.isFinal ? reject(["repetition-loop"]) : withhold(["repetition-loop"]);
  }
  if (isExactRepetitionX2(t)) {
    if (!opts.isFinal) {
      const deduped = enforceTargetScript(dedupeRepetitionX2(t), opts.targetLang);
      return deduped.trim()
        ? pass(deduped, ["repetition-x2-deduped"])
        : withhold(["script-leakage"]);
    }
    return reject(["repetition-x2"]);
  }
  if (!opts.isFinal) {
    // Interim: pure target script only. All-foreign withholds.
    const cleaned = enforceTargetScript(t, opts.targetLang);
    if (!cleaned.trim()) return withhold(["script-leakage"]);
    return pass(cleaned, cleaned === t ? [] : ["script-leakage-stripped"]);
  }
  // Final: all-foreign script is leakage, not a translation —
  // reject so the heard-final rescue re-translates whole.
  // Mixed target text with a quoted foreign word stands.
  const cleaned = enforceTargetScript(t, opts.targetLang);
  if (!cleaned.trim()) return reject(["script-leakage"]);
  return pass(text);
}
