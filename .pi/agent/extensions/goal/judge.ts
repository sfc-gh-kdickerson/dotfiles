import { readFileSync } from "node:fs";
import type { Api, AssistantMessage, AssistantMessageEvent, Model, ThinkingLevel, Usage } from "@earendil-works/pi-ai";
import { parseFrontmatter, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const targetSchema = Type.Union([Type.Integer({ minimum: 1 }), Type.Literal("original_request")], {
  description: "The 1-based saved criterion number, or original_request for a requirement from the user",
});
const reasonSchema = Type.String({ pattern: "\\S", description: "The evidence supporting a pass or showing an unmet requirement" });
const neededSchema = Type.String({ pattern: "\\S", description: "The evidence needed to check an unverified requirement" });
const questionSchema = Type.String({ pattern: "\\S", description: "The question the user needs to answer" });
const closed = { additionalProperties: false };

export const verdictSchema = Type.Union([
  Type.Object({ verdict: Type.Literal("pass"), reason: reasonSchema }, closed),
  Type.Object({ verdict: Type.Literal("fail"), target: targetSchema, reason: reasonSchema }, closed),
  Type.Object({ verdict: Type.Literal("unverified"), target: targetSchema, needed: neededSchema }, closed),
  Type.Object({ verdict: Type.Literal("ask"), question: questionSchema }, closed),
]);
export type VerdictTarget = Static<typeof targetSchema>;
export type GoalVerdict = Static<typeof verdictSchema>;
export type JudgeResult =
  | { outcome: "verdict"; verdict: GoalVerdict; model: string; usage?: Usage }
  | { outcome: "no_verdict"; reason: string; model?: string; usage?: Usage };

const verdictTool = {
  name: "submit_goal_verdict",
  description: "Submit the verdict on the current goal completion proposal.",
  // Function declarations use a root object; verdictSchema enforces the exact fields for each verdict.
  parameters: Type.Object(
    {
      verdict: Type.Enum(["pass", "fail", "unverified", "ask"]),
      target: Type.Optional(targetSchema),
      reason: Type.Optional(reasonSchema),
      needed: Type.Optional(neededSchema),
      question: Type.Optional(questionSchema),
    },
    closed,
  ),
};

const loadPrompt = () => {
  const { body } = parseFrontmatter(readFileSync(new URL("./judge.md", import.meta.url), "utf8"));
  const prompt = body.trim();
  if (!prompt) throw new Error("The bundled judge prompt is empty.");
  return prompt;
};

const modelName = (model: Model<Api>) => `${model.provider}/${model.id}`;

const findJudgeModel = (modelReference: string, ctx: ExtensionContext): { selected: Model<Api> } | { reason: string; model?: string } => {
  const reference = modelReference.trim();
  if (!reference) return { reason: "No goal judge model is configured." };
  const registry = ctx.modelRegistry;
  const models = registry.getAll();
  const qualified = models.find(candidate => modelName(candidate) === reference);
  const matches = qualified ? [qualified] : models.filter(candidate => candidate.id === reference);
  if (matches.length > 1) return { reason: `Goal judge model ${reference} is ambiguous; use provider/model.` };
  const selected = matches[0];
  if (!selected) return { reason: `Goal judge model ${reference} was not found.` };
  const model = modelName(selected);
  if (selected.api === "pi-virtual") return { model, reason: "The goal judge requires a model that does not route requests." };
  if (!registry.getAvailable().some(candidate => modelName(candidate) === model)) {
    return { model, reason: `Goal judge model ${model} is unavailable.` };
  }
  return { selected };
};

export const resolveJudgeModel = (modelReference: string, ctx: ExtensionContext): Model<Api> | undefined => {
  const resolved = findJudgeModel(modelReference, ctx);
  return "selected" in resolved ? resolved.selected : undefined;
};

const interrupted = "The goal judge request was interrupted.";
type CompleteSimple = (...args: Parameters<ExtensionContext["modelRegistry"]["streamSimple"]>) => Promise<AssistantMessage>;

export const requestJudge = async (
  {
    ctx,
    modelReference,
    packet,
    signal = ctx.signal,
    criterionCount,
    reasoning = "low",
    onEvent,
  }: {
    ctx: ExtensionContext;
    modelReference: string;
    packet: string;
    signal?: AbortSignal;
    criterionCount: number;
    reasoning?: ThinkingLevel | "off";
    onEvent?: (event: AssistantMessageEvent) => void;
  },
  completeSimple: CompleteSimple = async (model, context, options) => {
    const stream = ctx.modelRegistry.streamSimple(model, context, options);
    for await (const event of stream) if (event.type !== "done" && event.type !== "error") onEvent?.(event);
    return stream.result();
  },
): Promise<JudgeResult> => {
  if (signal?.aborted) return { outcome: "no_verdict", reason: interrupted };
  let model: string | undefined;
  try {
    const resolved = findJudgeModel(modelReference, ctx);
    if ("reason" in resolved) return { outcome: "no_verdict", ...resolved };
    const { selected } = resolved;
    model = modelName(selected);

    const responsesApi =
      selected.api === "openai-responses" || selected.api === "openai-codex-responses" || selected.api === "azure-openai-responses";
    const response = await completeSimple(
      selected,
      {
        systemPrompt: loadPrompt(),
        messages: [{ role: "user", content: packet, timestamp: Date.now() }],
        tools: [verdictTool],
      },
      {
        signal,
        reasoning: selected.reasoning && reasoning !== "off" ? reasoning : undefined,
        maxRetries: 0,
        transport: "sse",
        cacheRetention: "none",
        onPayload: responsesApi
          ? payload => {
              if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid Responses payload.");
              return { ...payload, tool_choice: { type: "function", name: verdictTool.name }, parallel_tool_calls: false };
            }
          : undefined,
      },
    );
    const { stopReason, errorMessage, usage } = response;
    if (stopReason !== "pending")
      onEvent?.(
        stopReason === "error" || stopReason === "aborted"
          ? { type: "error", reason: stopReason, error: response }
          : { type: "done", reason: stopReason, message: response },
      );
    const noVerdict = (reason: string): JudgeResult => ({ outcome: "no_verdict", model, usage, reason });
    if (signal?.aborted || stopReason === "aborted") return noVerdict(interrupted);
    if (stopReason === "error") return noVerdict(errorMessage || "The goal judge request failed.");
    if (stopReason !== "stop" && stopReason !== "toolUse") return noVerdict("The goal judge did not finish its response.");

    const calls = response.content.filter(part => part.type === "toolCall");
    const call = calls[0];
    if (!call || calls.length !== 1 || call.name !== verdictTool.name || call.namespace !== undefined) {
      return noVerdict("The goal judge did not submit exactly one verdict call.");
    }
    const verdict = call.arguments;
    if (
      call.argumentsError !== undefined ||
      !Value.Check(verdictSchema, verdict) ||
      ("target" in verdict && typeof verdict.target === "number" && !(verdict.target <= criterionCount))
    ) {
      return noVerdict("The goal judge submitted invalid verdict arguments.");
    }
    return { outcome: "verdict", verdict, model, usage };
  } catch (error) {
    const reason =
      signal?.aborted || (error instanceof Error && error.name === "AbortError")
        ? interrupted
        : error instanceof Error && error.message
          ? error.message
          : "The goal judge request failed.";
    return { outcome: "no_verdict", model, reason };
  }
};
