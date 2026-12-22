import { describe, it, expect } from "vitest";
import { LlmError, type ChatBackend } from "../src/lib/llm/client";
import type { Cue } from "../src/lib/subtitle/types";
import { translateCues, type TranslateParams } from "../src/lib/translate/engine";

const cuesOf = (n: number): Cue[] =>
  Array.from({ length: n }, (_, i) => ({ id: String(i), text: `line ${i}`, source: `line ${i}` }));

/** The ids asked for in a request. */
const idsIn = (messages: { content: string }[]) =>
  [...messages.at(-1)!.content.matchAll(/^\[\[(\d+)\]\]/gm)].map((m) => m[1]);
const answer = (ids: string[]) => ids.map((id) => `[[${id}]] T${id}`).join("\n");

const run = (p: Partial<TranslateParams> & Pick<TranslateParams, "cues" | "backend">) =>
  translateCues({ sourceName: "English", targetName: "French", retryDelayMs: 0, ...p });

describe("one bad batch", () => {
  const failing = (bad: (ids: string[]) => boolean, err: LlmError) => {
    const asked: string[][] = [];
    const backend: ChatBackend = {
      async chat(messages) {
        const ids = idsIn(messages);
        asked.push(ids);
        if (bad(ids)) throw err;
        return answer(ids);
      },
    };
    return { asked, backend };
  };

  it("marks its lines and translates the rest", async () => {
    const cues = cuesOf(9);
    const { backend } = failing((ids) => ids.includes("4"), new LlmError("boom", "http", 500));
    const result = await run({ cues, backend, batchSize: 3 });
    expect(cues.map((c) => c.text)).toEqual(["T0", "T1", "T2", "line 3", "line 4", "line 5", "T6", "T7", "T8"]);
    expect(cues.map((c) => c.status)).toEqual([..."dddfffddd"].map((s) => (s === "d" ? "done" : "failed")));
    expect(cues[3].flag).toContain("boom");
    expect(result).toMatchObject({ failed: 3, error: { message: "boom" } });
  });

  it("asks for each line alone when a reply was unreadable", async () => {
    const cues = cuesOf(3);
    const { backend } = failing((ids) => ids.length > 1, new LlmError("bad json", "bad_response"));
    await run({ cues, backend });
    expect(cues.map((c) => c.text)).toEqual(["T0", "T1", "T2"]);
  });

  it("stops at once when the key is refused, without marking lines", async () => {
    const cues = cuesOf(9);
    const { asked, backend } = failing((ids) => ids.includes("3"), new LlmError("denied", "http", 401));
    await expect(run({ cues, backend, batchSize: 3 })).rejects.toThrow("denied");
    expect(asked.length).toBe(2);
    expect(cues.map((c) => c.status)).toEqual(["done", "done", "done", ...Array(6).fill(undefined)]);
  });

  it("stops when the server has gone away", async () => {
    const cues = cuesOf(100);
    const { asked, backend } = failing((ids) => !ids.includes("0"), new LlmError("refused", "network"));
    await expect(run({ cues, backend, batchSize: 1 })).rejects.toThrow("refused");
    expect(asked.length).toBeLessThan(20);
    expect(cues[0].status).toBe("done");
  });

  it("translates only the lines it is given, and leaves the others alone", async () => {
    const cues = cuesOf(6);
    cues[0].text = "mine";
    cues[0].status = "edited";
    const { asked, backend } = failing(() => false, new LlmError("", "http"));
    const progress: string[] = [];
    await run({
      cues,
      backend,
      only: new Set([cues[2], cues[5]]),
      onProgress: (d, t) => progress.push(`${d}/${t}`),
    });
    expect(asked).toEqual([["2", "5"]]);
    expect(progress).toEqual(["0/2", "1/2", "2/2"]);
    expect(cues.map((c) => c.text)).toEqual(["mine", "line 1", "T2", "line 3", "line 4", "T5"]);
  });
});

