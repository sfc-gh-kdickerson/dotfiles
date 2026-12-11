import { multiline } from "../lib/text.ts";
import { createTranscriptNoticeRenderer } from "../quiet-transcript/api.ts";
import type { QuietDetails } from "./status.ts";

export const QUIET_MESSAGE = "subagents-quiet";

const readQuietDetails = (content: unknown): QuietDetails | undefined => {
  const [heading, ...lines] = multiline(content).split("\n");
  const [, duration, path] = /^Subagent quiet for ([^:]+): (.+)$/.exec(heading ?? "") ?? [];
  if (duration && path) return { duration, path, lines };
};

export const renderSubagentQuiet = createTranscriptNoticeRenderer<QuietDetails>("subagent", ({ content, details }) => {
  const quiet =
    typeof details?.duration === "string" && typeof details.path === "string" && Array.isArray(details.lines)
      ? details
      : readQuietDetails(content);
  if (!quiet) return;
  return { status: `quiet for ${quiet.duration}`, tone: "warning", fields: [quiet.path], details: quiet.lines };
});
