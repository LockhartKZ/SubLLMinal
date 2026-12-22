import { describe, it, expect } from "vitest";
import type { ChatBackend } from "../src/lib/llm/client";
import type { Cue } from "../src/lib/subtitle/types";
import { translateCues, type TranslateParams } from "../src/lib/translate/engine";

const cuesOf = (...sources: string[]): Cue[] =>
  sources.map((source, i) => ({ id: String(i), text: source, source }));
const run = (p: Partial<TranslateParams> & Pick<TranslateParams, "cues" | "backend">) =>
  translateCues({ sourceName: "English", targetName: "French", retryDelayMs: 0, ...p });
const replying = (reply: string): ChatBackend => ({ chat: async () => reply });

describe("replies that are not a translation", () => {
  it.each([
    ["nothing", ""],
    ["only an id", "[[0]]"],
    ["only placeholders", "[[0]] ⟦0⟧⟦1⟧"],
    ["only direction marks", "[[0]] \u202b\u202c"],
  ])("%s: the line keeps its text and is marked", async (_name, reply) => {
    const cues = cuesOf("<i>Hello</i>", "Bye");
    const backend: ChatBackend = {
      chat: async (m) => (m[1].content.includes("[[1]]") ? `${reply}\n[[1]] Salut` : reply),
    };
    expect(await run({ cues, backend })).toMatchObject({ failed: 1 });
    expect(cues[0]).toMatchObject({ text: "<i>Hello</i>", status: "failed" });
    expect(cues[0].flag).toMatch(/^Not translated/);
    expect(cues[1]).toMatchObject({ text: "Salut", status: "done", flag: undefined });
  });

  it("is an error when no line at all came back", async () => {
    const cues = cuesOf("Hello", "Bye");
    await expect(run({ cues, backend: replying("") })).rejects.toThrow("no usable text");
    expect(cues.map((c) => c.text)).toEqual(["Hello", "Bye"]);
  });

  it.each([
    ["an echo", "Hello there", "Hello there", /original/],
    ["a refusal", "Hello", "I'm sorry, but I can't assist with that request.", /refusal/],
    ["an AI notice", "Hello", "As an AI language model, I must decline.", /refusal/],
    ["a real apology", "I'm sorry, I can't help you.", "Désolé, je ne peux pas vous aider.", null],
    ["an apology into English", "Lo siento.", "I'm sorry.", null],
  ])("%s is kept, and flagged if suspect", async (_name, source, reply, flag) => {
    const cues = cuesOf(source);
    await run({ cues, backend: replying(`[[0]] ${reply}`) });
    expect(cues[0]).toMatchObject({ text: reply, status: "done" });
    if (flag) expect(cues[0].flag).toMatch(flag);
    else expect(cues[0].flag).toBeUndefined();
  });

  it("flags a line whose tags had to be put back", async () => {
    const cues = cuesOf("<i>Hello</i>");
    await run({ cues, backend: replying("[[0]] Bonjour") });
    expect(cues[0].text).toBe("<i>Bonjour</i>");
    expect(cues[0].flag).toMatch(/tags/);
  });

  it("keeps an earlier translation when a new attempt fails", async () => {
    const cues = cuesOf("Hello", "Bye");
    Object.assign(cues[0], { text: "Bonjour", status: "edited" });
    await run({ cues, backend: replying("[[1]] Salut\n[[0]]") });
    expect(cues[0]).toMatchObject({ text: "Bonjour", status: "edited" });
    expect(cues[0].flag).toMatch(/^Kept the earlier/);
  });

  it("clears an old flag when the line is translated again", async () => {
    const cues = cuesOf("Hello");
    Object.assign(cues[0], { status: "failed", flag: "old" });
    await run({ cues, backend: replying("[[0]] Bonjour") });
    expect(cues[0]).toMatchObject({ status: "done", flag: undefined });
  });
});

describe("ASS drawings and karaoke", () => {
  it.each([
    ["{\\p1}m 0 0 l 100 0 100 100{\\p0}", false],
    ["{\\an7\\pos(0,0)\\p2\\c&HFF&}m 0 0 b 1 1", false],
    ["{\\k20}ka{\\k15}ra", false],
    ["{\\an8}{\\kf32}ka", false],
    ["{\\K40}ka", false],
    ["{\\ko5}ka", false],
    ["{\\pos(10,20)}Hello", true],
    ["{\\p0}Hello", true],
    ["{\\pbo5}Hello", true],
    ["a \\k20 joke", true],
  ])("%s is sent: %s", async (source, sent) => {
    const cues = cuesOf(source, "Bye");
    let prompt = "";
    const backend: ChatBackend = {
      chat: async (m) => ((prompt += m[1].content), "[[0]] ⟦0⟧Salut\n[[1]] Ciao"),
    };
    await run({ cues, backend, batchSize: 5 });
    expect(prompt.includes("[[0]]")).toBe(sent);
    if (!sent) expect(cues[0].text).toBe(source);
  });
});

describe("context lines", () => {
  /** Answers `T<id>` once `ready(id)` resolves; records the context of each request by its first id. */
  const recorder = (ready = async (_id: number) => {}) => {
    const context = new Map<number, string[]>();
    const backend: ChatBackend = {
      async chat(messages) {
        const user = messages[1].content;
        const ids = [...user.matchAll(/^\[\[(\d+)\]\]/gm)].map((m) => Number(m[1]));
        context.set(ids[0], [...user.matchAll(/^(.*) {2}=> {2}.*$/gm)].map((m) => m[1]));
        await ready(ids[0]);
        return ids.map((id) => `[[${id}]] <i>T${id}</i>`).join("\n");
      },
    };
    return { context, backend };
  };
  const lines = (n: number) => cuesOf(...Array.from({ length: n }, (_, i) => `line ${i}`));

  it("sends none when the setting is 0", async () => {
    const { context, backend } = recorder();
    await run({ cues: lines(6), backend, batchSize: 2, contextLines: 0 });
    expect([...context.values()]).toEqual([[], [], []]);
  });

  it("sends the lines right above, in subtitle order, also when batches finish out of order", async () => {
    let release = () => {};
    const lastAsked = new Promise<void>((resolve) => (release = resolve));
    const { context, backend } = recorder(async (id) => {
      if (id === 8) release();
      if (id === 0) await lastAsked; // the first batch finishes last
    });
    await run({ cues: lines(10), backend, batchSize: 2, contextLines: 3, concurrency: 2 });
    expect(context.get(8)).toEqual(["line 5", "line 6", "line 7"]);
    expect(context.get(4)).toEqual(["line 2", "line 3"]); // 0 and 1 are still running
  });

  it("uses finished and edited lines that are not in this run, without markup", async () => {
    const cues = lines(5);
    Object.assign(cues[0], { text: "\u202b<i>zéro</i>\u202c", status: "done" });
    Object.assign(cues[1], { text: "un", status: "edited" });
    Object.assign(cues[2], { status: "failed" });
    let prompt = "";
    const backend: ChatBackend = { chat: async (m) => ((prompt = m[1].content), "[[4]] quatre") };
    await run({ cues, backend, only: new Set([cues[4]]) });
    expect(prompt).toContain("line 0  =>  zéro\nline 1  =>  un\n\n");
  });
});
