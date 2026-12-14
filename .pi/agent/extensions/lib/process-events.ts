// The `processes:*` event protocol of `@aliou/pi-processes`, decoded at the boundary.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type Process = {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly pid?: number;
  readonly startTime?: number;
  readonly endTime?: number | null;
  readonly command?: string;
  readonly cwd?: string;
  readonly exitCode?: number | null;
};
export type OutputLine = { readonly text: string; readonly type: "stdout" | "stderr" };

const liveStatuses = new Set(["running", "terminating", "terminate_timeout"]);
export const isLive = ({ status }: Pick<Process, "status">) => liveStatuses.has(status);
export const statusLabel = (status: string) => status.replaceAll("_", " ");

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
const optional = <T>(value: unknown, guard: (value: unknown) => value is T): T | undefined => (guard(value) ? value : undefined);
const isString = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isNumberOrNull = (value: unknown): value is number | null => value === null || isNumber(value);

export function decodeProcess(value: unknown): Process | undefined {
  const fields = record(value);
  if (!fields || !isString(fields.id) || !isString(fields.name) || !isString(fields.status)) return undefined;
  return {
    id: fields.id,
    name: fields.name,
    status: fields.status,
    pid: optional(fields.pid, isNumber),
    startTime: optional(fields.startTime, isNumber),
    endTime: optional(fields.endTime, isNumberOrNull),
    command: optional(fields.command, isString),
    cwd: optional(fields.cwd, isString),
    exitCode: optional(fields.exitCode, isNumberOrNull),
  };
}

/** A process list reply, or undefined when the payload is not a list. */
export const decodeProcesses = (data: unknown): Process[] | undefined =>
  Array.isArray(data) ? data.flatMap(item => decodeProcess(item) ?? []) : undefined;

export const decodeOutput = (data: unknown): OutputLine[] | undefined =>
  Array.isArray(data)
    ? data.flatMap(item => {
        const fields = record(item);
        return fields && isString(fields.text) && (fields.type === "stdout" || fields.type === "stderr")
          ? [{ text: fields.text, type: fields.type }]
          : [];
      })
    : undefined;

/** `processes:output_changed`: which process and the lines it appended. */
export function decodeOutputChange(data: unknown): { readonly id: string; readonly appended: readonly OutputLine[] } | undefined {
  const fields = record(data);
  return fields && isString(fields.id) ? { id: fields.id, appended: decodeOutput(fields.appendedText) ?? [] } : undefined;
}

type Events = ExtensionAPI["events"];

export const requestList = (events: Events, reply: (processes: Process[]) => void) =>
  events.emit("processes:request:list", {
    reply: (data: unknown) => {
      const processes = decodeProcesses(data);
      if (processes) reply(processes);
    },
  });

export const requestOutput = (events: Events, id: string, tailLines: number, reply: (lines: OutputLine[] | undefined) => void) =>
  events.emit("processes:request:combined_output", { id, tailLines, reply: (data: unknown) => reply(decodeOutput(data)) });

type KillResult = { ok: true } | { ok: false; reason?: string };

/** Ask pi-processes to stop a process. Resolves false when it never answers, rejects when it reports a failure. */
export function requestStop(events: Events, id: string, signal: "SIGTERM" | "SIGKILL", timeoutMs: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, timeoutMs + 2000);
    timer.unref?.();
    const reply = (result: KillResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result.ok) resolve(true);
      else reject(new Error(result.reason ?? "Could not kill process"));
    };
    try {
      events.emit("processes:command:kill", { id, signal, timeoutMs, reply });
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
}

/** SIGKILL a process that already ignored SIGTERM; SIGTERM anything else that is live. */
export const stopSignal = ({ status }: Pick<Process, "status">) =>
  status === "terminate_timeout" ? ({ signal: "SIGKILL", timeoutMs: 200 } as const) : ({ signal: "SIGTERM", timeoutMs: 3000 } as const);
