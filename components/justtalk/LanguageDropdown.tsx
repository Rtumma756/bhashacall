"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  justTalkLanguage,
  languageEngineLabel,
  searchJustTalkLanguages,
} from "@/lib/justtalk-languages";

/**
 * Searchable language dropdown over the 73 Gemini Live Translate
 * languages (lib/justtalk-languages.ts). Used for Your Language,
 * Their Language, and the joiner screen's "more languages".
 *
 * Honesty: every option carries its engine label — the core four
 * (Hindi/Telugu/Gujarati/English) say "All engines", the other 69
 * say "Gemini Live Translate" (they have no backup-engine path).
 */
export function LanguageDropdown({
  label,
  value,
  onPick,
  testIdPrefix,
  optionTestId,
  align = "left",
}: {
  label: string;
  /** Selected catalogue code, e.g. "en", "te", "fr-CA". */
  value: string;
  onPick: (code: string) => void;
  testIdPrefix: string;
  /** Option testid builder; defaults to `${testIdPrefix}-${code}`.
   * The home Your-Language menu passes `lang-${code}` so the
   * regression suite's existing lang-hi / lang-te / … ids keep
   * working. */
  optionTestId?: (code: string) => string;
  align?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const selected = justTalkLanguage(value);
  const results = useMemo(() => searchJustTalkLanguages(query), [query]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const t = window.setTimeout(() => searchRef.current?.focus(), 30);
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const optId = optionTestId ?? ((code: string) => `${testIdPrefix}-${code}`);

  return (
    <div className="jt-langdrop" ref={rootRef}>
      <span className="jt-langdrop-label" id={`${testIdPrefix}-label`}>
        {label}
      </span>
      <button
        type="button"
        className="jt-langdrop-btn"
        data-testid={`${testIdPrefix}-btn`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-labelledby={`${testIdPrefix}-label`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="jt-langdrop-flag" aria-hidden="true">
          {selected?.flag ?? "🌐"}
        </span>
        <span className="jt-langdrop-name">{selected?.name ?? value}</span>
        <span className="jt-langdrop-chevron" aria-hidden="true">
          ⌄
        </span>
      </button>
      {open && (
        <div
          className={`jt-langdrop-menu jt-langdrop-menu-${align}`}
          role="listbox"
          aria-label={label}
          data-testid={`${testIdPrefix}-menu`}
        >
          <input
            ref={searchRef}
            type="search"
            className="jt-langdrop-search"
            data-testid={`${testIdPrefix}-search`}
            placeholder="Search 73 languages…"
            aria-label={`Search ${label}`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="jt-langdrop-list">
            {results.length === 0 && (
              <div className="jt-langdrop-empty" data-testid={`${testIdPrefix}-empty`}>
                No language matches “{query}”.
              </div>
            )}
            {results.map((l) => (
              <button
                key={l.code}
                type="button"
                role="option"
                aria-selected={l.code === value}
                data-testid={optId(l.code)}
                className={`jt-langdrop-option${l.code === value ? " jt-langdrop-option-selected" : ""}`}
                onClick={() => {
                  onPick(l.code);
                  setOpen(false);
                }}
              >
                <span aria-hidden="true">{l.flag}</span>
                <span className="jt-langdrop-option-name">{l.name}</span>
                <span
                  className={`jt-langdrop-chip${l.core ? " jt-langdrop-chip-core" : ""}`}
                >
                  {languageEngineLabel(l)}
                </span>
              </button>
            ))}
          </div>
          <div className="jt-langdrop-foot">
            Hindi, Telugu, Gujarati &amp; English run on every engine. The
            other 69 run on Gemini Live Translate.
          </div>
        </div>
      )}
    </div>
  );
}
