/**
 * Minimal OpenAI-compatible chat client.
 *
 * The same shape works for LM Studio, llama.cpp's llama-server, Ollama, and
 * cloud OpenAI — the only differences are the base URL and whether an API key
 * is sent. `fetchFn` is injectable so the engine is testable under Node and so
 * the Tauri app can pass `@tauri-apps/plugin-http`'s fetch (which runs in the
 * Rust layer and is therefore free of browser CORS limits).
 */

export type FetchLike = typeof fetch;

/**
 * The `reasoning_effort` to send for the on/off toggle. When ON we ask for
 * `"medium"` effort; when OFF we send an explicit `"none"` so reasoning is
 * actively disabled — rather than omitting the field and letting a model that
 * thinks by default (e.g. Qwen3) keep reasoning.
 */
export function reasoningEffortFor(enabled: boolean): "medium" | "none" {
  return enabled ? "medium" : "none";
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmConfig {
  /** e.g. "http://localhost:1234/v1" (trailing slash optional). */
  baseUrl: string;
  model: string;
  /** Optional — omit/blank for local servers. */
  apiKey?: string;
  temperature?: number;
  maxTokens?: number;
  /**
   * OpenAI-compatible reasoning/thinking effort (`"low" | "medium" | "high"`).
   * Sent as `reasoning_effort` only when set; omit it to leave the model's
   * default behaviour untouched. Servers that don't reason ignore the field.
   */
  reasoningEffort?: string;
  /** Per-request timeout. Default 120s. */
  timeoutMs?: number;
}

/** The surface the translation engine depends on (easy to mock in tests). */
export interface ChatBackend {
  chat(messages: ChatMessage[], signal?: AbortSignal): Promise<string>;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly kind: "network" | "timeout" | "aborted" | "http" | "bad_response",
    readonly status?: number,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

/**
 * Errors worth retrying automatically: network blips, timeouts, rate limits
 * (429) and server errors (5xx). Auth/4xx errors and cancellations are not —
 * retrying those just repeats the same failure.
 */
export function isTransientLlmError(err: unknown): boolean {
  return (
    err instanceof LlmError &&
    (err.kind === "network" ||
      err.kind === "timeout" ||
      (err.kind === "http" && (err.status === 429 || (err.status ?? 0) >= 500)))
  );
}

function joinUrl(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, "") + path;
}

export class LlmClient implements ChatBackend {
  constructor(
    private readonly cfg: LlmConfig,
    private readonly fetchFn: FetchLike = fetch,
  ) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.cfg.apiKey) h["Authorization"] = `Bearer ${this.cfg.apiKey}`;
    return h;
  }

  /**
   * One request, up to and including the whole reply body. Whether it was
   * cancelled, timed out or lost is read from the signals, never from the error:
   * plugin-http rejects with plain strings, before or during the body.
   */
  private async request(
    path: string,
    init: RequestInit,
    timeoutMs: number,
    external?: AbortSignal,
  ): Promise<{ res: Response; text: string }> {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, timeoutMs);
    const cancel = () => ctl.abort();
    external?.addEventListener("abort", cancel);
    if (external?.aborted) cancel();
    let res: Response;
    let text: string;
    try {
      res = await this.fetchFn(joinUrl(this.cfg.baseUrl, path), {
        ...init,
        headers: this.headers(),
        signal: ctl.signal,
      });
      text = await res.text();
    } catch (err) {
      if (external?.aborted) throw new LlmError("Request cancelled", "aborted");
      if (timedOut) {
        throw new LlmError(`No complete reply within ${Math.round(timeoutMs / 1000)} s`, "timeout");
      }
      throw new LlmError(
        `Could not reach the LLM server (${err instanceof Error ? err.message : String(err)})`,
        "network",
      );
    } finally {
      clearTimeout(timer);
      external?.removeEventListener("abort", cancel);
    }
    if (!res.ok) {
      const detail = text.slice(0, 300);
      throw new LlmError(
        `Server returned ${res.status} ${res.statusText}${detail ? `: ${detail}` : ""}`,
        "http",
        res.status,
      );
    }
    return { res, text };
  }

  async chat(messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
    const body = JSON.stringify({
      model: this.cfg.model,
      messages,
      temperature: this.cfg.temperature ?? 0.2,
      stream: false,
      ...(this.cfg.maxTokens ? { max_tokens: this.cfg.maxTokens } : {}),
      ...(this.cfg.reasoningEffort ? { reasoning_effort: this.cfg.reasoningEffort } : {}),
    });
    const { text } = await this.request(
      "/chat/completions",
      { method: "POST", body },
      this.cfg.timeoutMs ?? 120_000,
      signal,
    );

    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      throw new LlmError("Response was not valid JSON", "bad_response");
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new LlmError("Response had no message content", "bad_response");
    }
    return content;
  }

  /** List model ids exposed by the endpoint (`GET /models`). */
  async listModels(signal?: AbortSignal): Promise<string[]> {
    const { text } = await this.request("/models", { method: "GET" }, 30_000, signal);
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      // not a model list
    }
    const list: any[] = data?.data ?? [];
    return list.map((m) => m?.id).filter((id): id is string => typeof id === "string");
  }

  /** Probe the endpoint; never throws. */
  async testConnection(): Promise<{ ok: boolean; models?: string[]; error?: string }> {
    try {
      const models = await this.listModels();
      return { ok: true, models };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
