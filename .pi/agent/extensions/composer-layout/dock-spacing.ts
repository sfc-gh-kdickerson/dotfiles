import { dockActivity, dockGoal, dockQueue, dockTurnSummary, dockWorking, type DockWidget } from "./roles.ts";

export const isDockBlank = (line: string | undefined) => line !== undefined && line.replace(/\x1b\[[0-9;:]*m/g, "").trim() === "";

// Where each row block sits above the composer, top to bottom.
// The turn group holds the turn summary or the live working line, then queued input, right against the composer.
const RANKS = ["fill", "goal", "reference", "activity", "summary", "working", "queue"] as const;
type Rank = (typeof RANKS)[number];
type Group = "fill" | "reference" | "activity" | "turn";
const groupOf = (rank: Rank): Group =>
  rank === "goal" ? "reference" : rank === "summary" || rank === "working" || rank === "queue" ? "turn" : rank;

// A row block from a widget (by its index among the container's children), the docked working line, or a gap.
export type DockSegment = { readonly source: number | "working" | "gap"; readonly rows: readonly string[] };

const rankOf = (child: DockWidget, rows: readonly string[]): Rank =>
  // Blank-only widgets deliberately hold the composer in place, so they keep their rows and position first.
  rows.length > 0 && rows.every(isDockBlank)
    ? "fill"
    : child[dockGoal]
      ? "goal"
      : child[dockWorking]
        ? "working"
        : child[dockTurnSummary]
          ? "summary"
          : child[dockQueue]
            ? "queue"
            : child[dockActivity]
              ? "activity"
              : "reference";

const trimBlank = (rows: readonly string[]): readonly string[] => {
  const first = rows.findIndex(line => !isDockBlank(line));
  if (first === -1) return [];
  const end = rows.findLastIndex(line => !isDockBlank(line)) + 1;
  return first === 0 && end === rows.length ? rows : rows.slice(first, end);
};

// Pi's loader indents its line one column; the dock is flush-left.
const flushLeft = (line: string) => line.replace(/^((?:\x1b\[[0-9;:]*m)*) /, "$1");

/**
 * Lay out the widgets above the composer: one separator row on top, then goal, reference, background activity, and the
 * turn group, with one blank row between groups and between activity widgets. Child 0 is Pi's leading spacer.
 */
export function layoutDock(
  children: readonly DockWidget[],
  parts: readonly (readonly string[])[],
  working: readonly string[],
  statusEndsWithGap: boolean,
): DockSegment[] {
  const placed: { rank: Rank; segment: DockSegment }[] = [];
  children.forEach((child, index) => {
    if (index === 0) return;
    const rows = parts[index] ?? [];
    const rank = rankOf(child, rows);
    placed.push({ rank, segment: { source: index, rows: rank === "fill" ? rows : trimBlank(rows) } });
  });
  const workingRows = trimBlank(working).map(flushLeft);
  if (workingRows.length) placed.push({ rank: "working", segment: { source: "working", rows: workingRows } });
  placed.sort((a, b) => RANKS.indexOf(a.rank) - RANKS.indexOf(b.rank));

  const out: DockSegment[] = [];
  let previous: Rank | undefined;
  for (const { rank, segment } of placed) {
    if (segment.rows.length === 0) {
      out.push(segment);
      continue;
    }
    const gap =
      previous !== undefined && previous !== "fill" && rank !== "fill" && (groupOf(previous) !== groupOf(rank) || rank === "activity");
    if (gap) out.push({ source: "gap", rows: [""] });
    out.push(segment);
    previous = rank;
  }
  // Reuse a blank row the status area already ends with as the separator.
  const separator = statusEndsWithGap ? [] : [""];
  return [{ source: 0, rows: separator }, ...out];
}
