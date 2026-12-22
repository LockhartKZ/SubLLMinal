// @vitest-environment jsdom
/**
 * Runs the real `main.ts` against the real `index.html`, with only the Tauri
 * layer (network, dialogs, store, file commands, drag-and-drop) replaced.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (url: string, body: any, init: RequestInit) => Response | Promise<Response>;
interface Sent { url: string; headers: Record<string, string>; body: any }

const tauri = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  files: new Map<string, string>(),
  written: [] as { path: string; contents: string }[],
  saveDialog: [] as any[],
  openPath: null as string | null,
  /** Questions asked, and the button to press for the next ones. */
  asked: [] as string[],
  press: "",
  /** Where the copy of a damaged settings file went. */
  damaged: null as string | null,
  drop: null as null | ((e: any) => Promise<void> | void),
  fetch: null as unknown as (url: string, init: RequestInit) => Promise<Response>,
}));

vi.mock("@tauri-apps/plugin-http", () => ({
  fetch: (url: string, init: RequestInit) => tauri.fetch(url, init),
}));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({
    get: async (k: string) => structuredClone(tauri.store.get(k)),
    set: async (k: string, v: unknown) => void tauri.store.set(k, structuredClone(v)),
    save: async () => {},
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: async () => tauri.openPath,
  save: async (opts: any) => (tauri.saveDialog.push(opts), opts.defaultPath),
  message: async (text: string) => (tauri.asked.push(text), tauri.press),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: async () => {} }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: any) => {
    if (cmd === "read_text_file") {
      const text = tauri.files.get(args.path);
      if (text === undefined) throw `Could not read ${args.path}`;
      return text;
    }
    if (cmd === "rescue_settings") return tauri.damaged;
    if (cmd === "write_text_file") return void tauri.written.push(args);
    throw new Error(`unexpected command ${cmd}`);
  },
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async (h: any) => void (tauri.drop = h) }),
}));

// jsdom lays nothing out, so it has no scrolling and no `innerText`.
HTMLElement.prototype.scrollIntoView = () => {};
Object.defineProperty(HTMLElement.prototype, "innerText", {
  configurable: true,
  get(this: HTMLElement) { return this.textContent; },
});

const html = readFileSync("index.html", "utf8").replace(/<script[\s\S]*?<\/script>/, "");
let sent: Sent[] = [];
let undo: (() => void)[] = [];

const json = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init);
const models = (...ids: string[]) => json({ data: ids.map((id) => ({ id })) });
const chat = (content: string) => json({ choices: [{ message: { content }, finish_reason: "stop" }] });
/** The `[[id]] text` lines of a request, each run through `f`. */
const translate = (body: any, f: (s: string) => string) =>
  chat(
    [...body.messages.at(-1).content.matchAll(/^\[\[(\d+)\]\] (.*)$/gm)]
      .map((m: RegExpMatchArray) => `[[${m[1]}]] ${f(m[2])}`)
      .join("\n"),
  );
const echoServer: Handler = (url, body) =>
  url.endsWith("/models") ? models("m1") : translate(body, (s) => s.toUpperCase());

function serve(handler: Handler): void {
  tauri.fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    sent.push({ url: String(url), headers: { ...(init.headers as Record<string, string>) }, body });
    return handler(String(url), body, init);
  };
}

const el = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as unknown as T;
const flush = () => new Promise((r) => setTimeout(r, 0));
async function set(id: string, value: string): Promise<void> {
  el(id).value = value;
  el(id).dispatchEvent(new Event("input", { bubbles: true }));
  el(id).dispatchEvent(new Event("change", { bubbles: true }));
  await flush();
}

/** Launch the app with these saved settings; null keeps what the last launch saved. */
async function boot(saved: Record<string, unknown> | null = { model: "m1" }): Promise<void> {
  if (saved) tauri.store.set("app", saved);
  document.documentElement.innerHTML = html;
  document.documentElement.lang = /<html lang="(\w+)"/.exec(html)![1];
  vi.resetModules();
  tauri.drop = null;
  await import("../src/main");
  await vi.waitFor(() => expect(tauri.drop).not.toBeNull());
  await flush();
}

const SRT = (...lines: string[]) =>
  lines.map((t, i) => `${i + 1}\n00:00:0${i},000 --> 00:00:0${i + 1},000\n${t}\n`).join("\n");
