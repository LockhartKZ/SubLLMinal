import { getCurrentWebview } from "@tauri-apps/api/webview";
import { message } from "@tauri-apps/plugin-dialog";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";

import { parseSubtitle, type ParsedSubtitle } from "./lib/subtitle";
import type { Cue } from "./lib/subtitle/types";
import {
  INVALID_BASE_URL,
  LlmClient,
  LlmError,
  normalizeBaseUrl,
  reasoningEffortFor,
  sendsKeyInClear,
  type FetchLike,
  type LlmConfig,
} from "./lib/llm/client";
import { ENDPOINT_PRESETS, groupedPresets } from "./lib/llm/presets";
import { BIDI_CONTROLS, isDrawingOrKaraoke, isTranslatable, replaceInText } from "./lib/subtitle/tags";
import { fixRtlText } from "./lib/translate/bidi";
import { translateCues, type TranslateResult } from "./lib/translate/engine";
import { describeGlossary, parseGlossary } from "./lib/translate/glossary";
import { TONE_OPTIONS } from "./lib/translate/tone";
import { assessReadability, DEFAULT_LIMITS } from "./lib/subtitle/readability";
import {
  AUTO_DETECT,
  LANGUAGES,
  isRtl,
  promptName,
} from "./lib/translate/languages";
import {
  openSubtitle,
  loadPath,
  saveSubtitle,
  defaultOutputPath,
  revealInFolder,
  type LoadedFile,
} from "./lib/io/files";
import { DEFAULT_SETTINGS, loadSettings, rescueSettings, saveSettings, type AppSettings } from "./lib/settings";
import {
  filterModels,
  isListed,
  moveHighlight,
  pickChatModel,
  shouldDiscoverModels,
  visibleOptions,
} from "./lib/ui/modelPicker";

// The plugin-http fetch runs in the Rust layer (no CORS). It adds the page's
// Origin to every request, which Ollama on Windows and Anthropic refuse; an
// empty Origin makes it send none (needs its `unsafe-headers` feature).
const transport: FetchLike = (input, init) =>
  tauriFetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), Origin: "" } });

let settings: AppSettings;
let loaded: LoadedFile | null = null;
let parsed: ParsedSubtitle | null = null;
/** Set while a run is active: only one at a time, and no other file meanwhile. */
let abort: AbortController | null = null;
/** Whether the translation has changed since it was last saved. */
let unsaved = false;
let lastSavedPath: string | null = null;
let translateStart = 0;
/** Language of the last run on this file; null before the first one. */
let runLang: string | null = null;
/** cue id -> the editable text element inside its translation cell. */
const transCells = new Map<string, HTMLElement>();
/** cue id -> the reading-speed warning badge in its translation cell. */
const transBadges = new Map<string, HTMLElement>();

// ---- tiny DOM helpers -------------------------------------------------------

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function btn(id: string): HTMLButtonElement {
  return el<HTMLButtonElement>(id);
}

function option(value: string, label: string): HTMLOptionElement {
  const o = document.createElement("option");
  o.value = value;
  o.textContent = label;
  return o;
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbort(err: unknown): boolean {
  // Cancelling mid-request surfaces as LlmError("aborted"), not a DOMException.
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof LlmError && err.kind === "aborted")
  );
}

let toastTimer: number | undefined;
function toast(text: string, error = false): void {
  const t = el("toast");
  el("toastText").textContent = text;
  t.classList.toggle("error", error);
  t.setAttribute("role", error ? "alert" : "status");
  t.hidden = false;
  clearTimeout(toastTimer);
  // An error stays until it is dismissed or another message takes its place.
  if (!error) toastTimer = window.setTimeout(() => (t.hidden = true), 4000);
}

function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

// ---- populate static controls ----------------------------------------------

function fillPresets(): void {
  const sel = el<HTMLSelectElement>("preset");
  for (const group of groupedPresets()) {
    if (!group.label) {
      // unlabelled (custom catch-all): append directly, no <optgroup> header
      for (const p of group.presets) sel.appendChild(option(p.id, p.label));
      continue;
    }
    const og = document.createElement("optgroup");
    og.label = group.label;
    for (const p of group.presets) og.appendChild(option(p.id, p.label));
    sel.appendChild(og);
  }
}

function fillLanguages(): void {
  const src = el<HTMLSelectElement>("sourceLang");
  const tgt = el<HTMLSelectElement>("targetLang");
  src.appendChild(option(AUTO_DETECT.code, AUTO_DETECT.name));
  for (const l of LANGUAGES) {
    const label = `${l.name} — ${l.native}`;
    src.appendChild(option(l.code, label));
    tgt.appendChild(option(l.code, label));
  }
}

function fillTones(): void {
  const sel = el<HTMLSelectElement>("tone");
  for (const t of TONE_OPTIONS) sel.appendChild(option(t.id, t.label));
}

// ---- model combobox ---------------------------------------------------------
// A custom dropdown (input + caret + a menu we render) replaces the native
// <datalist>, so it lists ONLY the models the current endpoint serves — no
// browser autofill "Saved data" from a different server. See lib/ui/modelPicker.

