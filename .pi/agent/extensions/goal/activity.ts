import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { COLLECT, type CollectProviders } from "../work-dock/api.ts";
import { isLive, requestList } from "../work-dock/process-events.ts";

type Todo = { id: number; subject: string; status: "pending" | "in_progress" | "completed" | "deleted" };
const statuses = new Set(["pending", "in_progress", "completed", "deleted"]);
const snapshot = (data: unknown): Todo[] | undefined => {
  if (!data || typeof data !== "object" || !("tasks" in data) || !Array.isArray(data.tasks)) return;
  if (!("nextId" in data) || !Number.isSafeInteger(data.nextId)) return;
  if (
    !data.tasks.every(
      task =>
        task && typeof task === "object" && Number.isSafeInteger(task.id) && typeof task.subject === "string" && statuses.has(task.status),
    )
  )
    return;
  return data.tasks;
};

/** rpiv-todo state entries are authoritative; older branches use tool-result snapshots. */
export const openTodos = (branch: readonly SessionEntry[]): Todo[] => {
  let state: Todo[] | undefined;
  let fallback: Todo[] | undefined;
  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === "rpiv-todo-state") state = snapshot(entry.data) ?? state;
    if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "todo")
      fallback = snapshot(entry.message.details) ?? fallback;
  }
  return (state ?? fallback ?? []).filter(task => task.status === "pending" || task.status === "in_progress");
};
export const todoText = (tasks: readonly Todo[]): string => tasks.map(task => `#${task.id} ${task.subject} (${task.status})`).join("\n");

/** Existing publishers reply synchronously with current state; no polling or mirrored registry. */
export const hasRunningWork = (pi: ExtensionAPI): boolean => {
  let running = false;
  requestList(pi.events, processes => {
    if (processes.some(isLive)) running = true;
  });
  pi.events.emit(COLLECT, {
    add(provider) {
      if (provider.id === "subagents" && provider.snapshot().length) running = true;
    },
  } satisfies CollectProviders);
  return running;
};
