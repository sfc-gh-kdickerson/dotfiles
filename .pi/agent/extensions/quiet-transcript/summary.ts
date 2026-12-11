import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { basename, dirname, resolve } from "node:path";
import { compactCount, duration, elapsed as elapsedSince } from "../lib/format.ts";
import { padEnd } from "../lib/layout.ts";
import { type NestedCall, nestedName, type ToolPresentation } from "./api.ts";
import { type Call, type CallView, isActive } from "./call-store.ts";
import { fitSummaryDetails, useGroupedView } from "./collapsed-view.ts";
import { type Config, toolLevel } from "./config.ts";
import { cleanNotificationField } from "./notification-heading.ts";
import { headline, splitThought } from "./headline.ts";
import {
  type Draw,
  FAIL_ICON,
  fit,
  highlight,
  kindOf,
  oneLine,
  runFrame,
  sep,
  shortPath,
  str,
  styledPath,
  styleOf,
  THINK_ICON,
  type ToolStyle,
} from "./draw.ts";

export type SummaryContext = {
  readonly config: Config;
  readonly transcript: CallView;
  readonly toolPresentations: ReadonlyMap<string, ToolPresentation>;
  readonly now: () => number;
  readonly thinkingVisible: () => boolean;
  readonly diffStats: (c: Call) => { add: number; rem: number };
  /** Auto layout may grow to grouped, but never fold back at the same width. */
  readonly grouped?: Set<string>;
};

const levelOf = (config: Config, name: string) => toolLevel(config, name);

export const showsLiveBlock = (config: Config, transcript: CallView, c: Call): boolean => {
  const level = levelOf(config, c.name);
  return level === "inline" || (level === "inline-until-done" && (isActive(c) || transcript.isRecent(c.id, config.inlineKeep)));
};

// Standalone blocks split the compact runs on either side.
export const splitGroups = (transcript: CallView, ids: readonly string[], isBlock: (c: Call) => boolean): string[][] => {
  const out: string[][] = [];
  let run: string[] | undefined;
  for (const id of ids) {
    const call = transcript.getCall(id);
    if (call && isBlock(call)) {
      out.push([id]);
      run = undefined;
    } else {
      if (!run) {
        run = [];
        out.push(run);
      }
      run.push(id);
    }
  }
  return out;
};

export const callStyle = (ctx: SummaryContext, c: Call): ToolStyle => {
  const fallback = styleOf(kindOf(displayKind(ctx, c)));
  const presentation = ctx.toolPresentations.get(c.name);
  return presentation ? [cleanNotificationField(presentation.icon) || fallback[0], presentation.color ?? fallback[1]] : fallback;
};

export const toolLabel = (ctx: SummaryContext, c: Call, fallback = displayKind(ctx, c)): string =>
  cleanNotificationField(ctx.toolPresentations.get(c.name)?.label) || fallback;

const skillName = (ctx: SummaryContext, c: Call): string | undefined => {
  if (!ctx.config.skillReads || c.name !== "read") return;
  const path = str(c.args.path) ?? str(c.args.file_path);
  if (!path || basename(path) !== "SKILL.md" || path.endsWith("/")) return;
  const name = basename(dirname(resolve(c.cwd, path)));
  return oneLine(stripTerminalSequences(name)) || "SKILL.md";
};

export const displayKind = (ctx: SummaryContext, c: Call): string =>
  ctx.toolPresentations.has(c.name) ? c.name : skillName(ctx, c) ? "skill" : kindOf(c.name);

const groupKey = (ctx: SummaryContext, c: Call): string =>
  ctx.toolPresentations.has(c.name) ? `tool:${c.name}` : `kind:${displayKind(ctx, c)}`;

export const readRange = (a: Call["args"]): string => (a.offset || a.limit ? `:${a.offset ?? 1}${a.limit ? `+${a.limit}` : ""}` : "");

export const askQuestions = (
  args: Call["args"],
): { header?: string; question?: string; options?: { label?: string; description?: string }[] }[] =>
  Array.isArray(args.questions) ? args.questions : [];