async function openFile(content: string, path = "C:/subs/a.srt"): Promise<void> {
  tauri.files.set(path, content);
  await tauri.drop!({ payload: { type: "drop", paths: [path] } });
  await flush();
}
const cells = () => [...document.querySelectorAll<HTMLElement>("#previewBody .txt")];
const originals = () => [...document.querySelectorAll<HTMLElement>("#previewBody .orig")];
/** Type a new text into a translation cell and leave it. */
function editCell(i: number, text: string): void {
  const cell = cells()[i];
  cell.dispatchEvent(new Event("focus"));
  cell.textContent = text;
  cell.dispatchEvent(new Event("input", { bubbles: true }));
  cell.dispatchEvent(new Event("blur"));
}
/** The text saved for each line of an SRT file. */
async function savedLines(): Promise<string[]> {
  click("saveBtn");
  await flush();
  return tauri.written.at(-1)!.contents.trim().split("\n\n").map((c) => c.split("\n").slice(2).join("\n"));
}
const click = (id: string) => el(id).click();
const toastText = () => el("toastText").textContent ?? "";
/** Click Translate and wait for the run to end. */
async function translateFile(): Promise<void> {
  click("translateBtn");
  await vi.waitFor(() => expect(el<HTMLButtonElement>("cancelBtn").disabled).toBe(false));
  await vi.waitFor(() => expect(el<HTMLButtonElement>("cancelBtn").disabled).toBe(true));
}

beforeEach(() => {
  tauri.store.clear();
  tauri.files.clear();
  tauri.written.length = 0;
  tauri.saveDialog.length = 0;
  tauri.asked.length = 0;
  tauri.press = "Redo everything";
  tauri.damaged = null;
  sent = [];
  serve(echoServer);
  // Each boot adds listeners to the one shared document: remove them afterwards.
  for (const target of [document, window]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, "addEventListener").mockImplementation((...args: any[]) => {
      (add as any)(...args);
      undo.push(() => (target.removeEventListener as any)(...args));
    });
  }
});
afterEach(() => {
  undo.forEach((f) => f());
  undo = [];
  vi.restoreAllMocks();
});

describe("provider requests", () => {
  it("sends an empty Origin, which makes plugin-http remove the header", async () => {
    await boot();
    await set("baseUrl", "http://localhost:9/v1");
    expect(sent.length).toBeGreaterThan(1);
    for (const r of sent) expect(r.headers.Origin).toBe("");
  });

  it.each([
    [{ presetId: "lmstudio" }, 600],
    [{ presetId: "openai", baseUrl: "https://api.openai.com/v1" }, 120],
    [{ presetId: "openai", baseUrl: "https://api.openai.com/v1", timeoutSec: 45 }, 45],
  ])("waits as long as the setting says, or longer for local servers: %j", async (saved, seconds) => {
    await boot({ model: "m1", ...saved });
    await openFile(SRT("hello"));
    const timers = vi.spyOn(globalThis, "setTimeout");
    await translateFile();
    expect(timers.mock.calls.map((c) => c[1])).toContain(seconds * 1000);
  });

  it("says a cancelled run was cancelled, not that the server is unreachable", async () => {
    await boot();
    await openFile(SRT("hello"));
    serve((_u, _b, init) => new Promise((_r, rej) => init.signal!.addEventListener("abort", () => rej("Request canceled"))));
    click("translateBtn");
    await vi.waitFor(() => expect(sent.at(-1)!.url).toContain("/chat/"));
    click("cancelBtn");
    await vi.waitFor(() => expect(toastText()).toMatch(/^Cancelled/));
    expect(el("toast").classList.contains("error")).toBe(false);
  });

  it("leaves the temperature out when the field is empty, also after a restart", async () => {
    await boot({ model: "m1", temperature: 0.7 }); // as an older version saved it
    await openFile(SRT("hello"));
    await translateFile();
    expect(sent.at(-1)!.body.temperature).toBe(0.7);
    await set("temperature", "");
    await translateFile();
    expect("temperature" in sent.at(-1)!.body).toBe(false);
    await boot(null);
    expect(el("temperature").value).toBe("");
  });

  it("tidies the Base URL and warns about a key over remote http", async () => {
    await boot();
    await set("baseUrl", "localhost:1234/v1/chat/completions");
    expect(el("baseUrl").value).toBe("http://localhost:1234/v1");
    expect(sent.at(-1)!.url).toBe("http://localhost:1234/v1/models");
    await set("apiKey", "sk-test");
    expect(el("keyWarning").hidden).toBe(true);
    await set("baseUrl", "http://llm.example.com/v1");
    await set("apiKey", "sk-test");
    expect(el("keyWarning").hidden).toBe(false);
    await set("baseUrl", ""); // back to the preset's own address
    expect(el("baseUrl").value).toBe("http://localhost:1234/v1");
  });

  it("says a wrong address is not connected", async () => {
    await boot();
    serve(() => new Response("<html>router login</html>"));
    click("testBtn");
    await vi.waitFor(() => expect(el("connStatus").textContent).toMatch(/did not return a model list/));
    expect(el("connDot").classList.contains("fail")).toBe(true);
  });
});

