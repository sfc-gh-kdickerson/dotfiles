import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TaskState } from "./state/state.ts";
export type { Task, TaskStatus } from "./tool/types.ts";

export const CHANGED = "kaleb:todo:v1:changed";
export type TodoSnapshot = { readonly sessionId: string; readonly tasks: TaskState["tasks"]; readonly nextId: number };

/** Publish an isolated snapshot after a committed mutation or branch replay. */
export function publishTodoState(events: ExtensionAPI["events"], sessionId: string, state: TaskState) {
  events.emit(CHANGED, { sessionId, ...structuredClone(state) } satisfies TodoSnapshot);
}