export const customSummary = (ctx: SummaryContext, c: Call): string | undefined => {
  try {
    const summary = ctx.toolPresentations.get(c.name)?.summarize?.(c.args, c.cwd);
    return typeof summary === "string" ? cleanNotificationField(summary) : undefined;
  } catch {
    return undefined;
  }
};

const collapsedReceipt = (ctx: SummaryContext, c: Call): string | undefined => {
  try {
    const receipt = ctx.toolPresentations.get(c.name)?.collapsedReceipt?.({
      args: c.args,
      details: c.details,
      status: c.status,
      output: c.output,
    });
    return typeof receipt === "string" ? cleanNotificationField(receipt) : undefined;
  } catch {
    return undefined;
  }
};

export const defaultSummary = (ctx: SummaryContext, c: Call): string => {
  const a = c.args;
  const path = str(a.path) ?? str(a.file_path);
  switch (kindOf(c.name)) {
    case "bash":
      return oneLine(str(a.command) ?? "");
    case "read":
      return (skillName(ctx, c) ?? shortPath(path ?? "", c.cwd)) + readRange(a);
    case "grep":
    case "find":
      return [str(a.pattern), path && shortPath(path, c.cwd)].filter(Boolean).join("  ");
    case "ls":
    case "edit":
    case "write":
      return shortPath(path ?? ".", c.cwd);
    case "codemode": {
      const line = (str(a.code) ?? "").split("\n").find(l => l.trim() && !l.trim().startsWith("//"));
      return oneLine(line ?? "");
    }
    case "ask_user_question":
      return askQuestions(a)
        .map(q => q?.header)
        .filter(Boolean)
        .join(" · ");
    case "mcp": {
      const [, server, ...rest] = c.name.split("__");
      const fields = Object.entries(a)
        .filter(([, v]) => ["string", "number", "boolean"].includes(typeof v))
        .slice(0, 2)
        .map(([k, v]) => `${k}=${oneLine(String(v))}`);
      return [`${server}.${rest.join("__")}`, ...fields].join("  ");
    }
    default:
      return oneLine(
        Object.values(a)
          .filter(v => typeof v === "string")
          .join(" "),
      );
  }
};

export const summarize = (ctx: SummaryContext, c: Call): string => customSummary(ctx, c) ?? defaultSummary(ctx, c);

export const exitNote = (c: Call): string | undefined => {
  if (c.status !== "fail" || kindOf(c.name) !== "bash") return undefined;
  const m = c.output.match(/exit(?:ed with)? code:? (\d+)/i);
  return m ? `exit ${m[1]}` : undefined;
};

const statusColor = (s: Call["status"]): "bashMode" | "success" | "error" => (s === "ok" ? "success" : s === "fail" ? "error" : "bashMode");

export const leadFor = (ctx: SummaryContext, th: Draw["th"], c: Call): string => {
  const status = statusColor(c.status);
  const [icon, color] = callStyle(ctx, c);
  switch (ctx.config.lead) {
    case "dot":
      return th.fg(status, "⦁");
    case "icon":
      return th.fg(c.status === "fail" ? "error" : color, icon);
    case "icon+dot":
      return `${th.fg(color, icon)} ${th.fg(status, "⦁")}`;
    case "bar":
      return th.fg(status, "▌");
  }
};

export const toolTitle = (ctx: SummaryContext, th: Draw["th"], c: Call, label = toolLabel(ctx, c)): string =>
  th.bold(th.fg(c.status === "fail" ? "error" : callStyle(ctx, c)[1], label));

export const elapsed = (ctx: SummaryContext, c: Call): string | undefined =>
  c.durationMs !== undefined ? duration(c.durationMs) : c.startedAt !== undefined ? duration(ctx.now() - c.startedAt) : undefined;

export const metaOf = (c: Call): string | undefined => exitNote(c) ?? (c.status === "fail" ? "failed" : undefined);

const LINE_COUNTED = new Set(["bash", "read", "grep", "find", "ls", "codemode", "mcp", "process", "subagent"]);

