/**
 * Scopes a new Honcho session joins: its git repository and this machine.
 * Bounded, and failing to the directory name rather than throwing.
 */

import { execFileSync } from "node:child_process";
import { hostname } from "node:os";
import { basename, dirname, resolve } from "node:path";

function git(cwd: string, args: string[]): string | undefined {
  try {
    const out = execFileSync("git", args, {
      cwd,
      encoding: "utf-8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim() || undefined;
  } catch {
    // Not a repo, git absent, timeout — all "no git context".
    return undefined;
  }
}

/**
 * Repository name for `cwd`. Linked worktrees share the repo's name: it comes
 * from `--git-common-dir`, which points at the main checkout's `.git` from every
 * worktree. Outside a repository, the directory name.
 */
export function repoName(cwd: string): string {
  const common = git(cwd, ["rev-parse", "--git-common-dir"]);
  if (!common) return basename(resolve(cwd));
  const dir = resolve(cwd, common);
  return basename(dir) === ".git" ? basename(dirname(dir)) : basename(dir).replace(/\.git$/, "");
}

/** A scope name as sessions join it: lowercase, anything but `a-z0-9-_` as `-`. */
export function sanitizeScope(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9-_]/g, "-");
}

/** The repo scope (when the session has a `cwd`) and the short hostname, sanitized. */
export function sessionScopes(cwd: string | undefined, host: string = hostname()): string[] {
  const scopes = [...(cwd ? [repoName(cwd)] : []), host.split(".")[0] ?? ""]
    .map(sanitizeScope)
    .filter((s) => /[a-z0-9]/.test(s));
  return [...new Set(scopes)];
}
