import type { TranscriptNotice } from "../quiet-transcript/api.ts";

type ReviewComment = {
  path: string;
  oldPath?: string;
  start?: number;
  end?: number;
  side?: string;
  excerpt?: string;
  selection?: string;
  comment?: string;
};
export type ReviewDetails = {
  kind: "question" | "submission";
  target: string;
  note: string;
  comments: readonly ReviewComment[];
};

const header = /^Pi review (question|submission) \[[0-9a-f]+\]\n/;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const optionalString = (value: unknown) => (typeof value === "string" ? value : undefined);
const optionalNumber = (value: unknown) => (typeof value === "number" ? value : undefined);

function parseComment(value: unknown): ReviewComment | undefined {
  if (!isRecord(value) || typeof value.path !== "string") return undefined;
  return {
    path: value.path,
    oldPath: optionalString(value.oldPath),
    side: optionalString(value.side),
    start: optionalNumber(value.start),
    end: optionalNumber(value.end),
    excerpt: optionalString(value.excerpt),
    selection: optionalString(value.selection) || undefined,
    comment: optionalString(value.comment),
  };
}

function targetLabel(target: unknown): string {
  if (!isRecord(target)) return "";
  if (target.mode === "markdown") return optionalString(target.path) ?? "markdown";
  const ref = optionalString(target.ref);
  switch (target.source) {
    case "unstaged":
      return "unstaged changes";
    case "pr":
      return "pull request";
    case "commit":
      return ref ? `commit ${ref.slice(0, 8)}` : "commit";
    default:
      return "";
  }
}

/** Parse the prompt the dashboard sends; anything else keeps Pi's native row. */
export function parseReviewPrompt(text: string): ReviewDetails | undefined {
  const match = header.exec(text);
  const json = match && text.split("\n\n").slice(1).join("\n\n");
  if (!match || !json) return undefined;
  try {
    const body: unknown = JSON.parse(json);
    if (!isRecord(body) || !Array.isArray(body.comments)) return undefined;
    const comments = body.comments.map(parseComment);
    if (comments.some(comment => !comment)) return undefined;
    return {
      kind: match[1] === "question" ? "question" : "submission",
      target: targetLabel(body.target),
      note: typeof body.note === "string" ? body.note.trim() : "",
      comments: comments.filter((comment): comment is ReviewComment => !!comment),
    };
  } catch {
    return undefined;
  }
}

const location = ({ path, start, end }: ReviewComment) =>
  start === undefined ? path : `${path}:${start}${end !== undefined && end !== start ? `–${end}` : ""}`;
const quote = (text: string) =>
  text
    .split("\n")
    .map(line => `> ${line}`)
    .join("\n");
const fence = (text: string) => {
  const ticks = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1)));
  return `${ticks}\n${text}\n${ticks}`;
};

export function describeReview({ kind, target, note, comments }: ReviewDetails): TranscriptNotice {
  const count = `${comments.length} ${comments.length === 1 ? "comment" : "comments"}`;
  const first = comments[0];
  const paths = [...new Set(comments.map(c => c.path))];
  return {
    status: kind === "question" ? "question" : "submitted",
    tone: "success",
    fields: [target, kind === "submission" ? count : first && location(first)],
    preview: note || comments.find(c => c.comment)?.comment,
    details: paths.length > 1 ? [`${paths.length} files`] : undefined,
    markdown: [
      note && (kind === "question" ? `**${note}**` : note),
      ...comments.map(c =>
        [`**${location(c)}**`, (c.selection ?? c.excerpt) && fence((c.selection ?? c.excerpt)!), c.comment && quote(c.comment)]
          .filter(Boolean)
          .join("\n\n"),
      ),
    ]
      .filter(Boolean)
      .join("\n\n---\n\n"),
  };
}
