/**
 * Just Talk language catalogue (Dec 12, 2026 hero redesign).
 *
 * The set is EXACTLY the 73 languages Google lists for Gemini
 * Live Translate (Google Translate help list, checked Dec 12:
 * 70+ languages / 4,900+ pairs). Both hero dropdowns (Your /
 * Their) and the joiner "more languages" picker read this list —
 * nothing outside it is offered, nothing inside it is hidden.
 *
 * Honesty / engine wiring:
 *  - `core: true` (Hindi, Telugu, Gujarati, English) — the four
 *    languages the whole app is built on (`Lang` in lib/peer.ts).
 *    They run on EVERY engine, including the speculative backup
 *    pipeline when Gemini 4 is busy.
 *  - Every other language is live-wired through Gemini 4 Live
 *    Translate only: the selected code rides the profile/presence
 *    handshake (`langCode`) and the receiver-side session is
 *    built with it as `translationConfig.targetLanguageCode`
 *    (see buildGemini4Config's override in
 *    lib/gemini4-live-translate.ts and startLiveFor/startPrimaryFor
 *    in app/page.tsx). The backup pipeline cannot serve them, so
 *    the hero labels them "Gemini Live Translate" and says so
 *    plainly before Talk is tapped. Group (3–4 person) routing
 *    still keys on the core language; non-core is a 1:1 path.
 *  - `code` is the value sent as the Gemini target/source code;
 *    `bcp47` is the fuller tag used for transcription hints.
 *    Per-code acceptance by Google's endpoint is not individually
 *    verified for all 69 non-core codes — the UI never claims
 *    more than "runs on Gemini Live Translate".
 */
import type { Lang } from "./peer";

export type JustTalkLanguage = {
  /** Gemini Live Translate target/source code (also the id). */
  code: string;
  /** Fuller BCP-47 tag for transcription hints. */
  bcp47: string;
  name: string;
  /** Flag emoji where one country clearly applies, else 🌐. */
  flag: string;
  /** Core four: works on every engine incl. the backup. */
  core: boolean;
};

const L = (
  code: string,
  name: string,
  flag: string,
  opts: { bcp47?: string; core?: boolean } = {},
): JustTalkLanguage => ({
  code,
  bcp47: opts.bcp47 ?? code,
  name,
  flag,
  core: opts.core === true,
});

/** The 73 Google-listed Gemini Live Translate languages,
 * alphabetical as listed. */