/** Models the current endpoint serves (deduped); the menu is filtered from these. */
let modelOptions: string[] = [];
/** Index of the highlighted row in the open menu, or -1 for none. */
let modelHighlight = -1;
/** True while the user is typing — the menu filters by the field text only then.
 *  When the menu is just opened (focus/caret) it shows every model. */
let modelFiltering = false;

function modelInput(): HTMLInputElement {
  return el<HTMLInputElement>("model");
}
function modelMenuOpen(): boolean {
  return !el("modelMenu").hidden;
}

function fillModels(models: string[]): void {
  modelOptions = filterModels(models, ""); // dedupe, keep order
  const input = modelInput();
  // Auto-pick only into an empty field: a typed or remembered model stays.
  if (!input.value) {
    settings.model = input.value = pickChatModel(modelOptions);
    void saveSettings(settings);
  }
  if (modelMenuOpen()) renderModelMenu();
}

/** Number of the latest model-list request. The answer to an older one is about
 *  a server the user has left, and is ignored. */
let probe = 0;

/** Drop the discovered model list — e.g. when switching providers or when a
 *  probe fails, so one endpoint's models never linger under another. */
function clearModels(): void {
  probe++;
  modelOptions = [];
  modelHighlight = -1;
  if (modelMenuOpen()) renderModelMenu();
}

/** Whether the currently-selected endpoint can be auto-probed now (local always;
 *  key-gated cloud only once a key is entered). Explicit buttons bypass this. */
function canDiscoverModels(): boolean {
  const preset = ENDPOINT_PRESETS.find((p) => p.id === el<HTMLSelectElement>("preset").value);
  return shouldDiscoverModels({
    needsKey: preset?.needsKey ?? false,
    apiKey: el<HTMLInputElement>("apiKey").value,
  });
}

/** Auto-probe if allowed; otherwise clear stale models and prompt for a key. */
function discoverModelsIfAllowed(): void {
  if (!settings.baseUrl) {
    clearModels();
    setConn("unknown", "Enter the server's Base URL.");
  } else if (canDiscoverModels()) {
    void testConnection();
  } else {
    clearModels();
    setConn("unknown", "Enter the API key for this provider, then Test connection.");
  }
}

function renderModelMenu(): void {
  renderModelOptions();
  // Tells a screen reader which row the arrow keys are on.
  if (modelHighlight < 0) modelInput().removeAttribute("aria-activedescendant");
  else modelInput().setAttribute("aria-activedescendant", `model-option-${modelHighlight}`);
}

function renderModelOptions(): void {
  const menu = el<HTMLUListElement>("modelMenu");
  const shown = visibleOptions(modelOptions, modelInput().value, modelFiltering);
  menu.replaceChildren();
  if (shown.length === 0) {
    const li = document.createElement("li");
    li.className = "combo-empty";
    li.textContent = modelOptions.length
      ? "No match"
      : canDiscoverModels()
        ? "No models — run Test connection"
        : "Enter the API key for this provider, then Test connection";
    menu.appendChild(li);
    modelHighlight = -1;
    return;
  }
  if (modelHighlight >= shown.length) modelHighlight = -1;
  shown.forEach((m, i) => {
    const li = document.createElement("li");
    li.id = `model-option-${i}`;
    li.className = "combo-option" + (i === modelHighlight ? " active" : "");
    li.textContent = m;
    li.title = m;
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", i === modelHighlight ? "true" : "false");
    // mousedown (not click) so we beat the input's blur and keep focus.
    li.addEventListener("mousedown", (e) => {
      e.preventDefault();
      selectModel(m);
    });
    if (i === modelHighlight) queueMicrotask(() => li.scrollIntoView({ block: "nearest" }));
    menu.appendChild(li);
  });
}

function openModelMenu(): void {
  el("modelMenu").hidden = false;
  el("modelCombo").classList.add("open");
  modelInput().setAttribute("aria-expanded", "true");
  renderModelMenu();
}

function closeModelMenu(): void {
  el("modelMenu").hidden = true;
  el("modelCombo").classList.remove("open");
  modelInput().setAttribute("aria-expanded", "false");
  modelInput().removeAttribute("aria-activedescendant");
  modelHighlight = -1;
  modelFiltering = false; // next open shows the full list again
}

function selectModel(model: string): void {
  modelInput().value = model;
  closeModelMenu();
  persist(); // reads #model into settings.model and saves
}

