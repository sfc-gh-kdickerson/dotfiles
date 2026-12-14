import { createHash } from "node:crypto";
import { extname } from "node:path";
import hljs from "highlight.js/lib/common";
import { run as runQuiet } from "../lib/exec.ts";
import { parseGitDiff, parseHunks, type Change } from "../lib/git-diff.ts";
import { readWorkingFile } from "./files.ts";
import type { CodeTarget } from "./model.ts";
import type { Workspace } from "./workspace.ts";

const maxBuffer = 8 * 1024 * 1024;
const fileCountLimit = 600;

export async function run(cmd: "git" | "gh", args: string[], cwd: string, signal?: AbortSignal, input?: "") {
  try {
    return await runQuiet(cmd, args, { cwd, maxBuffer, timeoutMs: cmd === "gh" ? 45_000 : 10_000, signal, input });
  } catch (error) {
    const e = error as { code?: string; killed?: boolean; stderr?: string };
    if (e.code === "ENOENT")
      throw new Error(cmd === "gh" ? "GitHub CLI (gh) is not installed. Install it to review pull requests." : "git is not installed.");
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new Error(`${cmd} output is too large for review. Try a smaller change.`);
    if (e.killed || signal?.aborted) throw new Error(`${cmd} did not finish in time or was cancelled.`);
    const detail = e.stderr?.trim().slice(0, 1500);
    if (
      cmd === "gh" &&
      detail &&
      /not logged in|authentication required|http 401|credentials?[^\n]*(?:missing|invalid)|run gh auth login/i.test(detail)
    )
      throw new Error("GitHub CLI is not authenticated. Run `gh auth login` and retry the review.");
    throw new Error(detail || `${cmd} could not load this review target.`);
  }
}
export const git = (root: string, args: string[], signal?: AbortSignal, input?: "") =>
  run("git", ["--no-pager", ...args], root, signal, input);
export const gh = (root: string, args: string[], signal?: AbortSignal) => run("gh", args, root, signal);
export const gitPath = (text: string) => text.replace(/\n$/, "");
export const nulList = (input: string) => input.split("\0").filter(Boolean);

// Highlight.js escapes source text and emits only syntax spans. Balance open spans at each
// newline so multiline tokens keep their color when rendered in separate diff rows.
function highlightedLines(source: string, language: string): string[] {
  const open: string[] = [];
  return hljs
    .highlight(source, { language, ignoreIllegals: true })
    .value.replace(/<span class="[\w -]+">|<\/span>|\n/g, token => {
      if (token === "\n") return "</span>".repeat(open.length) + "\n" + open.join("");
      if (token === "</span>") open.pop();
      else open.push(token);
      return token;
    })
    .split("\n");
}

/** Highlighted HTML per line for a file whose extension highlight.js knows, else undefined. */
export function highlightFile(path: string, source: string): string[] | undefined {
  const language = extname(path).slice(1).toLowerCase();
  return hljs.getLanguage(language) ? highlightedLines(source, language) : undefined;
}

// Highlighting is the costliest step of a snapshot; yield between chunks so the server keeps answering other requests.
const yieldEvery = 32 * 1024;
async function highlightDiffs(files: Change[], signal: AbortSignal) {
  let budget = 512 * 1024,
    sinceYield = 0;
  for (const file of files)
    for (const side of ["new", "old"] as const) {
      const path = side === "old" ? (file.oldPath ?? file.path) : file.path;
      const language = extname(path).slice(1).toLowerCase();
      if (!hljs.getLanguage(language)) continue;
      for (const hunk of file.hunks) {
        const rows = hunk.rows.filter(row => row[side] !== null);
        if (!rows.length || rows.every(row => row.html !== undefined)) continue;
        const source = rows.map(row => row.text).join("\n");
        if (source.length > Math.min(budget, 64 * 1024)) continue;
        budget -= source.length;
        sinceYield += source.length;
        if (sinceYield > yieldEvery) {
          sinceYield = 0;
          await new Promise(resolve => setImmediate(resolve));
          signal.throwIfAborted();
        }
        const lines = highlightedLines(source, language);
        if (lines.length !== rows.length) continue;
        rows.forEach((row, i) => {
          row.html ??= lines[i];
        });
      }
    }
}

