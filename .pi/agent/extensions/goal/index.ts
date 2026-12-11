import { randomUUID } from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { onQueuedUserInput } from "../composer/api.ts";
import { readSettings } from "../lib/settings.ts";
import { inline, multiline, textOf } from "../lib/text.ts";
import { requestSubagentTracking, type TrackedRun } from "../subagents/tracking.ts";
import { dockGoal } from "../composer-layout/roles.ts";
import { goalSettings } from "./config.ts";
import { hasRunningWork, openTodos, todoText } from "./activity.ts";
import { requestJudge, resolveJudgeModel, type JudgeResult } from "./judge.ts";
import { createJudgeDisplay } from "./judge-display.ts";
import { buildPacket } from "./packet.ts";
import {
  STATE,
  BUDGET,
  coverageErrors,
  criteriaText,
  deliveredCorrections,
  goalReminder,
  goalInputSchema,
  goalToolSchema,
  restoreGoal,
  type BudgetDebit,
  type Definition,
  type Goal,
  type Review,
  type Snapshot,
} from "./state.ts";
import { phaseLabel, renderGoal, reviewText } from "./view.ts";

const NOTICE = "goal-notice";
type ToolDetails = { display: string };
type Dependencies = { judge: typeof requestJudge; packet: typeof buildPacket };