export const lineCount = (s: string): number => s.split("\n").filter(l => l.trim()).length;
export const lineLabel = (count: number): string => `${count} ${count === 1 ? "line" : "lines"}`;

// The right column of an opened row: output size, then time taken.
export const rightOf = (ctx: SummaryContext, th: Draw["th"], c: Call): string => {
  const k = kindOf(c.name);
  const size = c.status !== "fail" && LINE_COUNTED.has(k) && c.output ? lineLabel(lineCount(c.output)) : "";
  return th.fg("dim", [size, elapsed(ctx, c)].filter(Boolean).join(" · "));
};

const summaryTitle = (th: Draw["th"], icon: string, label?: string): string => th.fg("muted", label ? `${icon} ${label}` : icon);

const summaryCount = (th: Draw["th"], count: number): string => th.fg("dim", ` ${count}`);

export const nestedCalls = (ctx: SummaryContext, c: Call) => {
  try {
    return ctx.toolPresentations.get(c.name)?.nested?.(c.details) ?? [];
  } catch {
    return [];
  }
};

const nestedCounts = (calls: readonly NestedCall[]) => {
  const counts = new Map<string, number>();
  for (const call of calls) {
    const name = cleanNotificationField(nestedName(call.name));
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts];
};

const nestedLabel = (counts: ReturnType<typeof nestedCounts>): string =>
  counts.length ? " → " + counts.map(([name, count]) => name + (count > 1 ? ` ${count}` : "")).join(", ") : "";

const toolChips = (ctx: SummaryContext, th: Draw["th"], group: readonly Call[]): string[] => {
  const counts = new Map<string, { call: Call; count: number }>();
  for (const c of group) {
    const k = displayKind(ctx, c);
    if ((k === "edit" || k === "write") && !ctx.toolPresentations.has(c.name)) continue;
    const key = groupKey(ctx, c);
    const item = counts.get(key);
    if (item) item.count++;
    else counts.set(key, { call: c, count: 1 });
  }
  return [...counts.values()].map(({ call, count: n }) => {
    const k = displayKind(ctx, call);
    const [icon] = callStyle(ctx, call);
    const skill = k === "skill" && n === 1 ? skillName(ctx, call) : undefined;
    const label = toolLabel(ctx, call, skill ? `skill: ${skill}` : k === "ask_user_question" ? "ask" : k);
    const calls = group.filter(c => groupKey(ctx, c) === groupKey(ctx, call));
    const nested = calls.flatMap(c => nestedCalls(ctx, c));
    const receipt = calls.map(c => collapsedReceipt(ctx, c)).filter(Boolean).at(-1);
    return (
      summaryTitle(th, icon, label) +
      (n > 1 ? summaryCount(th, n) : "") +
      (receipt ? th.fg("muted", `  ${receipt}`) : "") +
      th.fg("dim", nestedLabel(nestedCounts(nested)))
    );
  });
};

// The shortest trailing path that tells each file apart from the others: the basename, unless two
// files in the list share it, then as many parent directories as it takes.
const uniqueSuffixes = (paths: readonly string[]): Map<string, string> => {
  const parts = new Map(paths.map(p => [p, p.split("/")]));
  const out = new Map<string, string>();
  for (const p of paths) {
    const segs = parts.get(p)!;
    let n = 1;
    const tail = (k: number): string => segs.slice(-k).join("/");
    while (n < segs.length && paths.some(q => q !== p && tail(n) === parts.get(q)!.slice(-n).join("/"))) n++;
    out.set(p, tail(n));
  }
  return out;
};

