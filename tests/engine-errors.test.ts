import { describe, it, expect } from "vitest";
import { LlmError, type ChatBackend } from "../src/lib/llm/client";
import { translateCues, type TranslateParams } from "../src/lib/translate/engine";

const cuesOf = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: String(i), text: `line ${i}`, source: `line ${i}` }));

/** The ids asked for in a request. */
const idsIn = (messages: { content: string }[]) =>
  [...messages.at(-1)!.content.matchAll(/^\[\[(\d+)\]\]/gm)].map((m) => m[1]);
const answer = (ids: string[]) => ids.map((id) => `[[${id}]] T${id}`).join("\n");

const run = (p: Partial<TranslateParams> & Pick<TranslateParams, "cues" | "backend">) =>
  translateCues({ sourceName: "English", targetName: "French", retryDelayMs: 0, ...p });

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