function setupModelDropdown(): void {
  const input = modelInput();

  input.addEventListener("focus", () => {
    modelFiltering = false; // a fresh open always shows the full list
    openModelMenu();
  });
  input.addEventListener("input", () => {
    modelHighlight = -1;
    modelFiltering = true; // typing narrows the list; opening doesn't
    modelMenuOpen() ? renderModelMenu() : openModelMenu();
  });
  input.addEventListener("keydown", (e) => {
    const shown = visibleOptions(modelOptions, input.value, modelFiltering);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!modelMenuOpen()) openModelMenu();
      modelHighlight = moveHighlight(shown.length, modelHighlight, e.key === "ArrowDown" ? 1 : -1);
      renderModelMenu();
    } else if (e.key === "Enter" && modelMenuOpen() && modelHighlight >= 0) {
      e.preventDefault();
      selectModel(shown[modelHighlight]);
    } else if (e.key === "Escape" && modelMenuOpen()) {
      e.preventDefault();
      e.stopPropagation(); // don't let the global Esc abort a running translation
      closeModelMenu();
    }
  });

  el("modelToggle").addEventListener("mousedown", (e) => {
    e.preventDefault(); // keep input focus
    if (modelMenuOpen()) closeModelMenu();
    else {
      modelFiltering = false; // caret shows the full list
      input.focus();
      openModelMenu();
    }
  });

  input.addEventListener("blur", closeModelMenu); // Tab; a click on a row keeps the focus

  // Click anywhere outside the combobox closes the menu.
  document.addEventListener("mousedown", (e) => {
    if (!el("modelCombo").contains(e.target as Node)) closeModelMenu();
  });
}

// ---- settings <-> form ------------------------------------------------------

function applySettings(s: AppSettings): void {
  el<HTMLSelectElement>("preset").value = s.presetId;
  el<HTMLInputElement>("baseUrl").value = s.baseUrl;
  el<HTMLInputElement>("model").value = s.model;
  el<HTMLInputElement>("apiKey").value = s.apiKey;
  el<HTMLSelectElement>("sourceLang").value = s.sourceLang;
  el<HTMLSelectElement>("targetLang").value = s.targetLang;
  el<HTMLInputElement>("batchSize").value = String(s.batchSize);
  el<HTMLInputElement>("contextLines").value = String(s.contextLines);
  el<HTMLInputElement>("parallelRequests").value = String(s.parallelRequests);
  el<HTMLInputElement>("temperature").value = String(s.temperature ?? "");
  el<HTMLInputElement>("timeoutSec").value = String(s.timeoutSec ?? "");
  el<HTMLTextAreaElement>("contextNote").value = s.contextNote;
  el<HTMLTextAreaElement>("glossary").value = s.glossary;
  el<HTMLSelectElement>("tone").value = s.tone;
  el<HTMLInputElement>("refine").checked = s.refine;
  el<HTMLInputElement>("reasoning").checked = s.reasoning;
  const preset = ENDPOINT_PRESETS.find((p) => p.id === s.presetId);
  el("presetHint").textContent = preset?.hint ?? "";
  showGlossaryInfo();
}

function showGlossaryInfo(): void {
  el("glossaryInfo").textContent = describeGlossary(el<HTMLTextAreaElement>("glossary").value);
}

/** Read the form fields (everything except programmatic state like recentFiles). */
function gatherSettings(): Omit<AppSettings, "recentFiles" | "endpoints"> {
  /** The number in a field, kept within the field's own limits. */
  const num = <T extends number | null>(id: string, empty: T): number | T => {
    const input = el<HTMLInputElement>(id);
    const typed = parseFloat(input.value);
    const whole = input.step ? typed : Math.round(typed);
    const n = Number.isFinite(typed) ? Math.min(Number(input.max), Math.max(Number(input.min), whole)) : empty;
    input.value = String(n ?? ""); // show what is used
    return n;
  };
  const baseUrl = el<HTMLInputElement>("baseUrl").value.trim();
  return {
    presetId: el<HTMLSelectElement>("preset").value,
    baseUrl: normalizeBaseUrl(baseUrl) ?? baseUrl,
    model: el<HTMLInputElement>("model").value.trim(),
    apiKey: el<HTMLInputElement>("apiKey").value,
    sourceLang: el<HTMLSelectElement>("sourceLang").value,
    targetLang: el<HTMLSelectElement>("targetLang").value,
    batchSize: num("batchSize", DEFAULT_SETTINGS.batchSize),
    contextLines: num("contextLines", DEFAULT_SETTINGS.contextLines),
    parallelRequests: num("parallelRequests", DEFAULT_SETTINGS.parallelRequests),
    temperature: num("temperature", null),
    timeoutSec: num("timeoutSec", null),
    contextNote: el<HTMLTextAreaElement>("contextNote").value,
    glossary: el<HTMLTextAreaElement>("glossary").value,
    tone: el<HTMLSelectElement>("tone").value,
    refine: el<HTMLInputElement>("refine").checked,
    reasoning: el<HTMLInputElement>("reasoning").checked,
  };
}

/** Scheme, host and port; "" when there is no usable address. */
function originOf(baseUrl: string): string {
  const url = normalizeBaseUrl(baseUrl);
  return url ? new URL(url).origin : "";
}

function persist(): void {
  const next = gatherSettings();
  const was = originOf(settings.baseUrl);
  if (
    next.apiKey &&
    next.apiKey === settings.apiKey &&
    next.presetId === settings.presetId &&
    was &&
    originOf(next.baseUrl) !== was
  ) {
    next.apiKey = el<HTMLInputElement>("apiKey").value = "";
    toast("API key cleared: it was for another server.");
  }
  settings = { ...settings, ...next };
  void saveSettings(settings);
  updateKeyWarning();
}

