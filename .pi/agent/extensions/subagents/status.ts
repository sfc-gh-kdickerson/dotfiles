import { compactCount, elapsed } from "../lib/format.ts";
import { tildePath } from "../lib/layout.ts";
import { isLive, lastProgress, type Activity, type LiveRun, type Run } from "./registry.ts";
import { singleLine } from "./text.ts";
import type { TranscriptSource } from "./transcript-view.ts";

const bounded = (text: string, limit: number): string => {
  const plain = singleLine(text);
  return plain.length <= limit ? plain : `${plain.slice(0, limit - 1)}…`;
};

/** Context use, compactions, and provider retries, e.g. `ctx 41% of 256K · compacted 1× · 2 retries`; empty before any response. */
export const usageSummary = (activity: Activity | undefined): string => {
  const context = activity?.context;
  const window = context ? compactCount(context.contextWindow) : "";
  return [
    context?.percent != null ? `ctx ${Math.round(context.percent)}% of ${window}` : "",
    activity?.compactions ? `compacted ${activity.compactions}×` : "",
    activity?.retries ? `${activity.retries} ${activity.retries === 1 ? "retry" : "retries"}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
};

/**
 * One bracketed line closing a result for the supervisor, e.g.
 * `[Sonnet · 14 turns · 3m 12s · ctx 41% of 256K · transcript: ~/.pi/agent/sessions/…/x.jsonl]`.
 */
export const resultStats = <Session>(run: Run<Session> | undefined, transcriptFile: string | undefined): string => {
  if (!run) return "";
  const activity = "activity" in run ? run.activity : undefined;
  const turns = activity?.turns ?? 0;
  const fields = [
    activity?.model ?? "",
    turns ? `${turns} ${turns === 1 ? "turn" : "turns"}` : "",
    elapsed(run.stateSince - run.startedAt),
    usageSummary(activity),
    transcriptFile ? `transcript: ${tildePath(transcriptFile)}` : "",
  ].filter(Boolean);
  return `[${fields.join(" · ")}]`;
};

/** A failure or stop message followed by the reply the subagent had written so far, when there is one. */
export const withPartial = (message: string, partial: string | undefined): string =>
  partial ? `${message}\n\nLatest reply before it ended:\n${partial}` : message;

type Messages = ReturnType<TranscriptSource["messages"]>;

const ARGUMENT_KEYS = ["command", "path", "file_path", "pattern", "query", "url", "id", "task"] as const;

const describeArguments = (args: unknown): string => {
  if (typeof args !== "object" || args === null) return "";
  const record: Record<string, unknown> = { ...args };
  const key = ARGUMENT_KEYS.find(name => typeof record[name] === "string");
  return key ? String(record[key]) : JSON.stringify(args);
};

/**
 * The latest tool calls in a transcript, oldest first, one line each:
 * `✓ bash: npm test`, `✗ edit: src/a.ts`, or `… read: notes.md` while it runs.
 */
export const recentActions = (messages: Messages, limit = 20): string[] => {
  const outcomes = new Map<string, boolean>();
  for (const message of messages) if (message.role === "toolResult") outcomes.set(message.toolCallId, message.isError);
  const calls = messages.flatMap(message =>
    message.role === "assistant" ? message.content.flatMap(part => (part.type === "toolCall" ? [part] : [])) : [],
  );
  const lines = calls.slice(-limit).map(call => {
    const failed = outcomes.get(call.id);
    const mark = failed === undefined ? "…" : failed ? "✗" : "✓";
    const detail = describeArguments(call.arguments);
    return `${mark} ${bounded(call.name, 40)}${detail ? `: ${bounded(detail, 160)}` : ""}`;
  });
  return calls.length > limit ? [`(${calls.length - limit} earlier calls)`, ...lines] : lines;
};

const activeToolSummary = (tools: NonNullable<Activity["activeTools"]>, now: number) => {
  const calls = tools.slice(0, 5).map(({ name, startedAt }) => `${bounded(name, 80)} (${elapsed(now - startedAt)})`);
  if (tools.length > calls.length) calls.push(`+${tools.length - calls.length} more`);
  return calls.join(", ");
};

export type QuietDetails = { duration: string; path: string; lines: readonly string[] };

export const describeQuietRun = <Session>(run: LiveRun<Session>, root: LiveRun<Session>, path: string, quietFor: number) => {
  const progress = lastProgress(run);
  const now = progress.at + quietFor;
  const tools = run.state === "running" ? (run.activity.activeTools ?? []) : [];
  const lines = [
    `Run ID: ${root.id}`,
    ...(root.id === run.id ? [] : [`Quiet child run ID: ${run.id}`]),
    `Last progress: ${bounded(progress.detail, 120)}.`,
    ...(tools.length ? [`Active tools: ${activeToolSummary(tools, now)}.`] : []),
    run.id !== root.id || !root.background
      ? "Use /subagents to inspect the run."
      : "Use subagent_status with includeActions to inspect the recent tool calls.",
  ];
  const details: QuietDetails = { duration: elapsed(quietFor), path: bounded(path, 240), lines };
  const content = [`Subagent quiet for ${details.duration}: ${details.path}`, ...details.lines].join("\n");
  return { content, details };
};

export const describeRunStatus = <Session>(run: Run<Session>, now: number, includeOutput: boolean, actions?: Messages): string => {
  const live = isLive(run);
  const activity = "activity" in run ? run.activity : undefined;
  const tools = run.state === "running" ? (activity?.activeTools ?? []) : [];
  const phase =
    run.state === "waiting"
      ? ` (waiting for supervisor for ${elapsed(now - run.stateSince)})`
      : run.state === "running" && !tools.length && activity
        ? ` (${bounded(activity.status, 120)})`
        : "";
  const lines = [
    `${bounded(run.definition, 80)} · ${bounded(run.label, 160)} · ${run.state}${phase}`,
    `Run ID: ${run.id}`,
    `${live ? "Elapsed" : "Duration"}: ${elapsed((live ? now : run.stateSince) - run.startedAt)}`,
  ];
  const usage = usageSummary(activity);
  if (usage) lines.push(`Usage: ${usage}`);
  if (tools.length) lines.push(`Active tools: ${activeToolSummary(tools, now)}`);
  if (live) {
    lines.push(run.lastActivityAt === undefined ? "No activity observed yet" : `Last activity: ${elapsed(now - run.lastActivityAt)} ago`);
    if (activity?.lastOutputAt !== undefined) lines.push(`Last output: ${elapsed(now - activity.lastOutputAt)} ago`);
    if (run.state !== "waiting") {
      const progress = lastProgress(run);
      lines.push(`Last progress: ${elapsed(now - progress.at)} ago (${bounded(progress.detail, 120)})`);
      if (activity?.retryUntil !== undefined && activity.retryUntil > now) {
        lines.push(`Scheduled retry backoff: ${elapsed(activity.retryUntil - now)} remaining`);
      }
    }
  }
  if (run.state === "failed") lines.push(`Error: ${bounded(run.error, 512)}`);
  if (includeOutput) {
    const tail =
      activity?.output
        .slice(-5)
        .map(line => bounded(line, 512))
        .filter(Boolean) ?? [];
    if (tail.length) lines.push("", "Recent output (latest observed preview):", ...tail);
    else lines.push("No output observed");
  }
  if (actions) {
    const recent = recentActions(actions);
    lines.push("", ...(recent.length ? ["Actions (oldest first):", ...recent] : ["No tool calls yet"]));
  }
  return lines.join("\n");
};
