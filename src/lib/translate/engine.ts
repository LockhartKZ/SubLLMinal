import { LlmError, isTransientLlmError, type ChatBackend, type ChatMessage } from "../llm/client";
import type { Cue } from "../subtitle/types";
import {
  BIDI_CONTROLS,
  maskTags,
  reconcileTokens,
  restoreTags,
  tagsIntact,
  isTranslatable,
  stripTokens,
  tokenRe,
} from "../subtitle/tags";
import {
  buildMessages,
  buildRefineMessages,
  parseTranslations,
  lenientSingle,
  type BatchLine,
  type ContextPair,
  type Guidance,
  type RefineLine,
} from "./prompt";
import { fixRtlMasked } from "./bidi";
import type { GlossaryEntry } from "./glossary";
import { toneInstruction } from "./tone";

export interface TranslateParams {
  /** The whole file, so a line can be given its neighbours as context. */
  cues: Cue[];
  /** Translate only these lines (default: all). */
  only?: ReadonlySet<Cue>;
  backend: ChatBackend;
  /** Display name, e.g. "English" or "Auto-detect". */
  sourceName: string;
  targetName: string;
  batchSize?: number; // default 10
  contextLines?: number; // default 6
  maxRetries?: number; // default 2
  /**
   * Batches translated in parallel (default 1 = fully sequential). Values >1
   * speed up cloud endpoints considerably; context continuity becomes
   * best-effort (a batch sees whatever earlier lines have finished). Local
   * single-slot servers (LM Studio, llama.cpp default) serialize requests
   * anyway, so >1 buys little there.
   */
  concurrency?: number;
  /**
   * Base delay between transient-error retries (network/timeout/429/5xx),
   * default 1000ms; doubles per attempt. Tests pass 0.
   */
  retryDelayMs?: number;
  /** Free-text background about the material, injected into the system prompt. */
  contextNote?: string;
  /** Term mappings the model must honour; injected into the system prompt. */
  glossary?: GlossaryEntry[];
  /** Tone/formality id (see `tone.ts`); resolved to a prompt instruction. */
  tone?: string;
  /**
   * Run a second "refine" pass: after the draft is produced, the model reviews
   * each batch (source + draft) and returns an improved translation. ~Doubles
   * the calls. Best-effort: a refinement that is missing or unusable is counted
   * in `unrefined` and the first-pass draft is kept.
   */
  refine?: boolean;
  /**
   * Target language is right-to-left. When set, embedded LTR runs (Latin
   * letters/digits like `H1`, `Nf3`, names) in the translation are wrapped in
   * bidi isolates so they keep their order inside the RTL line. See `bidi.ts`.
   */
  rtl?: boolean;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

export interface TranslateResult {
  /** Lines without a usable new translation: `flag` says why. */
  failed: number;
  /** Lines that kept their first draft because the refine pass gave nothing usable. */
  unrefined: number;
  /** The last error, when some lines failed. */
  error?: unknown;
}

interface Prepared {
  index: number;
  cue: Cue;
  masked: string;
  map: string[];
  translatable: boolean;
  /** Masked first-pass translation, kept so the refine pass can improve it. */
  draftMasked?: string;
}

const FLAG_TAGS = "Formatting tags were lost and put back by estimate. Check the styling.";
const FLAG_ECHO = "Same text as the original. It may not have been translated.";
const FLAG_REFUSAL = "This looks like a refusal by the model, not a translation.";

const REFUSAL =
  /\bas an ai\b|\bI(?:['’]m| am) (?:sorry|unable|not able)\b.*\b(?:translat|assist|help|content|request)|\bI (?:cannot|can['’]?t|won['’]t) (?:translate|assist|help with|provide|fulfil|comply)/i;

/** Whether there is anything to see besides placeholders, spaces and direction marks. */
const hasVisibleText = (masked: string) => /[\p{L}\p{N}\p{P}\p{S}]/u.test(stripTokens(masked));

/**
 * Whether a reply can be saved as the translation of `p`. `strict` also wants
 * the tags in the source's order.
 */
function isUsable(p: Prepared, text: string, strict: boolean): boolean {
  return (
    hasVisibleText(text) &&
    !/[⟦⟧]/.test(text.replace(tokenRe(), "")) && // a damaged placeholder
    (!text.includes("(draft:") || p.masked.includes("(draft:")) && // our own refine prompt, repeated
    tagsIntact(p.masked, text, p.map, strict)
  );
}

/** Why a usable translation still needs a look, if it does. */
function suspicion(p: Prepared, text: string): string | undefined {
  const [source, target] = [stripTokens(p.masked), stripTokens(text)];
  if (source === target) return FLAG_ECHO;
  return REFUSAL.test(target) && !REFUSAL.test(source) ? FLAG_REFUSAL : undefined;
}

/**
 * Translate cues in place: sets `text`, `status` and `flag`. Robustness path for
 * weak local models: validate by id and by formatting-token set; retry the failed
 * subset; finally translate stubborn lines one at a time (which always aligns),
 * and reconcile any missing tokens so styling is not lost.
 *
 * A line that cannot be translated keeps its text, is marked "failed" unless it
 * had a translation already, and the run goes on. It throws when cancelled, when going on is pointless (see
 * `isHopeless`), and when nothing at all could be translated.
 */
export async function translateCues(params: TranslateParams): Promise<TranslateResult> {
  const { cues, only, backend, sourceName, targetName } = params;
  const batchSize = Math.max(1, params.batchSize ?? 10);
  const contextLines = Math.max(0, params.contextLines ?? 6);
  const maxRetries = Math.max(0, params.maxRetries ?? 2);
  const concurrency = Math.max(1, params.concurrency ?? 1);
  const retryDelayMs = params.retryDelayMs ?? 1000;
  const guidance: Guidance = {
    contextNote: params.contextNote,
    glossary: params.glossary,
    tone: toneInstruction(params.tone ?? ""),
  };

  const prepared: Prepared[] = cues.map((cue, index) => {
    // Translate from the immutable source (parsers always set it); `cue.text`
    // may already hold a previous translation or a manual edit.
    const source = cue.source ?? cue.text;
    const { masked, map } = maskTags(source);
    return { index, cue, masked, map, translatable: isTranslatable(source) };
  });
  const work = prepared.filter((p) => !only || only.has(p.cue));
  const translatables = work.filter((p) => p.translatable);

  const result: TranslateResult = { failed: 0, unrefined: 0 };
  let translated = 0;

  // A refine pass adds one unit of work per translatable line.
  const total = work.length + (params.refine ? translatables.length : 0);
  // Lines with nothing to translate (music notes, numbers, drawings) are already "done".
  let done = work.length - translatables.length;
  params.onProgress?.(done, total);
  const tick = () => params.onProgress?.(++done, total);

  const ensureNotAborted = () => {
    if (params.signal?.aborted) throw new DOMException("Translation cancelled", "AbortError");
  };

  /** Failed requests since the last line that worked. */
  let failures = 0;
  /** Note a failed request. True when the next one would most likely fail too. */
  const isHopeless = (err: unknown): boolean => {
    ensureNotAborted();
    result.error = err;
    failures++;
    return (
      !(err instanceof LlmError) ||
      FATAL_STATUS.has(err.status ?? 0) ||
      failures >= MAX_FAILURES * concurrency
    );
  };

  /** Resolves after `ms`, or at once when the run is cancelled. */
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        params.signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      params.signal?.addEventListener("abort", done);
    });

  // One network blip or 429 must not kill a long run: retry transient errors
  // with a growing delay, then give up for real. A batch that timed out is not
  // retried here: it would time out again, so `processBatch` halves it.
  const chat = async (messages: ChatMessage[], lines: number): Promise<string> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await backend.chat(messages, params.signal);
      } catch (err) {
        ensureNotAborted();
        const { status, retryAfterMs } = err as LlmError;
        const wait = retryAfterMs ?? retryDelayMs * 2 ** attempt;
        if (
          attempt >= (status === 429 ? RATE_LIMIT_RETRIES : TRANSIENT_RETRIES) ||
          !isTransientLlmError(err) ||
          (isTimeout(err) && lines > 1) ||
          wait > MAX_WAIT_MS
        ) {
          throw err;
        }
        await pause(wait);
        ensureNotAborted();
      }
    }
  };

  // Render a masked translation into the cue: fix RTL bidi on the MASKED text
  // (markup is still `⟦n⟧` tokens, so Latin inside restored tags is never touched,
  // and break tokens let us force base direction per visual line), then restore.
  const finalize = (p: Prepared, maskedTranslation: string) => {
    const finalMasked = params.rtl ? fixRtlMasked(maskedTranslation, p.map) : maskedTranslation;
    p.cue.text = restoreTags(finalMasked, p.map);
  };

  const commit = (p: Prepared, maskedTranslation: string, flag = suspicion(p, maskedTranslation)) => {
    p.draftMasked = maskedTranslation;
    finalize(p, maskedTranslation);
    p.cue.status = "done";
    p.cue.flag = flag;
    translated++;
    failures = 0;
    tick();
  };

  const fail = (p: Prepared, err: unknown) => {
    const reason = err instanceof Error ? err.message : err;
    const hasOlder = p.cue.status === "done" || p.cue.status === "edited";
    p.cue.flag = `${hasOlder ? "Kept the earlier translation" : "Not translated"}. ${reason}`;
    if (!hasOlder) p.cue.status = "failed";
    result.failed++;
    tick();
  };

  /** The nearest translated lines above `p`, in subtitle order, without markup. */
  const contextFor = (p: Prepared): ContextPair[] => {
    const pairs: ContextPair[] = [];
    for (let i = p.index - 1; i >= 0 && pairs.length < contextLines; i--) {
      const { cue, masked, translatable } = prepared[i];
      const isTranslated = cue.status === "done" || cue.status === "edited";
      if (!translatable || !isTranslated || cue.flag === FLAG_ECHO || cue.flag === FLAG_REFUSAL) continue;
      const target = stripTokens(maskTags(cue.text.replace(BIDI_CONTROLS, "")).masked);
      pairs.unshift({ source: stripTokens(masked), target });
    }
    return pairs;
  };

  // Translate a group; commit the good ones, return the lines still unresolved.
  const runGroup = async (items: Prepared[], strict: boolean, anyOrder: boolean): Promise<Prepared[]> => {
    const batch: BatchLine[] = items.map((p) => ({ id: p.cue.id, masked: p.masked }));
    const messages = buildMessages(sourceName, targetName, batch, contextFor(items[0]), strict, guidance);
    const map = parseTranslations(await chat(messages, items.length));
    return items.filter((p) => {
      const cand = map.get(p.cue.id);
      if (cand === undefined || !isUsable(p, cand, !anyOrder)) return true;
      commit(p, cand);
      return false;
    });
  };

  // Last resort: one line at a time, putting lost tokens back where they fit best.
  const translateSingle = async (p: Prepared): Promise<void> => {
    const messages = buildMessages(
      sourceName,
      targetName,
      [{ id: p.cue.id, masked: p.masked }],
      contextFor(p),
      true,
      guidance,
    );
    const reply = await chat(messages, 1);
    const parsed = parseTranslations(reply).get(p.cue.id) ?? lenientSingle(reply, p.masked);
    if (isUsable(p, parsed, false)) return commit(p, parsed);
    const repaired = reconcileTokens(p.masked, parsed, p.map);
    if (!hasVisibleText(repaired)) throw new LlmError("The model returned no usable text.", "bad_response");
    commit(p, repaired, suspicion(p, repaired) ?? FLAG_TAGS);
  };

  const processBatch = async (slice: Prepared[]): Promise<void> => {
    let todo = slice;
    for (let attempt = 0; attempt <= maxRetries && todo.length > 0; attempt++) {
      ensureNotAborted();
      try {
        todo = await runGroup(todo, attempt > 0, attempt === maxRetries);
      } catch (err) {
        if (isHopeless(err)) throw err;
        if ((err as LlmError).kind === "bad_response") continue;
        if (isTimeout(err) && todo.length > 1) {
          const half = Math.ceil(todo.length / 2);
          await processBatch(todo.slice(0, half));
          await processBatch(todo.slice(half));
        } else {
          for (const p of todo) fail(p, err);
        }
        return;
      }
    }
    for (const p of todo) {
      ensureNotAborted();
      try {
        await translateSingle(p);
      } catch (err) {
        if (isHopeless(err)) throw err;
        fail(p, err);
      }
    }
  };

  const batches: Prepared[][] = [];
  for (let i = 0; i < translatables.length; i += batchSize) {
    batches.push(translatables.slice(i, i + batchSize));
  }

  await runPool(concurrency, batches.length, (i) => processBatch(batches[i]));

  if (translated === 0 && result.error) throw result.error;
  if (!params.refine) return result;

  // Second pass: ask the model to improve each batch's draft. The drafts are
  // good already, so no failure here (except a cancel) ends the run.
  failures = 0;
  let stopped = false;
  const refineBatch = async (slice: Prepared[]): Promise<void> => {
    ensureNotAborted();
    let map = new Map<string, string>();
    if (slice.length > 0 && !stopped) {
      const batch: RefineLine[] = slice.map((p) => ({
        id: p.cue.id,
        source: p.masked,
        draft: p.draftMasked!,
      }));
      try {
        const messages = buildRefineMessages(sourceName, targetName, batch, guidance);
        map = parseTranslations(await chat(messages, slice.length));
      } catch (err) {
        stopped ||= isHopeless(err);
        if (!stopped && isTimeout(err) && slice.length > 1) {
          const half = Math.ceil(slice.length / 2);
          await refineBatch(slice.slice(0, half));
          return refineBatch(slice.slice(half));
        }
      }
    }
    for (const p of slice) {
      const cand = map.get(p.cue.id);
      if (cand !== undefined && isUsable(p, cand, false) && (!suspicion(p, cand) || cand === p.draftMasked)) {
        finalize(p, cand);
        if (cand !== p.draftMasked) p.cue.flag = undefined;
        failures = 0;
      } else {
        result.unrefined++;
      }
      tick();
    }
  };

  await runPool(concurrency, batches.length, async (i) => {
    const drafted = batches[i].filter((p) => p.draftMasked !== undefined);
    for (let n = drafted.length; n < batches[i].length; n++) tick(); // failed lines have no draft
    await refineBatch(drafted);
  });
  return result;
}

