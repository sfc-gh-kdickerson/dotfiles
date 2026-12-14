// Symbol lookups and read-only file views at the exact revision a code review shows.
import { run } from "../lib/exec.ts";
import { grepExpression, parseGrep, pathspecs, rankDefinitions, type DefinitionResult } from "./definitions.ts";
import { readWorkingFile } from "./files.ts";
import { highlightFile, type LookupRevision } from "./git-source.ts";

const unavailable = "Definition lookup is unavailable for this revision.";
type Failure = { code?: number | string; killed?: boolean; stderr?: string };
const git = (root: string, args: string[], signal: AbortSignal, maxBuffer = 4 * 1024 * 1024) =>
  run("git", ["--no-pager", ...args], { cwd: root, timeoutMs: 10_000, signal, maxBuffer });

// A pull request's head may come from a fork that was never fetched; lookups don't fetch.
async function present(root: string, revision: LookupRevision, signal: AbortSignal) {
  if (revision.kind === "worktree") return true;
  if (!/^[\da-f]{40}(?:[\da-f]{24})?$/.test(revision.oid)) return false;
  return git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision.oid}^{commit}`], signal).then(
    () => true,
    () => (signal.throwIfAborted(), false),
  );
}

/**
 * Search the reviewed revision for definitions of `symbol` with one `git grep`. A commit or pull request searches
 * its tree; unstaged changes search the working tree, tracked and untracked files alike, minus ignored files. Git
 * runs in the workspace folder, so it only searches below it and reports paths relative to it.
 */
export async function findDefinitions(
  root: string,
  revision: LookupRevision,
  symbol: string,
  from: string,
  changed: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<DefinitionResult> {
  if (!(await present(root, revision, signal))) return { symbol, definitions: [], truncated: false, unavailable };
  const tree = revision.kind === "tree" ? [revision.oid] : [];
  // Matches in a tree are reported as `<oid>:<path>`.
  const prefix = revision.kind === "tree" ? `${revision.oid}:` : "";
  const args = [
    ...["-c", "grep.fullName=false", "grep", "-n", "-z", "-I", "-E", "--no-color", "--no-column", "-B", "8"],
    ...(revision.kind === "worktree" ? ["--untracked"] : []),
    ...grepExpression(symbol),
    "--end-of-options",
    ...tree,
    "--",
    ...pathspecs,
  ];
  let output = "";
  try {
    output = await git(root, args, signal);
  } catch (error) {
    signal.throwIfAborted();
    const e = error as Failure;
    const reason =
      e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
        ? "Too many matches to search."
        : e.killed
          ? "The search took too long."
          : e.code === 1 && !e.stderr?.trim()
            ? undefined
            : e.stderr?.trim().split("\n", 1)[0]?.slice(0, 200) || unavailable;
    if (reason) return { symbol, definitions: [], truncated: false, unavailable: reason };
  }
  return { symbol, ...rankDefinitions(parseGrep(output, prefix), symbol, from, changed) };
}

export type FileText = {
  path: string;
  line: number;
  /** First line number in `lines`. */
  start: number;
  lines: string[];
  html?: string[];
  total: number;
  truncated: boolean;
  revision: string;
};
const fileLimit = 1024 * 1024;
const windowLines = 400;

/** A path relative to the workspace with no empty, `.`, or `..` segments. */
export const safeRelativePath = (path: string) =>
  !path.includes("\0") && path.split("/").every(part => part && part !== "." && part !== "..");

/** Up to 400 lines of `path` around `line` at the reviewed revision, highlighted when the language is known. */
export async function readFileText(
  root: string,
  revision: LookupRevision,
  path: string,
  line: number,
  signal: AbortSignal,
): Promise<FileText> {
  let text: string;
  if (revision.kind === "worktree") text = await readWorkingFile(root, path, fileLimit);
  else {
    if (!(await present(root, revision, signal))) throw new Error(unavailable);
    // Paths are literal and relative to the workspace folder; only a regular file in the tree is read.
    const listing = await git(
      root,
      ["--literal-pathspecs", "ls-tree", "-z", "-l", "--end-of-options", revision.oid, "--", path],
      signal,
    ).catch(() => (signal.throwIfAborted(), ""));
    const entry = listing
      .split("\0")
      .map(item => /^(\d+) (\w+) ([\da-f]+) +(\d+|-)\t(.*)$/s.exec(item))
      .find(match => match?.[5] === path);
    if (!entry || !/^100(644|755)$/.test(entry[1]!) || entry[2] !== "blob") throw new Error("File is missing or is not a regular file.");
    if (Number(entry[4]) > fileLimit) throw new Error("File exceeds the review size limit.");
    text = await git(root, ["cat-file", "blob", entry[3]!], signal, fileLimit + 1);
    if (text.includes("\0")) throw new Error("Binary file.");
  }
  const all = text.replace(/\n$/, "").split("\n");
  const target = Math.min(Math.max(1, line), all.length);
  const start = Math.max(1, Math.min(target - Math.floor(windowLines * 0.375), all.length - windowLines + 1));
  const lines = all.slice(start - 1, start - 1 + windowLines).map(text => text.replace(/\r$/, ""));
  const html = highlightFile(path, lines.join("\n"));
  return {
    path,
    line: target,
    start,
    lines,
    ...(html?.length === lines.length && { html }),
    total: all.length,
    truncated: all.length > lines.length,
    revision: revision.kind === "tree" ? revision.oid : "working tree",
  };
}
