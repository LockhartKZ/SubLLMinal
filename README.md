# SubLLMinal

[![CI](https://github.com/LockhartKZ/SubLLMinal/actions/workflows/ci.yml/badge.svg)](https://github.com/LockhartKZ/SubLLMinal/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A small cross-platform desktop app (**Windows, macOS, Linux**) that translates `.srt`,
`.ass` and `.ssa` subtitle files with an LLM — **local-first** (LM Studio, llama.cpp, Ollama)
with optional cloud endpoints. It sends the dialogue a few lines at a time with prior
lines as context, keeps all timing and styling intact, and supports right-to-left
languages (Arabic, Persian, …).

## Screenshots

<table>
  <tr>
    <td width="33%" valign="top" align="center">
      <img src="screenshots/1.png" alt="SubLLMinal main window: open a subtitle, choose languages, and connect to a local or cloud LLM endpoint"><br>
      <em>Open a subtitle, pick the source/target languages, and connect to a local-first (or cloud) LLM endpoint.</em>
    </td>
    <td width="33%" valign="top" align="center">
      <img src="screenshots/2.png" alt="SubLLMinal translation options, glossary, and the RTL-aware side-by-side preview"><br>
      <em>Translation options, glossary, and the RTL-aware side-by-side preview — inline editing and reading-speed warnings.</em>
    </td>
    <td width="33%" valign="top" align="center">
      <img src="screenshots/3.jpg" alt="RTL comparison: other LLM apps mis-order Latin tokens in a right-to-left subtitle, while SubLLMinal keeps them correctly placed"><br>
      <em>RTL done right: Latin runs like <code>H1</code>/<code>H6</code> stay correctly placed inside the right-to-left line — where other apps mis-order them.</em>
    </td>
  </tr>
</table>

## How it works

- The **app** parses the subtitle file. The model only ever receives the spoken
  text — never timestamps or formatting.
- Styling (ASS `{\i1}` tags, `\N` breaks, `<i>` etc.) is hidden behind placeholders,
  so only the words are translated, then the styling is put back.
- Lines are translated in small batches with an id on each line; the app checks the
  model returned every line with its formatting intact, and automatically retries —
  falling back to one-line-at-a-time — so even small local models finish cleanly.
- A line that still fails is marked and the rest goes on. Press **Translate** again to do
  only what is left.
- ASS drawings and karaoke lines are left as they are.
- Input files in any common encoding work — the app **auto-detects the encoding**
  (UTF-8, UTF-16, Windows-1256 Arabic, …) and always writes UTF-8.

## Get the app

Grab the build for your OS from the
[**latest release**](https://github.com/LockhartKZ/SubLLMinal/releases/latest). Every
build is **portable — no installer required**. To translate you'll also need an LLM
endpoint (local or cloud); see [For users](#for-users).

### Windows
Download **`SubLLMinal_<version>_x64-portable.exe`** and double-click it — nothing to
install, copy it anywhere. (An installer, `SubLLMinal_<version>_x64-setup.exe`, is also
provided if you'd rather have a Start-menu shortcut.) Needs the Microsoft Edge
**WebView2** runtime, which ships with Windows 11 and recent Windows 10.

The app isn't code-signed, so Windows SmartScreen may say "Windows protected your PC" the
first time. Click **More info ▸ Run anyway**.

### macOS
Download **`SubLLMinal_<version>_universal.zip`** — one build that runs on both Intel
and Apple Silicon. Double-click to unzip, then move **`SubLLMinal.app`** wherever you
like. Needs macOS 12 or newer. It uses the system WebKit, so there's nothing else to install.

The app isn't notarized by Apple, so on first launch macOS Gatekeeper blocks it ("can't be
opened", "unidentified developer" or "damaged"). Clear it **once**, then it opens normally
by double-click:

- **Any version (Terminal):** `xattr -dr com.apple.quarantine /path/to/SubLLMinal.app`
  — removes the download quarantine so it launches directly. This is the only way if
  macOS says the app is "damaged".
- **macOS 15 Sequoia and newer:** double-click the app (it gets blocked), then open
  **System Settings ▸ Privacy & Security**, scroll to the message about `SubLLMinal`,
  and click **Open Anyway**.
- **macOS 14 and earlier:** **right-click** (or Control-click) `SubLLMinal.app` ▸
  **Open** ▸ **Open**.

### Linux
Download **`SubLLMinal_<version>_amd64.AppImage`**, make it executable, and run it:
```bash
chmod +x SubLLMinal_*_amd64.AppImage
./SubLLMinal_*_amd64.AppImage
```
The AppImage bundles its own WebKitGTK. On newer distros (e.g. Ubuntu 24.04) you may
need FUSE 2 once: `sudo apt install libfuse2t64` (older distros: `libfuse2`).

## For users

1. **Run a local LLM** (any one of these), or use a cloud endpoint with your own key:
   - **LM Studio** — load a model, then Developer ▸ **Start Server** (`:1234`).
   - **llama.cpp** — run `llama-server` with your GGUF model (`:8080`).
   - **Ollama** — it serves an OpenAI-compatible API at `:11434`.
2. **Open the app**, drag in a `.srt`, `.ass` or `.ssa` file (or Browse).
3. Pick the **From** and **To** languages.
4. Open **Model & connection**, choose your endpoint preset, click **Test connection**
   (this also lists the available models), pick a model. The address and model are
   remembered for each provider. API keys are kept until you close the app and are never
   saved. *Temperature* can be left empty for models that refuse it, and *Timeout* raised
   for slow ones.
5. Optionally adjust **Translation options** — *Lines per batch* (how many lines go to
   the model at once), *Context lines* (how many already-translated lines to show it
   for continuity), and *Parallel requests* (batches translated at once — a big speedup
   on cloud endpoints; keep it at 1 for local servers and best context continuity).
6. Optionally fill in **Context / notes for the model** — a short description of the
   movie/show so the model uses the right terminology. e.g. for a chess film: *"keep
   chess terms accurate (grandmaster, gambit) and leave move notation like Nf3, O-O
   unchanged."* This is injected into the prompt for every batch. A **Glossary** fixes
   single terms, one `term = translation` per line (`->` or a tab works too).
7. Click **Translate**, watch the side-by-side preview, then **Save…**. A ⚠ marks lines
   worth a look: not translated, same as the original, repaired formatting, or too fast to
   read. Point at it for the reason.

> A capable, multilingual model gives much better results — especially for Arabic and
> other RTL languages. Bigger/instruction-tuned models follow the formatting rules
> more reliably.

### Handy extras
- **Edit any translation inline** — click a line in the Translation column and type; edits are saved with the file.
- **Retranslate one line** — hover a line and click ↻ to redo just that line.
- **Translate again** without losing work — the app asks whether to do only what is left or everything.
- **Find & replace** across all translated lines, without touching formatting tags.
- **Recent files** dropdown to reopen quickly.
- **Keyboard shortcuts:** `Ctrl+O` open · `Ctrl+Enter` translate · `Esc` cancel · `Ctrl+S` save · `Ctrl +`/`Ctrl -` zoom.
- **Open folder** after saving reveals the file in your file manager (Explorer/Finder/…).
- The dot next to **Model & connection** turns green when your endpoint is reachable (auto-checked on launch).
- Input subtitles in any common encoding are auto-detected; output is UTF-8.

## For developers

### Prerequisites
- [Node.js](https://nodejs.org/) 24.15+ (or 22.22.2+)
- [Rust](https://www.rust-lang.org/tools/install) 1.94+ (rustup) — to build the native shell
- Platform toolchain for the native shell:
  - **Windows** — **MSVC C++ Build Tools** (the “Desktop development with C++” workload
    from the Visual Studio Build Tools; Rust uses its linker) + the WebView2 runtime
    (preinstalled on Windows 11).
  - **macOS** — Xcode Command Line Tools (`xcode-select --install`). Uses the built-in
    WebKit; no runtime to install.
  - **Linux** — `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`
    (build on Ubuntu 22.04 / Debian 12 or newer for WebKitGTK 4.1).

### Commands
```bash
npm install
npx vitest            # unit tests (parsers, engine, client) — no Rust needed
npm run typecheck     # tsc --noEmit
npm run dev           # frontend only, in a browser (Tauri features inert)
npm run tauri dev     # the real desktop app
npm run tauri build   # native bundle under src-tauri/target/release/bundle/
npm run script scripts/live-translate.ts  # end-to-end check vs a running local LLM
(cd src-tauri && cargo test && cargo clippy --all-targets -- -D warnings)
```

Portable, no-installer builds per OS (the bundler emits these directly):
```bash
# Windows — the self-contained release exe is the portable build:
npm run tauri build                              # then scripts/make-portable.ps1 → portable/
# macOS — one universal .app for Intel + Apple Silicon (zip it for distribution):
npm run tauri build -- --target universal-apple-darwin --bundles app
# Linux — a single self-contained AppImage:
npm run tauri build -- --bundles appimage
```

### Releasing
Set the new version in `package.json` and `src-tauri/Cargo.toml` (the app reads it from
`package.json`), then push the matching `v*` tag (e.g. `git tag v0.2.0 && git push origin
v0.2.0`). [`.github/workflows/release.yml`](.github/workflows/release.yml) stops if they
differ, runs the CI checks, builds all three OSes and attaches the portable artifacts to a
**draft** GitHub Release for review before you publish. Running it again replaces the files
of a draft, never those of a published release. Mac/Linux can't be built from Windows, so
CI is the path for them.

### First-time native shell
The `src-tauri/` folder is generated once with `npm run tauri init` (after Rust is
installed), then the HTTP/dialog/store/opener plugins are registered and their
permissions added under `src-tauri/capabilities/`. File read/write is a pair of custom
Rust commands (`read_text_file`/`write_text_file`) rather than the fs plugin. They accept
only `.srt`, `.ass` and `.ssa` files; reading auto-detects the encoding, and writing
replaces the old file only once the new one is complete. The opener plugin is granted only
`reveal-item-in-dir` (the “Open folder” button), nothing broader.

## Project layout
```
src/lib/subtitle/   SRT/ASS parsing + serialization + tag masking
src/lib/llm/        OpenAI-compatible client + endpoint presets
src/lib/translate/  batching/context/alignment engine, prompts, language list
src/lib/io/         native open/save  ·  src/lib/settings.ts  persisted settings
src/main.ts         UI wiring          ·  index.html / src/styles.css  the UI
tests/              Vitest specs + fixtures
```

## Contributing

Changes land via pull requests against `main`. See [CONTRIBUTING.md](CONTRIBUTING.md)
for the workflow and the engine invariants every change must preserve.

## License

[MIT](LICENSE) © LockhartKZ
