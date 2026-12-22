import type { ChatMessage } from "../llm/client";
import { normalizeMarkers } from "../subtitle/tags";
import type { GlossaryEntry } from "./glossary";

/**
 * Prompt construction and response parsing for one batch.
 *
 * Each input line is tagged with an id like `[[3]]`. The model must echo the
 * same id on each translated line, which lets us align output by id (not by
 * position) and detect dropped/merged/extra lines. Formatting placeholders look
 * like `⟦0⟧` and must survive untouched.
 */

export interface BatchLine {
  id: string;
  /** Masked source text (markup already replaced by ⟦n⟧ tokens). */
  masked: string;
}

export interface ContextPair {
  source: string;
  target: string;
}

/** One line for the refine pass: the source plus its first-pass draft. */
export interface RefineLine {
  id: string;
  /** Masked source text. */
  source: string;
  /** Masked first-pass translation to be improved. */
  draft: string;
}

/** What the user told us about the material; the same for every prompt. */
export interface Guidance {
  contextNote?: string;
  glossary?: GlossaryEntry[];
  /** Resolved instruction from `tone.ts`; empty for the default tone. */
  tone?: string;
}

function tag(id: string): string {
  return `[[${id}]]`;
}

/** Append the shared context-note / glossary / tone blocks (when present). */
function pushGuidanceBlocks(lines: string[], { contextNote, glossary, tone }: Guidance): void {
  const note = contextNote?.trim();
  if (note) {
    lines.push(
      "Background about this material — use it to pick the correct terminology,",
      "names, jargon, and tone (do NOT translate this background itself):",
      note,
    );
  }
  if (glossary && glossary.length > 0) {
    lines.push(
      "Glossary — whenever a source term below appears, render it EXACTLY as its",
      "target (match case-insensitively; inflect naturally if the grammar needs it):",
      ...glossary.map((g) => `- ${g.source} => ${g.target}`),
    );
  }
  if (tone?.trim()) lines.push(`Tone and register: ${tone.trim()}`);
}

export function buildSystemPrompt(
  sourceName: string,
  targetName: string,
  strict: boolean,
  guidance: Guidance = {},
): string {
  const from =
    sourceName.toLowerCase() === "auto-detect"
      ? "Detect the source language and translate"
      : `Translate from ${sourceName}`;
  const lines = [`You are a professional subtitle translator. ${from} to ${targetName}.`];
  pushGuidanceBlocks(lines, guidance);
  lines.push(
    "Rules:",
    "- Translate the meaning naturally and concisely, the way real subtitles read.",
    "- Every input line is prefixed with an id like [[3]]. Output one line per input,",
    "  prefixed with the SAME id, in the same order.",
    "- Return EXACTLY one line for each id. Never merge, split, add, or drop lines.",
    "- Keep every placeholder token such as ⟦0⟧ EXACTLY as-is (same digits), placed",
    "  naturally within the translated line. They stand for formatting and must remain.",
    "- Do NOT translate or alter the [[id]] markers or the ⟦n⟧ tokens.",
    "- Output ONLY the translated lines — no notes, no explanations, no blank lines.",
  );
  if (strict) {
    lines.push(
      "IMPORTANT: A previous attempt was malformed. Respond with nothing but the",
      "[[id]] lines, exactly one per id, preserving every ⟦n⟧ token.",
    );
  }
  return lines.join("\n");
}

export function buildUserPrompt(batch: BatchLine[], context: ContextPair[]): string {
  const parts: string[] = [];
  if (context.length > 0) {
    parts.push("Already translated earlier (for continuity — do NOT translate again):");
    parts.push(context.map((c) => `${c.source}  =>  ${c.target}`).join("\n"));
    parts.push("");
  }
  parts.push("Translate these lines:");
  parts.push(batch.map((b) => `${tag(b.id)} ${b.masked}`).join("\n"));
  return parts.join("\n");
}

export function buildMessages(
  sourceName: string,
  targetName: string,
  batch: BatchLine[],
  context: ContextPair[],
  strict = false,
  guidance: Guidance = {},
): ChatMessage[] {
  return [
    {
      role: "system",
      content: buildSystemPrompt(sourceName, targetName, strict, guidance),
    },
    { role: "user", content: buildUserPrompt(batch, context) },
  ];
}

// ---- refine (second) pass ---------------------------------------------------

