/**
 * Tag masking: before a line is sent to the LLM we replace every bit of
 * non-translatable markup with an opaque placeholder token (e.g. `⟦0⟧`), and
 * after translation we swap the tokens back. This is how "preserve all styling"
 * works — the model only ever sees and reorders the actual words.
 *
 * What gets masked:
 *  - ASS override blocks: `{\i1}`, `{\pos(...)}`, `{\c&H...&}`, …
 *  - ASS escapes: `\N` (hard break), `\n` (soft break), `\h` (hard space)
 *  - HTML/SRT inline tags: `<i>`, `</i>`, `<font color="...">`, …
 *  - real line breaks within a cue (so multi-line cues keep their structure)
 *
 * This module owns every pattern for tokens, markup and direction marks.
 */

/** The placeholder pattern. A new regex each time: a shared /g one keeps its position. */
export const tokenRe = (): RegExp => /⟦(\d+)⟧/g;

/** ASS override block: `{\i1}`, `{\pos(...)}`. */
const ASS_OVERRIDE = "\\{[^}]*\\}";
/** Real tags only: `x < 5 and y > 3` and `<< Previously on… >>` are dialogue. */
const HTML_TAG =
  "</?(?:[ibus]|em|strong|ruby|rt|br)\\s*/?>|</?(?:font|span)\\b[^<>\\n]*>|</?[cv](?:[.\\s][^<>\\n]*)?>";

/** Styling that is not shown as text. */
export const MARKUP = new RegExp(`${ASS_OVERRIDE}|${HTML_TAG}`, "gi");

/** A visual line break: ASS hard/soft, or a real one. */
export const LINE_BREAK = /\\N|\\n|\r\n|[\n\r\u2028\u2029]/;

/** Invisible direction marks, ours and any that were in the file. */
export const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

// Text that already looks like one of our own markers comes first, so it is
// put back like markup instead of being taken for a marker.
const MASK_RE = new RegExp(
  `⟦\\d+⟧|\\[\\[\\d+\\]\\]|${MARKUP.source}|\\\\h|${LINE_BREAK.source}`,
  "gi",
);

/** Any decimal digit (Arabic, Persian, Hindi…) as 0-9. */
function asciiDigit(digit: string): string {
  const cp = digit.codePointAt(0)!;
  const row = cp & ~0xf; // each script's digits start at …0 or …6
  return String(cp - (/\p{Nd}/u.test(String.fromCodePoint(row)) ? row : row + 6));
}

/** Undo what models do to `⟦n⟧` and `[[n]]`: local digits, spaces, wide brackets. */
export function normalizeMarkers(text: string): string {
  const ascii = (n: string) => n.replace(/\p{Nd}/gu, asciiDigit);
  return text
    .replace(/⟦\s*(\p{Nd}+)\s*⟧/gu, (_m, n: string) => `⟦${ascii(n)}⟧`)
    .replace(/[[［【]{2}\s*(\p{Nd}+)\s*[\]］】]{2}/gu, (_m, n: string) => `[[${ascii(n)}]]`);
}

export interface MaskResult {
  /** The text with markup replaced by `⟦i⟧` tokens. */
  masked: string;
  /** `map[i]` is the original substring that token `⟦i⟧` stands for. */
  map: string[];
}

export function maskTags(text: string): MaskResult {
  const map: string[] = [];
  const masked = text.replace(MASK_RE, (m) => {
    const i = map.length;
    map.push(m);
    return `⟦${i}⟧`;
  });
  return { masked, map };
}

export function restoreTags(masked: string, map: string[]): string {
  return masked.replace(tokenRe(), (_whole, n: string) => map[Number(n)] ?? "");
}

/** Sorted multiset of token indices present in a masked string. */
export function tokenIds(masked: string): number[] {
  const re = tokenRe();
  const ids: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) ids.push(Number(m[1]));
  return ids.sort((a, b) => a - b);
}

/** True when two masked strings contain exactly the same token multiset. */
export function sameTokens(a: string, b: string): boolean {
  const ai = tokenIds(a);
  const bi = tokenIds(b);
  if (ai.length !== bi.length) return false;
  return ai.every((v, i) => v === bi[i]);
}

/** Remove tokens entirely — used to build human-readable translation context. */
export function stripTokens(masked: string): string {
  return masked
    .replace(tokenRe(), " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** True if there is at least one letter (any script) worth translating. */
export function hasTranslatableText(masked: string): boolean {
  return /\p{L}/u.test(masked);
}