describe("refine errors", () => {
  const isRefine = (messages: { content: string }[]) => messages[0].content.includes("editor");

  it("are counted, and do not lose the drafts", async () => {
    const cues = cuesOf(30);
    let refines = 0;
    const backend: ChatBackend = {
      async chat(messages) {
        if (!isRefine(messages)) return answer(idsIn(messages));
        refines++;
        throw new LlmError("denied", "http", 401);
      },
    };
    const seen: number[] = [];
    const result = await run({ cues, backend, refine: true, onProgress: (d) => seen.push(d) });
    expect(result).toMatchObject({ failed: 0, unrefined: 30, error: { message: "denied" } });
    expect(refines).toBe(1);
    expect(cues[29].text).toBe("T29");
    expect(seen.at(-1)).toBe(60);
  });

  it.each([
    ["empty", "[[0]]"],
    ["the prompt's own layout", "[[0]] line 0   (draft: T0)"],
    ["a refusal", "[[0]] I'm sorry, but I cannot assist with that."],
  ])("keeps the draft when the refined line is %s", async (_name, reply) => {
    const cues = cuesOf(1);
    const backend: ChatBackend = { chat: async (m) => (isRefine(m) ? reply : "[[0]] T0") };
    expect(await run({ cues, backend, refine: true })).toMatchObject({ unrefined: 1 });
    expect(cues[0].text).toBe("T0");
  });
});

describe("timeouts", () => {
  it("halves a batch that timed out instead of sending it again", async () => {
    const sizes: number[] = [];
    const backend: ChatBackend = {
      async chat(messages) {
        const ids = idsIn(messages);
        sizes.push(ids.length);
        if (ids.length > 2) throw new LlmError("too slow", "timeout");
        return answer(ids);
      },
    };
    const cues = cuesOf(8);
    await run({ cues, backend, batchSize: 8 });
    expect(sizes).toEqual([8, 4, 2, 2, 4, 2, 2]);
    expect(cues.map((c) => c.text)).toEqual(cues.map((c) => `T${c.id}`));
  });
});

describe("cancel", () => {
  it("ends a retry pause at once", async () => {
    const ac = new AbortController();
    const backend: ChatBackend = {
      async chat() {
        setTimeout(() => ac.abort(), 5);
        throw new LlmError("down", "network");
      },
    };
    const start = Date.now();
    await expect(run({ cues: cuesOf(1), backend, signal: ac.signal, retryDelayMs: 5000 })).rejects.toThrow(/cancel/i);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("is reported as a cancel even when the request failed some other way", async () => {
    const ac = new AbortController();
    const backend: ChatBackend = {
      async chat() {
        ac.abort();
        throw new LlmError("bad json", "bad_response");
      },
    };
    await expect(run({ cues: cuesOf(1), backend, signal: ac.signal })).rejects.toThrow(/cancel/i);
  });
});

describe("rate limits", () => {
  const limited = (times: number, retryAfterMs?: number) => {
    const at: number[] = [];
    const backend: ChatBackend = {
      async chat(messages) {
        at.push(Date.now());
        if (at.length <= times) throw new LlmError("slow down", "http", 429, retryAfterMs);
        return answer(idsIn(messages));
      },
    };
    return { at, backend };
  };

  it("keeps trying longer than for other errors", async () => {
    const cues = cuesOf(1);
    const { backend } = limited(5);
    await run({ cues, backend });
    expect(cues[0].text).toBe("T0");
  });

  it("waits as long as the server asks", async () => {
    const { at, backend } = limited(1, 60);
    await run({ cues: cuesOf(1), backend });
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(55);
  });

  it("gives up at once when asked to wait for hours", async () => {
    const { at, backend } = limited(9, 3_600_000);
    await expect(run({ cues: cuesOf(1), backend })).rejects.toThrow("slow down");
    expect(at.length).toBe(1);
  });
});
