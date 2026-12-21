import { resolve } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { takeToolApproval } from "../manual-skill-tool-policy/api.ts";
import { findBlockedModel, type SubagentSettings } from "./config.ts";
import { snapshotChildContext, type ChildContext } from "./context.ts";
import { isThinking, THINKING, type Definition, type Denials } from "./definitions.ts";
import type { SubagentRuntime, ToolResponse } from "./run.ts";
import { singleLine } from "./text.ts";

const asResult = ({ text, id, error, data }: ToolResponse) => {
  if (error) throw new Error(text);
  return { content: [{ type: "text" as const, text }], details: id ? { id } : {}, structuredContent: data };
};
const runRef = { id: Type.String(), label: Type.String() };
const launched = Type.Object({ ...runRef, result: Type.Optional(Type.String({ description: "Final reply of a foreground run" })) });
const stopped = Type.Object(runRef);
const runState = Type.Object({ ...runRef, state: Type.String() });
const statusOutput = Type.Union([
  Type.Object({ runs: Type.Array(runState) }),
  Type.Object({ ...runState.properties, text: Type.String() }),
]);
const id = Type.String({ minLength: 1, description: "Opaque run ID returned by subagent" });
type LaunchSettings = Pick<SubagentSettings, "allowedModels" | "blockedModels" | "maxLiveRuns"> & {
  backendModels?: readonly string[];
  claimsBackend?(model: string): boolean;
};

