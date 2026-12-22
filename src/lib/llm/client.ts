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
  /** Not sent when unset. Newer Claude and GPT models refuse most values. */
  temperature?: number;
  maxTokens?: number;
  /**
   * Sent as `reasoning_effort` when set. Models that refuse the field get the
   * request again without it (see `refusedFields`).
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
    /** How long the server asked us to wait (`Retry-After`). */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

/**
 * Errors worth retrying automatically: network blips, timeouts (also 408), rate
 * limits (429) and server errors (5xx). Auth/4xx errors and cancellations are not —
 * retrying those just repeats the same failure.
 */
export function isTransientLlmError(err: unknown): boolean {
  return (
    err instanceof LlmError &&
    (err.kind === "network" ||
      err.kind === "timeout" ||
      (err.kind === "http" && (err.status === 408 || err.status === 429 || (err.status ?? 0) >= 500)))
  );
}

function joinUrl(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, "") + path;
}

/**
 * Optional fields a model answered 400 to, as `url|model|field`, so each is
 * refused only once per session. Which models take them cannot be looked up.
 */
const refusedFields = new Set<string>();
const OPTIONAL_FIELDS = ["temperature", "reasoning_effort"];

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
  ): Promise<string> {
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
        parseRetryAfter(res.headers.get("retry-after")),
      );
    }
    return text;
  }

  async chat(messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
    const body: Record<string, unknown> = {
      model: this.cfg.model,
      messages,
      temperature: this.cfg.temperature,
      stream: false,
      max_tokens: this.cfg.maxTokens,
      reasoning_effort: this.cfg.reasoningEffort,
    };
    const refusedKey = (field: string) => `${this.cfg.baseUrl}|${this.cfg.model}|${field}`;
    let text: string;
    for (;;) {
      // Setting a field to undefined leaves it out of the JSON.
      for (const f of OPTIONAL_FIELDS) if (refusedFields.has(refusedKey(f))) body[f] = undefined;
      try {
        text = await this.request(
          "/chat/completions",
          { method: "POST", body: JSON.stringify(body) },
          this.cfg.timeoutMs ?? 120_000,
          signal,
        );
        break;
      } catch (err) {
        const refused =
          err instanceof LlmError && (err.status === 400 || err.status === 422)
            ? OPTIONAL_FIELDS.filter((f) => body[f] !== undefined && err.message.includes(f))
            : [];
        if (refused.length === 0) throw err;
        for (const f of refused) refusedFields.add(refusedKey(f));
      }
    }

    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      throw new LlmError("Response was not valid JSON", "bad_response");
    }
    throwProviderError(data);
    const choice = data?.choices?.[0];
    const content = joinContent(choice?.message?.content);
    if (content === null) {
      const why = choice?.message?.refusal ?? choice?.finish_reason;
      throw new LlmError(`The model returned no text${why ? ` (${why})` : ""}`, "bad_response");
    }
    if (choice.finish_reason !== "length") return content;

    // Cut off at the token limit: the last translation is incomplete. It starts
    // at the last [[id]] line, and the engine asks again for the ids it misses.
    const lines = content.split("\n");
    let last = lines.length - 1;
    while (last > 0 && !lines[last].includes("[[")) last--;
    if (last === 0) {
      throw new LlmError(
        "The reply was cut off at the model's output limit. Use fewer lines per batch, turn reasoning off, or raise the limit on the server.",
        "bad_response",
      );
    }
    return lines.slice(0, last).join("\n");
  }

  /** List model ids exposed by the endpoint (`GET /models`). */
  async listModels(signal?: AbortSignal): Promise<string[]> {
    const text = await this.request("/models", { method: "GET" }, 30_000, signal);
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

/** Some providers (OpenRouter) report errors inside a 200 reply. */
function throwProviderError(data: any): void {
  if (!data?.error) return;
  const { error } = data;
  const status = Number(error.code ?? error.status);
  throw new LlmError(
    `The provider reported: ${error.message ?? (typeof error === "string" ? error : JSON.stringify(error))}`,
    "http",
    Number.isInteger(status) ? status : undefined,
  );
}

/** Text of a reply; reasoning models may send a list of parts. Null if there is none. */
function joinContent(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  return content.map((part) => (part?.type === "text" ? String(part.text ?? "") : "")).join("");
}

/** `Retry-After` is a number of seconds or a date. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const ms = /^\s*\d/.test(value) ? parseFloat(value) * 1000 : Date.parse(value) - Date.now();
  return ms > 0 ? ms : undefined;
}
