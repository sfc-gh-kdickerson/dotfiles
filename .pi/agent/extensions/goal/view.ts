import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { RAIL_CELLS, renderRail } from "../lib/rail.ts";
import { inline, multiline } from "../lib/text.ts";
import { renderTranscriptNotice } from "../quiet-transcript/api.ts";
import { goalInputSchema, type Goal, type Review } from "./state.ts";

export type GoalReceipt = {
  readonly status: "Verified" | "Failed" | "Unverified";
  readonly target: string;
  readonly model: string;
  readonly review: string;
  readonly detailLabel: "Reason" | "Needed";
  readonly detail: string;
};

export const goalReceipt = (review: Review, reviewIndex?: number, verification?: readonly string[]): GoalReceipt => {
  const result = review.result;
  if (result.outcome === "disabled")
    return {
      status: "Unverified",
      target: "not reviewed",
      model: "not run",
      review: "not run",
      detailLabel: "Reason",
      detail: "Review is off",
    };
  if (result.outcome === "no_verdict")
    return {
      status: "Unverified",
      target: "not identified",
      model: result.model ?? "not available",
      review: reviewIndex ? String(reviewIndex) : "not run",
      detailLabel: "Reason",
      detail: result.reason,
    };
  const verdict = result.verdict;
  if (verdict.verdict === "pass")
    return {
      status: "Verified",
      target: "all saved criteria",
      model: result.model,
      review: reviewIndex ? String(reviewIndex) : "not run",
      detailLabel: "Reason",
      detail: verdict.reason,
    };
  if (verdict.verdict === "ask")
    return {
      status: "Unverified",
      target: "not identified",
      model: result.model,
      review: reviewIndex ? String(reviewIndex) : "not run",
      detailLabel: "Needed",
      detail: verdict.question,
    };
  const target =
    verdict.target === "original_request"
      ? "original request"
      : `criterion ${verdict.target}${verification?.[verdict.target - 1] ? ` (${inline(verification[verdict.target - 1])})` : ""}`;
  return {
    status: verdict.verdict === "fail" ? "Failed" : "Unverified",
    target,
    model: result.model,
    review: reviewIndex ? String(reviewIndex) : "not run",
    detailLabel: verdict.verdict === "fail" ? "Reason" : "Needed",
    detail: verdict.verdict === "fail" ? verdict.reason : verdict.needed,
  };
};

export const receiptText = (receipt: GoalReceipt): string =>
  `Goal receipt: ${receipt.status} · target: ${inline(receipt.target)} · model: ${inline(receipt.model)} · review: ${receipt.review} · ${receipt.detailLabel.toLowerCase()}: ${inline(receipt.detail)}`;

export type VerdictEntry = { receipt: GoalReceipt; details: string };

export const renderVerdict = ({ receipt, details }: VerdictEntry, expanded: boolean, theme: Theme) => {
  const tone = receipt.status === "Verified" ? "success" : receipt.status === "Failed" ? "error" : "warning";
  const target = /^criterion \d+/.exec(receipt.target)?.[0] ?? (receipt.target === "original request" ? receipt.target : "");
  return renderTranscriptNotice(
    "goal",
    {
      status: receipt.status.toLowerCase(),
      tone,
      fields: [`${receipt.review}/2`, target, expanded ? undefined : receipt.detail],
      markdown: details,
    },
    { expanded, outputPad: 1 },
    theme,
  );
};

export const phaseLabel = (goal: Goal): string => {
  if (goal.phase.kind === "active") return "active";
  if (goal.phase.kind === "reviewing") {
    const review = goal.phase.packetChars === undefined ? goal.reviews + 1 : goal.reviews;
    return `checking completion · review ${review}/2 · ${goal.phase.model ?? "model unavailable"}`;
  }
  return goalReceipt(goal.phase.review, goal.reviews || undefined, goal.definition?.verification).status;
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

export const expandedProposalText = (args: unknown, display: string, verification?: readonly string[]): string | undefined => {
  if (!Value.Check(goalInputSchema, args) || args.action !== "propose_completion") return undefined;
  const evidence = args.evidence
    .toSorted((a, b) => a.criterion - b.criterion)
    .map(({ criterion, finding, refs }) => {
      const label = inline(verification?.[criterion - 1]);
      return [
        label ? `${criterion}. ${label}` : `Criterion ${criterion}`,
        `   Finding: ${finding.trim().replace(/\r\n?|\n/g, "\n   ")}`,
        ...(refs.length ? refs.map(ref => `   Ref: ${inline(ref)}`) : ["   No references cited"]),
      ].join("\n");
    });
  return multiline([display || args.summary, ...(evidence.length ? ["Submitted evidence", ...evidence] : [])].join("\n\n"));
};

export const renderGoal = (goal: Goal, width: number, theme: Theme, height = Number.POSITIVE_INFINITY): string[] => {
  if (width <= 0) return [];
  const status = theme.fg("muted", phaseLabel(goal));
  const divider = theme.fg("dim", " · ");
  const room = width - RAIL_CELLS - visibleWidth(status + divider);
  const body =
    room > 0
      ? theme.fg("text", truncateToWidth(inline(goal.definition?.objective ?? goal.originalRequest), room, "…")) + divider + status
      : status;
  const detailRows = Math.max(0, height - 2);
  let details: string[];
  if (goal.phase.kind === "completed") {
    const receipt = goalReceipt(goal.phase.review, goal.reviews || undefined, goal.definition?.verification);
    details = [
      `Target: ${receipt.target} · ${receipt.model} · review ${receipt.review}`,
      `${receipt.detailLabel}: ${inline(receipt.detail)}`,
    ].slice(0, detailRows);
  } else {
    const criteria = goal.definition?.verification ?? [];
    const limit = Math.max(0, Math.min(3, criteria.length > detailRows ? detailRows - 1 : detailRows));
    details = criteria.slice(0, limit).map((criterion, i) => `${i + 1}. ${inline(criterion)}`);
    if (details.length < detailRows && details.length < criteria.length) details.push(`+${criteria.length - details.length} more`);
  }
  return renderRail(theme, "Goal", [{ body, details }], 0, width);
};
