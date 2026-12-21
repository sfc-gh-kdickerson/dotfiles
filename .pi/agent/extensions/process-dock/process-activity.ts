// A compact live row per running process in the composer dock, like the subagents widget.
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { mixColors, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { dockActivity } from "../composer-layout/roles.ts";
import { setComposerWidget } from "../composer-layout/api.ts";
import { railBudget, RAIL_CELLS, renderRail } from "../lib/rail.ts";
import { inline } from "../lib/text.ts";
import { startTicker } from "../lib/tui.ts";
import { formatElapsed } from "../lib/inspector.ts";
import { decodeOutputChange, isLive, requestOutput, type Process } from "../lib/process-events.ts";
import type { ProcessView } from "./process-inspector.ts";

export type ActivityProcess = Pick<Process, "id" | "name" | "status" | "startTime">;

const SEP = " · ";
const PULSE_PERIOD_MS = 2500;
const PULSE_FRAME_MS = 50;
const PULSE_MAX_FADE = 0.46;
const RUNNING_DOT = "\u{F09DE}"; // Nerd Fonts: md-circle_medium

const runningDot = (theme: Theme, now: number): string => {
  const phase = ((now % PULSE_PERIOD_MS) / PULSE_PERIOD_MS) * 2 * Math.PI;
  const fade = (PULSE_MAX_FADE * (1 - Math.cos(phase))) / 2;
  const fg = mixColors(theme.colors.success, theme.colors.userMessageBg, fade, "srgb");
  return theme.style(RUNNING_DOT, { fg }) + " ";
};

type Row = { process: ActivityProcess; kind: "running" | "stopping" };

/** Live processes, oldest first. Finished ones leave the widget at once; the process tool already reports how they ended. */
export const activityRows = (processes: readonly ActivityProcess[]): Row[] =>
  processes
    .flatMap((process): Row[] =>
      process.status === "running"
        ? [{ process, kind: "running" }]
        : process.status === "terminating" || process.status === "terminate_timeout"
          ? [{ process, kind: "stopping" }]
          : [],
    )
    .sort((a, b) => (a.process.startTime ?? 0) - (b.process.startTime ?? 0));

export const renderProcessActivity = (
  processes: readonly ActivityProcess[],
  lastLine: (id: string) => string | undefined,
  width: number,
  now: number,
  theme: Theme,
  maxRows = 3,
  height = Number.POSITIVE_INFINITY,
): string[] => {
  const rows = activityRows(processes);
  if (!rows.length || width <= 4 || height <= 0) return [];
  const { visible, hidden } = railBudget(rows.length, maxRows, height);
  const room = width - RAIL_CELLS;
  const divider = theme.fg("dim", SEP);
  let runningMark: string | undefined;
  const entries = rows.slice(0, visible).map(({ process, kind }) => {
    const stopping = kind === "stopping";
    const mark = stopping ? theme.fg("warning", "◌ ") : (runningMark ??= runningDot(theme, now));
    const elapsed = typeof process.startTime === "number" ? formatElapsed(now - process.startTime) : "";
    const facts = [...(stopping ? [theme.fg("warning", "stopping")] : []), ...(elapsed ? [theme.fg("muted", elapsed)] : [])];
    const tail = facts.length ? divider + facts.join(divider) : "";
    let body = mark + truncateToWidth(process.name, Math.max(1, room - visibleWidth(mark + tail)), "…") + tail;
    const line = inline(lastLine(process.id) ?? "");
    const space = room - visibleWidth(body + SEP);
    if (line && space >= 8) body += divider + theme.fg("dim", truncateToWidth(line, space, "…"));
    return { body };
  });
  return renderRail(theme, "Processes", entries, hidden, width, height);
};

export function mountProcessActivity(
  events: ExtensionAPI["events"],
  ctx: ExtensionContext,
  view: ProcessView & { list(): readonly Process[] },
  maxRows: number,
): () => void {
  const lastLines = new Map<string, string>();
  let render: (() => void) | undefined;
  let stopTicker: (() => void) | undefined;
  let tickMs = 0;
  const sync = () => {
    const processes = view.list();
    const nextTickMs = processes.some(process => process.status === "running") ? PULSE_FRAME_MS : processes.some(isLive) ? 1000 : 0;
    if (nextTickMs !== tickMs) {
      stopTicker?.();
      tickMs = nextTickMs;
      stopTicker = tickMs ? startTicker(tickMs, () => render?.()) : undefined;
    }
    for (const id of lastLines.keys()) if (!processes.some(process => process.id === id)) lastLines.delete(id);
    for (const process of processes) {
      if (!isLive(process) || lastLines.has(process.id)) continue;
      lastLines.set(process.id, "");
      requestOutput(events, process.id, 1, lines => {
        const text = lines?.at(-1)?.text;
        if (text && !lastLines.get(process.id)) {
          lastLines.set(process.id, text);
          render?.();
        }
      });
    }
    render?.();
  };
  const offOutput = events.on("processes:output_changed", data => {
    const change = decodeOutputChange(data);
    const text = change?.appended.findLast(line => line.text.trim())?.text;
    if (!change || !text) return;
    lastLines.set(change.id, text);
    render?.();
  });
  const offList = view.subscribe(sync);
  setComposerWidget(events, ctx, "processes", (tui, theme) => {
    render = () => tui.requestRender();
    return {
      [dockActivity]: true as const,
      invalidate() {},
      render: (width: number) =>
        renderProcessActivity(view.list(), id => lastLines.get(id), width, Date.now(), theme, maxRows, Math.floor(tui.terminal.rows / 3)),
    };
  });
  sync();
  return () => {
    offList();
    offOutput();
    stopTicker?.();
    setComposerWidget(events, ctx, "processes", undefined);
  };
}