function updateKeyWarning(): void {
  el("keyWarning").hidden = !(settings.apiKey && sendsKeyInClear(settings.baseUrl));
}

function currentConfig(): LlmConfig {
  const cloud = ENDPOINT_PRESETS.find((p) => p.id === settings.presetId)?.category === "cloud";
  return {
    baseUrl: settings.baseUrl,
    model: settings.model,
    apiKey: settings.apiKey.trim() || undefined,
    temperature: settings.temperature ?? undefined,
    timeoutMs: (settings.timeoutSec ?? (cloud ? 120 : 600)) * 1000,
    // Always explicit: "medium" when the toggle is on, "none" when off (so we
    // actively disable thinking instead of leaving it to the model's default).
    reasoningEffort: reasoningEffortFor(settings.reasoning),
  };
}

// ---- recent files -----------------------------------------------------------

function addRecent(path: string): void {
  settings.recentFiles = [path, ...settings.recentFiles.filter((p) => p !== path)].slice(0, 8);
  void saveSettings(settings);
  renderRecent();
}

function renderRecent(): void {
  const sel = el<HTMLSelectElement>("recentFiles");
  sel.innerHTML = "";
  if (settings.recentFiles.length === 0) {
    sel.hidden = true;
    return;
  }
  sel.appendChild(option("", "Recent files…"));
  for (const p of settings.recentFiles) {
    const o = option(p, p.split(/[\\/]/).pop() ?? p);
    o.title = p;
    sel.appendChild(o);
  }
  sel.value = "";
  sel.hidden = false;
}

/** Tell the user when a file cannot be opened now. */
function isBusy(): boolean {
  if (abort) toast("A translation is running. Cancel it first.", true);
  return abort !== null;
}

async function openRecent(): Promise<void> {
  const sel = el<HTMLSelectElement>("recentFiles");
  const path = sel.value;
  sel.value = "";
  if (!path) return;
  try {
    const file = await loadPath(path);
    if (file) handleLoaded(file);
    else toast("Could not open (unsupported or missing file).", true);
  } catch (err) {
    toast(`Open failed: ${msg(err)}`, true);
  }
}

// ---- file handling & preview ------------------------------------------------

function handleLoaded(file: LoadedFile): void {
  if (isBusy()) return;
  loaded = file;
  parsed = parseSubtitle(file.content, file.format);
  runLang = null;
  const skipped = parsed.cues.filter((c) => isDrawingOrKaraoke(c.text)).length;
  el("fileInfo").textContent =
    `${file.name} — ${parsed.cues.length} line(s) · ${file.format.toUpperCase()}` +
    (skipped ? ` · ${skipped} drawing or karaoke line(s) stay as they are` : "");
  lastSavedPath = null;
  unsaved = false;
  renderPreview(parsed);
  el("progressWrap").hidden = true;
  el("progressBar").style.width = "0";
  el("progressText").textContent = "";
  updateControls();
  addRecent(file.path);
}

/** The language the Translation column is written in. */
function outputLang(): string {
  return runLang ?? settings.targetLang;
}

/** Lines that have a translation, from the model or the user. */
function isFinished(cue: Cue): boolean {
  return cue.status === "done" || cue.status === "edited";
}

/** Still to be translated. Its text is the source, so the cell stays empty. */
function isPending(cue: Cue): boolean {
  return !isFinished(cue) && isTranslatable(cue.source ?? cue.text);
}

/** What a cell shows: direction marks are for players, the cell has `dir`. */
function shownText(cue: Cue): string {
  if (isPending(cue)) return "";
  return isRtl(outputLang()) ? cue.text.replace(BIDI_CONTROLS, "") : cue.text;
}

/** Store text the user typed or replaced. */
function setUserText(cue: Cue, text: string): void {
  cue.text = isRtl(outputLang()) ? fixRtlText(text) : text;
  cue.status = "edited";
  cue.flag = undefined;
  unsaved = true;
  updateControls();
}

