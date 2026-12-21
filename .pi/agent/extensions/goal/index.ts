import { randomUUID } from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { onQueuedUserInput } from "../composer/api.ts";
import { readSettings } from "../lib/settings.ts";
import { inline, multiline, textOf } from "../lib/text.ts";
import { publishToolPresentation } from "../quiet-transcript/api.ts";
import { requestSubagentTracking, type TrackedRun } from "../subagents/tracking.ts";
import { dockGoal } from "../composer-layout/roles.ts";
import { setComposerWidget } from "../composer-layout/api.ts";
import { goalSettings } from "./config.ts";
import { hasRunningWork, openTodos, todoText } from "./activity.ts";
import { requestJudge, resolveJudgeModel, type JudgeResult } from "./judge.ts";
import { createJudgeDisplay } from "./judge-display.ts";
import { buildPacket, evidenceReader } from "./packet.ts";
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
import {
  expandedProposalText,
  goalReceipt,
  phaseLabel,
  receiptText,
  renderGoal,
  renderVerdict,
  reviewText,
  type VerdictEntry,
} from "./view.ts";

const VERDICT = "goal-verdict";
type ToolDetails = { display: string; verification?: readonly string[]; transcriptReceipt?: true };
type Dependencies = { judge: typeof requestJudge; packet: typeof buildPacket };

