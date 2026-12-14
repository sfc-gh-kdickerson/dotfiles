import type { Side } from "../lib/git-diff.ts";

// `pr` is the open pull request for the selected worktree's branch.
export type CodeTarget = { mode: "code"; source: "unstaged" | "commit"; ref: string } | { mode: "code"; source: "pr" };
export type MarkdownTarget = { mode: "markdown"; path: string };
export type Target = CodeTarget | MarkdownTarget;

export type FileAnchor = { kind: "file"; path: string };
export type DiffAnchor = { kind: "diff"; path: string; side: Side; start: number; end: number };
export type MarkdownAnchor = { kind: "markdown"; path: string; start: number; end: number; selection: string };
export type Anchor = FileAnchor | DiffAnchor | MarkdownAnchor;

export const isCodeTarget = (target: Target): target is CodeTarget => target.mode === "code";
