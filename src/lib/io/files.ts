import { open, save } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { invoke } from "@tauri-apps/api/core";
import { formatFromName, type SubtitleFormat } from "../subtitle/types";
import { LANGUAGES } from "../translate/languages";

export interface LoadedFile {
  path: string;
  name: string;
  format: SubtitleFormat;
  content: string;
}

const SUBTITLE_EXTENSIONS = ["srt", "ass", "ssa"];

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

// File reads/writes go through small custom Rust commands (see src-tauri/src/lib.rs)
// so any path the user explicitly picks works without fs-scope configuration.
function readText(path: string): Promise<string> {
  return invoke<string>("read_text_file", { path });
}
function writeText(path: string, contents: string): Promise<void> {
  return invoke("write_text_file", { path, contents }).then(() => undefined);
}

/** Read a subtitle file by path (used by both the dialog and drag-and-drop). */
export async function loadPath(path: string): Promise<LoadedFile | null> {
  const name = baseName(path);
  const format = formatFromName(name);
  if (!format) return null;
  const content = await readText(path);
  return { path, name, format, content };
}

/** Show the native open dialog and load the chosen subtitle. */
export async function openSubtitle(): Promise<LoadedFile | null> {
  const selected = await open({
    multiple: false,
    directory: false,
    filters: [{ name: "Subtitles", extensions: SUBTITLE_EXTENSIONS }],
  });
  if (!selected || Array.isArray(selected)) return null;
  return loadPath(selected);
}

/** Whether a part of a file name is a language code: `en`, `eng`, `pt-BR`. */
function isLanguageCode(part: string): boolean {
  if (!/^[a-z]{2,3}(?:[-_][a-z\d]{2,4})?$/i.test(part)) return false;
  // Canonical form: `eng` and `fre` become `en` and `fr`. "No" in a title is no code.
  const primary = Intl.getCanonicalLocales(part.slice(0, 3).replace(/[-_]/, ""))[0];
  return /^[a-z]/.test(part) && LANGUAGES.some((l) => l.code === primary);
}

/** `movie.en.srt` -> `movie.<language>.srt`, beside the original. */
export function defaultOutputPath(srcPath: string, language: string): string {
  const name = baseName(srcPath);
  const parts = name.split(".");
  const extension = parts.pop();
  if (parts.length > 1 && isLanguageCode(parts[parts.length - 1])) parts.pop();
  const suggested = [...parts, language, extension].join(".");
  // Never suggest writing over the file that is being translated.
  const output = suggested === name ? `${name.slice(0, -extension!.length)}${language}.${extension}` : suggested;
  return srcPath.slice(0, srcPath.length - name.length) + output;
}

/** Show the native save dialog (UTF-8) and write the file. Returns the path. */
export async function saveSubtitle(defaultPath: string, content: string): Promise<string | null> {
  const path = await save({
    defaultPath,
    filters: [{ name: "Subtitles", extensions: [defaultPath.split(".").pop()!] }],
  });
  if (!path) return null;
  await writeText(path, content);
  return path;
}

/** Reveal the saved file in the OS file manager (Explorer/Finder/…). */
export function revealInFolder(path: string): Promise<void> {
  return revealItemInDir(path);
}
