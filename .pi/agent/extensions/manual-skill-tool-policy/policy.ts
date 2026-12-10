import { isDeepStrictEqual } from "node:util";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { TAKE_APPROVAL, type ApprovalRequest } from "./api.ts";
import { matches, type Policy, type Rule } from "./config.ts";

export const registerPolicy = (pi: ExtensionAPI, { read, allowManualInput }: { read(cwd: string): Policy; allowManualInput: boolean }) => {
  let policy: Policy = { rules: [] };
  const approvals = new Map<string, { tool: string; input: Record<string, unknown> }>();
  const remaining = new Map<Rule, number>();
  let submissions = new WeakMap<ImageContent[], { skill: string; header: string }>();
  const reset = () => {
    approvals.clear();
    remaining.clear();
  };
  const resetSession = () => {
    reset();
    submissions = new WeakMap();
  };
  pi.on("session_start", (_event, ctx) => {
    resetSession();
    policy = read(ctx.cwd);
    if (policy.error) ctx.ui.notify(`Manual skill tool policy: ${policy.error}`, "error");
  });
  pi.on("session_shutdown", resetSession);
  pi.on("agent_settled", reset);

  if (allowManualInput) {
    pi.on("input", (event, ctx) => {
      const skill = /^\/skill:([^ ]+)(?: |$)/.exec(event.text)?.[1];
      const grants = skill && event.source !== "extension" && policy.rules?.some(rule => rule.allowFrom.skills.includes(skill));
      if (grants && (!ctx.isIdle() || event.streamingBehavior !== undefined)) {
        ctx.ui.notify(`Wait until Pi is idle, then run /skill:${skill}.`, "warning");
        return { action: "handled" };
      }
      // A later prompt (including steering) doesn't inherit the current prompt's unused grants.
      remaining.clear();
      if (!grants) return;
      const command = pi.getCommands().find(command => command.source === "skill" && command.name === `skill:${skill}`);
      if (!command) return;
      // Pi forwards this array unchanged to before_agent_start, even with no images attached.
      // Use its identity to tie the grant to this submission without adding anything to the prompt.
      const images = [...(event.images ?? [])];
      submissions.set(images, { skill, header: `<skill name="${skill}" location="${command.sourceInfo.path}">\n` });
      return { action: "transform", text: event.text, images };
    });
    pi.on("before_agent_start", event => {
      remaining.clear();
      if (event.messageType !== "user" || !event.images) return;
      const submission = submissions.get(event.images);
      submissions.delete(event.images);
      if (!submission || !event.prompt.startsWith(submission.header)) return;
      for (const rule of policy.rules ?? []) {
        if (rule.allowFrom.skills.includes(submission.skill)) remaining.set(rule, rule.allowFrom.maxCalls);
      }
    });
  }

  pi.on("tool_call", (event, ctx) => {
    if (!policy.rules) return { block: true, reason: "Fix manualSkillToolPolicy in user settings before calling tools." };
    const rule = policy.rules.find(rule => matches(rule, event.toolName, event.input));
    if (!rule) return;
    // Preparation can fail after before_agent_start without emitting agent_settled.
    const count = ctx.isIdle() ? 0 : (remaining.get(rule) ?? 0);
    if (count < 1) {
      if (!allowManualInput) return { block: true, reason: `This ${event.toolName} call requires manual approval in the root session.` };
      const commands = rule.allowFrom.skills.map(skill => `/skill:${skill}`).join(" or ");
      return { block: true, reason: `No manual approval remaining for this ${event.toolName} call. Run ${commands} to allow it.` };
    }
    remaining.set(rule, count - 1);
    approvals.set(event.toolCallId, { tool: event.toolName, input: structuredClone(event.input) });
  });
  pi.on("tool_execution_end", event => {
    approvals.delete(event.toolCallId);
  });
  pi.events.on(TAKE_APPROVAL, data => {
    const request = data as ApprovalRequest;
    const approval = approvals.get(request.callId);
    if (!approval) return;
    approvals.delete(request.callId);
    if (approval.tool === request.tool && isDeepStrictEqual(approval.input, request.input)) request.approve();
  });
};
