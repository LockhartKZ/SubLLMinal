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

/** Replace `find` in the words of a line, never inside its tags. */
export function replaceInText(text: string, find: string, by: string): { text: string; count: number } {
  const { masked, map } = maskTags(text);
  let count = 0;
  const parts = masked.split(/(⟦\d+⟧)/).map((part, i) => {
    if (i % 2) return map[Number(part.slice(1, -1))];
    const pieces = part.split(find);
    count += pieces.length - 1;
    return pieces.join(by);
  });
  return { text: parts.join(""), count };
}

/** Token numbers in the order they appear. */
export function tokenIds(masked: string): number[] {
  return [...masked.matchAll(tokenRe())].map((m) => Number(m[1]));
}

/** True when two masked strings contain exactly the same tokens, in any order. */
export function sameTokens(a: string, b: string): boolean {
  const sorted = (s: string) => tokenIds(s).sort((x, y) => x - y).join();
  return sorted(a) === sorted(b);
}

/** Opening tag -> closing tag, as token numbers: `<i>…</i>`, `{\i1}…{\i0}`. */
function tagPairs(map: string[]): Map<number, number> {
  const open = new Map<string, number[]>();
  const pairs = new Map<number, number>();
  map.forEach((tag, i) => {
    const html = /^<(\/?)([a-z]+)/i.exec(tag);
    const ass = /^\{.*?\\([ibus])(?![a-z])(\d*)/i.exec(tag);
    const name = (html?.[2] ?? ass?.[1])?.toLowerCase();
    if (!name) return;
    if (html ? !html[1] : Number(ass![2])) {
      open.set(name, [...(open.get(name) ?? []), i]);
      return;
    }
    const opener = open.get(name)?.pop();
    if (opener !== undefined) pairs.set(opener, i);
  });
  return pairs;
}

/**
 * Whether tokens in this order still style the right words: each closing tag
 * after its opening tag, and other ASS overrides (colour, font…) in sequence.
 */
function isSafeOrder(ids: number[], map: string[]): boolean {
  const pairs = tagPairs(map);
  const paired = new Set([...pairs].flat());
  const overrides = ids.filter((id) => map[id]?.startsWith("{") && !paired.has(id));
  return (
    overrides.every((id, i) => i === 0 || overrides[i - 1] < id) &&
    [...pairs].every(([o, c]) => !ids.includes(o) || !ids.includes(c) || ids.indexOf(o) < ids.indexOf(c))
  );
}

/**
 * Whether `candidate` carries the source's tokens usably. `strict` wants the
 * source's order; otherwise another order will do if it is safe, because word
 * order differs between languages.
 */
export function tagsIntact(source: string, candidate: string, map: string[], strict: boolean): boolean {
  const ids = tokenIds(candidate);
  if (tokenIds(source).join() === ids.join()) return true;
  return !strict && sameTokens(source, candidate) && isSafeOrder(ids, map);
}

/** Scripts written without spaces, where a line may break between any two letters. */
const UNSPACED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}]/u;

/**
 * Give a translation back the tokens it lost, as close to where the source had
 * them as can be told: around the text for tags that wrapped it, otherwise at
 * the space nearest the same relative position. A pair around some words in the
 * middle is dropped, because there is no telling which words it belongs to now.
 */
export function reconcileTokens(source: string, candidate: string, map: string[] = []): string {
  const want = tokenIds(source);
  const pairs = tagPairs(map);
  const closers = new Set(pairs.values());
  const isBreak = (id: number) => new RegExp(`^(?:${LINE_BREAK.source})$`).test(map[id] ?? "");

  let kept = new Set<number>();
  let text = candidate
    .split(/(⟦\d+⟧)/)
    .map((part, i) => {
      if (i % 2 === 0) return part.replace(/\[\[\d+\]\]|⟦\s*\d*|\d*\s*⟧/g, ""); // damaged markers
      const id = Number(part.slice(1, -1));
      if (!want.includes(id) || kept.has(id)) return "";
      kept.add(id);
      return part;
    })
    .join("");
  if (!isSafeOrder(tokenIds(text), map)) {
    text = text.replace(tokenRe(), "");
    kept = new Set();
  }
  text = text.replace(/ {2,}/g, " ").trim();

  const plain = (s: string) => s.replace(tokenRe(), "").trim();
  const total = plain(source).length || 1;
  const sourceAt = (id: number) => source.indexOf(`⟦${id}⟧`);
  /** Visible characters before a token in the source. */
  const lead = (id: number) => plain(source.slice(0, sourceAt(id))).length;
  const inMiddle = (id: number) => lead(id) > 0 && plain(source.slice(sourceAt(id))).length > 0;
  const missing = new Set(want.filter((id) => !kept.has(id) && map[id] !== "\\h"));
  for (const [o, c] of pairs) {
    if (missing.has(o) && missing.has(c) && inMiddle(o) && inMiddle(c)) {
      missing.delete(o);
      missing.delete(c);
    }
  }

  const insert = (at: number, id: number) => (text = `${text.slice(0, at)}⟦${id}⟧${text.slice(at)}`);
  for (const id of missing) {
    const token = `⟦${id}⟧`;
    const [prev, next] = [want[want.indexOf(id) - 1], want[want.indexOf(id) + 1]].map((n) => `⟦${n}⟧`);
    if (source.includes(prev + token) && text.includes(prev)) insert(text.indexOf(prev) + prev.length, id);
    else if (source.includes(token + next) && text.includes(next)) insert(text.indexOf(next), id);
    else if (lead(id) === 0) insert(0, id);
    else if (!inMiddle(id)) insert(text.length, id);
    else {
      const target = (lead(id) / total) * plain(text).length;
      const distance = (at: number) => Math.abs(plain(text.slice(0, at)).length - target);
      const nearest = (at: number[]) => at.sort((a, b) => distance(a) - distance(b))[0];
      const space = nearest([...text.matchAll(/ /g)].map((m) => m.index));
      if (space !== undefined) {
        // An opening tag goes after the space (and any tag already there).
        const after = space + 1 + /^(?:⟦\d+⟧)*/.exec(text.slice(space + 1))![0].length;
        insert(isBreak(id) || closers.has(id) ? space : after, id);
      } else if (!isBreak(id)) insert(closers.has(id) ? text.length : 0, id);
      else if (UNSPACED.test(text)) insert(nearest([...text.matchAll(/(?!\d*⟧)/gu)].map((m) => m.index)), id);
    }
    if (isBreak(id)) text = text.replace(new RegExp(` ?${token} ?`), token);
  }
  // A pair that ended up reversed, or half of one, would style the wrong words.
  for (const [o, c] of pairs) {
    const [from, to] = [text.indexOf(`⟦${o}⟧`), text.indexOf(`⟦${c}⟧`)];
    if (from < 0 || to < from) {
      text = text.replace(`⟦${o}⟧`, "").replace(`⟦${c}⟧`, "");
    }
  }
  return text;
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

/** Whether a line has anything for a model to translate. */
export function isTranslatable(source: string): boolean {
  return hasTranslatableText(maskTags(source).masked) && !isDrawingOrKaraoke(source);
}

/** ASS vector shapes (`\p1`) and karaoke syllables (`\k20`): no model can translate these. */
export function isDrawingOrKaraoke(text: string): boolean {
  return /\{[^}]*\\(?:p[1-9]|[kK][fot]?\d)/.test(text);
}
