/**
 * Bidirectional-text fix for RTL output.
 *
 * A subtitle line has no `dir` attribute. Two things go wrong in players:
 *  1. **Base direction.** VLC, and the ASS renderer in mpv, ffmpeg and others,
 *     lay every line out left-to-right unless told otherwise. A final `.` or `!`
 *     then lands at the start, and a dialogue dash at the end. Players that do
 *     detect the direction get it wrong when the line starts with a Latin run.
 *  2. **Run placement.** Weaker bidi engines reorder Latin/number runs (names,
 *     `Nf3`, `e2-e4`) around the surrounding Arabic and its commas.
 *
 * Fix: wrap each rendered line in a RIGHT-TO-LEFT EMBEDDING (`U+202B` RLE …
 * `U+202C` PDF), which forces RTL base direction, and pin each Latin run inside a
 * LEFT-TO-RIGHT EMBEDDING (`U+202A` LRE … PDF) so it stays an internally-LTR unit
 * that can't merge with its neighbours.
 *
 * Tags around a line stay outside the marks: ASS renderers work out direction
 * separately for each stretch between tags, so a mark before `{\i1}` does nothing.
 * The order of those stretches is set when an ASS file is written (`ass.ts`).
 *
 * Why the *legacy* embedding controls and not the newer isolates (`U+2066`…):
 * tested live in VLC and MPC-HC, the isolates either get stripped (order still
 * wrong) or drawn as visible boxes. RLE/LRE/PDF are Unicode 3.0 and honoured by
 * those players' renderers. This matches what Subtitle Edit's "Fix RTL via
 * Unicode control characters" does.
 *
 * Everything is idempotent: any directional controls we (or an older version)
 * added are stripped first.
 */

import { BIDI_CONTROLS, LINE_BREAK, maskTags, restoreTags, tokenRe } from "../subtitle/tags";

/** RIGHT-TO-LEFT EMBEDDING — forces RTL base direction for a line. */
export const RLE = "\u202B";
/** LEFT-TO-RIGHT EMBEDDING — pins a Latin run as internally LTR. */
export const LRE = "\u202A";
/** POP DIRECTIONAL FORMATTING — closes an RLE or LRE. */
export const PDF = "\u202C";

/**
 * A maximal LTR run: alphanumeric groups joined by single in-word separators
 * (space, apostrophe, dot, underscore, slash, hyphen). Separators only sit
 * *between* groups, so a match never has a leading/trailing separator.
 */
const LTR_RUN = /[A-Za-z0-9]+(?:[ '._/-][A-Za-z0-9]+)*/g;

/** A run is only worth pinning if it actually contains a Latin letter. */
const HAS_LATIN = /[A-Za-z]/;

/** A masked token whose original is a hard/soft line break (new bidi paragraph). */
const BREAK = new RegExp(`^(?:${LINE_BREAK.source})$`);

/** Pin each Latin-letter run inside an LTR embedding (`LRE…PDF`). */
export function embedLtrRuns(text: string): string {
  return text.replace(LTR_RUN, (run) => (HAS_LATIN.test(run) ? `${LRE}${run}${PDF}` : run));
}

/** Tokens and spaces around a line's text. */
const AROUND = /^((?:⟦\d+⟧|\s)*)(.*?)((?:⟦\d+⟧|\s)*)$/s;

/**
 * Fix one rendered line (may contain inline `⟦n⟧` markup tokens, but no line
 * breaks): an RTL embedding around its text, an LTR one around each Latin run.
 * Idempotent.
 */
export function fixRtlLine(line: string): string {
  const [, lead, text, tail] = AROUND.exec(line.replace(BIDI_CONTROLS, ""))!;
  return text ? `${lead}${RLE}${embedLtrRuns(text)}${PDF}${tail}` : lead + tail;
}

/**
 * Apply the RTL bidi fix to a MASKED translation. Operates on the masked form
 * (markup is still `⟦n⟧` tokens) so Latin letters inside restored tags such as
 * `<i>` or `\N` are never treated as text. `map` is the engine's token map, used
 * to recognise which tokens are line breaks: the fix is applied per *visual
 * line*, since a renderer re-detects direction after every hard break and an
 * embedding must not span one. Idempotent.
 */
export function fixRtlMasked(masked: string, map: string[]): string {
  let out = "";
  let line = "";
  let last = 0;
  for (const m of masked.matchAll(tokenRe())) {
    if (BREAK.test(map[Number(m[1])] ?? "")) {
      line += masked.slice(last, m.index);
      out += fixRtlLine(line) + m[0]; // keep the break token outside the embedding
      line = "";
      last = m.index + m[0].length;
    }
    // non-break tokens stay inline; they're swept into `line` at the next break.
  }
  line += masked.slice(last);
  return out + fixRtlLine(line);
}

/** The same fix for text with its real tags, such as a line the user edited. */
export function fixRtlText(text: string): string {
  const { masked, map } = maskTags(text);
  return restoreTags(fixRtlMasked(masked, map), map);
}
