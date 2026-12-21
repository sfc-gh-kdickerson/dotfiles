import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, truncateToWidth, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { bindInspector, inspectorOverlay, openInspector, type InspectorBlock, type InspectorSnapshot } from "../lib/inspector.ts";
import type { QuietTranscript } from "../quiet-transcript/api.ts";
import { createTranscriptView, type TranscriptSource, type TranscriptView } from "./transcript-view.ts";
import type { Definition } from "./definitions.ts";
import { isLive, type Run } from "./registry.ts";
import type { ChildSession, RetainedChild } from "./run.ts";
import { age } from "../lib/format.ts";
import { readSaved, savedSource, type SavedRun } from "./saved.ts";
import { usageSummary } from "./status.ts";
import { singleLine } from "./text.ts";

export const runStatus = (run: Run<ChildSession>) => {
  switch (run.state) {
    case "running":
      return singleLine(run.activity.status);
    case "waiting":
      return "waiting on supervisor";
    default:
      return run.state;
  }
};
type RunSource = {
  /** Quiet tool rows for a transcript, when quiet-transcript is loaded. */
  quiet(): QuietTranscript | undefined;
  snapshot(): readonly Run<ChildSession, RetainedChild>[];
  subscribe(listener: () => void): () => void;
  /** The clock the run timestamps were recorded with. */
  now(): number;
};

export const readRun = (
  source: RunSource,
  id: string,
  transcript: (source: TranscriptSource) => Pick<TranscriptView, "render" | "invalidate" | "dispose">,
): InspectorSnapshot => {
  const runs = source.snapshot();
  const run = runs.find(entry => entry.id === id);
  if (!run)
    return {
      title: "Subagent",
      status: "no longer retained",
      live: false,
      output: [],
      details: [],
      empty: "This run is no longer retained",
    };
  const parent = runs.find(({ id }) => id === run.parentId);
  const activity = "activity" in run ? run.activity : undefined;
  const transcriptSource = "session" in run ? run.session.transcript : "retained" in run ? run.retained?.transcript : undefined;
  const view = transcriptSource ? transcript(transcriptSource) : undefined;
  const output: InspectorBlock[] = [];
  if (run.state === "waiting")
    output.push({
      label: "Supervisor question",
      text: [run.question.text, run.question.context].filter(Boolean).join("\n\n"),
      separate: true,
    });
  if (run.state === "failed" || run.state === "stopped") {
    if (activity?.output.length) output.push({ label: "Last output", text: activity.output.join("\n") });
    if (run.state === "failed") output.push({ label: "Error", text: run.error, tone: "error", separate: true });
  }
  return {
    title: `Subagent · ${run.label}`,
    status: [runStatus(run), usageSummary(activity)].filter(Boolean).join(" · "),
    live: isLive(run),
    output,
    view,
    tone:
      run.state === "failed"
        ? "error"
        : run.state === "waiting" || run.state === "stopped"
          ? "warning"
          : run.state === "done"
            ? "success"
            : undefined,
    empty: isLive(run) ? "Waiting for subagent output…" : "No subagent output",
    runtime: { startedAt: run.startedAt, endedAt: isLive(run) ? undefined : run.stateSince },
    details: [
      { text: `Definition: ${run.definition}` },
      ...(activity?.model ? [{ text: `Model: ${activity.model}${activity.effort ? ` · ${activity.effort}` : ""}` }] : []),
      ...(parent ? [{ text: `Parent: ${parent.label}` }] : []),
      { text: `Run ID: ${run.id}` },
      { text: `Workspace: ${run.cwd}` },
      { label: "Task", text: run.task, separate: true },
    ],
  };
};

/** Reads one run for an inspector, rendering its transcript with Pi's components once the run has a session. */
const runReader = (source: RunSource, id: string, theme: Theme) => {
  let view: { source: TranscriptSource; transcript: TranscriptView } | undefined;
  return {
    now: source.now,
    read: (tui: TUI) =>
      readRun(source, id, transcriptSource => {
        if (view?.source !== transcriptSource) {
          view?.transcript.dispose();
          view = {
            source: transcriptSource,
            transcript: createTranscriptView(transcriptSource, tui, {
              quiet: source.quiet(),
              theme,
              elapsedMs() {
                const run = source.snapshot().find(run => run.id === id);
                return run ? (isLive(run) ? source.now() : run.stateSince) - run.startedAt : 0;
              },
              changed: () => tui.requestRender(),
            }),
          };
        }
        return view.transcript;
      }),
    dispose() {
      view?.transcript.dispose();
      view = undefined;
    },
  };
};

/** Reads a saved run for an inspector, replaying its transcript file once. */
const savedReader = (run: SavedRun, piAgentDir: string, quiet: RunSource["quiet"], theme: Theme) => {
  let view: TranscriptView | undefined;
  return {
    read: (tui: TUI) => {
      view ??= createTranscriptView(savedSource(run.file, piAgentDir), tui, {
        quiet: quiet(),
        theme,
        changed: () => tui.requestRender(),
      });
      return readSaved(run, view);
    },
    dispose() {
      view?.dispose();
      view = undefined;
    },
  };
};

