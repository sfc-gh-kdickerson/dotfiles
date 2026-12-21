import type { TaskStatus } from "../tool/types.ts";

export const t = (_key: string, fallback: string): string => fallback;
const labels: Record<TaskStatus, string> = {
  pending: "pending",
  in_progress: "in progress",
  completed: "completed",
  deleted: "deleted",
};
export const formatStatusLabel = (status: TaskStatus): string => labels[status];