export const registerSubagentTools = (
  pi: ExtensionAPI,
  scope: {
    runtime(): SubagentRuntime<ChildContext>;
    definitions(): ReadonlyMap<string, Definition>;
    parentId?: string;
    deny?: Denials;
    canLaunch: boolean;
    settings: LaunchSettings;
    ask?: (question: string, context?: string, signal?: AbortSignal) => Promise<string>;
  },
) => {
  const allowed = (name: string) => !scope.deny?.tools.includes(name);
  const canLaunch = scope.canLaunch && allowed("subagent");
  const registerLaunch = ({ allowedModels, blockedModels, maxLiveRuns, backendModels = [], claimsBackend }: LaunchSettings) => {
    if (!canLaunch) return;
    const choices = [
      ...allowedModels.filter(model => !claimsBackend?.(model) && !findBlockedModel(model, blockedModels)),
      ...backendModels,
    ];
    const guidance = "Optional. Leave unset unless the task has a clear reason to use a different model.";
    const external = backendModels.length ? ` Enabled external models: ${backendModels.join(", ")}.` : "";
    const model = !allowedModels.length
      ? Type.String({ description: `${guidance} Use provider/model or a unique model ID.${external}` })
      : choices.length
        ? Type.String({ enum: choices, description: guidance })
        : undefined;
    pi.registerTool({
      name: "subagent",
      label: "Subagent",
      description:
        "Assign a task to a subagent. Work directly on routine tasks. Delegate when independent work can run in parallel, a review benefits from a second perspective, or the user asks for it. Prefer one subagent; use more only for distinct assignments. Reuse an existing subagent for follow-ups with subagent_message. Runs default to background, including nested runs. Depth-1 subagents may delegate; depth-2 subagents cannot." +
        ` At most ${maxLiveRuns} runs can be live at once across the session, including nested runs; a launch past that fails.`,
      outputSchema: launched,
      parameters: Type.Object({
        task: Type.String({
          minLength: 1,
          description: "Assignment and all context the subagent needs; it will not see this conversation",
        }),
        label: Type.String({ minLength: 1, description: "Short display label, not sent to the child" }),
        definition: Type.Optional(Type.String({ description: "Subagent definition name; defaults to delegate" })),
        ...(model ? { model: Type.Optional(model) } : {}),
        thinking: Type.Optional(Type.Union(THINKING.map(level => Type.Literal(level)))),
        cwd: Type.Optional(Type.String({ description: "Working directory relative to this session or absolute" })),
        background: Type.Optional(Type.Boolean()),
      }),
      async execute(call, params, signal, _update, ctx) {
        const approved = scope.parentId === undefined && takeToolApproval(pi.events, "subagent", call, params);
        const { model, thinking } = params;
        if (model !== undefined && typeof model !== "string") throw new Error("Invalid model override");
        if (thinking !== undefined && !isThinking(thinking)) throw new Error("Unknown thinking level");
        const context = snapshotChildContext(ctx);
        return asResult(
          await scope
            .runtime()
            .launch(
              { ...params, model, thinking, cwd: resolve(context.cwd, params.cwd ?? ".") },
              { context, parentId: scope.parentId, deny: scope.deny, approved },
              signal,
            ),
        );
      },
    });
  };
  if (canLaunch) {
    registerLaunch(scope.settings);
    pi.on("before_agent_start", event => {
      const definitions = [...scope.definitions().values()].filter(def => !def.hidden);
      if (definitions.length) {
        event.systemPromptOptions.sections.subagent_definitions = `Available subagents:\n${definitions.map(def => `- ${def.name}: ${singleLine(def.description)}`).join("\n")}`;
      } else {
        delete event.systemPromptOptions.sections.subagent_definitions;
      }
    });
  }
  if (scope.canLaunch && allowed("subagent_message")) {
    pi.registerTool({
      name: "subagent_message",
      label: "Subagent message",
      description: "Steer one of your running subagents or resume a completed run in its original context.",
      outputSchema: launched,
      parameters: Type.Object({ id, message: Type.String({ minLength: 1 }) }),
      async execute(_call, params, signal, _update, ctx) {
        return asResult(await scope.runtime().message(params.id, params.message, scope.parentId, signal, snapshotChildContext(ctx)));
      },
    });
  }
  if (scope.canLaunch && allowed("subagent_status")) {
    pi.registerTool({
      name: "subagent_status",
      label: "Subagent status",
      description:
        "Inspect one of your subagent runs without interrupting it. Shows the current state, active tools and their elapsed time, and the last observed progress. Omit id to list your live runs (run ID, label, state). Check on demand when a run takes longer than expected; do not repeatedly poll.",
      outputSchema: statusOutput,
      parameters: Type.Object({
        id: Type.Optional(Type.String({ minLength: 1, description: "Opaque run ID returned by subagent; omit to list your live runs" })),
        includeOutput: Type.Optional(
          Type.Boolean({ description: "Include a short preview of the most recent observed output; defaults to false" }),
        ),
        includeActions: Type.Optional(
          Type.Boolean({
            description: "Include the run's latest tool calls, one line each with whether they succeeded; defaults to false",
          }),
        ),
      }),
      async execute(_call, params) {
        const runtime = scope.runtime();
        if (params.id === undefined) return asResult(runtime.list(scope.parentId));
        return asResult(runtime.status(params.id, params.includeOutput, scope.parentId, params.includeActions));
      },
    });
  }
  if (scope.canLaunch && allowed("subagent_stop")) {
    pi.registerTool({
      name: "subagent_stop",
      label: "Subagent stop",
      description: "Stop one of your active subagents and all its descendants.",
      outputSchema: stopped,
      parameters: Type.Object({ id }),
      async execute(_call, params) {
        return asResult(scope.runtime().stop(params.id, scope.parentId));
      },
    });
  }
  if (scope.parentId === undefined && allowed("subagent_reply")) {
    pi.registerTool({
      name: "subagent_reply",
      label: "Subagent reply",
      description: "Answer a subagent's pending supervisor question. Ask the user first when the choice is theirs.",
      parameters: Type.Object({ questionId: Type.String({ minLength: 1 }), answer: Type.String({ minLength: 1 }) }),
      async execute(_call, params) {
        return asResult(scope.runtime().reply(params.questionId, params.answer));
      },
    });
  }
  const ask = scope.ask;
  if (ask && allowed("contact_supervisor")) {
    pi.registerTool({
      name: "contact_supervisor",
      label: "Contact supervisor",
      description: "Ask the root session for a decision and wait for a reply. Unavailable while the root waits on a foreground subagent.",
      parameters: Type.Object({ question: Type.String({ minLength: 1 }), context: Type.Optional(Type.String()) }),
      async execute(_call, params, signal) {
        return asResult({ text: await ask(params.question, params.context, signal) });
      },
    });
  }
  return registerLaunch;
};
