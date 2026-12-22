/**
 * Glossary / terminology list.
 *
 * The user types free-text term mappings, one per line, in a settings box:
 *
 *     grandmaster = أستاذ كبير
 *     Nf3 => ن ف٣        (also ->, → or a tab, as pasted from a spreadsheet)
 *     # comments and blank lines are ignored
 *
 * Parsed entries are injected into the system prompt (`buildSystemPrompt`) so
 * the model renders specific terms/names consistently. Stored as plain text in
 * settings; this module is the single parser.
 */

export interface GlossaryEntry {
  /** Term as it appears in the source (matched case-insensitively by the model). */
  source: string;
  /** Required rendering in the target language. */
  target: string;
}

// Source, a separator, then the target. Non-greedy left side so we split on the
// FIRST separator and let the target keep any later one.
const LINE_RE = /^(.*?)\s*(?:=>|->|→|=|\t)\s*(.*)$/;

/** Lines that are meant as a term: not blank, not a comment. */
const termLines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

export function parseGlossary(text: string): GlossaryEntry[] {
  const out: GlossaryEntry[] = [];
  for (const line of termLines(text)) {
    const m = LINE_RE.exec(line);
    if (!m) continue;
    const source = m[1].trim();
    const target = m[2].trim();
    if (!source || !target) continue;
    out.push({ source, target });
  }
  return out;
}

/** "3 term(s), 1 line(s) ignored", or "" for an empty glossary. */
export function describeGlossary(text: string): string {
  const terms = parseGlossary(text).length;
  const ignored = termLines(text).length - terms;
  if (!terms && !ignored) return "";
  return `${terms} term(s)${ignored ? `, ${ignored} line(s) ignored: write "term = translation"` : ""}`;
}
