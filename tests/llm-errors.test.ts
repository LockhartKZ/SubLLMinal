import { afterEach, describe, it, expect, vi } from "vitest";
import {
  LlmClient,
  LlmError,
  isTransientLlmError,
  type FetchLike,
  type LlmConfig,
} from "../src/lib/llm/client";

/** plugin-http rejects with plain strings, never a DOMException. */
const CANCELED = "Request canceled";

const ok = (body: unknown, init?: ResponseInit) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), init);
const reply = (content: unknown, finish_reason = "stop") =>
  ok({ choices: [{ message: { content }, finish_reason }] });

let modelNo = 0;
/** A client with a fresh model name, because rejected fields are remembered per model. */
function client(handler: (body: any, init: RequestInit) => Response | Promise<Response>, cfg: Partial<LlmConfig> = {}) {
  const fetchFn = (async (_url: string, init: RequestInit) =>
    handler(init.body ? JSON.parse(init.body as string) : undefined, init)) as unknown as FetchLike;
  return new LlmClient({ baseUrl: "http://localhost:1/v1", model: `m${modelNo++}`, ...cfg }, fetchFn);
}
const ask = (c: LlmClient, signal?: AbortSignal) =>
  c.chat([{ role: "user", content: "x" }], signal).then(
    (text) => ({ text }),
    (err) => ({ err: err as LlmError }),
  ) as Promise<{ text?: string; err?: LlmError }>;

/** Never answers; rejects like the plugin when the request's signal fires. */
const hangs = (_b: unknown, init: RequestInit) =>
  new Promise<Response>((_res, rej) => init.signal!.addEventListener("abort", () => rej(CANCELED)));

/** Sends headers and half a body, then breaks (at once, or when aborted). */
function brokenBody(init: RequestInit, now: boolean): Response {
  return new Response(
    new ReadableStream({
      start(ctl) {
        ctl.enqueue(new TextEncoder().encode('{"choices":'));
        if (now) ctl.error("connection reset");
        else init.signal!.addEventListener("abort", () => ctl.error(CANCELED));
      },
    }),
  );
}

describe("cancel, timeout and dropped connections", () => {
  for (const [where, handler] of [
    ["before the headers", hangs],
    ["while the body is read", (_b: unknown, init: RequestInit) => brokenBody(init, false)],
  ] as const) {
    it(`reports a cancel ${where} as aborted`, async () => {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 5);
      expect((await ask(client(handler), ac.signal)).err?.kind).toBe("aborted");
    });

    it(`reports a timeout ${where} as a timeout, worth retrying`, async () => {
      const { err } = await ask(client(handler, { timeoutMs: 5 }), new AbortController().signal);
      expect(err?.kind).toBe("timeout");
      expect(isTransientLlmError(err)).toBe(true);
    });
  }

  it("treats a connection dropped mid-body as a network error, worth retrying", async () => {
    const { err } = await ask(client((_b, init) => brokenBody(init, true)));
    expect(err?.kind).toBe("network");
    expect(isTransientLlmError(err)).toBe(true);
  });

  it("works without AbortSignal.any (macOS before 14.4)", async () => {
    vi.stubGlobal("AbortSignal", class { static timeout = undefined; static any = undefined; });
    const { text } = await ask(client(() => reply("hi")), new AbortController().signal);
    expect(text).toBe("hi");
  });
  afterEach(() => void vi.unstubAllGlobals());
});