/** Goal state is durable; reminders enter the conversation only at idle boundaries. */
export function installGoalMode(pi: ExtensionAPI, dependencies: Partial<Dependencies> = {}) {
  const judge = dependencies.judge ?? requestJudge;
  const packetFor = dependencies.packet ?? buildPacket;
  let goal: Goal | null = null;
  let generation = 0;
  let running: AbortController | undefined;
  const widget = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    if (!goal || goal.phase.kind === "completed") ctx.ui.setWidget("goal", undefined);
    else if (ctx.mode === "tui")
      ctx.ui.setWidget("goal", (_tui, theme) => ({
        [dockGoal]: true as const,
        render: width => (goal ? renderGoal(goal, width, theme) : []),
        invalidate() {},
      }));
    else ctx.ui.setWidget("goal", [`Goal · ${inline(goal.definition?.objective ?? goal.originalRequest)} · ${phaseLabel(goal)}`]);
  };
  const save = (next: Goal, ctx: ExtensionContext) => {
    goal = next;
    generation++;
    pi.appendEntry(STATE, { version: 1, goal: structuredClone(goal) } satisfies Snapshot);
    widget(ctx);
  };
  const debit = (kind: BudgetDebit["kind"]) => {
    if (goal) pi.appendEntry(BUDGET, { version: 1, id: randomUUID(), goalId: goal.id, kind } satisfies BudgetDebit);
  };
  const restore = (ctx: ExtensionContext) => {
    running?.abort();
    running = undefined;
    generation++;
    goal = restoreGoal(ctx.sessionManager.getBranch(), ctx.sessionManager.getEntries());
    widget(ctx);
  };
  const invalidate = (ctx: ExtensionContext) => {
    if (!goal || goal.phase.kind === "completed") return;
    running?.abort();
    save({ ...goal, lastReview: undefined, phase: { kind: "active" } }, ctx);
  };
  const captureCorrections = (ctx: ExtensionContext) => {
    if (!goal || goal.phase.kind === "completed") return;
    const corrections = deliveredCorrections(goal, ctx.sessionManager.getBranch());
    if (JSON.stringify(corrections) !== JSON.stringify(goal.corrections)) {
      running?.abort();
      save({ ...goal, corrections, lastReview: undefined, phase: { kind: "active" } }, ctx);
    }
  };

  pi.registerEntryRenderer(STATE, () => undefined);
  pi.registerEntryRenderer(BUDGET, () => undefined);
  pi.registerEntryRenderer(NOTICE, (entry, { expanded }, theme) => {
    const data = entry.data as { text?: string } | undefined;
    const text = multiline(data?.text ?? "Goal updated");
    return new Text(theme.fg("muted", expanded ? text : inline(text.split("\n")[0])), 0, 0);
  });
  let offQueuedInput: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    restore(ctx);
    offQueuedInput?.();
    offQueuedInput = onQueuedUserInput(pi, text => {
      if (text.trim()) invalidate(ctx);
    });
  });
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", (_event, ctx) => {
    running?.abort();
    running = undefined;
    generation++;
    offQueuedInput?.();
    offQueuedInput = undefined;
    if (ctx.hasUI) ctx.ui.setWidget("goal", undefined);
  });
  pi.on("input", (event, ctx) => {
    if (event.source !== "extension" && event.text.trim()) invalidate(ctx);
  });
  pi.on("agent_before_settle", (event, ctx) => {
    if (
      !goal ||
      goal.phase.kind !== "active" ||
      event.outcome !== "completed" ||
      event.continue ||
      ctx.hasPendingMessages() ||
      event.context.pendingMessages.length
    )
      return;
    if (hasRunningWork(pi)) return;
    captureCorrections(ctx);
    const tasks = openTodos(ctx.sessionManager.getBranch());
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message" as const,
          customType: "goal-reminder",
          display: false,
          content: `${goalReminder(goal!)}${tasks.length ? `\n\nOpen TODO items:\n${todoText(tasks)}` : ""}`,
        },
      ],
      continue: true,
    };
  });

  pi.registerCommand("goal", {
    description: "Start goal mode: /goal <prompt>.",
    handler: async (args, ctx) => {
      if (!args.trim()) {
        ctx.ui.notify("Usage: /goal <prompt>", "info");
        return;
      }
      if (!ctx.isIdle()) {
        ctx.ui.notify("Start goal mode when the current turn is idle.", "warning");
        return;
      }
      if (goal && goal.phase.kind !== "completed") {
        if (!ctx.hasUI || !(await ctx.ui.confirm("Replace the open goal?", `Current goal: ${goal.originalRequest}\n\nNew goal: ${args}`)))
          return;
        running?.abort();
      }
      const next: Goal = {
        id: randomUUID(),
        originalRequest: args,
        corrections: [],
        reviews: 0,
        revisionUsed: false,
        phase: { kind: "active" },
      };
      save(next, ctx);
      pi.sendMessage({ customType: "goal-reminder", content: goalReminder(next), display: false }, { triggerTurn: true });
    },
  });

  pi.registerTool({
    name: "goal",
    label: "Goal",
    exposure: "model-only",
    defaultActive: true,
    executionMode: "sequential",
    description:
      "Define a goal started by the user with /goal, or propose its completion. Resolve open TODOs before proposing. Evidence refs: path:line-line, diff:path, tool:toolCallId, entry:sessionEntryId; no ref is a command. Call propose_completion on its own. Only the optional judge verifies completion; without it completion is unverified.",
    promptSnippet: "Record goal criteria or submit completion evidence for optional verification",
    parameters: goalToolSchema,
    async execute(toolCallId, input, signal, onUpdate, ctx): Promise<AgentToolResult<ToolDetails>> {
      const result = (text: string, display = text, terminate = false): AgentToolResult<ToolDetails> => ({
        content: [{ type: "text", text }],
        details: { display },
        ...(terminate ? { terminate: true } : {}),
      });
      if (!Value.Check(goalInputSchema, input))
        return result(
          "Invalid goal arguments. define requires objective and verification; propose_completion requires summary and evidence.",
        );
      captureCorrections(ctx);
      if (!goal || goal.phase.kind === "completed") return result("No open goal. The user must start one with /goal <prompt>.");
      if (signal?.aborted) return result("Goal action interrupted.", undefined, true);
      if (goal.phase.kind !== "active") return result("A completion proposal is already being reviewed.", undefined, true);
      if (input.action === "define") {
        const definition: Definition = { objective: input.objective, verification: input.verification };
        if (goal.definition && JSON.stringify(goal.definition) !== JSON.stringify(definition)) {
          const token = generation;
          if (
            !ctx.hasUI ||
            !(await ctx.ui.confirm(
              "Change goal definition?",
              `Current:\n${goal.definition.objective}\n${criteriaText(goal.definition)}\n\nProposed:\n${definition.objective}\n${criteriaText(definition)}`,
              { signal },
            ))
          )
            return result("Definition unchanged. Material changes require user approval.");
          if (token !== generation || signal?.aborted) return result("Definition change invalidated by updated requirements.");
        }
        save({ ...goal, definition, lastReview: undefined }, ctx);
        return result(`Goal definition saved.\n${criteriaText(definition)}`);
      }
      if (!goal.definition)
        return result("Define the objective and verification criteria with goal action define before proposing completion.");
      const currentAssistant = ctx.sessionManager
        .getBranch()
        .findLast(entry => entry.type === "message" && entry.message.role === "assistant");
      if (currentAssistant?.type === "message" && currentAssistant.message.role === "assistant") {
        const calls = currentAssistant.message.content.filter(part => part.type === "toolCall");
        if (calls.some(call => call.id === toolCallId) && calls.length !== 1)
          return result("Call goal propose_completion on its own, after all other tool results have arrived.");
      }
      const proposal = { summary: input.summary, evidence: input.evidence };
      const errors = coverageErrors(goal.definition, proposal);
      if (errors.length)
        return result(
          `Proposal must cover each saved criterion exactly once:\n${errors.join("\n")}\n\nSaved criteria:\n${criteriaText(goal.definition)}`,
        );
      if (ctx.hasPendingMessages())
        return result(`Handle the pending messages before proposing completion.

${goalReminder(goal)}`);
      const tasks = openTodos(ctx.sessionManager.getBranch());
      if (tasks.length)
        return result(`Resolve these open TODO items before proposing completion:\n${todoText(tasks)}\n\n${goalReminder(goal)}`);
      const config = readSettings(pi, goalSettings, ctx).judge;
      let review: Review = { result: { outcome: "disabled" }, packetChars: 0, omissions: [] };
      if (config.enabled && goal.reviews < 2) {
        const controller = new AbortController();
        let combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        const selected = resolveJudgeModel(config.model, ctx);
        const model = selected ? `${selected.provider}/${selected.id}` : config.model || undefined;
        save({ ...goal, phase: { kind: "reviewing", proposal, model } }, ctx);
        let token = generation;
        running = controller;
        onUpdate?.(result("Reviewing completion proposal."));
        let judged: JudgeResult;
        let tracked: TrackedRun | undefined;
        let display: ReturnType<typeof createJudgeDisplay> | undefined;
        try {
          if (!selected) throw new Error("Configure goal.judge.model with an available, unambiguous provider/model ID.");
          const packet = await packetFor({
            goal: { ...goal, definition: goal.definition! },
            proposal,
            cwd: ctx.cwd,
            branch: ctx.sessionManager.getBranch(),
            maxChars: config.maxPacketChars,
            signal: combined,
          });
          review = { ...review, packetChars: packet.chars, omissions: packet.omissions };
          combined.throwIfAborted();
          if (token !== generation) throw new Error("Proposal invalidated by updated user requirements.");
          if (packet.fits) {
            display = createJudgeDisplay({
              cwd: ctx.cwd,
              packet: packet.text,
              model: selected,
              update: activity => tracked?.update(activity),
            });
            const tracking = requestSubagentTracking(pi.events);
            if (!tracking) throw new Error("Goal judge requires the subagents extension for its display.");
            tracked = tracking.track({
              label: "Goal judge",
              definition: "goal-judge",
              task: "Review the current goal completion proposal.",
              cwd: ctx.cwd,
              activity: display.activity(),
              transcript: display.transcript,
            });
            combined = AbortSignal.any([combined, tracked.signal]);
            combined.throwIfAborted();
            debit("review");
            save(
              {
                ...goal,
                reviews: goal.reviews + 1,
                phase: { kind: "reviewing", proposal, model, packetChars: packet.chars, omissions: packet.omissions },
              },
              ctx,
            );
            token = generation;
            judged = await judge({
              ctx,
              modelReference: config.model,
              reasoning: config.reasoning,
              packet: packet.text,
              signal: combined,
              criterionCount: goal.definition!.verification.length,
              onEvent: event => display?.observe(event),
            });
          } else judged = { outcome: "no_verdict", reason: "Requirements and proposal exceed the judge packet limit.", model };
          if (combined.aborted)
            judged = { outcome: "no_verdict", reason: "Goal review interrupted.", model: judged.model, usage: judged.usage };
        } catch (error) {
          judged = {
            outcome: "no_verdict",
            reason: combined.aborted
              ? "Goal review interrupted."
              : `Goal review error: ${error instanceof Error ? error.message : String(error)}`,
            model,
          };
        } finally {
          if (running === controller) running = undefined;
        }
        const trackedText = reviewText({ ...review, result: judged });
        display?.finish(trackedText, judged.outcome === "no_verdict");
        tracked?.finish(judged.outcome === "verdict" ? { state: "done", result: trackedText } : { state: "failed", error: trackedText });
        if (token !== generation)
          return {
            ...result("The completion proposal was invalidated by updated user requirements.", undefined, true),
            usage: judged.usage,
          };
        review.result = judged;
        if (
          judged.outcome === "verdict" &&
          (judged.verdict.verdict === "fail" || judged.verdict.verdict === "unverified") &&
          !goal.revisionUsed &&
          goal.reviews < 2
        ) {
          debit("revision");
          save({ ...goal, lastReview: review, revisionUsed: true, phase: { kind: "active" } }, ctx);
          return {
            ...result(
              `Address this specific gap, then propose completion again against ALL saved criteria.\n${reviewText(review)}\n\n${goalReminder(goal)}`,
            ),
            usage: judged.usage,
          };
        }
      } else if (config.enabled) review.result = { outcome: "no_verdict", reason: "The goal's two-review limit has been reached." };
      save({ ...goal, lastReview: review, phase: { kind: "completed", proposal, review } }, ctx);
      return {
        ...result(
          `Goal ${phaseLabel(goal!)}.${review.result.outcome === "disabled" ? " Review off." : ""} Stop here.`,
          `Goal ${phaseLabel(goal!)}\n${inline(goal!.originalRequest)}\n${reviewText(review)}\n\n${proposal.summary}`,
          true,
        ),
        ...(review.result.outcome !== "disabled" ? { usage: review.result.usage } : {}),
      };
    },
    renderCall: (args, theme) => new Text(theme.fg("toolTitle", `Goal · ${inline(args.action)}`), 0, 0),
    renderResult: (result, { expanded, isPartial }, theme) => {
      const text = result.details?.display ?? textOf(result.content, "\n");
      return new Text(theme.fg(isPartial ? "muted" : "text", multiline(expanded ? text : text.split("\n").slice(0, 3).join("\n"))), 0, 0);
    },
  });
}

export default function (pi: ExtensionAPI) {
  installGoalMode(pi);
}