/** Attempts beyond the first for a transient (network/timeout/5xx) error. */
const TRANSIENT_RETRIES = 2;
/** Rate limits usually reset within a minute: 1+2+4+8+16+32 s covers that. */
const RATE_LIMIT_RETRIES = 6;
/** A server that asks for more than this has run out of quota, not of breath. */
const MAX_WAIT_MS = 120_000;

/** Answers that the next request would get as well: key, credit, model name, quota. */
const FATAL_STATUS = new Set([401, 402, 403, 404, 429]);
/** Stop the run after this many failed requests in a row (per parallel request). */
const MAX_FAILURES = 5;

const isTimeout = (err: unknown) => err instanceof LlmError && err.kind === "timeout";

/**
 * Run `jobs` async tasks with at most `limit` in flight. The first failure
 * stops workers from picking up new jobs (batches already in flight finish
 * and their results are kept) and is rethrown once all workers settle.
 */
async function runPool(
  limit: number,
  jobs: number,
  run: (i: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const worker = async () => {
    while (!failed && next < jobs) {
      const i = next++;
      try {
        await run(i);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
        return;
      }
    }
  };
  const workers = Math.max(1, Math.min(limit, jobs));
  await Promise.all(Array.from({ length: workers }, worker));
  if (failed) throw firstError;
}