export type CodeTruncation = { files: number; hunks: number; rows: number };
// Buckets follow `gh pr checks`: cancelled, timed-out, and action-required runs count as failing.
export type CheckState = "failing" | "pending" | "passing" | "skipped";
export type Check = { name: string; state: CheckState; source: string; note: string; url?: string };
/** `unavailable` explains why some or all of the checks couldn't be loaded. */
export type PullRequestChecks = { checks: Check[]; unavailable?: string };
export type PullRequestIdentity = {
  number: number;
  title: string;
  url: string;
  repository: string;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
  /** Markdown source; empty when the pull request has no description. */
  body: string;
  checks: PullRequestChecks;
};
export type DiffStats = { additions: number; deletions: number };
/** Where symbol lookups read files: the reviewed commit's tree, or the working tree for unstaged changes. */
export type LookupRevision = { kind: "tree"; oid: string } | { kind: "worktree" };
export type CodeSnapshot = {
  title: string;
  description: string;
  revision: string;
  lookup: LookupRevision;
  files: Change[];
  stats: DiffStats;
  pullRequest?: PullRequestIdentity;
  truncation: CodeTruncation;
  warning?: string;
};
const noTruncation = (): CodeTruncation => ({ files: 0, hunks: 0, rows: 0 });
// Keep the bounded source patch, not a second set of parsed/highlighted rows, for the lifetime of the snapshot.
const deferredPatches = new WeakMap<Change, string>();
const snapshotRowLimit = 24_000;
const initialFileRowLimit = 8_000;
const loadedFileTextLimit = 2 * 1024 * 1024;

function deferPatch(file: Change, hunks: Change["hunks"]) {
  let rows = 0;
  let bytes = 0;
  for (const hunk of hunks) {
    rows += hunk.rows.length;
    bytes += Buffer.byteLength(hunk.header) + 1;
    if (rows > snapshotRowLimit) return false;
    for (const row of hunk.rows) bytes += Buffer.byteLength(row.text) + 2;
    if (bytes > loadedFileTextLimit) return false;
  }
  const prefix = { add: "+", del: "-", context: " " };
  const patch = hunks.map(h => `${h.header}\n${h.rows.map(row => prefix[row.kind] + row.text).join("\n")}`).join("\n");
  deferredPatches.set(file, patch);
  return true;
}

export function fullDiff(file: Change): Change {
  const patch = deferredPatches.get(file);
  return patch === undefined ? file : { ...file, hunks: parseHunks(patch), notice: undefined, deferred: false };
}

export async function loadFileDiff(file: Change, signal: AbortSignal) {
  const full = fullDiff(file);
  await highlightDiffs([full], signal);
  return full;
}

const checkOrder: Record<CheckState, number> = { failing: 0, pending: 1, passing: 2, skipped: 3 };
const webUrl = (value: string | null | undefined) => {
  try {
    return value && /^https?:$/.test(new URL(value).protocol) ? value : undefined;
  } catch {
    return undefined;
  }
};
const words = (value: string) => value.replace(/_/g, " ");
type CheckRun = { name: string; status: string; conclusion: string | null; html_url?: string | null; app?: { name?: string } | null };
type CommitStatus = { context: string; state: string; description?: string | null; target_url?: string | null };
const runCheck = (run: CheckRun): Check => {
  const state: CheckState =
    run.status !== "completed"
      ? "pending"
      : run.conclusion === "success"
        ? "passing"
        : run.conclusion === "skipped" || run.conclusion === "neutral"
          ? "skipped"
          : "failing";
  // The state already says success, failure, or skipped; keep the conclusions and progress it folds together.
  const note =
    run.status !== "completed"
      ? words(run.status)
      : ["success", "failure", "skipped"].includes(run.conclusion ?? "")
        ? ""
        : words(run.conclusion ?? "");
  return { name: run.name, state, source: run.app?.name || "Check run", note, url: webUrl(run.html_url) };
};
const statusCheck = (status: CommitStatus): Check => ({
  name: status.context,
  state: status.state === "success" ? "passing" : status.state === "pending" ? "pending" : "failing",
  source: "Commit status",
  note: status.description?.trim() || (status.state === "error" ? "error" : ""),
  url: webUrl(status.target_url),
});