const fileChips = (ctx: SummaryContext, th: Draw["th"], group: readonly Call[], showIcon = true): string[] => {
  const files = new Map<string, { kind: string; add: number; rem: number }>();
  for (const c of group) {
    const k = kindOf(c.name);
    if ((k !== "edit" && k !== "write") || c.status === "fail") continue;
    const path = shortPath(str(c.args.path) ?? str(c.args.file_path) ?? "?", c.cwd);
    const { add, rem } = ctx.diffStats(c);
    const f = files.get(path) ?? { kind: k, add: 0, rem: 0 };
    files.set(path, { kind: f.kind, add: f.add + add, rem: f.rem + rem });
  }
  const names = uniqueSuffixes([...files.keys()]);
  return [...files].map(([path, f]) => {
    const [icon] = styleOf(f.kind);
    const lead = showIcon ? `${summaryTitle(th, icon)} ` : "";
    const stats = th.fg("success", ` +${f.add}`) + (f.rem ? th.fg("error", ` -${f.rem}`) : "");
    return `${lead}${th.fg("toolOutput", names.get(path) ?? path)}${stats}`;
  });
};

const thoughtCount = (transcript: CallView, group: readonly Call[]): number =>
  group.reduce((n, c) => n + (transcript.getThought(c.id) ? 1 : 0) + (transcript.getThoughtAfter(c.id) ? 1 : 0), 0);

const segmentThought = (ctx: SummaryContext, group: readonly Call[]): string | undefined => {
  for (const c of [...group].reverse()) {
    const text = ctx.transcript.getThoughtAfter(c.id) ?? ctx.transcript.getThought(c.id);
    if (text) return headline(text);
  }
  return undefined;
};

const thoughtChip = (ctx: SummaryContext, th: Draw["th"], group: readonly Call[]): string | undefined => {
  if (!ctx.thinkingVisible()) return undefined;
  const title = segmentThought(ctx, group);
  const count = thoughtCount(ctx.transcript, group);
  return title
    ? `${summaryTitle(th, THINK_ICON)} ${th.italic(th.fg("muted", title))}`
    : count
      ? summaryTitle(th, THINK_ICON) + summaryCount(th, count)
      : undefined;
};

const summaryLine = (ctx: SummaryContext, d: Draw, entries: readonly Call[]): string => {
  const { th } = d;
  const group = entries.filter(c => levelOf(ctx.config, c.name) !== "hidden");
  const fails = group.filter(c => c.status === "fail").length;
  const ms = group.reduce((t, c) => t + (c.durationMs ?? 0), 0);
  const thought = thoughtChip(ctx, th, group);
  const nestedFails = group.flatMap(c => nestedCalls(ctx, c)).filter(c => c.status === "error").length;
  const parts = [
    ...(thought ? [thought] : []),
    ...fileChips(
      ctx,
      th,
      group.filter(c => !ctx.toolPresentations.has(c.name)),
    ),
    ...toolChips(ctx, th, group),
    ...(fails ? [th.fg("error", `${FAIL_ICON} ${fails} failed`)] : []),
    ...(nestedFails ? [th.fg("error", `${FAIL_ICON} ${nestedFails} nested failed`)] : []),
    ...(ms ? [th.fg("dim", duration(ms))] : []),
  ];
  return th.fg("accent", "▸ ") + parts.join(sep(th));
};

const groupedDetails = (ctx: SummaryContext, th: Draw["th"], kind: string, calls: readonly Call[]): string[] => {
  const usesCustomSummary = calls.some(c => ctx.toolPresentations.get(c.name)?.summarize);
  if ((kind === "edit" || kind === "write") && !usesCustomSummary) return fileChips(ctx, th, calls, false);
  const labelOf = (label: string) => oneLine(stripTerminalSequences(label));
  if ((kind === "read" || kind === "ls") && !usesCustomSummary) {
    const paths = [
      ...new Set(
        calls
          .map(c => {
            const path = str(c.args.path) ?? str(c.args.file_path) ?? (kind === "ls" ? "." : "");
            return path && (labelOf(shortPath(path, c.cwd)).replace(/\/+$/, "") || "/");
          })
          .filter(Boolean),
      ),
    ];
    return [...uniqueSuffixes(paths).values()].map(label => th.fg("toolOutput", label || "/"));
  }
  return [...new Set(calls.map(c => labelOf(summarize(ctx, c))).filter(Boolean))].map(label => th.fg("toolOutput", label));
};