describe("switching providers", () => {
  const keyFor = (host: string) =>
    sent.filter((r) => r.url.includes(host)).map((r) => r.headers.Authorization);
  const savedApp = () => tauri.store.get("app") as any;

  it("never sends one provider's key to another, and never saves it", async () => {
    await boot({ presetId: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt" });
    await set("apiKey", "sk-OPENAI");
    expect(keyFor("api.openai.com")).toEqual(["Bearer sk-OPENAI"]);

    await set("preset", "deepseek");
    expect(el("apiKey").value).toBe("");
    await set("apiKey", "sk-DEEPSEEK");
    await set("preset", "custom");
    await set("baseUrl", "http://192.168.1.50:9000/v1");
    await set("preset", "ollama");
    expect(sent.filter((r) => !/openai|deepseek/.test(r.url)).map((r) => r.headers.Authorization)).toEqual([
      undefined,
      undefined,
    ]);
    expect(keyFor("api.deepseek.com")).toEqual(["Bearer sk-DEEPSEEK"]);

    await set("preset", "openai"); // its own key comes back for this session
    expect(keyFor("api.openai.com").at(-1)).toBe("Bearer sk-OPENAI");
    expect(JSON.stringify([...tauri.store])).not.toContain("sk-");
  });

  it("clears the key when the Base URL moves to another host, even without leaving the field", async () => {
    await boot({ presetId: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt" });
    await set("apiKey", "sk-OPENAI");
    await set("baseUrl", "https://api.openai.com/v2"); // same host: keep it
    expect(el("apiKey").value).toBe("sk-OPENAI");
    await openFile(SRT("hello"));
    el("baseUrl").value = "https://evil.example.com/v1"; // typed, no change event yet
    await translateFile();
    expect(keyFor("evil.example.com")).toEqual([undefined]);
    expect(el("apiKey").value).toBe("");
  });

  it("remembers each provider's address and model, also after a restart", async () => {
    await boot({ presetId: "custom", baseUrl: "http://192.168.1.50:9000/v1", model: "mine" });
    await set("preset", "lmstudio");
    expect(el("baseUrl").value).toBe("http://localhost:1234/v1");
    await set("model", "local-model");
    await boot(null);
    await set("preset", "custom");
    expect([el("baseUrl").value, el("model").value]).toEqual(["http://192.168.1.50:9000/v1", "mine"]);
    await set("preset", "lmstudio");
    expect(el("model").value).toBe("local-model");
    expect(savedApp().endpoints.custom).toEqual({ baseUrl: "http://192.168.1.50:9000/v1", model: "mine" });
  });

  it("does not probe a custom endpoint that has no address yet", async () => {
    await boot();
    const before = sent.length;
    await set("preset", "custom");
    expect(sent.length).toBe(before);
    expect(el("connStatus").textContent).toMatch(/Base URL/);
  });
});

const disabled = (id: string) => el<HTMLButtonElement>(id).disabled;
const shown = () => cells().map((c) => c.textContent);
const press = (init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  document.dispatchEvent(event);
  return event;
};
/** A server that answers each chat request only when told to. */
function slowServer() {
  const waiting: (() => void)[] = [];
  serve((url, body, init) => {
    if (url.endsWith("/models")) return models("m1");
    return new Promise((resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject("Request canceled"));
      waiting.push(() => resolve(translate(body, (s) => s.toUpperCase())));
    });
  });
  return { waiting, answerNext: () => waiting.shift()!() };
}
const chats = () => sent.filter((s) => s.url.endsWith("/chat/completions"));
/** Fails with this status from the given chat request on. */
const failingFrom = (n: number, status: number): Handler => (url, body) => {
  if (url.endsWith("/models")) return models("m1");
  return chats().length >= n ? json({ error: { message: "nope" } }, { status }) : translate(body, (s) => s.toUpperCase());
};
const fr = { model: "m1", targetLang: "fr" };

describe("model name", () => {
  const status = () => el("connStatus").textContent;

  it("is never replaced, and a name the server does not list is pointed out", async () => {
    serve(() => models("embedding-1", "models/gemini-9", "llama:latest"));
    await boot({ model: "my-tune" });
    expect(el("model").value).toBe("my-tune");
    expect(status()).toBe('Connected — 3 model(s). "my-tune" is not in the server\'s list');
    await set("model", "gemini-9");
    click("testBtn");
    await flush();
    expect(status()).toBe("Connected — 3 model(s)");
  });

  it("is picked when empty, but not one that cannot chat", async () => {
    serve(() => models("text-embedding-3", "whisper-1", "chatty"));
    await boot({ model: "" });
    expect(el("model").value).toBe("chatty");
    serve(() => models("text-embedding-3"));
    await boot({ model: "" });
    expect(el("model").value).toBe("");
  });

  it("does not come from the server the user has just left", async () => {
    const waiting: (() => void)[] = [];
    serve((url) =>
      url.includes(":1234") ? new Promise((r) => waiting.push(() => r(models("old", "older")))) : models("new"),
    );
    await boot({ model: "" });
    await set("preset", "ollama");
    expect(el("model").value).toBe("new");
    waiting.forEach((answer) => answer());
    await flush();
    expect(status()).toBe("Connected — 1 model(s)");
    await set("model", "");
    await set("preset", "openai"); // waits for a key, so it sends nothing itself
    expect(el("model").value).toBe("");
  });
});

describe("option fields", () => {
  it.each([
    ["batchSize", "99999", "100"],
    ["batchSize", "0", "1"],
    ["batchSize", "2.6", "3"],
    ["batchSize", "", "10"],
    ["contextLines", "-3", "0"],
    ["parallelRequests", "500", "8"],
    ["temperature", "5", "2"],
    ["temperature", "0.35", "0.35"],
    ["temperature", "", ""],
    ["timeoutSec", "1", "5"],
  ])("%s %j becomes %j", async (id, typed, used) => {
    await boot(fr);
    await set(id, typed);
    expect(el(id).value).toBe(used);
    expect((tauri.store.get("app") as any)[id]).toBe(used === "" ? null : Number(used));
  });

  it("saves notes and glossary while typing, and counts the terms", async () => {
    await boot(fr);
    el("glossary").value = "king -> roi\nqueen\treine\nnonsense\n# note";
    el("glossary").dispatchEvent(new Event("input"));
    expect(el("glossaryInfo").textContent).toBe('2 term(s), 1 line(s) ignored: write "term = translation"');
    await vi.waitFor(() => expect((tauri.store.get("app") as any).glossary).toContain("queen"));
  });
});

describe("messages and shortcuts", () => {
  it("keeps an error until it is dismissed", async () => {
    await boot(fr);
    vi.useFakeTimers();
    try {
      click("translateBtn"); // disabled: nothing happens
      press({ key: "s", ctrlKey: true });
      await tauri.drop!({ payload: { type: "drop", paths: ["C:/a.txt"] } });
      expect(toastText()).toContain("Unsupported file");
      vi.advanceTimersByTime(60_000);
      expect(el("toast").hidden).toBe(false);
      expect(el("toast").getAttribute("role")).toBe("alert");
      click("toastClose");
      expect(el("toast").hidden).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says why a dropped file could not be opened", async () => {
    await boot(fr);
    await tauri.drop!({ payload: { type: "drop", paths: ["C:/gone.srt"] } });
    expect(toastText()).toBe("Open failed: Could not read C:/gone.srt");
  });

  it("works on a Russian or Arabic keyboard, and goes by the letter on Dvorak", async () => {
    await boot(fr);
    await openFile(SRT("Hello"));
    await translateFile();
    press({ key: "ы", code: "KeyS", ctrlKey: true });
    await flush();
    expect(tauri.saveDialog.length).toBe(1);
    press({ key: "o", code: "KeyS", ctrlKey: true });
    press({ key: "س", code: "KeyS", ctrlKey: true, altKey: true });
    await flush();
    expect(tauri.saveDialog.length).toBe(1);
  });
});

describe("start", () => {
  it("tells the user when the settings file was damaged", async () => {
    tauri.damaged = "C:/app/settings.bak.json";
    await boot(null);
    expect(toastText()).toContain("C:/app/settings.bak.json");
    expect(el("toast").classList.contains("error")).toBe(true);
  });
});

describe("keyboard and screen reader", () => {
  it("announces the highlighted model, and closes the list when the focus leaves", async () => {
    serve(() => models("a", "b"));
    await boot({ model: "a" });
    const model = el("model");
    model.dispatchEvent(new Event("focus"));
    model.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    model.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    const active = document.getElementById(model.getAttribute("aria-activedescendant")!)!;
    expect(active.textContent).toBe("b");
    expect(active.getAttribute("aria-selected")).toBe("true");
    model.dispatchEvent(new Event("blur"));
    expect(el("modelMenu").hidden).toBe(true);
    expect(model.hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("names every control, and reports progress", async () => {
    await boot(fr);
    await openFile(SRT("Hello", "Bye"));
    await translateFile();
    expect(cells()[1].getAttribute("aria-label")).toBe("Translation of line 2");
    expect(document.querySelectorAll(".retrans")[1].getAttribute("aria-label")).toBe("Retranslate line 2");
    expect(el("progress").getAttribute("aria-valuenow")).toBe("100");
    expect(el("connState").textContent).toBe("connected");
    const unnamed = [...document.querySelectorAll<HTMLElement>("button, input, select, textarea")].filter(
      (e) => !(e as HTMLInputElement).labels?.length && !e.getAttribute("aria-label") && !/\p{L}/u.test(e.textContent ?? ""),
    );
    expect(unnamed.map((e) => e.id || e.className)).toEqual([]);
  });
});

describe("editing a line", () => {
  it("a visit to a cell changes nothing", async () => {
    await boot(fr);
    await openFile(SRT("Hello", "1945", "World"));
    expect(shown()).toEqual(["", "1945", ""]);
    for (const cell of cells()) {
      cell.dispatchEvent(new Event("focus"));
      cell.dispatchEvent(new Event("blur"));
    }
    expect(disabled("saveBtn")).toBe(true);
    await translateFile();
    expect(await savedLines()).toEqual(["HELLO", "1945", "WORLD"]);
  });

  it("Ctrl+S saves what is on screen, also while the cursor is in the cell", async () => {
    await boot(fr);
    await openFile(SRT("Hello"));
    cells()[0].textContent = "Salut";
    cells()[0].dispatchEvent(new Event("input", { bubbles: true }));
    press({ key: "s", code: "KeyS", ctrlKey: true });
    await flush();
    expect(tauri.written.at(-1)!.contents).toContain("Salut");
  });

  it("can empty a line", async () => {
    await boot(fr);
    await openFile(SRT("Subtitles by X", "Hello"));
    await translateFile();
    editCell(0, "");
    expect(await savedLines()).toEqual(["", "HELLO"]);
  });
});

describe("one run at a time", () => {
  it("refuses to open a file while a run is active", async () => {
    await boot(fr);
    const { waiting, answerNext } = slowServer();
    await openFile(SRT("Hello"), "C:/subs/a.srt");
    click("translateBtn");
    await vi.waitFor(() => expect(waiting.length).toBe(1));
    await openFile(SRT("Other"), "C:/subs/b.srt");
    expect(toastText()).toContain("running");
    expect(el("fileInfo").textContent).toContain("a.srt");
    expect(el("recentFiles")).toMatchObject({ disabled: true });
    answerNext();
    await vi.waitFor(() => expect(shown()).toEqual(["HELLO"]));
  });

  it("starts one run when Translate is pressed twice while the model is looked up", async () => {
    await boot(fr);
    await openFile(SRT("Hello"));
    await set("model", "");
    click("translateBtn");
    click("translateBtn");
    press({ key: "Enter", ctrlKey: true });
    await vi.waitFor(() => expect(shown()).toEqual(["HELLO"]));
    await flush();
    expect(chats().length).toBe(1);
  });

  it("blocks the page's own reload keys and menu, and asks before a reload loses work", async () => {
    await boot(fr);
    await openFile(SRT("Hello"));
    expect(press({ key: "F5" }).defaultPrevented).toBe(true);
    expect(press({ key: "r", code: "KeyR", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(press({ key: "ق", code: "KeyR", ctrlKey: true }).defaultPrevented).toBe(true);
    const menu = (target: HTMLElement) =>
      !target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    expect(menu(document.body)).toBe(true);
    expect(menu(el("contextNote"))).toBe(false);
    const leaving = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    expect(leaving()).toBe(false);
    await translateFile();
    expect(leaving()).toBe(true);
    await savedLines();
    expect(leaving()).toBe(false);
  });
});

describe("a run that did not finish everything", () => {
  const many = SRT(...Array.from({ length: 9 }, (_, i) => `line ${i}`));

  it("cannot be saved when nothing was translated", async () => {
    await boot({ ...fr, batchSize: 3 });
    serve(failingFrom(0, 401));
    await openFile(many);
    await translateFile();
    expect(toastText()).toMatch(/^Error: .*0 of 9 lines translated/);
    expect(shown().join("")).toBe("");
    expect(disabled("saveBtn")).toBe(true);
    expect(el("findReplace").hidden).toBe(true);
  });

  it("shows which lines are missing, and then translates only those", async () => {
    await boot({ ...fr, batchSize: 3 });
    serve(failingFrom(2, 401));
    await openFile(many);
    await translateFile();
    expect(toastText()).toContain("3 of 9 lines translated");
    expect(shown()).toEqual(["LINE 0", "LINE 1", "LINE 2", "", "", "", "", "", ""]);
    editCell(0, "mine");

    serve(echoServer);
    sent = [];
    tauri.press = "Only what is left";
    await translateFile();
    expect(tauri.asked[0]).toContain("3 of 9");
    expect(chats().length).toBe(2);
    expect(shown()[0]).toBe("mine");
    expect(toastText()).toBe("Done — 9 of 9 lines translated.");
  });

  it("leaves finished lines alone when the user cancels the question", async () => {
    await boot(fr);
    await openFile(SRT("Hello"));
    await translateFile();
    editCell(0, "mine");
    sent = [];
    tauri.press = "Cancel";
    await translateFile();
    expect(chats().length).toBe(0);
    expect(shown()).toEqual(["mine"]);
  });

  it("keeps the old translation when redoing it fails, in the same and in another language", async () => {
    await boot({ ...fr, targetLang: "ar" });
    await openFile(SRT("Hello"));
    await translateFile();
    serve(failingFrom(0, 401));
    await translateFile();
    expect(shown()).toEqual(["HELLO"]);
    await set("targetLang", "fr");
    await translateFile();
    expect(tauri.asked.at(-1)).toMatch(/into Arabic.*into French/);
    expect(shown()).toEqual(["HELLO"]);
    expect(cells()[0].lang).toBe("ar");
  });

  it("does not mix two languages", async () => {
    await boot({ ...fr, batchSize: 3 });
    await openFile(many);
    await translateFile();
    await set("targetLang", "es");
    sent = [];
    serve(failingFrom(2, 401));
    await translateFile();
    expect(shown().filter(Boolean)).toEqual(["LINE 0", "LINE 1", "LINE 2"]);
    expect(cells()[0].lang).toBe("es");
  });
});

describe("retranslating one line", () => {
  const again = (i: number) => document.querySelectorAll<HTMLButtonElement>(".retrans")[i].click();

  it("gives the lines above as context, and can be cancelled", async () => {
    await boot(fr);
    await openFile(SRT("one", "two", "three"));
    await translateFile();
    sent = [];
    const { waiting } = slowServer();
    again(2);
    await vi.waitFor(() => expect(waiting.length).toBe(1));
    const prompt = chats()[0].body.messages.at(-1).content;
    expect(prompt).toContain("one  =>  ONE\ntwo  =>  TWO");
    expect(prompt).not.toMatch(/\[\[[01]\]\]/);
    expect(cells()[2].contentEditable).toBe("false");
    expect(disabled("translateBtn")).toBe(true);
    click("cancelBtn");
    await vi.waitFor(() => expect(disabled("translateBtn")).toBe(false));
    expect(toastText()).toBe("Cancelled.");
    expect(shown()).toEqual(["ONE", "TWO", "THREE"]);
  });

  it("works on a file that was not translated yet", async () => {
    await boot(fr);
    await openFile(SRT("one", "two"));
    again(1);
    await vi.waitFor(() => expect(shown()).toEqual(["", "TWO"]));
    expect(disabled("saveBtn")).toBe(false);
  });
});

describe("a new file", () => {
  it("does not keep the last file's progress", async () => {
    await boot(fr);
    await openFile(SRT("Hello"));
    await translateFile();
    expect(el("progressWrap").hidden).toBe(false);
    await openFile(SRT("Other"), "C:/subs/b.srt");
    expect(el("progressWrap").hidden).toBe(true);
    expect(el("progressText").textContent).toBe("");
    expect(disabled("saveBtn")).toBe(true);
    expect(el("findReplace").hidden).toBe(true);
  });
});

describe("right-to-left targets", () => {
  const [RLE, LRE, PDF] = ["\u202b", "\u202a", "\u202c"];
  const arabic = async (reply: string) => {
    await boot({ model: "m1", targetLang: "ar" });
    serve((url, body) => (url.endsWith("/models") ? models("m1") : translate(body, () => reply)));
    await openFile(SRT("The queen is on H1 now."));
    await translateFile();
  };

  it("finds text next to a Latin word, and keeps the marks after Replace all", async () => {
    await arabic("الملكة في H1 الآن.");
    expect(cells()[0].textContent).toBe("الملكة في H1 الآن.");
    await set("findInput", "في H1");
    await set("replaceInput", "في H2");
    click("replaceAllBtn");
    expect(toastText()).toBe("Replaced 1 occurrence(s).");
    expect(await savedLines()).toEqual([`${RLE}الملكة في ${LRE}H2${PDF} الآن.${PDF}`]);
  });

  it("puts the marks on a line edited by hand", async () => {
    await arabic("نعم.");
    editCell(0, "H1 مغطى.");
    expect(await savedLines()).toEqual([`${RLE}${LRE}H1${PDF} مغطى.${PDF}`]);
  });

  it("does not count a visit to a cell as an edit", async () => {
    await arabic("الملكة في H1.");
    const before = await savedLines();
    editCell(0, cells()[0].textContent!);
    expect(await savedLines()).toEqual(before);
  });

  it("keeps the direction of the finished translation when another target is picked", async () => {
    await arabic("نعم.");
    expect(cells()[0]).toMatchObject({ dir: "rtl", lang: "ar" });
    await set("targetLang", "fr");
    expect(cells()[0]).toMatchObject({ dir: "rtl", lang: "ar" });
    editCell(0, "لا.");
    expect(await savedLines()).toEqual([`${RLE}لا.${PDF}`]);
  });

  it("lets each original line find its own direction, and leaves the page in English", async () => {
    await arabic("نعم.");
    expect(originals()[0].dir).toBe("auto");
    expect(document.documentElement.lang).toBe("en");
  });
});

describe("opening a file", () => {
  it("says how many drawing and karaoke lines stay as they are", async () => {
    await boot();
    const line = (text: string) => `Dialogue: 0,0:00:01.00,0:00:02.00,D,,0,0,0,,${text}\n`;
    await openFile(
      `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n` +
        line("Hello") + line("{\\p1}m 0 0 l 1 1") + line("{\\k20}ka"),
      "C:/subs/a.ass",
    );
    expect(el("fileInfo").textContent).toBe("a.ass — 3 line(s) · ASS · 2 drawing or karaoke line(s) stay as they are");
  });
});

describe("saving", () => {
  it("suggests the source's folder and the language of the last run", async () => {
    await boot({ model: "m1", targetLang: "ar" });
    await openFile(SRT("Hello"), "C:/subs/movie.en.srt");
    await translateFile();
    await set("targetLang", "fr");
    click("saveBtn");
    await flush();
    expect(tauri.saveDialog).toEqual([
      { defaultPath: "C:/subs/movie.ar.srt", filters: [{ name: "Subtitles", extensions: ["srt"] }] },
    ]);
  });
});

describe("find & replace", () => {
  it("does not touch formatting tags", async () => {
    await boot({ model: "m1", targetLang: "fr" });
    await openFile(SRT("<i>in it</i>"));
    await translateFile();
    await set("findInput", "I");
    await set("replaceInput", "X");
    click("replaceAllBtn");
    expect(await savedLines()).toEqual(["<i>XN XT</i>"]);
    await set("findInput", "i");
    click("replaceAllBtn");
    expect(toastText()).toBe("No matches.");
  });
});
