// Inspector source for one process: status, runtime, details, and the latest log lines.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { InspectorBlock, InspectorSnapshot, InspectorSource } from "../lib/inspector.ts";
import { decodeOutputChange, isLive, requestOutput, statusLabel, type Process } from "../lib/process-events.ts";

export type ProcessView = {
  /** The current record for a process ID, if pi-processes still retains it. */
  find(id: string): Process | undefined;
  /** Subscribe to process list changes. */
  subscribe(listener: () => void): () => void;
};

const tone = (current: Process | undefined): InspectorSnapshot["tone"] =>
  current?.status === "running" ? undefined : !current || isLive(current) ? "warning" : current.exitCode === 0 ? "success" : "error";

/** The snapshot for `process`, using `last` (its latest known record) when pi-processes dropped it. */
export function processSnapshot(
  process: Process,
  current: Process | undefined,
  last: Process,
  output: InspectorBlock[],
  tailLines: number,
): InspectorSnapshot {
  const active = !!current && isLive(current);
  return {
    title: `Process · ${process.name}`,
    status: current
      ? statusLabel(current.status) + (typeof current.exitCode === "number" ? ` (${current.exitCode})` : "")
      : "no longer retained",
    live: active,
    output,
    tone: tone(current),
    empty: "No process output yet",
    runtime:
      typeof last.startTime === "number" && (active || typeof last.endTime === "number")
        ? { startedAt: last.startTime, endedAt: active ? undefined : (last.endTime ?? undefined) }
        : undefined,
    details: [
      { text: `Process ID: ${process.id}${typeof last.pid === "number" ? ` · PID ${last.pid}` : ""}` },
      ...(last.cwd ? [{ text: `Workspace: ${last.cwd}` }] : []),
      ...(last.command ? [{ label: "Command", text: last.command, separate: true }] : []),
      { text: `Output shows up to the latest ${tailLines} log lines.`, tone: "muted", separate: true },
    ],
  };
}

export function processSource(events: ExtensionAPI["events"], view: ProcessView, process: Process, tailLines: number): InspectorSource {
  let output: InspectorBlock[] = [];
  let last = process;
  return {
    read() {
      const current = view.find(process.id);
      if (current) last = current;
      return processSnapshot(process, current, last, output, tailLines);
    },
    subscribe(refresh) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = () => {
        timer = undefined;
        requestOutput(events, process.id, tailLines, lines => {
          if (lines) output = lines.map(({ type, text }) => (type === "stderr" ? { text: `stderr · ${text}`, tone: "error" } : { text }));
          refresh();
        });
      };
      const offOutput = events.on("processes:output_changed", data => {
        if (decodeOutputChange(data)?.id === process.id && timer === undefined) timer = setTimeout(read, 60);
      });
      const offList = view.subscribe(refresh);
      read();
      return () => {
        offList();
        offOutput();
        clearTimeout(timer);
      };
    },
  };
}
