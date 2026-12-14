import { createTranscriptNoticeRenderer } from "../quiet-transcript/api.ts";
import { cleanNotificationField as clean } from "../quiet-transcript/notification-heading.ts";

export type ProcessNotification = {
  kind: "success" | "failure" | "crash" | "killed" | "log_match" | "log_match_suppressed";
  processId: string;
  processName: string;
  command: string;
  summary: string;
  status?: string;
  exitCode?: number | null;
  endReason?: string | null;
  signal?: { name: string } | null;
  logMatch?: { pattern: string; mode: string; stream: string; line: string };
  attention: string;
};

export const renderProcessNotification = createTranscriptNoticeRenderer<ProcessNotification>("process", ({ details }) => {
  if (!details) return;
  const { kind, exitCode, signal, logMatch } = details;
  const elapsed = / after (\d+s)\.$/.exec(details.summary)?.[1];
  const [status, tone, outcome] = (() => {
    switch (kind) {
      case "success":
        return ["done", "success", elapsed] as const;
      case "failure":
      case "crash":
        return ["failed", "error", exitCode == null ? undefined : `exit ${exitCode}`] as const;
      case "killed":
        return ["stopped", "warning", signal?.name] as const;
      case "log_match":
        return ["log match", "muted", logMatch && `${clean(logMatch.stream)}: ${clean(logMatch.line)}`] as const;
      case "log_match_suppressed":
        return ["log matches suppressed", "muted", details.summary] as const;
    }
  })();
  const id = clean(details.processId);
  const fields = [
    clean(details.attention),
    logMatch ? `${clean(logMatch.mode)}: ${clean(logMatch.pattern)}` : clean(details.endReason),
  ].filter(Boolean);
  return {
    status,
    tone,
    fields: [details.processName, outcome],
    details: [id ? `Process ID: ${id}` : "", fields.join(" · "), details.command],
  };
});