const groupedSummary = (ctx: SummaryContext, d: Draw, group: readonly Call[]): string[] => {
  const { th } = d;
  const byKind = new Map<string, Call[]>();
  for (const c of group) {
    if (levelOf(ctx.config, c.name) === "hidden") continue;
    const key = groupKey(ctx, c);
    const row = byKind.get(key);
    if (row) row.push(c);
    else byKind.set(key, [c]);
  }
  const thought = thoughtChip(ctx, th, group);
  const thinking = thought ? [fit(d, th.fg("accent", "▸ ") + thought)] : [];
  const rows = [...byKind.values()].flatMap((calls, index) => {
    const first = calls[0]!;
    const kind = displayKind(ctx, first);
    const [icon] = callStyle(ctx, first);
    const singleSkill = kind === "skill" && calls.length === 1 ? skillName(ctx, first) : undefined;
    const label = toolLabel(ctx, first, singleSkill ? `skill: ${singleSkill}` : kind === "ask_user_question" ? "ask" : kind);
    const title = summaryTitle(th, icon, label);
    const nested = calls.flatMap(c => nestedCalls(ctx, c));
    const counts = nestedCounts(nested);
    const receipt = calls.map(c => collapsedReceipt(ctx, c)).filter(Boolean).at(-1);
    const inlineTitle = title + th.fg("dim", nestedLabel(counts));
    const failures = calls.filter(c => c.status === "fail").length;
    const nestedFails = nested.filter(c => c.status === "error").length;
    const tally = singleSkill ? "" : summaryCount(th, calls.length);
    const failure = [failures ? `${failures} failed` : "", nestedFails ? `${nestedFails} nested failed` : ""]
      .filter(Boolean)
      .map(label => sep(th) + th.fg("error", label))
      .join("");
    const lead = index === 0 && !thought ? th.fg("accent", "▸ ") : "  ";
    const fixedWidth = visibleWidth(d.pad + lead + tally + failure);
    const stackNested = counts.length > 0 && fixedWidth + visibleWidth(inlineTitle) > d.width;
    const rowTitle = stackNested ? title : inlineTitle;
    const ms = calls.reduce((total, c) => total + (c.durationMs ?? 0), 0);
    const time = ms ? th.fg("dim", duration(ms)) : "";
    const timeWidth = visibleWidth(time + d.pad);
    const showTime = !!time && fixedWidth + visibleWidth(rowTitle) + 3 + timeWidth <= d.width;
    const bodyWidth = showTime ? d.width - timeWidth - 3 : d.width;
    const head = lead + truncateToWidth(rowTitle, Math.max(0, bodyWidth - fixedWidth), "…") + tally + failure;
    const details = fitSummaryDetails(
      singleSkill || stackNested
        ? []
        : [...(receipt ? [th.fg("toolOutput", receipt)] : []), ...groupedDetails(ctx, th, kind, calls)],
      bodyWidth - visibleWidth(d.pad + head + sep(th)),
      visibleWidth,
      th.fg("borderMuted", ", "),
      count => th.fg("dim", `+${count}`),
    );
    const body = fit({ ...d, width: bodyWidth }, details ? head + sep(th) + details : head);
    const parent = showTime ? padEnd(body, d.width - timeWidth) + time + d.pad : body;
    if (!stackNested) return [parent];
    return [
      parent,
      ...counts.map(([name, count], i) => {
        const branch = "    " + th.fg("borderMuted", i === counts.length - 1 ? "└─ " : "├─ ");
        const tally = summaryCount(th, count);
        const room = d.width - visibleWidth(d.pad + branch + tally);
        return fit(d, branch + th.fg("muted", truncateToWidth(name, Math.max(0, room), "…")) + tally);
      }),
    ];
  });
  return [...thinking, ...rows];
};

export const collapsedSummary = (ctx: SummaryContext, d: Draw, group: readonly Call[]): string[] => {
  const compact = summaryLine(ctx, d, group);
  const key = `${group[0]?.id}:${d.width}`;
  const grouped =
    useGroupedView(ctx.config.collapsedView, visibleWidth(d.pad + compact), d.width) ||
    (ctx.config.collapsedView === "auto" && ctx.grouped?.has(key));
  if (grouped) ctx.grouped?.add(key);
  return grouped ? groupedSummary(ctx, d, group) : [fit(d, compact)];
};

