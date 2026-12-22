import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Locks in the production hardening of the Tauri shell.
 *
 * The webview can invoke our custom Rust commands `read_text_file` /
 * `write_text_file` (any .srt/.ass/.ssa file, NOT ACL-gated) and has a broad
 * outbound http scope. With the Content-Security-Policy disabled, any future
 * HTML-injection bug (e.g. rendering subtitle text as markup) would escalate to
 * reading and replacing the user's files, and sending them out. These assertions keep the shipped CSP restrictive.
 *
 * NOTE: this guards the config value only. The CSP must still be verified live
 * (`npm run tauri dev` + a production build) before a release.
 */
const conf = JSON.parse(
  readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
);

/** Split a CSP string into `directive -> [sources]`. */
function directives(csp: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const part of csp.split(";")) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) map.set(name, values);
  }
  return map;
}

describe("tauri production CSP", () => {
  const csp: unknown = conf?.app?.security?.csp;

  it("is set (not null)", () => {
    expect(typeof csp).toBe("string");
    expect((csp as string).length).toBeGreaterThan(0);
  });

  it("defaults to 'self' and forbids eval", () => {
    const d = directives(csp as string);
    expect(d.get("default-src")).toContain("'self'");
    expect(csp as string).not.toContain("'unsafe-eval'");
  });

  it("does not allow inline or remote scripts", () => {
    const d = directives(csp as string);
    // No explicit script-src means it inherits from default-src.
    const scriptSrc = d.get("script-src") ?? d.get("default-src") ?? [];
    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc.some((s) => s.startsWith("http"))).toBe(false);
  });
});

/**
 * Least-privilege CI: the GitHub Actions `GITHUB_TOKEN` should be read-only.
 * Without an explicit `permissions` block the token inherits the repo default
 * (often read/write), so a compromised build dependency could push to the repo
 * or tamper with releases. We pin it to `contents: read`. (Coarse text checks —
 * the workflow file is small and stable.)
 */
const ciYml = readFileSync(
  new URL("../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);

describe("CI token permissions", () => {
  it("declares an explicit permissions block", () => {
    expect(ciYml).toMatch(/^permissions:/m);
  });

  it("grants only read access, never blanket write", () => {
    expect(ciYml).toMatch(/contents:\s*read/);
    expect(ciYml).not.toMatch(/permissions:\s*write-all/);
    expect(ciYml).not.toMatch(/:\s*write\b/);
  });
});

/**
 * The release workflow is the one place that needs write access (to publish the
 * GitHub Release). Keep its blast radius small: it must trigger only on version
 * tags (never `pull_request`, so a fork can't obtain the write-scoped token),
 * default to a read-only token with `contents: write` granted only on the
 * publishing job, and pin every external action to a full commit SHA so a moved
 * or compromised tag can't inject a malicious action into a privileged run.
 */
const releaseYml = readFileSync(
  new URL("../.github/workflows/release.yml", import.meta.url),
  "utf8",
);

describe("release workflow hardening", () => {
  it("triggers on version tags, not pull_request", () => {
    expect(releaseYml).toMatch(/tags:\s*\[?\s*["']?v\*/);
    expect(releaseYml).not.toMatch(/^\s*pull_request:/m);
  });

  it("defaults to a read-only token and grants only contents: write", () => {
    // Top-level (default) permissions are read-only.
    expect(releaseYml).toMatch(/^permissions:\s*\n\s*contents:\s*read/m);
    // The only elevation anywhere is contents: write — never blanket write-all.
    expect(releaseYml).toMatch(/contents:\s*write/);
    expect(releaseYml).not.toMatch(/write-all/);
  });

  it("builds only after the CI jobs pass", () => {
    expect(releaseYml).toMatch(/^ {2}test:\s*\n\s*uses: \.\/\.github\/workflows\/ci\.yml\s*$/m);
    expect(releaseYml).toMatch(/^ {2}build:[\s\S]*?needs: test\s*$/m);
    expect(ciYml).toMatch(/cargo test/);
    expect(ciYml).toMatch(/cargo clippy .*-D warnings/);
  });

  it("never replaces the files of a published release", () => {
    expect(releaseYml).toMatch(/isDraft[\s\S]*!= "true"[\s\S]*exit 1[\s\S]*--clobber/);
  });

  it("has one version everywhere, or the release would refuse the tag", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    const cargo = /^version = "(.*)"/m.exec(read("../src-tauri/Cargo.toml"))![1];
    expect(cargo).toBe(JSON.parse(read("../package.json")).version);
    expect(conf.version).toBe("../package.json");
  });

  it("pins every external action to a full commit SHA", () => {
    // `./…` is this repo's own workflow, taken from the same commit.
    const refs = [...(ciYml + releaseYml).matchAll(/uses:\s*(?!\.\/)(\S+)/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      // owner/repo[/path]@<40-hex-sha> — a branch/tag ref would not match.
      expect(ref).toMatch(/@[0-9a-f]{40}$/);
    }
  });
});
