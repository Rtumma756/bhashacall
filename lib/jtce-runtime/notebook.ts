/**
 * Memory notebook — names/terms/notes the user keeps on THIS phone
 * (localStorage only, user-visible panel, clear anytime). Entries
 * leave the phone only as a translation context hint attached to a
 * clause the user speaks; nothing is stored server-side by this
 * code. Pure helpers so storage/hint shaping is unit-testable.
 */
export type NotebookKind = "name" | "term" | "note";
export interface NotebookEntry {
  id: string;
  kind: NotebookKind;
  text: string;
  createdAt: number;
}
export const NOTEBOOK_STORAGE_KEY = "simple-notebook-v1";
export const NOTEBOOK_MAX_ENTRIES = 50;
export const NOTEBOOK_MAX_TEXT = 120;

export function addNotebookEntry(
  entries: NotebookEntry[], kind: NotebookKind, text: string,
  now = Date.now(), id = `${now.toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`,
): NotebookEntry[] {
  const clean = text.trim().slice(0, NOTEBOOK_MAX_TEXT);
  if (!clean) return entries;
  if (entries.some((e) => e.kind === kind && e.text.toLowerCase() === clean.toLowerCase()))
    return entries; // no duplicates
  return [...entries, { id, kind, text: clean, createdAt: now }]
    .slice(-NOTEBOOK_MAX_ENTRIES);
}
export const removeNotebookEntry = (entries: NotebookEntry[], id: string) =>
  entries.filter((e) => e.id !== id);

export function serializeNotebook(entries: NotebookEntry[]): string {
  return JSON.stringify(entries);
}
export function parseNotebook(raw: string | null): NotebookEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((e): e is NotebookEntry =>
      !!e && typeof e === "object"
      && typeof (e as NotebookEntry).id === "string"
      && ["name", "term", "note"].includes((e as NotebookEntry).kind)
      && typeof (e as NotebookEntry).text === "string"
      && !!(e as NotebookEntry).text.trim(),
    ).slice(-NOTEBOOK_MAX_ENTRIES);
  } catch { return []; }
}

/** Context hint lines for the translate provider. Bounded so a big
 *  notebook never blows the translate token budget. */
export function notebookContextHint(entries: NotebookEntry[], maxChars = 500): string[] {
  if (!entries.length) return [];
  const names = entries.filter((e) => e.kind === "name").map((e) => e.text);
  const terms = entries.filter((e) => e.kind === "term").map((e) => e.text);
  const notes = entries.filter((e) => e.kind === "note").map((e) => e.text);
  const parts: string[] = [];
  if (names.length) parts.push(`Names (keep exactly): ${names.join(", ")}`);
  if (terms.length) parts.push(`Terms (keep exactly): ${terms.join(", ")}`);
  if (notes.length) parts.push(`Context notes: ${notes.join("; ")}`);
  const hint = `[Notebook: ${parts.join(". ")}]`.slice(0, maxChars);
  return [hint];
}
