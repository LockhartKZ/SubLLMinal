import { splitLines, type Cue, type ParsedSubtitle } from "./types";

/**
 * SubRip (.srt) parser/serializer.
 *
 * Cues are found by their `HH:MM:SS,mmm --> HH:MM:SS,mmm` line, not by position,
 * because real files miss numbers or blank lines, or have too many. A cue's text
 * runs from there to the next cue. Everything else (numbers, timing, the space
 * between cues) stays as it was in the file.
 */

const TIMING = /^\s*\d+\s*:[\d\s:.,]*-->\s*\d+\s*:/;
const NUMBER = /^\s*\d+\s*$/;

interface SrtBlock {
  cue: Cue;
  /** Position in `parts` of the timing line, and of the last line of text. */
  timing: number;
  last: number;
}

/** `HH:MM:SS,mmm` (or with a dot, or without hours) -> milliseconds. */
function parseSrtTime(t: string): number | undefined {
  const m = /(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})/.exec(t);
  if (!m) return undefined;
  return (
    Number(m[1] ?? 0) * 3_600_000 +
    Number(m[2]) * 60_000 +
    Number(m[3]) * 1_000 +
    Number(m[4].padEnd(3, "0"))
  );
}

export function parseSrt(input: string): ParsedSubtitle {
  const parts = splitLines(input);
  const timings: number[] = [];
  for (let i = 0; i < parts.length; i += 2) if (TIMING.test(parts[i])) timings.push(i);

  const blocks = timings.map((timing, n): SrtBlock => {
    const next = timings[n + 1];
    let last = next === undefined ? parts.length - 1 : next - 2;
    const skipBlankLines = () => {
      while (last > timing && !parts[last].trim()) last -= 2;
    };
    skipBlankLines();
    // The next cue starts at its number, when it has one: right above its time, or
    // with blank lines on both sides. Otherwise the digits belong to this text.
    const isNumber = next !== undefined && last > timing && NUMBER.test(parts[last]);
    if (isNumber && (last === next - 2 || !parts[last - 2].trim())) {
      last -= 2;
      skipBlankLines();
    }

    const lines: string[] = [];
    for (let i = timing + 2; i <= last; i += 2) lines.push(parts[i]);
    const text = lines.join("\n");
    const cue: Cue = { id: String(n), text, source: text };
    const [start, end] = parts[timing].split("-->").map(parseSrtTime);
    if (start !== undefined) cue.start = start;
    if (end !== undefined) cue.end = end;
    return { cue, timing, last };
  });

  return {
    format: "srt",
    cues: blocks.map((b) => b.cue),
    serialize(): string {
      const out = [...parts];
      for (const { cue, timing, last } of blocks) {
        if (cue.text === cue.source) continue;
        const eol = parts[timing + 1] ?? parts[1] ?? "\n";
        // An empty line would end the cue and hide the text after it.
        const lines = splitLines(cue.text).filter((line) => line.trim());
        out.fill("", timing + 1, last + 1);
        out[timing] += lines.map((line) => eol + line).join("");
      }
      return out.join("");
    },
  };
}
