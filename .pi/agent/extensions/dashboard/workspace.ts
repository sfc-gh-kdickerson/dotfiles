import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { git, gitPath } from "./git-source.ts";

export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);

const ignored = new Set(["node_modules", "vendor", "dist", "build"]);
const mdPath = /\.(?:md|markdown|mdx)$/i;

// `listing` says where Markdown comes from: a worktree's Git files, or every file under a plain or nested folder.
export type Workspace = { id: string; root: string; name: string; branch: string; detached: boolean; git: boolean; listing: "git" | "files" };

export async function walk(
  root: string,
  depth: number,
  visit: (dir: string, entries: Awaited<ReturnType<typeof listDirectory>>) => boolean,
  signal: AbortSignal,
) {
  const pending = [{ dir: root, level: 0 }];
  for (let i = 0; i < pending.length && i < 1200 && !signal.aborted; i++) {
    const { dir, level } = pending[i]!;
    const entries = await listDirectory(dir);
    if (visit(dir, entries) && level < depth) {
      for (const e of entries) {
        if (pending.length >= 1200) break;
        if (e.isDirectory() && !e.name.startsWith(".") && !ignored.has(e.name)) pending.push({ dir: join(dir, e.name), level: level + 1 });
      }
    }
  }
}
export const listDirectory = async (dir: string) => readdir(dir, { withFileTypes: true }).catch(() => []);

// A workspace rooted at `root`. Inside a Git work tree (even below its top level) code review is scoped to `root`;
// below the top level, Markdown is every file in the folder, ignored or not.
async function describe(root: string, name: string, signal: AbortSignal): Promise<Workspace> {
  const top = await git(root, ["rev-parse", "--show-toplevel"], signal)
    .then(out => realpath(gitPath(out)))
    .catch(() => undefined);
  const inside = top !== undefined;
  const symbolicBranch = inside
    ? await git(root, ["symbolic-ref", "--short", "-q", "HEAD"], signal).then(gitPath).catch(() => undefined)
    : undefined;
  const branch = !inside
    ? ""
    : symbolicBranch ?? (await git(root, ["rev-parse", "--short", "HEAD"], signal).then(out => `detached ${gitPath(out)}`).catch(() => "worktree"));
  return { id: digest(root), root, branch, detached: inside && !symbolicBranch, name, git: inside, listing: top === root ? "git" : "files" };
}

// The launch folder first, then each top-level entry (symlinked or not) that is a Git worktree root.
export async function discover(cwd: string, signal: AbortSignal): Promise<Workspace[]> {
  cwd = await realpath(cwd);
  const roots = new Map<string, string>();
  for (const e of (await listDirectory(cwd)).sort((a, b) => a.name.localeCompare(b.name))) {
    if (signal.aborted || roots.size >= 32) break;
    if (e.name.startsWith(".") || !(e.isDirectory() || e.isSymbolicLink())) continue;
    const root = await realpath(join(cwd, e.name)).catch(() => undefined);
    if (!root || root === cwd || roots.has(root) || !(await stat(root).catch(() => undefined))?.isDirectory()) continue;
    if (
      await stat(join(root, ".git")).then(
        () => true,
        () => false,
      )
    )
      roots.set(root, e.name);
  }
  return Promise.all([[cwd, basename(cwd) || cwd] as const, ...roots].map(([root, name]) => describe(root, name, signal)));
}

export { mdPath };