/** Merge check runs and legacy commit statuses into one list: one entry per name, keeping the worst state, failures first. */
export function mergeChecks(runs: CheckRun[], statuses: CommitStatus[]): Check[] {
  const byName = new Map<string, Check>();
  for (const check of [...runs.map(runCheck), ...statuses.map(statusCheck)]) {
    const seen = byName.get(check.name);
    if (!seen || checkOrder[check.state] < checkOrder[seen.state]) byName.set(check.name, check);
  }
  return [...byName.values()].sort((a, b) => checkOrder[a.state] - checkOrder[b.state] || a.name.localeCompare(b.name));
}

export async function codeChanges(workspace: Workspace, target: CodeTarget, signal: AbortSignal): Promise<Omit<CodeSnapshot, "stats">> {
  const { root, branch } = workspace;
  const diffFlags = [
    "diff",
    "--raw",
    "-z",
    "-p",
    "--unified=3",
    "--no-renames",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--relative",
    "--submodule=short",
    "--output-indicator-new=+",
    "--output-indicator-old=-",
    "--output-indicator-context= ",
  ];
  if (target.source === "unstaged") {
    const [patch, others] = await Promise.all([
      git(root, [...diffFlags, "--"], signal),
      git(root, ["ls-files", "--others", "--exclude-standard", "-z"], signal),
    ]);
    const files = parseGitDiff(patch);
    if (files.length > fileCountLimit) throw new Error("Too many changed files to review at once.");
    const untracked = nulList(others);
    let remaining = 2 * 1024 * 1024;
    let oversizedUntracked = 0;
    const untrackedSlots = fileCountLimit - files.length;
    for (const path of untracked.slice(0, untrackedSlots)) {
      if (signal.aborted) break;
      try {
        const text = await readWorkingFile(root, path, Math.min(96 * 1024, remaining));
        remaining -= Buffer.byteLength(text);
        const lines = text ? text.replace(/\n$/, "").split("\n") : [];
        const hunks = lines.length
          ? [
              {
                header: `@@ -0,0 +1,${lines.length} @@`,
                rows: lines.map((text, i) => ({ kind: "add" as const, old: null, new: i + 1, text })),
              },
            ]
          : [];
        files.push({ path, status: "?", hunks, notice: hunks.length ? undefined : "Empty untracked file." });
      } catch (err) {
        const notice = (err as Error).message;
        if (notice === "File exceeds the review size limit.") oversizedUntracked++;
        files.push({ path, status: "?", hunks: [], notice });
      }
    }
    return {
      title: "Review unstaged changes",
      description: "Working tree against the index, including untracked files. Staged changes aren’t included.",
      revision: "index → working tree",
      lookup: { kind: "worktree" },
      files,
      truncation: { ...noTruncation(), files: Math.max(0, untracked.length - untrackedSlots) + oversizedUntracked },
      warning:
        untracked.length > untrackedSlots
          ? `The file list was capped; ${untracked.length - untrackedSlots} untracked files were omitted.`
          : undefined,
    };
  }
  if (target.source === "commit") {
    const ref = target.ref || "HEAD";
    const oid = (await git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], signal)).trim();
    const parents = (await git(root, ["rev-list", "--parents", "-n", "1", oid], signal)).trim().split(" ");
    const base = parents[1] ?? (await git(root, ["hash-object", "-t", "tree", "--stdin"], signal, "")).trim();
    const files = parseGitDiff(await git(root, [...diffFlags, base, oid, "--"], signal));
    if (files.length > fileCountLimit) throw new Error("Too many changed files to review at once.");
    return {
      title: `Review commit ${oid.slice(0, 8)}`,
      description: `${branch} · Compared with the ${parents[1] ? "first parent" : "empty tree"}.`,
      revision: `${base} → ${oid}`,
      lookup: { kind: "tree", oid },
      files,
      truncation: noTruncation(),
    };
  }

  const currentBranch = gitPath(await git(root, ["rev-parse", "--abbrev-ref", "HEAD"], signal));
  if (currentBranch === "HEAD")
    throw new Error("Pull request review is unavailable while HEAD is detached. Switch to the pull request branch and refresh.");

  type PullView = { number: number; state: string; url: string };
  let view: PullView;
  try {
    view = JSON.parse(await gh(root, ["pr", "view", "--json", "number,state,url"], signal)) as PullView;
  } catch (error) {
    const detail = (error as Error).message;
    if (/no pull requests? found|no pull request found|could not find.*pull request/i.test(detail))
      throw new Error(`No pull request is associated with branch ${currentBranch}. Create one with \`gh pr create\`, then refresh.`);
    throw error;
  }
  if (view.state !== "OPEN")
    throw new Error(`Pull request #${view.number} is ${view.state.toLowerCase()}; only open pull requests can be reviewed.`);
  let prUrl: URL;
  try {
    prUrl = new URL(view.url);
  } catch {
    throw new Error("GitHub returned an invalid pull request URL.");
  }
  const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/.exec(prUrl.pathname);
  if (prUrl.protocol !== "https:" || !match) throw new Error("Could not determine the canonical repository from the pull request URL.");
  const repository = `${decodeURIComponent(match[1]!)}/${decodeURIComponent(match[2]!)}`;
  const number = Number(match[3]);
  if (number !== view.number || !/^[\w.-]+\/[\w.-]+$/.test(repository))
    throw new Error("GitHub returned inconsistent pull request identity.");
  const endpoint = `repos/${repository}/pulls/${number}`;
  const get = (...args: string[]) => gh(root, ["api", "--hostname", prUrl.hostname, ...args], signal);
  type Pull = {
    title: string;
    body: string | null;
    head: { ref: string; sha: string };
    base: { ref: string; sha: string };
    changed_files: number;
  };
  const pr = JSON.parse(await get(endpoint)) as Pull;
  if (pr.changed_files > fileCountLimit) throw new Error("Too many changed files to review at once.");
  type PullFile = { filename: string; previous_filename?: string; status: string; patch?: string };
  // CI and the description are context: a failure to load them degrades the header instead of the review.
  const reason = (error: unknown) => {
    signal.throwIfAborted();
    return (error as Error).message.split("\n", 1)[0]!.slice(0, 200);
  };
  const commit = `repos/${repository}/commits/${pr.head.sha}`;
  const [pages, runs, statuses] = await Promise.all([
    get("--paginate", "--slurp", `${endpoint}/files?per_page=100`).then(text => JSON.parse(text) as PullFile[][]),
    get("--paginate", "--slurp", `${commit}/check-runs?per_page=100`)
      .then(text => ({ ok: (JSON.parse(text) as { check_runs?: CheckRun[] }[]).flatMap(page => page.check_runs ?? []) }))
      .catch(error => ({ error: reason(error) })),
    get(`${commit}/status?per_page=100`)
      .then(text => ({ ok: (JSON.parse(text) as { statuses?: CommitStatus[] }).statuses ?? [] }))
      .catch(error => ({ error: reason(error) })),
  ]);
  const unavailable = "error" in runs ? runs.error : "error" in statuses ? statuses.error : undefined;
  const checks: PullRequestChecks = {
    checks: mergeChecks("ok" in runs ? runs.ok : [], "ok" in statuses ? statuses.ok : []),
    ...(unavailable && { unavailable }),
  };
  const after = JSON.parse(await get(endpoint)) as Pull;
  if (pr.base.sha !== after.base.sha || pr.head.sha !== after.head.sha)
    throw new Error("The pull request changed while loading. Refresh to retry.");
  // GitHub paths are relative to the repository; keep the ones under this workspace, relative to it.
  const prefix = gitPath(await git(root, ["rev-parse", "--show-prefix"], signal));
  const scoped = (path: string) => (path.startsWith(prefix) ? path.slice(prefix.length) : undefined);
  const all = pages.flat();
  const files: Change[] = all.flatMap(f => {
    const path = scoped(f.filename);
    if (path === undefined) return [];
    let hunks = [] as ReturnType<typeof parseHunks>;
    let notice: string | undefined;
    try {
      if (f.patch) hunks = parseHunks(f.patch);
    } catch {
      notice = "GitHub returned an incomplete patch for this file.";
    }
    if (!hunks.length && !notice) notice = "GitHub did not provide a text patch for this file.";
    return [
      { path, oldPath: f.previous_filename && (scoped(f.previous_filename) ?? f.previous_filename), status: f.status, hunks, notice },
    ];
  });
  return {
    title: `PR #${number} · ${pr.title}`,
    description: `Pull request changes from ${repository}${prefix ? ` under ${prefix}` : ""}.`,
    revision: `${pr.base.sha} → ${pr.head.sha}`,
    lookup: { kind: "tree", oid: pr.head.sha },
    files,
    pullRequest: {
      number,
      title: pr.title,
      url: view.url,
      repository,
      base: { ref: pr.base.ref, sha: pr.base.sha },
      head: { ref: pr.head.ref, sha: pr.head.sha },
      body: pr.body?.trim() ?? "",
      checks,
    },
    truncation: { ...noTruncation(), files: Math.max(all.length - files.length, pr.changed_files - files.length) },
    warning:
      all.length !== pr.changed_files
        ? `GitHub returned ${all.length} of ${pr.changed_files} changed files.`
        : files.length !== all.length
          ? `${all.length - files.length} changed files are outside this workspace folder.`
          : undefined,
  };
}

