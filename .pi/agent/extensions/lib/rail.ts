// Live activity rows hung off a rail under a heading, shared by the subagents and processes widgets:
//
//   Subagents
//   │ ● row
//   │ │ detail
//   │ ╰ detail
//   ╰ +2 more
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

/** Cells the rail takes in front of an entry body. */
export const RAIL_CELLS = 2;
/** Cells the rail takes in front of a detail row. */
export const DETAIL_CELLS = 4;

/** One rail entry: a styled body row of at most `width - RAIL_CELLS` cells and plain detail rows under it. */
export type RailEntry = { readonly body: string; readonly details?: readonly string[] };

/** Reserve a row for the heading and, when entries are hidden, a row for overflow. */
export function railBudget(count: number, maxEntries: number, height: number) {
  const room = Math.max(0, height - 1);
  let visible = Math.floor(Math.min(count, maxEntries, room));
  if (visible < count && visible === height - 1) visible = Math.max(0, visible - 1);
  const hidden = count - visible;
  return { visible, hidden, detailRows: Math.max(0, room - visible - Number(hidden > 0)) };
}

/** Heading, entries, and a `+N more` row for `hidden` entries when it fits within `maxRows`. */
export function renderRail(
  theme: Theme,
  heading: string,
  entries: readonly RailEntry[],
  hidden: number,
  width: number,
  maxRows = Number.POSITIVE_INFINITY,
): string[] {
  const fit = (text: string, cells: number) => (cells > 0 ? truncateToWidth(text, cells) : "");
  const rows = [theme.fg("accent", heading)];
  for (const [index, { body, details = [] }] of entries.entries()) {
    const last = hidden <= 0 && index === entries.length - 1;
    rows.push(theme.fg("borderMuted", last ? "╰ " : "│ ") + body);
    const indent = last ? "  " : "│ ";
    for (const [i, detail] of details.entries())
      rows.push(
        theme.fg("borderMuted", indent + (i === details.length - 1 ? "╰ " : "│ ")) + theme.fg("muted", fit(detail, width - DETAIL_CELLS)),
      );
  }
  if (hidden > 0 && rows.length < maxRows) rows.push(theme.fg("borderMuted", "╰ ") + theme.fg("muted", `+${hidden} more`));
  return rows.map(row => fit(row, width));
}