function renderPreview(p: ParsedSubtitle): void {
  const body = el("previewBody");
  body.innerHTML = "";
  transCells.clear();
  transBadges.clear();
  const frag = document.createDocumentFragment();
  for (const cue of p.cues) {
    const row = document.createElement("div");
    row.className = "prow";
    row.dataset.line = String(frag.childElementCount + 1);

    const orig = document.createElement("div");
    orig.className = "cell orig";
    orig.dir = "auto";
    orig.textContent = cue.source ?? cue.text;

    const trans = document.createElement("div");
    trans.className = "cell trans";
    const txt = document.createElement("div");
    txt.className = "txt";
    txt.setAttribute("role", "textbox");
    txt.setAttribute("aria-multiline", "true");
    txt.setAttribute("aria-label", `Translation of line ${row.dataset.line}`);
    // On every change, not on blur: Ctrl+S must save what is on screen, and a
    // visit to a cell is not an edit.
    txt.addEventListener("input", () => {
      setUserText(cue, txt.innerText.replace(/\n+$/, ""));
      txt.classList.remove("pending");
    });
    txt.addEventListener("blur", () => updateBadge(cue)); // reading speed / length
    const retrans = document.createElement("button");
    retrans.className = "retrans";
    retrans.type = "button";
    retrans.textContent = "↻";
    retrans.title = "Retranslate this line";
    retrans.setAttribute("aria-label", `Retranslate line ${row.dataset.line}`);
    retrans.addEventListener("click", () => void retranslateOne(cue));

    const badge = document.createElement("span");
    badge.className = "cps-badge";
    badge.hidden = true;

    trans.append(txt, retrans, badge);
    row.append(orig, trans);
    frag.append(row);
    transCells.set(cue.id, txt);
    transBadges.set(cue.id, badge);
  }
  body.append(frag);
  applyLang();
  refreshTranslationCells();
}

/**
 * Show/refresh the warning badge for one cue: the engine's flag and the reading
 * speed. Advisory only — never blocks Save. Measures the current
 * (translated/edited) `cue.text`; an unfinished or comfortable line shows nothing.
 */
function updateBadge(cue: Cue): void {
  const badge = transBadges.get(cue.id);
  if (!badge) return;
  const r = assessReadability(isFinished(cue) ? cue : { ...cue, text: "" });
  const labels: string[] = [];
  const tips: string[] = [];
  if (cue.flag) {
    labels.push(cue.status === "failed" ? "not translated" : "check");
    tips.push(cue.flag);
  }
  if (r.tooFast && r.cps !== undefined) {
    labels.push(`${Math.round(r.cps)} cps`);
    tips.push(`Reading speed ${r.cps.toFixed(1)} cps exceeds the ${DEFAULT_LIMITS.maxCps} cps guideline — too fast to read comfortably. Shorten the line or it needs more screen time.`);
  }
  if (r.lineTooLong) {
    labels.push(`${r.longestLine} ch`);
    tips.push(`Longest line is ${r.longestLine} characters (max ${DEFAULT_LIMITS.maxLineLength}).`);
  }
  if (r.tooManyLines) {
    labels.push(`${r.lineCount} lines`);
    tips.push(`${r.lineCount} lines (max ${DEFAULT_LIMITS.maxLines}).`);
  }
  badge.textContent = labels.length ? `⚠ ${labels.join(" · ")}` : "";
  badge.title = tips.join("\n");
  badge.hidden = labels.length === 0;
}

/** Tell the cells which language they hold: direction, spelling, fonts. */
function applyLang(): void {
  const lang = outputLang();
  for (const txt of transCells.values()) {
    txt.lang = lang;
    txt.dir = isRtl(lang) ? "rtl" : "ltr";
  }
}

function refreshTranslationCells(): void {
  if (!parsed) return;
  for (const cue of parsed.cues) {
    const cell = transCells.get(cue.id);
    const text = shownText(cue);
    if (cell) {
      if (cell.textContent !== text) cell.textContent = text;
      cell.classList.toggle("pending", isPending(cue));
    }
    updateBadge(cue);
  }
}

// Progress ticks fire once per translated line; refreshing the whole table on
// each would be quadratic on large files. Coalesce to one refresh per frame.
let refreshQueued = false;
function queueRefreshTranslationCells(): void {
  if (refreshQueued) return;
  refreshQueued = true;
  requestAnimationFrame(() => {
    refreshQueued = false;
    refreshTranslationCells();
  });
}

// ---- actions ----------------------------------------------------------------

/** Enable what makes sense now: nothing but Cancel changes the file during a run. */
function updateControls(): void {
  const busy = abort !== null;
  const cues = parsed?.cues ?? [];
  const hasOutput = cues.some(isFinished);
  btn("translateBtn").disabled = busy || cues.length === 0;
  btn("cancelBtn").disabled = !busy;
  btn("browseBtn").disabled = busy;
  el<HTMLSelectElement>("recentFiles").disabled = busy;
  btn("saveBtn").disabled = !hasOutput;
  btn("openFolderBtn").disabled = !lastSavedPath;
  el("findReplace").hidden = !hasOutput;
  btn("replaceAllBtn").disabled = busy;
}

/** Start a run, or return null when one is active. End it with `endRun`. */
function startRun(): AbortController | null {
  if (abort) return null;
  abort = new AbortController();
  setCellsLocked(true);
  updateControls();
  return abort;
}

function endRun(): void {
  abort = null;
  if (!parsed?.cues.some(isFinished)) runLang = null;
  setCellsLocked(false);
  refreshTranslationCells();
  updateControls();
}

function setCellsLocked(locked: boolean): void {
  const body = el("previewBody");
  body.querySelectorAll<HTMLButtonElement>(".retrans").forEach((b) => (b.disabled = locked));
  body.querySelectorAll<HTMLElement>(".txt").forEach((t) => (t.contentEditable = locked ? "false" : "plaintext-only"));
}