export function buildRefineSystemPrompt(
  sourceName: string,
  targetName: string,
  guidance: Guidance = {},
): string {
  const from =
    sourceName.toLowerCase() === "auto-detect" ? "from the source language" : `from ${sourceName}`;
  const lines = [
    `You are a senior subtitle editor refining a draft translation ${from} into ${targetName}.`,
  ];
  pushGuidanceBlocks(lines, guidance);
  lines.push(
    "Each line below is the original followed by a draft translation. Improve the draft:",
    "- Fix mistranslations, awkward phrasing, and wrong register or terminology.",
    "- Make it read naturally and concisely, the way real subtitles do.",
    "- Output EXACTLY one line per id, prefixed with the SAME [[id]], in the same order.",
    "- Keep every placeholder token such as ⟦0⟧ exactly as in the draft — same digits,",
    "  none added or dropped.",
    "- If a draft is already good, repeat it unchanged.",
    "- Output ONLY the [[id]] lines — no notes, no explanations, no blank lines.",
  );
  return lines.join("\n");
}

export function buildRefineUserPrompt(batch: RefineLine[]): string {
  const parts = ["Improve each draft. Reply with `[[id]] improved line` for every id:"];
  parts.push(batch.map((b) => `${tag(b.id)} ${b.source}   (draft: ${b.draft})`).join("\n"));
  return parts.join("\n");
}

export function buildRefineMessages(
  sourceName: string,
  targetName: string,
  batch: RefineLine[],
  guidance: Guidance = {},
): ChatMessage[] {
  return [
    {
      role: "system",
      content: buildRefineSystemPrompt(sourceName, targetName, guidance),
    },
    { role: "user", content: buildRefineUserPrompt(batch) },
  ];
}

// ---- reading the reply --------------------------------------------------------

/** Notes a model adds below its answer. */
const NOTE = /^\W*(?:translator'?s? )?notes?\b.*:/i;

/**
 * Reduce a reply to lines that hold translations: no thinking, no code fences,
 * markers in their exact form, each `[[id]]` at the start of its own line.
 */
function cleanReply(content: string): string[] {
  const text = content
    .replace(/<(think|thinking|thought|reasoning)>[\s\S]*?(?:<\/\1>|$)/gi, "")
    // Some chat templates open the thinking block themselves: only the end shows.
    .replace(/^[\s\S]*<\/(?:think|thinking|thought|reasoning)>/i, "");
  return normalizeMarkers(text)
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map((line) => (/^\s*```/.test(line) ? "" : line.trim()))
    .flatMap((line) => {
      // Decoration around the id: `- `, `> `, `1. `, `**`, a backtick.
      const m = /^(?:[>•*-]\s+|\d+[.)]\s*)*([*_`]{0,3})(\[\[\d+\]\].*)$/.exec(line);
      if (!m) return [line];
      const [, mark, rest] = m;
      const closed = rest.replace(/^(\[\[\d+\]\])([*_`]*)/, "$1");
      const body = mark && closed === rest && rest.endsWith(mark) ? rest.slice(0, -mark.length) : closed;
      return body.replace(/(\S)\s*(\[\[\d+\]\])/g, "$1\n$2").split("\n");
    });
}

/**
 * Parse `[[id]] translation` lines into a map. The first occurrence of an id
 * wins. A line that directly follows belongs to the same translation: models
 * wrap long ones.
 */
export function parseTranslations(content: string): Map<string, string> {
  const out = new Map<string, string>();
  let open: string | null = null; // the id that a wrapped line would continue
  for (const line of cleanReply(content)) {
    // A colon right after the id is decoration; after a space it is text.
    const m = /^\[\[(\d+)\]\](?:[:：](?=\s|$|\p{L}))?\s*(.*)$/u.exec(line);
    if (m) {
      open = out.has(m[1]) ? null : m[1];
      if (open !== null) out.set(open, m[2]);
    } else if (!line || NOTE.test(line)) {
      open = null;
    } else if (open !== null) {
      out.set(open, `${out.get(open)} ${line}`.trim());
    }
  }
  return out;
}

/**
 * The translation in a reply to a one-line request, with or without an id: the
 * first paragraph, minus an introduction such as "Here is the translation:".
 */
export function lenientSingle(content: string, source = ""): string {
  const byId = parseTranslations(content).values().next();
  if (!byId.done) return byId.value;
  const text = cleanReply(content).join("\n").trim();
  const paragraph = text.replace(/^[^\n]*[:：]\s*\n\s*(?=\S)/, "").split(/\n\s*\n/)[0];
  const line = paragraph.replace(/\s*\n\s*/g, " ").trim();
  return /^\d+[.)]/.test(source) ? line : line.replace(/^\d+[.)]\s+/, "");
}
