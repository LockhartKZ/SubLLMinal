import { describe, it, expect } from "vitest";
import type { ChatBackend } from "../src/lib/llm/client";
import { translateCues } from "../src/lib/translate/engine";

/** Translate `sources` with a model that always answers `reply`; returns the saved texts. */
async function saved(reply: string, ...sources: string[]) {
  const cues = sources.map((s, i) => ({ id: String(i), text: s, source: s }));
  let calls = 0;
  const backend: ChatBackend = { chat: async () => (calls++, reply) };
  await translateCues({ cues, backend, sourceName: "English", targetName: "French", retryDelayMs: 0 });
  return { texts: cues.map((c) => c.text), calls };
}

describe("malformed replies that are still usable on the first call", () => {
  it.each([
    ["thinking first", "<think>\nMaybe [[0]] Salut\n</think>\n[[0]] Bonjour"],
    ["thinking without its opening tag", "Maybe:\n[[0]] Salut\n</think>\n\n[[0]] Bonjour"],
    ["a code fence", "```text\n[[0]] Bonjour\n```"],
    ["a bold id", "**[[0]]** Bonjour"],
    ["a bold line", "**[[0]] Bonjour**"],
    ["a list dash", "- [[0]] Bonjour"],
    ["a list number", "1. [[0]] Bonjour"],
    ["a quote mark", "> [[0]] Bonjour"],
    ["an id in backticks", "`[[0]]` Bonjour"],
    ["a colon after the id", "[[0]]: Bonjour"],
    ["a colon and no space", "[[0]]:Bonjour"],
    ["wide brackets", "【【0】】Bonjour"],
    ["local digits in the id", "[[٠]] Bonjour"],
    ["the text on the next line", "[[0]]\nBonjour"],
    ["a preamble", "Here is the translation:\n[[0]] Bonjour"],
    ["Windows line ends", "[[0]] Bonjour\r\n\r\nHope this helps!"],
    ["a note after a blank line", "[[0]] Bonjour\n\nI kept it short."],
    ["a note right below", "[[0]] Bonjour\nNote: I kept it short."],
  ])("%s", async (_name, reply) => {
    expect(await saved(reply, "Hello")).toEqual({ texts: ["Bonjour"], calls: 1 });
  });

  it("joins a translation wrapped onto the next line", async () => {
    const reply = "[[0]] Je n'aurais jamais pensé que\ntu reviendrais ici\n[[1]] Oui";
    const { texts } = await saved(reply, "I never thought that you would come back here", "Yes");
    expect(texts).toEqual(["Je n'aurais jamais pensé que tu reviendrais ici", "Oui"]);
  });

  it("splits two ids on one line", async () => {
    expect((await saved("[[0]] Bonjour [[1]] Monde", "Hello", "World")).texts).toEqual(["Bonjour", "Monde"]);
  });

  it("reads placeholders with local digits or spaces", async () => {
    expect(await saved("[[0]] ⟦٠⟧مرحبا⟦ ١ ⟧", "{\\i1}Hello{\\i0}")).toEqual({
      texts: ["{\\i1}مرحبا{\\i0}"],
      calls: 1,
    });
  });

  it("keeps bold, colons and dashes that belong to the text", async () => {
    expect((await saved("[[0]] : Bonjour", ": Hello")).texts).toEqual([": Bonjour"]);
    expect((await saved("**[[0]]** Il a dit **non**", "He said **no**")).texts).toEqual(["Il a dit **non**"]);
    expect((await saved("[[0]] - Bonjour", "- Hello")).texts).toEqual(["- Bonjour"]);
  });
});

describe("replies without an id, once the model is asked for one line", () => {
  it.each([
    ["plain", "Bonjour"],
    ["preamble", "Here is the translation:\nBonjour"],
    ["preamble and blank line", "Sure! Here you go:\n\nBonjour\n\nLet me know if you need more."],
    ["fence", "```\nBonjour\n```"],
    ["numbered", "1. Bonjour"],
    ["thinking", "<think>Hello is a greeting.</think>Bonjour"],
  ])("%s", async (_name, reply) => {
    expect((await saved(reply, "Hello")).texts).toEqual(["Bonjour"]);
  });

  it("keeps wrapped lines and a colon at the end", async () => {
    expect((await saved("Il a dit que\nc'était fini :", "He said it was over:")).texts).toEqual([
      "Il a dit que c'était fini :",
    ]);
  });
});