export const JUSTTALK_LANGUAGES: JustTalkLanguage[] = [
  L("af", "Afrikaans", "🇿🇦"),
  L("sq", "Albanian", "🇦🇱"),
  L("am", "Amharic", "🇪🇹"),
  L("ar", "Arabic", "🇸🇦"),
  L("hy", "Armenian", "🇦🇲"),
  L("az", "Azerbaijani", "🇦🇿"),
  L("eu", "Basque", "🌐"),
  L("bn", "Bengali", "🇧🇩"),
  L("bg", "Bulgarian", "🇧🇬"),
  L("my", "Burmese (Myanmar)", "🇲🇲"),
  L("ca", "Catalan", "🌐"),
  L("zh-Hans", "Chinese (Simplified)", "🇨🇳"),
  L("zh-Hant", "Chinese (Traditional)", "🇹🇼"),
  L("hr", "Croatian", "🇭🇷"),
  L("cs", "Czech", "🇨🇿"),
  L("da", "Danish", "🇩🇰"),
  L("nl", "Dutch", "🇳🇱"),
  L("en", "English", "🇬🇧", { bcp47: "en-US", core: true }),
  L("et", "Estonian", "🇪🇪"),
  L("fi", "Finnish", "🇫🇮"),
  L("fr", "French", "🇫🇷"),
  L("fr-CA", "French (Canada)", "🇨🇦"),
  L("gl", "Galician", "🌐"),
  L("ka", "Georgian", "🇬🇪"),
  L("de", "German", "🇩🇪"),
  L("el", "Greek", "🇬🇷"),
  L("gu", "Gujarati", "🇮🇳", { bcp47: "gu-IN", core: true }),
  L("he", "Hebrew", "🇮🇱"),
  L("hi", "Hindi", "🇮🇳", { bcp47: "hi-IN", core: true }),
  L("hu", "Hungarian", "🇭🇺"),
  L("is", "Icelandic", "🇮🇸"),
  L("id", "Indonesian", "🇮🇩"),
  L("it", "Italian", "🇮🇹"),
  L("ja", "Japanese", "🇯🇵"),
  L("jv", "Javanese", "🇮🇩"),
  L("kn", "Kannada", "🇮🇳"),
  L("km", "Khmer", "🇰🇭"),
  L("ko", "Korean", "🇰🇷"),
  L("lo", "Lao", "🇱🇦"),
  L("lv", "Latvian", "🇱🇻"),
  L("lt", "Lithuanian", "🇱🇹"),
  L("mk", "Macedonian", "🇲🇰"),
  L("ms", "Malay", "🇲🇾"),
  L("ml", "Malayalam", "🇮🇳"),
  L("mr", "Marathi", "🇮🇳"),
  L("mn", "Mongolian", "🇲🇳"),
  L("ne", "Nepali", "🇳🇵"),
  L("no", "Norwegian", "🇳🇴"),
  L("fa", "Persian", "🇮🇷"),
  L("pl", "Polish", "🇵🇱"),
  L("pt", "Portuguese", "🇵🇹"),
  L("pt-BR", "Portuguese (Brazil)", "🇧🇷"),
  L("pa", "Punjabi (Gurmukhi)", "🇮🇳", { bcp47: "pa-Guru" }),
  L("ro", "Romanian", "🇷🇴"),
  L("ru", "Russian", "🇷🇺"),
  L("sr", "Serbian", "🇷🇸"),
  L("si", "Sinhala", "🇱🇰"),
  L("sk", "Slovak", "🇸🇰"),
  L("sl", "Slovenian", "🇸🇮"),
  L("es", "Spanish", "🇪🇸"),
  L("su", "Sundanese", "🇮🇩"),
  L("sw", "Swahili", "🇰🇪"),
  L("sv", "Swedish", "🇸🇪"),
  L("tl", "Tagalog", "🇵🇭"),
  L("ta", "Tamil", "🇮🇳"),
  L("te", "Telugu", "🇮🇳", { bcp47: "te-IN", core: true }),
  L("th", "Thai", "🇹🇭"),
  L("tr", "Turkish", "🇹🇷"),
  L("uk", "Ukrainian", "🇺🇦"),
  L("ur", "Urdu", "🇵🇰"),
  L("uz", "Uzbek", "🇺🇿"),
  L("vi", "Vietnamese", "🇻🇳"),
  L("zu", "Zulu", "🇿🇦"),
];

const BY_CODE = new Map(JUSTTALK_LANGUAGES.map((l) => [l.code, l]));

export function justTalkLanguage(code: string | null | undefined): JustTalkLanguage | null {
  if (!code) return null;
  return BY_CODE.get(code) ?? null;
}

export function isJustTalkLanguageCode(code: string | null | undefined): boolean {
  return !!code && BY_CODE.has(code);
}

/** The core `Lang` for a catalogue code, or null for the 69
 * Gemini-Live-Translate-only languages. */
export function coreLangForCode(code: string | null | undefined): Lang | null {
  const l = justTalkLanguage(code);
  return l && l.core ? (l.code as Lang) : null;
}

export function isCoreLanguageCode(code: string | null | undefined): boolean {
  return coreLangForCode(code) !== null;
}

/** Searchable-dropdown filter: name or code, case-insensitive,
 * prefix matches first. Empty query returns the full list. */
export function searchJustTalkLanguages(query: string): JustTalkLanguage[] {
  const q = query.trim().toLowerCase();
  if (!q) return JUSTTALK_LANGUAGES;
  const starts: JustTalkLanguage[] = [];
  const contains: JustTalkLanguage[] = [];
  for (const l of JUSTTALK_LANGUAGES) {
    const name = l.name.toLowerCase();
    if (name.startsWith(q) || l.code.toLowerCase() === q) starts.push(l);
    else if (name.includes(q) || l.code.toLowerCase().includes(q)) contains.push(l);
  }
  return [...starts, ...contains];
}

/** Short engine label shown in the dropdowns — never implies
 * backup-engine support a non-core language does not have. */
export function languageEngineLabel(l: JustTalkLanguage): string {
  return l.core ? "All engines" : "Gemini Live Translate";
}
