import { describe, it, expect } from "vitest";
import {
  BIDI_CONTROLS,
  hasTranslatableText,
  maskTags,
  normalizeMarkers,
  restoreTags,
} from "../src/lib/subtitle/tags";
import { visibleLines } from "../src/lib/subtitle/readability";

const roundTrip = (s: string) => {
  const { masked, map } = maskTags(s);
  return { masked, back: restoreTags(masked, map) };
};

describe("what counts as markup", () => {
  it.each([
    ["If x < 5 and y > 3", "If x < 5 and y > 3"],
    ["<< Previously on Lost >>", "<< Previously on Lost >>"],
    ["<Narrator> Once upon a time", "<Narrator> Once upon a time"],
    ["<i am here>", "<i am here>"],
    ['<font color="#fff">Hi</font>', "⟦0⟧Hi⟦1⟧"],
    ["<I>Hi</I><br/>there", "⟦0⟧Hi⟦1⟧⟦2⟧there"],
    ["<c.yellow>Hi</c> <v Bob>yo", "⟦0⟧Hi⟦1⟧ ⟦2⟧yo"],
    ["a\r\nb\rc\u2028d", "a⟦0⟧b⟦1⟧c⟦2⟧d"],
  ])("%j is sent as %j", (text, want) => {
    const { masked, back } = roundTrip(text);
    expect(masked).toBe(want);
    expect(back).toBe(text);
  });

  it("keeps <<…>> lines translatable and visible to the length check", () => {
    expect(hasTranslatableText(maskTags("<< Previously on Lost >>").masked)).toBe(true);
    expect(visibleLines("x < 5 and y > 3")).toEqual(["x < 5 and y > 3"]);
  });

  it("protects literal ⟦0⟧ and [[0]] in a subtitle", () => {
    for (const text of ["Press ⟦0⟧ now", "a ⟦0⟧ <i>b</i>", "see [[1]] there"]) {
      expect(roundTrip(text).back).toBe(text);
    }
    expect(roundTrip("Press ⟦7⟧ now").masked).toBe("Press ⟦0⟧ now");
  });
});

describe("normalizeMarkers", () => {
  it.each([
    ["⟦٠⟧مرحبا⟦١٢⟧", "⟦0⟧مرحبا⟦12⟧"],
    ["⟦۰⟧ ⟦ 3 ⟧", "⟦0⟧ ⟦3⟧"],
    ["[[ ٤ ]] x", "[[4]] x"],
    ["【【0】】x ［［१२］］", "[[0]]x [[12]]"],
    ["عام ٢٠٢٦ [music]", "عام ٢٠٢٦ [music]"],
  ])("%j -> %j", (raw, want) => expect(normalizeMarkers(raw)).toBe(want));
});

it("knows every direction mark, including the two overrides", () => {
  const marks = "\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069";
  expect(`a${marks}b`.replace(BIDI_CONTROLS, "")).toBe("ab");
});
