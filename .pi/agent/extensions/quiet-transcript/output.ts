import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ToolBodyView } from "./api.ts";
import type { Call } from "./call-store.ts";
import { fileBlock } from "./diff-blocks.ts";
import { askBlock } from "./question.ts";
import { type Draw, fit, highlight, kindOf, leftRoom, outputRail, str, THINK_ICON, withRight } from "./draw.ts";
import { headline } from "./headline.ts";
import { displayKind, leadFor, metaOf, rightOf, type SummaryContext, toolTitle, styledSummary } from "./summary.ts";

export type PreviewRows = {
  readonly output: number;
  readonly read: number;
  readonly short: number;
  readonly command: number;
  readonly body: number;
};

export const callHeader = (ctx: SummaryContext, d: Draw, c: Call, indent: string, withSummary = true): string => {
  const { th } = d;
  const title = `${indent}${leadFor(ctx, th, c)} ${toolTitle(ctx, th, c)}`;
  const meta = metaOf(c);
  const tail = meta ? th.fg("error", `  · ${meta}`) : "";
  const right = rightOf(ctx, th, c);
  const separator = displayKind(ctx, c) === "skill" ? ": " : "  ";
  const room = leftRoom(d, right) - visibleWidth(d.pad + title + tail + separator);
  const summary = withSummary ? styledSummary(ctx, th, c, "toolDiffContext", room) : "";
  const args = summary ? separator + summary : "";
  return withRight(d, title + args + tail, right);
};

// The command wraps under where it starts, with a bounded continuation and output rail.
const wrappedCommandHeader = (ctx: SummaryContext, rows: PreviewRows, d: Draw, c: Call, indent: string, more: boolean): string[] => {
  const { th } = d;
  const title = `${indent}${leadFor(ctx, th, c)} ${toolTitle(ctx, th, c)}  `;
  const meta = metaOf(c);
  const tail = meta ? th.fg("error", `  · ${meta}`) : "";
  const right = rightOf(ctx, th, c);
  const command = stripTerminalSequences(str(c.args.command) ?? "")
    .trim()
    .replaceAll("\t", "  ");
  const room = leftRoom(d, right) - visibleWidth(d.pad + title);
  if (!command || room < 8 || rows.command === 0) return [callHeader(ctx, d, c, indent)];
  const wrapped = command.split("\n").flatMap(line => wrapTextWithAnsi(highlight(line, "bash"), room));
  const shown = wrapped.slice(0, rows.command);
  if (shown.length < wrapped.length) shown[shown.length - 1] = truncateToWidth(shown.at(-1)!, room - 2, "") + th.fg("dim", " …");
  const align = " ".repeat(Math.max(0, visibleWidth(title) - visibleWidth(indent) - 2));
  const lines = shown.map((row, i) => {
    const last = i === shown.length - 1;
    const text = row + (last ? tail : "");
    return i === 0 ? withRight(d, title + text, right) : fit(d, `${indent}${outputRail(th, last && !more)}${align}${text}`);
  });
  return lines;
};

export const thoughtRow = (ctx: SummaryContext, d: Draw, text: string, indent: string): string => {
  const { th } = d;
  return fit(d, `${indent}${th.fg("thinkingMedium", THINK_ICON)} ${th.italic(th.fg("muted", headline(text) || "thinking"))}`);
};

const bodyOf = (ctx: SummaryContext, th: Draw["th"], c: Call, maxRows: number, view: ToolBodyView, width: number): readonly string[] => {
  try {
    const call = { ...c, details: c.details };
    const presentation = ctx.toolPresentations.get(c.name);
    if (view === "expanded") {
      const text = presentation?.expandedBody?.(call);
      if (text) return wrapTextWithAnsi(text, width).map(line => th.fg("text", line));
    }
    const lines = presentation?.body?.(call, { th, maxRows, view }) ?? [];
    return view === "expanded" && kindOf(c.name) !== "codemode" ? lines.slice(0, maxRows) : lines;
  } catch {
    return [];
  }
};

export const outputBlock = (
  ctx: SummaryContext,
  rows: PreviewRows,
  d: Draw,
  c: Call,
  indent: string,
  view: ToolBodyView = "live",
): string[] => {
  const { th } = d;
  const room = Math.max(1, d.width - visibleWidth(d.pad + indent) - 2);
  const body = bodyOf(ctx, th, c, rows.body, view, room);
  const preview = view === "live" && c.status !== "fail" ? ctx.toolPresentations.get(c.name)?.collapsedOutput : undefined;
  const kind = kindOf(c.name);
  const searchExcerpt = view === "expanded" && kind === "web_search" && c.status !== "fail";
  const expandedLimit = c.status === "fail" || searchExcerpt ? 3 : kind === "bash" ? 1 : 0;
  const hideOutput = view === "expanded" ? expandedLimit === 0 : !!preview && c.status !== "ok";
  const text = preview?.text ? preview.text(c.output) : c.output;
  const output = hideOutput ? "" : stripTerminalSequences(text).trimEnd().replaceAll("\t", "  ");
  const lines = output ? wrapTextWithAnsi(output, room) : [];
  const cap = kind === "read" && c.status !== "fail" ? rows.read : kind === "bash" || kind === "codemode" ? rows.short : rows.output;
  const limit = view === "expanded" ? expandedLimit : cap;
  const shown = preview ? lines.slice(0, preview.rows) : searchExcerpt ? lines.slice(0, limit) : limit > 0 ? lines.slice(-limit) : [];
  const hidden = lines.length - shown.length;
  const hiddenRow = (last: boolean) =>
    fit(d, `${indent}${outputRail(th, last)}${th.fg("dim", preview ? `… ${hidden} more lines` : `… ${hidden} earlier lines`)}`);
  // A blank rail row separates the body from the output.
  const rest = shown.length || hidden > 0;
  const bodyRows = [...body, ...(body.length && rest ? [""] : [])].map((l, i, all) =>
    fit(d, `${indent}${outputRail(th, i === all.length - 1 && !rest)}${l}`),
  );
  return [
    // The body draws the call itself, so the header skips its one-line summary.
    ...(kind === "bash" && !body.length
      ? wrappedCommandHeader(ctx, rows, d, c, indent, shown.length > 0)
      : [callHeader(ctx, d, c, indent, !body.length)]),
    ...bodyRows,
    ...(hidden > 0 && !preview && view !== "expanded" ? [hiddenRow(false)] : []),
    ...shown.map((l, i) =>
      fit(
        d,
        `${indent}${outputRail(th, i === shown.length - 1 && !(preview && hidden > 0))}${th.fg(c.status === "fail" ? "error" : "muted", l)}`,
      ),
    ),
    ...(hidden > 0 && preview ? [hiddenRow(true)] : []),
  ];
};

export const standaloneBlock = (ctx: SummaryContext, rows: PreviewRows, d: Draw, c: Call, expanded: boolean): string[] => {
  const kind = kindOf(c.name);
  if (kind === "ask_user_question") return askBlock(ctx, d, c, expanded);
  if (kind === "edit" || kind === "write") return fileBlock(ctx, d, c);
  return outputBlock(ctx, rows, d, c, "", expanded ? "expanded" : "live");
};
