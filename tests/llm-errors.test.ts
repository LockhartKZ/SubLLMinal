import { afterEach, describe, it, expect, vi } from "vitest";
import {
  LlmClient,
  LlmError,
  isTransientLlmError,
  normalizeBaseUrl,
  sendsKeyInClear,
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

  it("hints at the likely cause of a network error", async () => {
    const refuse = () => Promise.reject("error sending request for url");
    expect((await ask(client(refuse))).err?.message).toMatch(/started/i);
    expect((await ask(client(refuse, { baseUrl: "https://api.example.com/v1" }))).err?.message).toMatch(/certificate/i);
  });
});

describe("fields some models reject", () => {
  it("omits an unset temperature", async () => {
    let body: any;
    await ask(client((b) => ((body = b), reply("hi"))));
    expect("temperature" in body).toBe(false);
  });

  it("drops each rejected field, retries, and remembers it for that model", async () => {
    const bodies: any[] = [];
    const picky = (b: any) => {
      bodies.push(b);
      if ("temperature" in b) return ok({ error: { message: "Unsupported value: 'temperature' does not support 0.2" } }, { status: 400 });
      if ("reasoning_effort" in b) return ok({ error: { message: "Unknown parameter: 'reasoning_effort'." } }, { status: 400 });
      return reply("hi");
    };
    const c = client(picky, { temperature: 0.2, reasoningEffort: "none", model: "picky" });
    expect((await ask(c)).text).toBe("hi");
    expect(bodies.length).toBe(3);
    const again = client(picky, { temperature: 0.2, reasoningEffort: "none", model: "picky" });
    expect((await ask(again)).text).toBe("hi");
    expect(bodies.length).toBe(4);
  });

  it("does not retry a 400 about something else", async () => {
    let calls = 0;
    const { err } = await ask(client(() => (calls++, ok("context too long", { status: 400 })), { temperature: 0.2 }));
    expect(err?.status).toBe(400);
    expect(calls).toBe(1);
  });
});

describe("replies that are not plain text", () => {
  it("shows the provider's own error from a 200 reply, and retries a rate limit", async () => {
    const { err } = await ask(client(() => ok({ error: { code: 429, message: "Slow down" } })));
    expect(err?.message).toContain("Slow down");
    expect(err?.status).toBe(429);
    expect(isTransientLlmError(err)).toBe(true);
  });

  it("joins list-style content and ignores the thinking parts", async () => {
    const content = [{ type: "thinking", thinking: [] }, { type: "text", text: "[[0]] Bon" }, { type: "text", text: "jour" }];
    expect((await ask(client(() => reply(content)))).text).toBe("[[0]] Bonjour");
  });

  it("names the reason when there is no content", async () => {
    expect((await ask(client(() => reply(null, "content_filter")))).err?.message).toContain("content_filter");
    const refusal = ok({ choices: [{ message: { content: null, refusal: "I can't help" }, finish_reason: "stop" }] });
    expect((await ask(client(() => refusal))).err?.message).toContain("I can't help");
  });

  it("drops the unfinished last line, wrapped or not, when the reply hits the token limit", async () => {
    expect((await ask(client(() => reply("[[0]] Un\n[[1]] De", "length")))).text).toBe("[[0]] Un");
    expect((await ask(client(() => reply("[[0]] Un\n[[1]] De\nux et", "length")))).text).toBe("[[0]] Un");
    const { err } = await ask(client(() => reply("[[0]] Je n'aurais jamais pen", "length")));
    expect(err?.message).toMatch(/output limit/i);
  });

  it("retries 408 and carries Retry-After", async () => {
    const { err } = await ask(client(() => ok("busy", { status: 408, headers: { "Retry-After": "7" } })));
    expect(isTransientLlmError(err)).toBe(true);
    expect(err?.retryAfterMs).toBe(7000);
  });
});

describe("base URL", () => {
  it.each([
    ["localhost:1234/v1", "http://localhost:1234/v1"],
    ["192.168.1.5:1234/v1/", "http://192.168.1.5:1234/v1"],
    ["api.openai.com/v1", "https://api.openai.com/v1"],
    [" http://x:1/v1/chat/completions ", "http://x:1/v1"],
    ["https://x.io/v1/models/", "https://x.io/v1"],
    ["http://[::1]:8080/v1", "http://[::1]:8080/v1"],
    ["ftp://x/v1", null],
    ["http://", null],
    ["not a url", null],
    ["", null],
  ])("normalizes %j to %j", (raw, want) => expect(normalizeBaseUrl(raw)).toBe(want));

  it.each([
    ["http://api.example.com/v1", true],
    ["http://8.8.8.8/v1", true],
    ["https://api.example.com/v1", false],
    ["http://localhost:1/v1", false],
    ["http://127.0.0.1:1/v1", false],
    ["http://[::1]:1/v1", false],
    ["http://10.0.0.4/v1", false],
    ["http://172.20.0.4/v1", false],
    ["http://172.32.0.4/v1", true],
    ["http://192.168.1.5/v1", false],
    ["http://nas.local/v1", false],
    ["http://nas:1234/v1", false],
    ["http://10.example.com/v1", true],
  ])("key sent in clear to %j: %j", (url, want) => expect(sendsKeyInClear(url)).toBe(want));
});

describe("model list", () => {
  const list = (body: unknown) => client(() => ok(body)).testConnection();

  it("accepts a bare list", async () => {
    expect(await list([{ id: "a" }, { id: "b" }])).toEqual({ ok: true, models: ["a", "b"] });
    expect(await list({ data: [] })).toEqual({ ok: true, models: [] });
  });

  it.each([["<html>router login</html>"], [{ error: "Unexpected endpoint" }], [{ models: "x" }], ["null"]])(
    "refuses %j",
    async (body) => expect((await list(body)).ok).toBe(false),
  );

  it("sends Anthropic the version header it requires, and nobody else", async () => {
    const seen: any[] = [];
    const h = (_b: unknown, init: RequestInit) => (seen.push(init.headers), ok({ data: [] }));
    await client(h, { baseUrl: "https://api.anthropic.com/v1" }).listModels();
    await client(h).listModels();
    expect(seen.map((x) => x["anthropic-version"])).toEqual(["2023-06-01", undefined]);
  });
});