// Counted before the preview is trimmed, so totals cover every row Git or GitHub reported.
const diffStats = (files: Change[]): DiffStats => {
  const rows = files.flatMap(file => file.hunks.flatMap(hunk => hunk.rows));
  return {
    additions: rows.filter(row => row.kind === "add").length,
    deletions: rows.filter(row => row.kind === "del").length,
  };
};

export async function finishCode(data: Omit<CodeSnapshot, "stats">, signal: AbortSignal): Promise<CodeSnapshot> {
  const stats = diffStats(data.files);
  for (const file of data.files) {
    file.fingerprint = createHash("sha256")
      .update(JSON.stringify({ path: file.path, oldPath: file.oldPath, status: file.status, hunks: file.hunks }))
      .digest("hex");
  }

  let remaining = snapshotRowLimit;
  const omittedFiles = new Set<Change>();
  for (const file of data.files) {
    let rows = 0;
    const hunks = file.hunks;
    file.hunks = hunks.filter(hunk => {
      if (hunk.rows.length > remaining || rows + hunk.rows.length > initialFileRowLimit) {
        data.truncation.hunks++;
        data.truncation.rows += hunk.rows.length;
        omittedFiles.add(file);
        return false;
      }
      remaining -= hunk.rows.length;
      rows += hunk.rows.length;
      return true;
    });
    if (omittedFiles.has(file)) {
      if (deferPatch(file, hunks)) file.deferred = true;
      file.notice = file.deferred
        ? "Some hunks weren’t loaded with the initial preview."
        : "Some hunks exceed the file review limit and aren’t shown.";
    }
  }
  data.truncation.files += omittedFiles.size;
  await highlightDiffs(data.files, signal);
  return { ...data, stats };
}
