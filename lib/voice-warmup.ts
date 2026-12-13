/**
 * Speech-synthesis voice warm-up (Dec 3, 2026 — voice-pick lag fix).
 *
 * On iOS Safari, speechSynthesis.getVoices() returns an EMPTY list
 * until the voices finish loading asynchronously (voiceschanged).
 * Every speak path in the app called getVoices() synchronously at
 * speak time, so the first voice-over / tap-to-hear after load
 * found no matching voice and fell back to the browser default —
 * or, when a voice was picked, the pick only took effect after the
 * list happened to load. The fix: warm the list up ONCE at app
 * start (and again on the first user gesture, which is what
 * unlocks voice loading on iOS), cache it when voiceschanged
 * fires, and let every speak path pick from the cache. A pick
 * then applies instantly — no load, no delay before the new
 * voice speaks.
 */

let cachedVoices: SpeechSynthesisVoice[] | null = null;
let listenerAttached = false;

function loadVoices(): void {
  try {
    if (typeof window === "undefined" || !window.speechSynthesis) return;
    const list = window.speechSynthesis.getVoices();
    if (list.length > 0) cachedVoices = list;
  } catch {
    /* synthesis unavailable — callers fall back to the default voice */
  }
}

/** Start loading the voice list (idempotent). Call at app start
 * and again on the first user gesture. */
export function warmUpVoices(): void {
  try {
    if (typeof window === "undefined" || !window.speechSynthesis) return;
    loadVoices();
    if (!listenerAttached) {
      listenerAttached = true;
      try {
        window.speechSynthesis.addEventListener("voiceschanged", loadVoices);
      } catch {
        /* older WebKit without addEventListener on speechSynthesis */
        try {
          (window.speechSynthesis as unknown as { onvoiceschanged?: (() => void) | null }).onvoiceschanged =
            loadVoices;
        } catch {
          /* no voiceschanged support — getVoices() is polled by pickers */
        }
      }
    }
  } catch {
    /* synthesis unavailable */
  }
}

function liveVoiceList(): SpeechSynthesisVoice[] {
  if (cachedVoices && cachedVoices.length > 0) return cachedVoices;
  try {
    if (typeof window !== "undefined" && window.speechSynthesis) {
      const list = window.speechSynthesis.getVoices();
      if (list.length > 0) {
        cachedVoices = list;
        return list;
      }
    }
  } catch {
    /* synthesis unavailable */
  }
  return [];
}

/**
 * Pick a voice for a BCP-47 language tag — same matching as the
 * speak paths used before (exact region match first, then the
 * bare language), but from the warmed-up cache so the pick is
 * instant instead of racing the async voice load. Returns null
 * when no voice matches (caller uses the browser default).
 *
 * Dec 4: within each match group prefer a natural-sounding voice
 * ("Natural" / "Neural" / "Enhanced" / Google) — the first match
 * in the list can be a legacy robotic voice while a natural one
 * sits further down. iOS system voices carry no such marker, so
 * the pick falls through to first match there, unchanged.
 */
export function pickVoiceForLang(bcp47: string): SpeechSynthesisVoice | null {
  try {
    const prefix = (bcp47 ?? "").split("-")[0].toLowerCase();
    if (!prefix) return null;
    const voices = liveVoiceList();
    const langOf = (v: SpeechSynthesisVoice) => (v.lang ?? "").toLowerCase();
    const natural = (list: SpeechSynthesisVoice[]) =>
      list.find((v) => /natural|neural|enhanced|google/i.test(v.name ?? "")) ?? list[0];
    const region = voices.filter((v) => langOf(v).startsWith(prefix + "-"));
    if (region.length > 0) return natural(region) ?? null;
    const bare = voices.filter((v) => langOf(v) === prefix);
    if (bare.length > 0) return natural(bare) ?? null;
    return null;
  } catch {
    return null;
  }
}

/** Distinct device-TTS pitch per speaker (Dec 13 preset-voice
 * rule): conference fan-out voices through speechSynthesis,
 * which has one voice per language — a small deterministic
 * pitch offset per speaker lets listeners tell speakers apart
 * without cloning anyone. 0.9 / 1.0 / 1.1 by speaker-id hash. */
export function pitchForSpeaker(speakerKey: string): number {
  let hash = 0;
  for (let i = 0; i < speakerKey.length; i++) {
    hash = (hash * 31 + speakerKey.charCodeAt(i)) >>> 0;
  }
  return [0.9, 1, 1.1][hash % 3];
}
