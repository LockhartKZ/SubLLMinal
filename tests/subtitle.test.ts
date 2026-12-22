import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseSrt } from "../src/lib/subtitle/srt";
import { parseAss } from "../src/lib/subtitle/ass";
import { fixRtlText } from "../src/lib/translate/bidi";
import {
  maskTags,
  restoreTags,
  sameTokens,
  tokenIds,
  stripTokens,
  hasTranslatableText,
} from "../src/lib/subtitle/tags";

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");
}

describe("srt", () => {
  it("round-trips an unchanged file byte-for-byte", () => {
    const src = fixture("sample.srt");
    expect(parseSrt(src).serialize()).toBe(src);
  });

  it("extracts cue text without timing/index", () => {
    const p = parseSrt(fixture("sample.srt"));
    expect(p.cues.length).toBe(3);
    expect(p.cues[0].text).toBe("Hello, world!");
    expect(p.cues[1].text).toContain("Second line here.");
    expect(p.cues[2].text).toBe("♪");
  });

  it("reads timing metadata in milliseconds", () => {
    const p = parseSrt(fixture("sample.srt"));
    expect(p.cues[0].start).toBe(1000);
    expect(p.cues[0].end).toBe(4000);
    expect(p.cues[1].start).toBe(5000);
    expect(p.cues[1].end).toBe(8500);
  });

  it("applies translations while keeping timing", () => {
    const p = parseSrt(fixture("sample.srt"));
    p.cues[0].text = "Hola, mundo!";
    const out = p.serialize();
    expect(out).toContain("Hola, mundo!");
    expect(out).toContain("00:00:01,000 --> 00:00:04,000");
  });
});

/** What a translated file looks like when it is opened again. */
const reread = (p: ReturnType<typeof parseSrt>) => parseSrt(p.serialize()).cues.map((c) => c.text);
const T = (n: number) => `00:00:0${n},000 --> 00:00:0${n + 1},000`;

describe("srt variants", () => {
  const lineOf = (s: string) => s.split("\n");
  const usual = `1\n${T(1)}\nHello\nthere\n\n2\n${T(2)}\nBye\n`;
  it.each([
    ["a blank line at the end", `${usual}\n`, ["Hello\nthere", "Bye"]],
    ["no line ending at the end", usual.trimEnd(), ["Hello\nthere", "Bye"]],
    ["two blank lines between cues", usual.replace("\n\n", "\n\n\n"), ["Hello\nthere", "Bye"]],
    ["a separator line with a space", usual.replace("\n\n", "\n \n"), ["Hello\nthere", "Bye"]],
    ["a blank line first", `\n${usual}`, ["Hello\nthere", "Bye"]],
    ["no cue numbers", `${T(1)}\nHello\n\n${T(2)}\nBye\nnow\n`, ["Hello", "Bye\nnow"]],
    ["a blank line inside a cue", `1\n${T(1)}\nHello\n\nsecond half\n\n2\n${T(2)}\nBye\n`, ["Hello\n\nsecond half", "Bye"]],
    ["no blank line between cues", `1\n${T(1)}\nHello\n2\n${T(2)}\nBye`, ["Hello", "Bye"]],
    ["an empty cue", `1\n${T(1)}\n\n2\n${T(2)}\nBye\n`, ["", "Bye"]],
    ["a number as text", `1\n${T(1)}\n1984\n\n2\n${T(2)}\n1985\n`, ["1984", "1985"]],
    ["a blank line after the number", `1\n\n${T(1)}\nHello\n\n2\n\n${T(2)}\nBye\n`, ["Hello", "Bye"]],
    ["blank lines around the number of an empty cue", `1\n\n${T(1)}\n\n2\n \n\n${T(2)}\nBye\n`, ["", "Bye"]],
    ["a number as text, and no cue numbers", `${T(1)}\n1984\n\n${T(2)}\nIn\n1985\n\n${T(3)}\nBye\n`, ["1984", "In\n1985", "Bye"]],
    ["an arrow in the text", `1\n${T(1)}\nA --> B\n\n2\n${T(2)}\nBye\n`, ["A --> B", "Bye"]],
    ["position data after the time", `1\n${T(1)} X1:40 X2:600\nHello\n\n2\n${T(2)}\nBye\n`, ["Hello", "Bye"]],
    ["Windows line endings", usual.replace(/\n/g, "\r\n"), ["Hello\nthere", "Bye"]],
    ["old Mac line endings", usual.replace(/\n/g, "\r"), ["Hello\nthere", "Bye"]],
    ["doubled line endings", usual.replace(/\n/g, "\r\r\n"), ["Hello\nthere", "Bye"]],
    ["mixed line endings", usual.replace("\n\n", "\r\n\r\n"), ["Hello\nthere", "Bye"]],
    ["nothing", "", []],
    ["no cues", "just\n\ntext", []],
  ])("%s", (_name, input, texts) => {
    const p = parseSrt(input);
    expect(p.cues.map((c) => c.text)).toEqual(texts);
    expect(p.serialize()).toBe(input);

    // Translated: the same cues and times come back.
    p.cues.forEach((c, i) => (c.text = `T${i}`));
    expect(reread(p)).toEqual(texts.map((_, i) => `T${i}`));
    expect(p.serialize().match(/-->/g)?.length ?? 0).toBe(input.match(/:\d\d,\d+ -->/g)?.length ?? 0);
  });

  it("changes nothing but the text of a translated cue", () => {
    const input = `\r\n1\r\n${T(1)}\r\nHello\r\nthere\r\n \r\n\r\n2\r\n${T(2)}\r\nBye\r\n\r\n`;
    const p = parseSrt(input);
    p.cues[0].text = "Bonjour\ntoi";
    expect(p.serialize()).toBe(input.replace("Hello\r\nthere", "Bonjour\r\ntoi"));
  });

  it.each(["\nBonjour toi", "Bonjour\n\ntoi", "Bonjour\n \ntoi\n"])(
    "never writes an empty line inside a cue: %j",
    (text) => {
      const p = parseSrt(usual);
      p.cues[0].text = text;
      expect(reread(p)).toEqual([lineOf(text).filter((l) => l.trim()).join("\n"), "Bye"]);
    },
  );

  it("can empty a cue, and fill an empty one", () => {
    const p = parseSrt(`1\n${T(1)}\n\n2\n${T(2)}\nBye\n`);
    p.cues[0].text = "Bonjour";
    p.cues[1].text = "";
    expect(p.serialize()).toBe(`1\n${T(1)}\nBonjour\n\n2\n${T(2)}\n`);
  });
});

