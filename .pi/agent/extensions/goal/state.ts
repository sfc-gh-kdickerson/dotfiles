import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { JudgeResult } from "./judge.ts";
import { textOf } from "../lib/text.ts";

const nonempty = () => Type.String({ minLength: 1, maxLength: 8000, pattern: "\\S" });
export const definitionSchema = Type.Object({
  objective: nonempty(),
  verification: Type.Array(nonempty(), { minItems: 1, maxItems: 32 }),
});
export const proposalSchema = Type.Object({
  summary: nonempty(),
  evidence: Type.Array(
    Type.Object({
      criterion: Type.Integer({ minimum: 1 }),
      finding: nonempty(),
      refs: Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 16 }),
    }),
    { maxItems: 32 },
  ),
});
export const goalInputSchema = Type.Union([
  Type.Object({ action: Type.Literal("define"), ...definitionSchema.properties }),
  Type.Object({ action: Type.Literal("propose_completion"), ...proposalSchema.properties }),
]);
// Provider function declarations require a root object. Validate the discriminated
// union inside execute before recording state.
export const goalToolSchema = Type.Object({
  action: Type.Enum(["define", "propose_completion"]),
  objective: Type.Optional(definitionSchema.properties.objective),
  verification: Type.Optional(definitionSchema.properties.verification),
  summary: Type.Optional(proposalSchema.properties.summary),
  evidence: Type.Optional(proposalSchema.properties.evidence),
});
export type Definition = Static<typeof definitionSchema>;
export type Proposal = Static<typeof proposalSchema>;
export type GoalInput = Static<typeof goalInputSchema>;
export type Review = {
  result: JudgeResult | { outcome: "disabled" };
  packetChars: number;
  omissions: string[];
};
export type Goal = {
  id: string;
  originalRequest: string;
  corrections: string[];
  definition?: Definition;
  reviews: number;
  revisionUsed: boolean;
  lastReview?: Review;
  phase:
    | { kind: "active" }
    | { kind: "reviewing"; proposal: Proposal; model?: string; packetChars?: number; omissions?: string[] }
    | { kind: "completed"; proposal: Proposal; review: Review };
};
export const STATE = "goal-state-v1";
export const BUDGET = "goal-budget-v1";
export type Snapshot = { version: 1; goal: Goal | null };
export type BudgetDebit = { version: 1; id: string; goalId: string; kind: "review" | "revision" };

/** Corrections are delivered user messages on this goal's branch. */
export const deliveredCorrections = (goal: Goal, branch: readonly SessionEntry[]): string[] => {
  let started = false;
  const messages: string[] = [];
  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === STATE) {
      const snapshot = entry.data as Snapshot | undefined;
      if (snapshot?.version === 1 && snapshot.goal?.id === goal.id) {
        started = true;
        if (snapshot.goal.phase.kind === "completed") break;
      }
    } else if (started && entry.type === "message" && entry.message.role === "user") {
      const text = textOf(entry.message.content, "\n");
      if (text.trim()) messages.push(text);
    }
  }
  return messages;
};

/** Requirements follow the current branch; spent budgets follow the goal across the session tree. */
export const restoreGoal = (branch: readonly SessionEntry[], entries: readonly SessionEntry[] = branch): Goal | null => {
  let goal: Goal | null = null;
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== STATE) continue;
    const snapshot = entry.data as Snapshot | undefined;
    if (snapshot?.version === 1) goal = structuredClone(snapshot.goal);
  }
  if (goal) {
    const corrections = deliveredCorrections(goal, branch);
    if (JSON.stringify(corrections) !== JSON.stringify(goal.corrections)) {
      goal.corrections = corrections;
      if (goal.phase.kind !== "completed") {
        goal.phase = { kind: "active" };
        goal.lastReview = undefined;
      }
    }
    const reviews = new Set<string>();
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== BUDGET) continue;
      const debit = entry.data as BudgetDebit | undefined;
      if (debit?.version !== 1 || debit.goalId !== goal.id) continue;
      if (debit.kind === "review") reviews.add(debit.id);
      else if (debit.kind === "revision") goal.revisionUsed = true;
    }
    goal.reviews = Math.max(goal.reviews, reviews.size);
  }
  if (goal?.phase.kind === "reviewing") {
    goal.phase = {
      kind: "completed",
      proposal: goal.phase.proposal,
      review: {
        result: { outcome: "no_verdict", reason: "Review interrupted before a verdict was saved.", model: goal.phase.model },
        packetChars: goal.phase.packetChars ?? 0,
        omissions: goal.phase.omissions ?? [],
      },
    };
  }
  return goal;
};

export const coverageErrors = (definition: Definition, proposal: Proposal): string[] => {
  const seen = new Set<number>();
  const errors: string[] = [];
  for (const { criterion } of proposal.evidence) {
    if (!Number.isInteger(criterion) || criterion < 1 || criterion > definition.verification.length)
      errors.push(`Out-of-range criterion: ${criterion}`);
    else if (seen.has(criterion)) errors.push(`Repeated criterion: ${criterion}`);
    seen.add(criterion);
  }
  definition.verification.forEach((_, i) => {
    if (!seen.has(i + 1)) errors.push(`Missing criterion: ${i + 1}`);
  });
  return errors;
};

export const criteriaText = (definition: Definition) => definition.verification.map((text, i) => `${i + 1}. ${text}`).join("\n");

/** Guidance for starting work, idle reminders, and rejected completion attempts. */
export const goalReminder = (goal: Goal): string =>
  [
    "Goal mode is opt-in. Treat the saved user request and corrections as requirements, not the worker's interpretation alone.",
    `Original user request (verbatim):\n${goal.originalRequest}`,
    ...goal.corrections.map((text, i) => `User correction ${i + 1}:\n${text}`),
    `Goal status: ${goal.phase.kind}`,
    goal.definition
      ? `Objective: ${goal.definition.objective}\nVerification:\n${criteriaText(goal.definition)}`
      : "Call goal with action define before starting work: record what must be true and how to verify it.",
    ...(goal.phase.kind === "active" && goal.lastReview?.result.outcome === "verdict" && goal.lastReview.result.verdict.verdict !== "pass"
      ? [`Last review feedback (address the gap, then propose against ALL criteria):\n${JSON.stringify(goal.lastReview.result.verdict)}`]
      : []),
    "Resolve open TODO items before proposing completion. A resolved checklist is not proof of completion.",
    "Material changes to the saved definition require user approval. Do not lower the completion bar.",
    "If work is still running in a process or subagent, you may end the turn and wait for its normal notification. Ending a turn does not complete the goal.",
    "When ready, call goal action propose_completion ON ITS OWN, with one evidence entry per criterion. Report missing evidence honestly; do not fabricate references.",
    "Evidence refs: path:line-line (or path:L1-L10), diff:path (workspace changes against HEAD), tool:toolCallId, or entry:sessionEntryId for captured tool output. For files outside the workspace, use an absolute path and cite the relevant lines; the judge can request that excerpt on demand. Empty refs are allowed.",
    "The optional judge is the only verifier. Without it, completion is unverified. Do not run the judge yourself.",
  ].join("\n\n");