async function browse(): Promise<void> {
  if (isBusy()) return;
  try {
    const file = await openSubtitle();
    if (file) handleLoaded(file);
    else toast("No subtitle selected.");
  } catch (err) {
    toast(`Open failed: ${msg(err)}`, true);
  }
}

function setConn(state: "unknown" | "ok" | "fail", text: string): void {
  const dot = el("connDot");
  dot.classList.remove("ok", "fail");
  if (state !== "unknown") dot.classList.add(state);
  dot.title = text;
  el("connState").textContent = { unknown: "", ok: "connected", fail: "not connected" }[state];
  el("connStatus").textContent = text;
}

async function testConnection(): Promise<void> {
  persist();
  setConn("unknown", "Testing…");
  const mine = ++probe;
  try {
    const res = await new LlmClient(currentConfig(), transport).testConnection();
    if (mine !== probe) return;
    if (res.ok) {
      const models = res.models ?? [];
      fillModels(models);
      const unlisted = settings.model && !isListed(models, settings.model);
      setConn("ok", `Connected — ${models.length} model(s)${unlisted ? `. "${settings.model}" is not in the server's list` : ""}`);
    } else {
      setConn("fail", `Not connected: ${res.error}`);
      clearModels(); // never keep a previous endpoint's models on a failed probe
    }
  } catch (err) {
    if (mine !== probe) return;
    setConn("fail", `Not connected: ${msg(err)}`);
    clearModels();
  }
}

async function refreshModels(): Promise<void> {
  persist();
  const mine = ++probe;
  try {
    const models = await new LlmClient(currentConfig(), transport).listModels();
    if (mine === probe) fillModels(models);
  } catch (err) {
    if (mine === probe) toast(`Could not list models: ${msg(err)}`, true);
  }
}

/** Check that there is an address and a model, or tell the user what is missing. */
async function isReadyToTranslate(): Promise<boolean> {
  const missing = (text: string) => (toast(text, true), false);
  if (!settings.baseUrl) return missing("Set a base URL in Model & connection.");
  if (!normalizeBaseUrl(settings.baseUrl)) return missing(INVALID_BASE_URL);
  if (!settings.model) {
    // Many local servers (e.g. llama.cpp) load a single model — auto-pick it.
    try {
      fillModels(await new LlmClient(currentConfig(), transport).listModels());
    } catch {
      /* fall through to the message below */
    }
  }
  return !!settings.model || missing("No model — start your local server, then click Test connection.");
}

/** Translate these lines of the open file into `outputLang()`. */
function translateLines(
  file: ParsedSubtitle,
  only: ReadonlySet<Cue>,
  signal: AbortSignal,
  onProgress?: (done: number, total: number) => void,
): Promise<TranslateResult> {
  return translateCues({
    cues: file.cues,
    only,
    backend: new LlmClient(currentConfig(), transport),
    sourceName: promptName(settings.sourceLang),
    targetName: promptName(outputLang()),
    batchSize: settings.batchSize,
    contextLines: settings.contextLines,
    concurrency: settings.parallelRequests,
    contextNote: settings.contextNote,
    glossary: parseGlossary(settings.glossary),
    tone: settings.tone,
    refine: settings.refine,
    rtl: isRtl(outputLang()),
    maxRetries: 2,
    signal,
    onProgress,
  });
}

/**
 * Which lines to translate, asking first when that would replace finished ones.
 * Null when the user cancels.
 */
async function chooseLines(all: Cue[]): Promise<Cue[] | null> {
  const left = all.filter(isPending);
  const finished = all.length - left.length;
  if (finished === 0) return all;
  const [redo, rest, cancel] = ["Redo everything", "Only what is left", "Cancel"];
  const from = promptName(outputLang());
  const to = promptName(settings.targetLang);
  if (from !== to || left.length === 0) {
    const text = `${finished} line(s) are already translated into ${from}. Translate the whole file again into ${to}? This replaces them, including your edits.`;
    return (await message(text, { kind: "warning", buttons: { ok: redo, cancel } })) === redo ? all : null;
  }
  const text = `${finished} of ${all.length} lines are already translated. Redoing everything replaces them, including your edits.`;
  const answer = await message(text, { buttons: { yes: rest, no: redo, cancel } });
  return answer === rest ? left : answer === redo ? all : null;
}

async function translate(): Promise<void> {
  if (!parsed) return;
  const file = parsed;
  const run = startRun();
  if (!run) return;
  persist();
  const all = file.cues.filter((c) => isTranslatable(c.source ?? c.text));
  const before = { lang: runLang, cues: all.map((c) => ({ ...c })) };
  const count = () => `${all.filter(isFinished).length} of ${all.length} lines translated`;
  try {
    if (all.length === 0) return toast("There is nothing to translate in this file.", true);
    if (!(await isReadyToTranslate())) return;
    const lines = await chooseLines(all);
    if (!lines) return;
    if (outputLang() !== settings.targetLang) {
      // Lines in the old language must not be mixed into the new translation.
      for (const cue of all) Object.assign(cue, { text: cue.source, status: undefined, flag: undefined });
    }
    runLang = settings.targetLang;
    applyLang();
    el("progressWrap").hidden = false;
    translateStart = Date.now();
    const { failed, unrefined, error } = await translateLines(file, new Set(lines), run.signal, updateProgress);
    const notes = [count()];
    if (failed) notes.push(`${failed} failed`);
    if (unrefined) notes.push(`${unrefined} kept the first draft, not refined`);
    if (error) notes.push(`last error: ${msg(error)}`);
    toast(`Done — ${notes.join("; ")}.`, failed > 0);
  } catch (err) {
    if (before.cues.some(isFinished) && !all.some(isFinished)) {
      // Nothing came of the new language: put the old translation back.
      all.forEach((cue, i) => Object.assign(cue, { flag: undefined }, before.cues[i]));
      runLang = before.lang;
      applyLang();
    }
    if (isAbort(err)) toast(`Cancelled — ${count()}.`);
    else toast(`Error: ${msg(err)} (${count()})`, true);
  } finally {
    unsaved ||= all.some((c, i) => c.text !== before.cues[i].text);
    endRun();
  }
}

/** Re-run translation for a single cue (used by the per-row ↻ button). */
async function retranslateOne(cue: Cue): Promise<void> {
  const run = parsed && startRun();
  if (!run) return;
  persist();
  const before = cue.text;
  try {
    if (!(await isReadyToTranslate())) return;
    if (runLang === null) {
      runLang = settings.targetLang;
      applyLang();
    }
    await translateLines(parsed!, new Set([cue]), run.signal);
  } catch (err) {
    if (isAbort(err)) toast("Cancelled.");
    else toast(`Retranslate failed: ${msg(err)}`, true);
  } finally {
    unsaved ||= cue.text !== before;
    endRun();
  }
}

function updateProgress(done: number, total: number): void {
  const pct = total ? Math.round((done / total) * 100) : 0;
  el("progressBar").style.width = `${pct}%`;
  el("progress").setAttribute("aria-valuenow", String(pct));
  const elapsed = (Date.now() - translateStart) / 1000;
  let extra = "";
  if (done > 0 && elapsed > 0.5) {
    const rate = done / elapsed;
    if (rate > 0) extra = ` · ${rate.toFixed(1)} lines/s · ~${fmtDuration((total - done) / rate)} left`;
  }
  el("progressText").textContent = `${done} / ${total} (${pct}%)${extra}`;
  queueRefreshTranslationCells();
}

function replaceAll(): void {
  if (!parsed) return;
  const find = el<HTMLInputElement>("findInput").value.replace(BIDI_CONTROLS, "");
  if (!find) return toast("Enter text to find.", true);
  const repl = el<HTMLInputElement>("replaceInput").value;
  let count = 0;
  for (const cue of parsed.cues) {
    if (isPending(cue)) continue;
    const replaced = replaceInText(shownText(cue), find, repl);
    if (replaced.count > 0) setUserText(cue, replaced.text);
    count += replaced.count;
  }
  if (count > 0) {
    refreshTranslationCells();
    toast(`Replaced ${count} occurrence(s).`);
  } else {
    toast("No matches.");
  }
}

async function saveFile(): Promise<void> {
  if (!parsed || !loaded) return;
  try {
    const path = await saveSubtitle(defaultOutputPath(loaded.path, outputLang()), parsed.serialize());
    if (path) {
      lastSavedPath = path;
      unsaved = false;
      updateControls();
      toast(`Saved: ${path}`);
    }
  } catch (err) {
    toast(`Save failed: ${msg(err)}`, true);
  }
}

/** API keys typed in this session, by preset. In memory only. */
const apiKeys = new Map<string, string>();

function onPresetChange(): void {
  // `settings` still describes the preset being left. Load the new preset's own
  // values before anything is sent, or its server would get the old one's key.
  apiKeys.set(settings.presetId, settings.apiKey);
  settings.endpoints = {
    ...settings.endpoints,
    [settings.presetId]: { baseUrl: settings.baseUrl, model: settings.model },
  };
  const id = el<HTMLSelectElement>("preset").value;
  const preset = ENDPOINT_PRESETS.find((p) => p.id === id);
  const own = settings.endpoints[id];
  el<HTMLInputElement>("baseUrl").value = own?.baseUrl || preset?.baseUrl || "";
  el<HTMLInputElement>("model").value = own?.model ?? "";
  el<HTMLInputElement>("apiKey").value = apiKeys.get(id) ?? "";
  el("presetHint").textContent = preset?.hint ?? "";
  clearModels(); // never carry one provider's models into the next
  persist();
  discoverModelsIfAllowed(); // probe now if local/keyed; else wait for the key
}

// ---- wiring -----------------------------------------------------------------

async function setupDragAndDrop(): Promise<void> {
  const dz = el("dropzone");
  try {
    await getCurrentWebview().onDragDropEvent(async (event) => {
      const p = event.payload;
      if (p.type === "drop") {
        dz.classList.remove("hover");
        const path = p.paths[0];
        if (!path) return;
        try {
          const file = await loadPath(path);
          if (file) handleLoaded(file);
          else toast("Unsupported file — use .srt, .ass or .ssa.", true);
        } catch (err) {
          toast(`Open failed: ${msg(err)}`, true);
        }
      } else if (p.type === "over" || p.type === "enter") {
        dz.classList.add("hover");
      } else {
        dz.classList.remove("hover");
      }
    });
  } catch {
    // Not running inside Tauri (e.g. plain `vite`): drag-and-drop unavailable.
  }
}

function setupShortcuts(): void {
  document.addEventListener("keydown", (e) => {
    const ctrl = (e.ctrlKey || e.metaKey) && !e.altKey;
    // On a non-Latin keyboard layout `key` is another letter: go by position.
    const letter = (/^[a-z]$/i.test(e.key) ? e.key : e.code.replace("Key", "")).toLowerCase();
    if (e.key === "F5" || (ctrl && letter === "r")) {
      e.preventDefault(); // a reload would drop the file, the edits and the API key
    } else if (ctrl && letter === "o") {
      e.preventDefault();
      void browse();
    } else if (ctrl && letter === "s") {
      e.preventDefault();
      if (!btn("saveBtn").disabled) void saveFile();
    } else if (ctrl && e.key === "Enter") {
      e.preventDefault();
      if (!btn("translateBtn").disabled) void translate();
    } else if (e.key === "Escape") {
      if (!btn("cancelBtn").disabled) abort?.abort();
    }
  });
}

/** The webview's own ways to reload the page, which would lose everything. */
function setupReloadGuard(): void {
  document.addEventListener("contextmenu", (e) => {
    const target = e.target as HTMLElement;
    if (!target.closest("input, textarea, [contenteditable]:not([contenteditable=false])")) e.preventDefault();
  });
  window.addEventListener("beforeunload", (e) => {
    if (abort || unsaved) e.preventDefault();
  });
}

function wireEvents(): void {
  btn("browseBtn").addEventListener("click", () => void browse());
  btn("translateBtn").addEventListener("click", () => void translate());
  btn("cancelBtn").addEventListener("click", () => abort?.abort());
  btn("saveBtn").addEventListener("click", () => void saveFile());
  btn("openFolderBtn").addEventListener("click", () => {
    if (lastSavedPath) void revealInFolder(lastSavedPath).catch((e) => toast(`Could not open: ${msg(e)}`, true));
  });
  btn("testBtn").addEventListener("click", () => void testConnection());
  btn("refreshModels").addEventListener("click", () => void refreshModels());
  btn("replaceAllBtn").addEventListener("click", replaceAll);
  el("recentFiles").addEventListener("change", () => void openRecent());
  el("preset").addEventListener("change", onPresetChange);
  el("targetLang").addEventListener("change", () => {
    persist();
    applyLang();
  });
  el("baseUrl").addEventListener("change", () => {
    const input = el<HTMLInputElement>("baseUrl");
    input.value ||= ENDPOINT_PRESETS.find((p) => p.id === settings.presetId)?.baseUrl ?? "";
    persist();
    input.value = settings.baseUrl; // show the tidied address
    clearModels();
    discoverModelsIfAllowed(); // different server -> re-discover (if allowed)
  });
  el("apiKey").addEventListener("change", () => {
    persist();
    // A key just appeared/changed -> probe the key-gated endpoint now.
    if (canDiscoverModels()) void testConnection();
  });
  for (const id of ["sourceLang", "model", "batchSize", "contextLines", "parallelRequests", "temperature", "timeoutSec", "contextNote", "glossary", "tone", "refine", "reasoning"]) {
    el(id).addEventListener("change", persist);
  }
  // Also while typing: closing the window does not send "change".
  let typing: number | undefined;
  for (const id of ["contextNote", "glossary"] as const) {
    el<HTMLTextAreaElement>(id).addEventListener("input", () => {
      settings[id] = el<HTMLTextAreaElement>(id).value;
      showGlossaryInfo();
      clearTimeout(typing);
      typing = window.setTimeout(() => void saveSettings(settings), 400);
    });
  }
  btn("toastClose").addEventListener("click", () => (el("toast").hidden = true));
  setupModelDropdown();
  setupShortcuts();
  setupReloadGuard();
}

async function init(): Promise<void> {
  fillPresets();
  fillLanguages();
  fillTones();
  const damaged = await rescueSettings();
  settings = await loadSettings();
  applySettings(settings);
  renderRecent();
  wireEvents();
  await setupDragAndDrop();
  // Auto-probe the configured endpoint so the status dot + model list are ready.
  // The API key is never persisted, so a saved cloud provider starts keyless —
  // don't fire a doomed 401; wait for the key (or an explicit Test connection).
  discoverModelsIfAllowed();
  if (damaged) toast(`The settings file was damaged, so the settings start fresh. The old file is kept as ${damaged}`, true);
}

void init();