describe("ass line endings", () => {
  const src = `${fixture("sample.ass")}\n\n`;
  it.each([["\r\n"], ["\r"], ["\r\r\n"]])("%j: same cues, same bytes", (eol) => {
    const input = src.replace(/\n/g, eol);
    const p = parseAss(input);
    expect(p.cues.map((c) => c.text)).toEqual(parseAss(src).cues.map((c) => c.text));
    expect(p.serialize()).toBe(input);
  });
  it("mixed", () => {
    const input = src.replace("\n", "\r\n");
    expect(parseAss(input).serialize()).toBe(input);
  });
});

describe("ass", () => {
  it("round-trips an unchanged file byte-for-byte", () => {
    const src = fixture("sample.ass");
    expect(parseAss(src).serialize()).toBe(src);
  });

  it("captures only Dialogue text and skips Comment lines", () => {
    const p = parseAss(fixture("sample.ass"));
    expect(p.cues.length).toBe(2);
    expect(p.cues[0].text).toBe("Hello, world!");
    expect(p.cues[1].text).toContain("{\\i1}");
    expect(p.cues[1].text).toContain("\\N");
  });

  it("reads timing metadata in milliseconds", () => {
    const p = parseAss(fixture("sample.ass"));
    expect(p.cues[0].start).toBe(1000);
    expect(p.cues[0].end).toBe(4000);
    expect(p.cues[1].start).toBe(5000);
    expect(p.cues[1].end).toBe(8500);
  });

  it("writes a line break typed by the user as \\N", () => {
    const p = parseAss(fixture("sample.ass"));
    p.cues[0].text = "Bonjour\ntoi";
    expect(parseAss(p.serialize()).cues.map((c) => c.text)).toEqual(["Bonjour\\Ntoi", p.cues[1].text]);
  });

  it("asks players to order a right-to-left line as a whole, once, and only when it changed", () => {
    const line = (text: string) => `[Events]\nFormat: Start, End, Text\nDialogue: 0:00:01.00,0:00:02.00,${text}\n`;
    const p = parseAss(line("He said {\\i1}yes{\\i0}."));
    p.cues[0].text = fixRtlText("قال {\\i1}نعم{\\i0}.");
    const saved = p.serialize();
    expect(saved).toBe(line(`${p.cues[0].text}{\\fe-1}`));

    const again = parseAss(saved);
    expect(again.serialize()).toBe(saved);
    again.cues[0].text = fixRtlText(again.cues[0].text.replace("نعم", "لا"));
    expect(again.serialize()).toBe(saved.replace("نعم", "لا"));

    const older = line(p.cues[0].text); // a file with our marks, from before
    expect(parseAss(older).serialize()).toBe(older);
    p.cues[0].text = "Il a dit {\\i1}oui{\\i0}.";
    expect(p.serialize()).toBe(line(p.cues[0].text));
  });

  it("keeps headers/styles/comments after translation", () => {
    const p = parseAss(fixture("sample.ass"));
    p.cues[0].text = "Hola, mundo!";
    const out = p.serialize();
    expect(out).toContain("Hola, mundo!");
    expect(out).toContain("must not be translated");
    expect(out).toContain("[V4+ Styles]");
  });
});

describe("tags", () => {
  it("masks and restores ASS override tags and breaks", () => {
    const text = "{\\i1}Hello{\\i0} world\\Nsecond";
    const { masked, map } = maskTags(text);
    expect(hasTranslatableText(masked)).toBe(true);
    expect(masked).not.toContain("{");
    expect(masked).not.toContain("\\N");
    expect(restoreTags(masked, map)).toBe(text);
  });

  it("masks html-ish tags and real newlines", () => {
    const text = "This is <i>a test</i>\nsecond line";
    const { masked, map } = maskTags(text);
    expect(masked).not.toContain("<i>");
    expect(masked).not.toContain("\n");
    expect(restoreTags(masked, map)).toBe(text);
  });

  it("detects matching vs dropped token sets", () => {
    const masked = maskTags("{\\i1}Hi{\\i0}").masked; // ⟦0⟧Hi⟦1⟧
    const dropped = masked.replace("⟧Hi⟦1⟧", "⟧Hi"); // remove ⟦1⟧
    expect(tokenIds(masked)).toEqual([0, 1]);
    expect(sameTokens(masked, masked)).toBe(true);
    expect(sameTokens(masked, dropped)).toBe(false);
  });

  it("treats note-only text as non-translatable", () => {
    expect(hasTranslatableText(maskTags("♪").masked)).toBe(false);
  });

  it("strips tokens for building context", () => {
    const { masked } = maskTags("{\\i1}Hello{\\i0} world");
    expect(stripTokens(masked)).toBe("Hello world");
  });
});
