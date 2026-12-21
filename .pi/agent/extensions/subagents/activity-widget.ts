import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { dockActivity } from "../composer-layout/roles.ts";
import { setComposerWidget } from "../composer-layout/api.ts";
import { compactCount, elapsed } from "../lib/format.ts";
import { railBudget, RAIL_CELLS, renderRail, type RailEntry } from "../lib/rail.ts";
import type { ActivitySettings } from "./config.ts";
import { DELEGATE } from "./definitions.ts";
import { isLive, type LiveRun, type Run } from "./registry.ts";
import { singleLine } from "./text.ts";

const SPINNER = [..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"];
const SEP = " · ";
const fit = (text: string, width: number) => (width > 0 ? truncateToWidth(text, width) : "");

export const renderActivity = <Session>(
  runs: readonly LiveRun<Session>[],
  settings: ActivitySettings,
  width: number,
  height: number,
  frame: number,
  theme: Theme,
  now: number,
): string[] => {
  if (!runs.length || width <= 0 || height <= 0) return [];
  const budget = railBudget(runs.length, settings.maxRuns, height);
  const visible = runs.slice(0, budget.visible);
  const output: string[][] = visible.map(() => []);
  let available = budget.detailRows;
  if (settings.outputLayout === "stacked") {
    for (let offset = 1; offset <= settings.stackedPreviewLines && available > 0; offset++) {
      for (const [index, run] of visible.entries()) {
        if (available <= 0) break;
        const line = run.state === "running" ? run.activity.output.at(-offset) : undefined;
        const preview = output[index];
        if (line && preview) {
          preview.unshift(line);
          available--;
        }
      }
    }
  }
  const entries = visible.map((run, index): RailEntry => {
    const waiting = run.state === "waiting";
    const activity = "activity" in run ? run.activity : undefined;
    const mark = theme.fg(waiting ? "warning" : "text", waiting ? "? " : `${SPINNER[frame % SPINNER.length]} `);
    // The default definition is implied; only other definitions need naming.
    const definition = run.definition === DELEGATE.name ? "" : singleLine(run.definition);
    let status = waiting ? "waiting on supervisor" : singleLine(activity?.status ?? "starting");
    const model = singleLine(activity?.model ?? "");
    const effort = model && activity?.effort ? `/${activity.effort}` : "";
    const label = singleLine(run.label);
    const usage = activity?.outputTokens;
    const tokens = usage?.count ? `${usage.estimated ? "~" : ""}${compactCount(usage.count).toLowerCase()} tok` : "";
    const percent = activity?.context?.percent;
    const context = percent != null && percent >= settings.contextThreshold ? `ctx ${Math.round(percent)}%` : "";
    const time = elapsed(now - run.startedAt);
    const bodyWidth = width - RAIL_CELLS;
    const use = (...pieces: string[]) => pieces.reduce((sum, part) => sum + visibleWidth(part), 0);
    const essentials = () => use(mark, label, SEP, status);
    if (waiting && essentials() > bodyWidth) status = "needs reply";
    // Stable identity leads and the changing status trails. When space runs out, shed effort, then model, then tokens,
    // then context, then the subagent name, and the elapsed time last: it is what shows a run is stuck.
    const layouts = [
      { identity: [definition, model + effort], facts: [tokens, context, time] },
      { identity: [definition, model], facts: [tokens, context, time] },
      { identity: [definition], facts: [tokens, context, time] },
      { identity: [definition], facts: [context, time] },
      { identity: [definition], facts: [time] },
      { identity: [], facts: [time] },
      { identity: [], facts: [] },
    ].map(({ identity, facts }) => ({ identity: identity.filter(Boolean), facts: facts.filter(Boolean) }));
    const extra = ({ identity, facts }: (typeof layouts)[number]) => use(...[...identity, ...facts].map(field => field + SEP));
    const layout = layouts.find(candidate => essentials() + extra(candidate) <= bodyWidth) ?? { identity: [], facts: [] };
    const { identity } = layout;
    const [name, modelField] = definition ? identity : ["", identity[0] ?? ""];
    const labelRoom = bodyWidth - use(mark, SEP, status) - extra(layout);
    const divider = theme.fg("dim", SEP);
    const tone = (fact: string) => theme.fg(fact === context ? "warning" : "muted", fact);
    const lead = [
      ...(name ? [theme.bold(theme.fg("muted", name))] : []),
      ...(modelField ? [theme.fg("muted", modelField)] : []),
      ...(labelRoom > 0 ? [fit(label, labelRoom)] : []),
      ...layout.facts.map(tone),
    ];
    const styleStatus = theme.fg(waiting ? "warning" : "text", status);
    let body = mark + [...lead, styleStatus].join(divider);
    const inline = settings.outputLayout === "inline" && run.state === "running" ? run.activity.output.at(-1) : undefined;
    const room = bodyWidth - use(body, SEP);
    if (inline && room >= Math.min(8, visibleWidth(inline))) body += divider + theme.fg("muted", fit(inline, room));
    return { body, details: output[index] ?? [] };
  });
  return renderRail(theme, "Subagents", entries, budget.hidden, width, height);
};

export const mountActivity = <Session>(
  events: ExtensionAPI["events"],
  ctx: ExtensionContext,
  registry: {
    snapshot(): readonly Run<Session>[];
    subscribe(listener: () => void): () => void;
  },
  settings: ActivitySettings,
) => {
  if (!ctx.hasUI) return () => {};
  const live = () => registry.snapshot().filter(isLive);
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let render: (() => void) | undefined;
  const redraw = () => {
    timer = undefined;
    const runs = live();
    if (ctx.mode !== "tui") {
      setComposerWidget(
        events,
        ctx,
        "subagents",
        runs.length
          ? runs
              .slice(0, settings.maxRuns)
              .map(
                run =>
                  `${singleLine(run.definition)} · ${singleLine(run.label)} · ${run.state === "waiting" ? "waiting on supervisor" : run.state}`,
              )
          : undefined,
      );
      return;
    }
    // The spinner animates while any run works; waiting runs still tick their elapsed time each second.
    if (runs.length) {
      const spinning = runs.some(run => run.state !== "waiting");
      if (spinning) frame++;
      timer = setTimeout(redraw, spinning ? 100 : 1000);
      timer.unref?.();
    }
    render?.();
  };
  if (ctx.mode === "tui") {
    setComposerWidget(events, ctx, "subagents", (tui, theme) => {
      render = () => tui.requestRender();
      return {
        [dockActivity]: true as const,
        invalidate() {},
        render: width => renderActivity(live(), settings, width, Math.floor(tui.terminal.rows / 3), frame, theme, performance.now()),
      };
    });
  }
  const unsubscribe = registry.subscribe(() => {
    if (timer !== undefined) return;
    timer = setTimeout(redraw, 30);
    timer.unref?.();
  });
  redraw();
  return () => {
    unsubscribe();
    clearTimeout(timer);
    setComposerWidget(events, ctx, "subagents", undefined);
  };
};