/** Goal state is durable; reminders enter the conversation only at idle boundaries. */
export function installGoalMode(pi: ExtensionAPI, dependencies: Partial<Dependencies> = {}) {
  const judge = dependencies.judge ?? requestJudge;
  const packetFor = dependencies.packet ?? buildPacket;
  let goal: Goal | null = null;
  let generation = 0;
  let running: AbortController | undefined;
  let idleReminderSent = false;
  const widget = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    if (!goal) setComposerWidget(pi.events, ctx, "goal", undefined);
    else if (ctx.mode === "tui")
      setComposerWidget(pi.events, ctx, "goal", (tui, theme) => ({
        [dockGoal]: true as const,
        render: width => (goal ? renderGoal(goal, width, theme, Math.floor(tui.terminal.rows / 3)) : []),
        invalidate() {},
      }));
    else
      setComposerWidget(pi.events, ctx, "goal", [
        `Goal · ${inline(goal.definition?.objective ?? goal.originalRequest)} · ${phaseLabel(goal)}`,
      ]);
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
  const clearCompleted = (ctx: ExtensionContext) => {
    if (goal?.phase.kind !== "completed") return;
    goal = null;
    generation++;
    pi.appendEntry(STATE, { version: 1, goal: null } satisfies Snapshot);
    widget(ctx);
  };
  const invalidate = (ctx: ExtensionContext) => {
    if (!goal) return;
    if (goal.phase.kind === "completed") {
      clearCompleted(ctx);
      return;
    }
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
  pi.registerEntryRenderer<VerdictEntry>(VERDICT, ({ data }, { expanded }, theme) => data && renderVerdict(data, expanded, theme));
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
    if (ctx.hasUI) setComposerWidget(pi.events, ctx, "goal", undefined);
  });
  pi.on("input", (event, ctx) => {
    if (event.source !== "extension" && event.text.trim()) invalidate(ctx);
  });
  pi.on("agent_settled", () => {
    idleReminderSent = false;
  });
  pi.on("agent_before_settle", (event, ctx) => {
    if (
      idleReminderSent ||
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
    idleReminderSent = true;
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

  publishToolPresentation(pi.events, "goal", {
    collapsedReceipt: ({ details, output, status }) => {
      if (status !== "ok" || (details as ToolDetails | undefined)?.transcriptReceipt) return undefined;
      const line = output.split(/\r?\n/, 1)[0] ?? "";
      const match = line.match(
        /^Goal receipt: (Verified|Failed|Unverified) · target: (.*?) · model: (.*?) · review: (.*?) · (reason|needed): (.*)$/,
      );
      if (!match) return undefined;
      const [, verdict, target, model, review, detailLabel, detail] = match;
      if (target === "not reviewed") return inline(`${verdict} · ${detail}`);
      const criterion = /^criterion (\d+)/.exec(target!)?.[1];
      const shortTarget = criterion ? ` c${criterion}` : target === "original request" ? " · original request" : "";
      const shortModel = model!.split("/").at(-1);
      const round = /^\d+$/.test(review!) ? ` · ${review}/2` : "";
      return inline(`${verdict}${shortTarget} · ${shortModel}${round} · ${detailLabel}: ${detail}`);
    },
    expandedBody: ({ args, details, output, status }) => {
      if (status !== "ok") return undefined;
      const receipt = details as ToolDetails | undefined;
      return expandedProposalText(args, receipt?.display ?? output, receipt?.verification);
    },
  });

  pi.registerTool({
    name: "goal",
    label: "Goal",
    exposure: "model-only",
    defaultActive: true,
    executionMode: "sequential",
    description:
      "Define a goal started by the user with /goal, or propose its completion. Resolve open TODOs before proposing. Cite path:line-line (absolute for external files), diff:path, tool:toolCallId, or entry:sessionEntryId. References are never commands. Call propose_completion on its own. Only the optional judge verifies completion; without it completion is unverified.",
    promptSnippet: "Record goal criteria or submit completion evidence for optional verification",
    parameters: goalToolSchema,
    async execute(toolCallId, input, signal, onUpdate, ctx): Promise<AgentToolResult<ToolDetails>> {
      const result = (
        text: string,
        display = text,
        terminate = false,
        verification?: readonly string[],
        transcriptReceipt?: true,
      ): AgentToolResult<ToolDetails> => ({
        content: [{ type: "text", text }],
        details: { display, ...(verification ? { verification } : {}), ...(transcriptReceipt ? { transcriptReceipt } : {}) },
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
      const { verification } = goal.definition;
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
      let transcriptReceipt: true | undefined;
      let review: Review = { result: { outcome: "disabled" }, packetChars: 0, omissions: [] };
      if (config.enabled && goal.reviews < 2) {
        const reviewIndex = goal.reviews + 1;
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
          const branch = ctx.sessionManager.getBranch();
          const packet = await packetFor({
            goal: { ...goal, definition: goal.definition! },
            proposal,
            cwd: ctx.cwd,
            branch,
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
              label: `Goal judge · ${reviewIndex}/2 · ${model ?? "model unavailable"}`,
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
              readEvidence: evidenceReader({ proposal, cwd: ctx.cwd, branch }),
              onEvent: event => display?.observe(event),
              onToolStart: call => display?.toolStart(call),
              onToolResult: toolResult => display?.toolResult(toolResult),
            });
          } else judged = { outcome: "no_verdict", reason: "Requirements and proposal exceed the judge packet limit.", model };
          if (combined.aborted)
            judged = { outcome: "no_verdict", reason: "Goal review interrupted.", model: judged.model, usage: judged.usage, activity: judged.activity };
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
        if (goal.reviews === reviewIndex) {
          const detail = `${reviewText(review)}\n\n${proposal.summary}`;
          pi.appendEntry<VerdictEntry>(VERDICT, {
            receipt: goalReceipt(review, reviewIndex, verification),
            details: expandedProposalText(input, detail, verification) ?? detail,
          });
          transcriptReceipt = true;
        }
        if (
          judged.outcome === "verdict" &&
          (judged.verdict.verdict === "fail" || judged.verdict.verdict === "unverified") &&
          !goal.revisionUsed &&
          goal.reviews < 2
        ) {
          debit("revision");
          save({ ...goal, lastReview: review, revisionUsed: true, phase: { kind: "active" } }, ctx);
          const receipt = receiptText(goalReceipt(review, goal.reviews, verification));
          return {
            ...result(
              `${receipt}\n\nAddress this specific gap, then propose completion again against ALL saved criteria.\n${reviewText(review)}\n\n${goalReminder(goal)}`,
              undefined,
              false,
              verification,
              transcriptReceipt,
            ),
            usage: judged.usage,
          };
        }
      } else if (config.enabled) review.result = { outcome: "no_verdict", reason: "The goal's two-review limit has been reached." };
      save({ ...goal, lastReview: review, phase: { kind: "completed", proposal, review } }, ctx);
      const receipt = receiptText(goalReceipt(review, goal.reviews || undefined, verification));
      return {
        ...result(
          `${receipt}\n\nGoal ${phaseLabel(goal)}. Stop here.`,
          `Goal ${phaseLabel(goal)}\n${inline(goal.originalRequest)}\n${receipt}\n${reviewText(review)}\n\n${proposal.summary}`,
          true,
          verification,
          transcriptReceipt,
        ),
        ...(review.result.outcome !== "disabled" ? { usage: review.result.usage } : {}),
      };
    },
    renderCall: (args, theme) => new Text(theme.fg("toolTitle", `Goal · ${inline(args.action)}`), 0, 0),
    renderResult: (result, { expanded, isPartial }, theme, context) => {
      if (!expanded && result.details?.transcriptReceipt) return new Text("", 0, 0);
      const text = result.details?.display ?? textOf(result.content, "\n");
      const evidence =
        expanded && !isPartial && !context.isError ? expandedProposalText(context.args, text, result.details?.verification) : undefined;
      const display = expanded ? (evidence ?? text) : text.split("\n").slice(0, 3).join("\n");
      return new Text(theme.fg(isPartial ? "muted" : "text", multiline(display)), 0, 0);
    },
  });
}

export default function (pi: ExtensionAPI) {
  installGoalMode(pi);
}
