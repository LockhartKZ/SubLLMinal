import { LlmError, isTransientLlmError, type ChatBackend, type ChatMessage } from "../llm/client";
import type { Cue } from "../subtitle/types";
import {
  maskTags,
  restoreTags,
  sameTokens,
  hasTranslatableText,
  stripTokens,
} from "../subtitle/tags";
import {
  buildMessages,
  buildRefineMessages,
  parseTranslations,
  lenientSingle,
  type BatchLine,
  type ContextPair,
  type RefineLine,
} from "./prompt";
import { fixRtlMasked } from "./bidi";
import type { GlossaryEntry } from "./glossary";
import { toneInstruction } from "./tone";

export interface TranslateParams {
  cues: Cue[];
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
   * the calls. Best-effort — a refinement that fails id/token validation is
   * dropped and the first-pass draft is kept, so refine never makes output worse.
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

interface Prepared {
  cue: Cue;
  masked: string;
  map: string[];
  translatable: boolean;
  /** Masked first-pass translation, kept so the refine pass can improve it. */
  draftMasked?: string;
}

/**
 * Translate cues in place (mutates `cue.text`). Robustness path for weak local
 * models: validate by id and by formatting-token set; retry the failed subset;
 * finally translate stubborn lines one at a time (which always aligns), and
 * reconcile any missing tokens so styling is never lost.
 */
export async function translateCues(params: TranslateParams): Promise<void> {
  const { cues, backend, sourceName, targetName } = params;
  const batchSize = Math.max(1, params.batchSize ?? 10);
  const contextLines = Math.max(0, params.contextLines ?? 6);
  const maxRetries = Math.max(0, params.maxRetries ?? 2);
  const concurrency = Math.max(1, params.concurrency ?? 1);
  const retryDelayMs = params.retryDelayMs ?? 1000;
  const tone = toneInstruction(params.tone ?? "");

  const prepared: Prepared[] = cues.map((cue) => {
    // Translate from the immutable source (parsers always set it); `cue.text`
    // may already hold a previous translation or a manual edit.
    const { masked, map } = maskTags(cue.source ?? cue.text);
    return { cue, masked, map, translatable: hasTranslatableText(masked) };
  });

  const context: ContextPair[] = [];
  const translatables = prepared.filter((p) => p.translatable);

  // A refine pass adds one unit of work per translatable line.
  const total = cues.length + (params.refine ? translatables.length : 0);
  // Lines with nothing to translate (music notes, numbers) are already "done".
  let done = prepared.filter((p) => !p.translatable).length;
  params.onProgress?.(done, total);

  const ensureNotAborted = () => {
    if (params.signal?.aborted) throw new DOMException("Translation cancelled", "AbortError");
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

  const commit = (p: Prepared, maskedTranslation: string) => {
    p.draftMasked = maskedTranslation;
    finalize(p, maskedTranslation);
    // Context fed back to the model keeps the un-processed text (no stray controls).
    context.push({ source: stripTokens(p.masked), target: stripTokens(maskedTranslation) });
    done++;
    params.onProgress?.(done, total);
  };

  // Translate a group; commit the good ones, return the lines still unresolved.
  const runGroup = async (items: Prepared[], strict: boolean): Promise<Prepared[]> => {
    const batch: BatchLine[] = items.map((p) => ({ id: p.cue.id, masked: p.masked }));
    const messages = buildMessages(sourceName, targetName, batch, context.slice(-contextLines), strict, params.contextNote, params.glossary, tone);
    const map = parseTranslations(await chat(messages, items.length));
    return items.filter((p) => {
      const cand = map.get(p.cue.id);
      if (cand === undefined || !sameTokens(p.masked, cand)) return true;
      commit(p, cand);
      return false;
    });
  };

  // Final guarantee: one line at a time, reconciling tokens so it always completes.
  const translateSingle = async (p: Prepared): Promise<void> => {
    const messages = buildMessages(
      sourceName,
      targetName,
      [{ id: p.cue.id, masked: p.masked }],
      context.slice(-contextLines),
      true,
      params.contextNote,
      params.glossary,
      tone,
    );
    const reply = await chat(messages, 1);
    const parsed = parseTranslations(reply).get(p.cue.id) ?? lenientSingle(reply);
    commit(p, sameTokens(p.masked, parsed) ? parsed : reconcileTokens(p.masked, parsed));
  };

  const processBatch = async (slice: Prepared[]): Promise<void> => {
    let todo = slice;
    try {
      for (let attempt = 0; attempt <= maxRetries && todo.length > 0; attempt++) {
        ensureNotAborted();
        todo = await runGroup(todo, attempt > 0);
      }
    } catch (err) {
      if (!isTimeout(err) || todo.length < 2) throw err;
      const half = Math.ceil(todo.length / 2);
      await processBatch(todo.slice(0, half));
      await processBatch(todo.slice(half));
      return;
    }
    for (const p of todo) {
      ensureNotAborted();
      await translateSingle(p);
    }
  };

  const batches: Prepared[][] = [];
  for (let i = 0; i < translatables.length; i += batchSize) {
    batches.push(translatables.slice(i, i + batchSize));
  }

  await runPool(concurrency, batches.length, (i) => processBatch(batches[i]));

  // Second pass: ask the model to improve each batch's draft. Best-effort —
  // one call per batch, no fallback; a refinement that fails id/token
  // validation is dropped so the (already valid) first-pass draft is kept.
  async function refineBatch(slice: Prepared[]): Promise<void> {
    ensureNotAborted();
    const batch: RefineLine[] = slice.map((p) => ({
      id: p.cue.id,
      source: p.masked,
      draft: p.draftMasked ?? p.masked,
    }));
    const messages = buildRefineMessages(
      sourceName,
      targetName,
      batch,
      params.contextNote,
      params.glossary,
      tone,
    );

    let map: Map<string, string> | null = null;
    try {
      map = parseTranslations(await chat(messages, slice.length));
    } catch (err) {
      if (params.signal?.aborted) throw err;
      // A flaky refine call must not discard good drafts: keep them, move on.
    }

    for (const p of slice) {
      const cand = map?.get(p.cue.id);
      if (cand !== undefined && sameTokens(p.masked, cand)) finalize(p, cand);
      done++;
      params.onProgress?.(done, total);
    }
  }

  if (params.refine) {
    await runPool(concurrency, batches.length, (i) => refineBatch(batches[i]));
  }
}

/** Attempts beyond the first for a transient (network/timeout/5xx) error. */
const TRANSIENT_RETRIES = 2;
/** Rate limits usually reset within a minute: 1+2+4+8+16+32 s covers that. */
const RATE_LIMIT_RETRIES = 6;
/** A server that asks for more than this has run out of quota, not of breath. */
const MAX_WAIT_MS = 120_000;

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

/** Force `candidate` to carry exactly the formatting tokens of `sourceMasked`. */
export function reconcileTokens(sourceMasked: string, candidate: string): string {
  const TOKEN = /⟦(\d+)⟧/g;
  const want = new Map<number, number>();
  let m: RegExpExecArray | null;
  while ((m = TOKEN.exec(sourceMasked))) want.set(Number(m[1]), (want.get(Number(m[1])) ?? 0) + 1);

  const seen = new Map<number, number>();
  let cleaned = candidate.replace(TOKEN, (whole, n: string) => {
    const id = Number(n);
    const allowed = want.get(id) ?? 0;
    const used = seen.get(id) ?? 0;
    if (used < allowed) {
      seen.set(id, used + 1);
      return whole;
    }
    return ""; // drop unknown/extra token
  });

  const missing: string[] = [];
  for (const [id, cnt] of want) {
    for (let k = seen.get(id) ?? 0; k < cnt; k++) missing.push(`⟦${id}⟧`);
  }
  if (missing.length) cleaned = cleaned.trimEnd() + missing.join("");
  return cleaned;
}
