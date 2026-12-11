import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { RAIL_CELLS, renderRail } from "../lib/rail.ts";
import { inline } from "../lib/text.ts";
import type { Goal, Review } from "./state.ts";

export const phaseLabel = (goal: Goal): string => {
  if (goal.phase.kind !== "completed") return goal.phase.kind === "reviewing" ? "checking completion" : "active";
  const { result } = goal.phase.review;
  if (result.outcome === "disabled") return "finished";
  if (result.outcome === "no_verdict" || result.verdict.verdict === "ask") return "finished without verification";
  return result.verdict.verdict === "pass" ? "finished · verified" : "not completed";
};

export const reviewText = ({ result, packetChars, omissions }: Review): string => {
  const lines: string[] = [];
  if (result.outcome === "disabled") lines.push("Review off");
  else {
    if (result.outcome === "no_verdict") lines.push(`Review unavailable: ${result.reason}`);
    else {
      const verdict = result.verdict;
      if (verdict.verdict === "ask") lines.push(`Review needs clarification: ${verdict.question}`);
      else {
        lines.push(
          verdict.verdict === "pass"
            ? `Verified: ${verdict.reason}`
            : verdict.verdict === "fail"
              ? `Requirement not met: ${verdict.reason}`
              : `Not verified: ${verdict.needed}`,
        );
        if (verdict.verdict !== "pass")
          lines.push(`Requirement: ${verdict.target === "original_request" ? "original request" : `criterion ${verdict.target}`}`);
      }
    }
    if (result.model) lines.push(`Judge model: ${result.model}`);
    if (result.usage) lines.push(`Usage: ${result.usage.totalTokens} tokens · $${result.usage.cost.total.toFixed(6)}`);
  }
  if (packetChars) lines.push(`Packet: ${packetChars} characters`);
  if (omissions.length) lines.push("Packet omissions:", ...omissions.map(item => `- ${item}`));
  return lines.join("\n");
};

export const renderGoal = (goal: Goal, width: number, theme: Theme): string[] => {
  if (goal.phase.kind === "completed" || width <= 0) return [];
  const status = theme.fg("muted", phaseLabel(goal));
  const divider = theme.fg("dim", " · ");
  const room = width - RAIL_CELLS - visibleWidth(status + divider);
  const body =
    room > 0
      ? theme.fg("text", truncateToWidth(inline(goal.definition?.objective ?? goal.originalRequest), room, "…")) + divider + status
      : status;
  return renderRail(theme, "Goal", [{ body }], 0, width);
};