export const inspectSubagent = (ctx: ExtensionContext, source: RunSource, id: string) => {
  if (ctx.mode !== "tui") return;
  const { read, now, dispose } = runReader(source, id, ctx.ui.theme);
  return openInspector(ctx, {
    read,
    now,
    subscribe(refresh) {
      const off = source.subscribe(refresh);
      return () => {
        off();
        dispose();
      };
    },
  });
};

export const browseSubagents = async (
  ctx: ExtensionContext,
  source: RunSource & {
    definitions: ReadonlyMap<string, Definition>;
    /** Transcripts saved by earlier runs of this session that the registry no longer holds. */
    saved: readonly SavedRun[];
    piAgentDir: string;
  },
) => {
  if (!ctx.hasUI) return;
  const savedLabel = (run: SavedRun) => `${singleLine(run.label)} · saved ${age(run.modified.getTime(), Date.now(), { suffix: " ago" })}`;
  if (ctx.mode !== "tui") {
    ctx.ui.notify(
      [
        ...source.snapshot().map(run => `${singleLine(run.label)} · ${run.definition} · ${runStatus(run)}`),
        ...source.saved.map(savedLabel),
        ...[...source.definitions.values()].map(def => `${def.name} · ${singleLine(def.description)}`),
      ].join("\n"),
    );
    return;
  }
  let off: (() => void) | undefined;
  let mounted: { inspector: ReturnType<typeof bindInspector>["inspector"]; dispose(): void } | undefined;
  try {
    await ctx.ui.custom<void>((tui, theme, _keys, done) => {
      let tab: "runs" | "definitions" = "runs";
      let selected = 0;
      off = source.subscribe(() => (mounted ? mounted.inspector.refresh() : tui.requestRender()));
      const definitions = [...source.definitions.values()];
      return {
        invalidate() {
          mounted?.inspector.invalidate();
        },
        handleMouse(event: TuiMouseEvent) {
          return mounted?.inspector.handleMouse(event);
        },
        handleInput(data: string) {
          if (mounted) return mounted.inspector.handleInput(data);
          if (isKeyRelease(data)) return;
          if (matchesKey(data, "escape")) return done(undefined);
          if (matchesKey(data, "left") || matchesKey(data, "right") || matchesKey(data, "tab")) {
            tab = tab === "runs" ? "definitions" : "runs";
            selected = 0;
          } else if (matchesKey(data, "up")) selected--;
          else if (matchesKey(data, "down")) selected++;
          else if (tab === "runs" && matchesKey(data, "enter")) {
            const runs = source.snapshot();
            const id = runs[selected]?.id;
            const saved = id ? undefined : source.saved[selected - runs.length];
            const reader = id
              ? runReader(source, id, theme)
              : saved
                ? savedReader(saved, source.piAgentDir, source.quiet, theme)
                : undefined;
            if (reader) {
              const { inspector, stop } = bindInspector(tui, theme, reader, () => {
                mounted?.dispose();
                mounted = undefined;
                tui.requestRender();
              });
              mounted = {
                inspector,
                dispose() {
                  stop();
                  reader.dispose();
                },
              };
            }
          }
          tui.requestRender();
        },
        render(width: number) {
          if (mounted) return mounted.inspector.render(width);
          const runs = source.snapshot();
          const height = Math.max(3, Math.min(24, Math.floor(tui.terminal.rows * 0.86)));
          const dim = (text: string) => theme.fg("dim", text);
          const labels =
            tab === "runs"
              ? [...runs.map(run => `${singleLine(run.label)} · ${runStatus(run)} · ${run.definition}`), ...source.saved.map(savedLabel)]
              : definitions.map(def => `${def.name} · ${singleLine(def.description)}`);
          selected = Math.max(0, Math.min(selected, labels.length - 1));
          const limit = Math.max(1, height - 4);
          const start = Math.max(0, Math.min(labels.length - limit, selected - Math.floor(limit / 2)));
          const choice = tab === "definitions" ? definitions[selected] : undefined;
          const parent = tab === "runs" ? runs.find(({ id }) => id === runs[selected]?.parentId) : undefined;
          const title =
            theme.fg("accent", "/subagents") +
            dim(" · ") +
            (tab === "runs"
              ? theme.fg("accent", "[Runs]") + "  " + dim("Subagents")
              : dim("Runs") + "  " + theme.fg("accent", "[Subagents]"));
          const rows = labels
            .slice(start, start + limit)
            .map((text, index) => (index + start === selected ? theme.fg("accent", "› " + text) : "  " + text));
          return [
            title,
            ...(rows.length ? rows : [theme.fg("muted", "No runs yet")]),
            ...(choice
              ? [theme.fg("muted", singleLine(choice.source))]
              : parent
                ? [theme.fg("muted", `Child of ${singleLine(parent.label)}`)]
                : []),
            dim(`←→ view · ↑↓ move${tab === "runs" ? " · Enter transcript" : ""} · Esc close`),
          ].map(line => truncateToWidth(line, width));
        },
      };
    }, inspectorOverlay);
  } finally {
    off?.();
    mounted?.dispose();
  }
};