// The detail gets what the label leaves, but never pushes the label below half the row.
const withDetail = (th: Draw["th"], main: string, detail: string, room: number): string => {
  const arrow = ` ${th.fg("dim", "›")} `;
  const mainRoom = Math.min(visibleWidth(main), Math.max(8, Math.floor(room / 2)));
  const rest = room - mainRoom - visibleWidth(arrow);
  if (!detail || rest < 6) return truncateToWidth(main, Math.max(0, room), "…");
  return truncateToWidth(main, mainRoom, "…") + arrow + truncateToWidth(detail, rest, "…");
};

// The preview's tool summary gives way when the row is full, so its own time always shows.
const workingLine = (ctx: SummaryContext, th: Draw["th"], active: readonly Call[], room: number, detail: string): string => {
  const c = active[0]!;
  const time = isActive(c) || c.durationMs !== undefined ? elapsed(ctx, c) : undefined;
  const tail = time ? `${sep(th)}${th.fg("dim", time)}` : "";
  const [icon, color] = callStyle(ctx, c);
  const prefix = displayKind(ctx, c) === "skill" ? th.fg(color, "skill: ") : "";
  const main = [
    `${th.fg(color, icon)} ${prefix}${styledSummary(ctx, th, c, "toolOutput") || th.fg(color, toolLabel(ctx, c))}`,
    ...(active.length > 1 ? [th.fg("muted", `+${active.length - 1}`)] : []),
  ].join(sep(th));
  return withDetail(th, main, detail, Math.max(8, room - visibleWidth(tail))) + tail;
};

export const styledSummary = (
  ctx: SummaryContext,
  th: Draw["th"],
  c: Call,
  color: "toolOutput" | "toolDiffContext",
  room = Infinity,
): string => {
  const kind = displayKind(ctx, c);
  const custom = customSummary(ctx, c);
  const text = custom ?? defaultSummary(ctx, c);
  if (!text) return "";
  if (custom !== undefined) return th.fg(color, text);
  const path = str(c.args.path) ?? str(c.args.file_path);
  if (kind === "bash" && text) return highlight(text, "bash");
  if (kind === "codemode") return highlight(text, "javascript");
  if (kind === "read" || kind === "ls") {
    return styledPath(th, shortPath(path ?? (kind === "ls" ? "." : ""), c.cwd), room, kind === "read" ? readRange(c.args) : "");
  }
  if ((kind === "grep" || kind === "find") && path) {
    const pattern = str(c.args.pattern);
    const prefix = pattern ? `${pattern}  ` : "";
    if (visibleWidth(prefix) < room) return th.fg(color, prefix) + styledPath(th, shortPath(path, c.cwd), room - visibleWidth(prefix));
  }
  return th.fg(color, text);
};

export type RunStats = { readonly elapsedMs: number; readonly tokens: number; readonly estimated: boolean };

export const drawWorkingRow = (
  ctx: SummaryContext,
  th: Draw["th"],
  stats: RunStats,
  active: readonly Call[],
  width: number,
  thinking = "",
  detail = "",
): string => {
  const count = compactCount(stats.tokens).toLowerCase();
  const prefix =
    th.fg("accent", `${runFrame(stats.elapsedMs)} ${elapsedSince(stats.elapsedMs)}`) +
    sep(th) +
    th.fg("muted", `${stats.estimated ? "~" : ""}${count} tok`);
  const lead = prefix + sep(th);
  if (!active.length) {
    const { title } = ctx.thinkingVisible() ? splitThought(thinking) : { title: "" };
    if (!title && !detail) return prefix;
    const main = th.fg("thinkingMedium", title ? `${THINK_ICON} ${title}` : THINK_ICON);
    return lead + withDetail(th, main, detail, Math.max(8, width - visibleWidth(lead)));
  }
  return lead + workingLine(ctx, th, active, width - visibleWidth(lead), detail);
};
