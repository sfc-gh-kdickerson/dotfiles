import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readDashboard } from "./bot/dashboard.ts";
import { record } from "./questions.ts";

const liveStatuses = new Set(["running", "terminating", "terminate_timeout"]);
const finite = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function readProcesses(value: unknown) {
  if (!Array.isArray(value)) return;
  return value
    .flatMap(item => {
      const row = record(item);
      if (!row || typeof row.id !== "string" || typeof row.name !== "string" || typeof row.status !== "string") return [];
      return [
        {
          name: row.name,
          state: row.status === "exited" && finite(row.exitCode) ? "failed" : row.status,
          live: Number(liveStatuses.has(row.status)),
          time: finite(row.endTime) ?? finite(row.startTime) ?? 0,
        },
      ];
    })
    .sort((a, b) => b.live - a.live || b.time - a.time)
    .map(({ name, state }) => ({ name, state }));
}

function readSubagents(value: unknown) {
  if (!Array.isArray(value)) return;
  return value
    .flatMap(item => {
      const row = record(item);
      return typeof row?.label === "string" && typeof row.status === "string" ? [{ name: row.label, state: row.status }] : [];
    })
    .sort((a, b) => Number(b.state === "waiting") - Number(a.state === "waiting"));
}

/** Project only the data that belongs on the private App Home, not the widgets' rendered text. */
export function createDashboard(events: ExtensionAPI["events"], ctx: ExtensionContext) {
  const manager = ctx.sessionManager;
  let cachedLeaf: string | null | undefined;
  let plan: unknown[] | undefined;
  return () => {
    let processes: ReturnType<typeof readProcesses>;
    let subagents: ReturnType<typeof readSubagents>;
    let prs: unknown[] | undefined;
    events.emit("processes:request:list", {
      reply(rows: unknown) {
        processes = readProcesses(rows) ?? processes;
      },
    });
    events.emit("work-dock:v1:collect", {
      add(value: unknown) {
        const provider = record(value);
        if (provider?.id !== "subagents" || typeof provider.snapshot !== "function") return;
        try {
          subagents = readSubagents(provider.snapshot()) ?? subagents;
        } catch {
          // An optional provider must not hide the other sections.
        }
      },
    });
    events.emit("session-prs:v1:snapshot", {
      reply(rows: unknown) {
        if (Array.isArray(rows)) prs = rows;
      },
    });

    const leaf = manager.getLeafId();
    if (leaf !== cachedLeaf) {
      cachedLeaf = leaf;
      const entry = manager.getBranch().findLast(entry => entry.type === "custom" && entry.customType === "rpiv-todo-state");
      const tasks = entry?.type === "custom" && record(entry.data)?.tasks;
      plan = Array.isArray(tasks)
        ? tasks.map(task => {
            const fields = record(task);
            return { id: fields?.id, title: fields?.subject, state: fields?.status };
          })
        : undefined;
    }
    return readDashboard({ model: ctx.model?.id, processes, subagents, prs, plan });
  };
}
