import { describe, it, expect } from "vitest";
import type { ChatBackend } from "../src/lib/llm/client";
import { maskTags, reconcileTokens, restoreTags } from "../src/lib/subtitle/tags";
import { translateCues } from "../src/lib/translate/engine";

/** What a source line looks like after a model answered `candidate` and we repaired it. */
const repaired = (source: string, candidate: string) => {
  const { masked, map } = maskTags(source);
  return restoreTags(reconcileTokens(masked, candidate, map), map);
};

describe("putting lost tags back", () => {
  it.each([
    ["{\\i1}Hello{\\i0}", "Bonjour", "{\\i1}Bonjour{\\i0}"],
    ["{\\an8}{\\i1}Hello{\\i0}\\Nthere", "Bonjour toi", "{\\an8}{\\i1}Bonjour{\\i0}\\Ntoi"],
    ["<i>Hello\nthere</i>", "Bonjour toi", "<i>Bonjour\ntoi</i>"],
    ["Hello <i>there</i>", "Bonjour toi", "Bonjour <i>toi</i>"],
    ["One two\nthree four", "Un deux trois quatre", "Un deux\ntrois quatre"],
    ["你好吗\n我很好谢谢", "元気ですか元気ですよ", "元気です\nか元気ですよ"],
    ["Yes\nsir", "Oui", "Oui"], // no space to break at: one short line
    ["I <i>really</i> mean it", "Je suis sérieux", "Je suis sérieux"], // no way to know which word
    ["{\\an8}{\\i1}Hi{\\i0}", "⟦1⟧Salut", "{\\an8}{\\i1}Salut{\\i0}"],
    ["<i>Hello</i> there", "⟦1⟧Bonjour⟦0⟧ toi", "<i>Bonjour</i> toi"], // reversed
    ["{\\i1}Hello{\\i0}", "⟦0Bonjour 1⟧ [[4]]", "{\\i1}Bonjour{\\i0}"], // damaged markers
  ])("%j answered %j", (source, candidate, want) => {
    expect(repaired(source, candidate)).toBe(want);
  });

  it("keeps good tokens, drops unknown and repeated ones", () => {
    expect(reconcileTokens("⟦0⟧hi⟦1⟧", "HI")).toBe("⟦0⟧HI⟦1⟧");
    expect(reconcileTokens("⟦0⟧hi", "X⟦0⟧⟦5⟧⟦0⟧")).toBe("X⟦0⟧");
  });
});

describe("tag order", () => {
  /** Translate one line with a model that always answers `reply`. */
  async function run(source: string, reply: string) {
    const cues = [{ id: "0", text: source, source }];
    let calls = 0;
    const backend: ChatBackend = { chat: async () => (calls++, reply) };
    await translateCues({ cues, backend, sourceName: "English", targetName: "French", retryDelayMs: 0 });
    return { text: cues[0].text, calls };
  }

  it("never saves a closing tag before its opening tag", async () => {
    const { text, calls } = await run("<i>Hello</i> there", "[[0]] ⟦1⟧Bonjour⟦0⟧ toi");
    expect(text).toBe("<i>Bonjour</i> toi");
    expect(calls).toBeGreaterThan(1); // it was asked again first
  });

  it("accepts whole pairs in another order, once the model insists", async () => {
    const reply = "[[0]] ⟦2⟧le livre⟦3⟧ ⟦0⟧rouge⟦1⟧";
    const { text, calls } = await run("the <i>red</i> <b>book</b>", reply);
    expect(text).toBe("<b>le livre</b> <i>rouge</i>");
    expect(calls).toBe(3);
  });

  it("does not let colour blocks swap places", async () => {
    const { text } = await run("{\\c&HFF&}red{\\c&H00&} black", "[[0]] ⟦1⟧rouge⟦0⟧ noir");
    expect(text.indexOf("&HFF&")).toBeLessThan(text.indexOf("&H00&"));
  });
});
