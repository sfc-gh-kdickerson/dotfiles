import { readFileSync } from "node:fs";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Message,
  Model,
  ThinkingLevel,
  ToolCall,
  ToolResultMessage,
  Usage,
} from "@earendil-works/pi-ai";
import { parseFrontmatter, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { EvidenceQuery, EvidenceReader } from "./packet.ts";

const targetSchema = Type.Union([Type.Integer({ minimum: 1 }), Type.Literal("original_request")], {
  description: "The 1-based saved criterion number, or original_request for a requirement from the user",
});
const reasonSchema = Type.String({
  pattern: "\\S",
  maxLength: 1200,
  description: "The evidence supporting a pass or showing an unmet requirement",
});
const neededSchema = Type.String({
  pattern: "\\S",
  maxLength: 1200,
  description: "The evidence needed to check an unverified requirement",
});
const questionSchema = Type.String({ pattern: "\\S", maxLength: 1200, description: "The question the user needs to answer" });
const closed = { additionalProperties: false };

export const verdictSchema = Type.Union([
  Type.Object({ verdict: Type.Literal("pass"), reason: reasonSchema }, closed),
  Type.Object({ verdict: Type.Literal("fail"), target: targetSchema, reason: reasonSchema }, closed),
  Type.Object({ verdict: Type.Literal("unverified"), target: targetSchema, needed: neededSchema }, closed),
  Type.Object({ verdict: Type.Literal("ask"), question: questionSchema }, closed),
]);
export type VerdictTarget = Static<typeof targetSchema>;
export type GoalVerdict = Static<typeof verdictSchema>;
type ReviewActivity = { rounds: number; reads: { query: EvidenceQuery; chars: number; isError: boolean }[]; durationMs: number };
export type JudgeResult = (
  { outcome: "verdict"; verdict: GoalVerdict; model: string } | { outcome: "no_verdict"; reason: string; model?: string }
) & { usage?: Usage; activity?: ReviewActivity };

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

const evidenceTool = {
  name: "read_evidence",
  description:
    "Read a cited file, tracked diff, or captured tool result. Use an exact ref from the proposal. External files must be cited by absolute path and are read only on demand. Optional startLine and endLine select a 1-based range of at most 200 lines; for a file ref with cited line numbers, the requested range must stay within those lines.",
  parameters: Type.Object(
    {
      ref: Type.String({ minLength: 1, maxLength: 1000 }),
      startLine: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
      endLine: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    },
    closed,
  ),
};
const maxReads = 3;
const maxRounds = maxReads + 1;
const reviewTimeoutMs = 60_000;

type JudgeAction = { call: ToolCall; query: EvidenceQuery; reader: EvidenceReader } | { verdict: GoalVerdict } | { error: string };

const judgeAction = (response: AssistantMessage, reader: EvidenceReader | undefined, criterionCount: number): JudgeAction => {
  const calls = response.content.filter(part => part.type === "toolCall");
  const call = calls[0];
  if (!call || calls.length !== 1 || call.namespace !== undefined) {
    return {
      error: reader
        ? "The goal judge did not submit exactly one verdict call or one permitted evidence read."
        : "The goal judge did not submit exactly one verdict call.",
    };
  }
  const args = call.arguments;
  if (call.name === evidenceTool.name && reader) {
    if (
      call.argumentsError !== undefined ||
      !Value.Check(evidenceTool.parameters, args) ||
      (args.startLine === undefined) !== (args.endLine === undefined)
    )
      return { error: "The goal judge submitted invalid evidence read arguments." };
    const query: EvidenceQuery =
      args.startLine !== undefined && args.endLine !== undefined
        ? { ref: args.ref, startLine: args.startLine, endLine: args.endLine }
        : { ref: args.ref };
    return { call, query, reader };
  }
  if (call.name !== verdictTool.name) return { error: "The goal judge did not submit exactly one verdict call." };
  if (
    call.argumentsError !== undefined ||
    !Value.Check(verdictSchema, args) ||
    ("target" in args && typeof args.target === "number" && !(args.target <= criterionCount))
  )
    return { error: "The goal judge submitted invalid verdict arguments." };
  return { verdict: args };
};

const addUsage = (a: Usage | undefined, b: Usage): Usage => {
  if (!a) return b;
  const optionalSum = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    totalTokens: a.totalTokens + b.totalTokens,
    reasoning: optionalSum(a.reasoning, b.reasoning),
    imageOutput: optionalSum(a.imageOutput, b.imageOutput),
    cacheWrite1h: optionalSum(a.cacheWrite1h, b.cacheWrite1h),
    cost: {
      input: a.cost.input + b.cost.input,
      output: a.cost.output + b.cost.output,
      cacheRead: a.cost.cacheRead + b.cost.cacheRead,
      cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
      total: a.cost.total + b.cost.total,
      totalFromProvider: a.cost.totalFromProvider && b.cost.totalFromProvider,
    },
  };
};

// Don't accept a late response even if a provider or local I/O doesn't stop promptly.
const untilAborted = async <T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> => {
  signal.throwIfAborted();
  let aborted: () => void;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        aborted = () => reject(signal.reason);
        signal.addEventListener("abort", aborted, { once: true });
      }),
      run(),
    ]);
  } finally {
    signal.removeEventListener("abort", aborted!);
  }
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
    readEvidence,
    onEvent,
    onToolStart,
    onToolResult,
  }: {
    ctx: ExtensionContext;
    modelReference: string;
    packet: string;
    signal?: AbortSignal;
    criterionCount: number;
    reasoning?: ThinkingLevel | "off";
    readEvidence?: EvidenceReader;
    onEvent?: (event: AssistantMessageEvent) => void;
    onToolStart?: (call: ToolCall) => void;
    onToolResult?: (message: ToolResultMessage) => void;
  },
  completeSimple: CompleteSimple = async (model, context, options) => {
    const stream = ctx.modelRegistry.streamSimple(model, context, options);
    for await (const event of stream) {
      if (!options?.signal?.aborted && event.type !== "done" && event.type !== "error") onEvent?.(event);
    }
    return stream.result();
  },
): Promise<JudgeResult> => {
  if (signal?.aborted) return { outcome: "no_verdict", reason: interrupted };
  const timeout = AbortSignal.timeout(reviewTimeoutMs);
  const reviewSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const started = performance.now();
  let model: string | undefined;
  let usage: Usage | undefined;
  let rounds = 0;
  const reads: ReviewActivity["reads"] = [];
  const activity = () => (readEvidence ? { activity: { rounds, reads, durationMs: Math.round(performance.now() - started) } } : {});
  const noVerdict = (reason: string): JudgeResult => ({ outcome: "no_verdict", model, usage, reason, ...activity() });
  const abortReason = () => (timeout.aborted && !signal?.aborted ? "The goal judge reached its 60-second time limit." : interrupted);
  try {
    const resolved = findJudgeModel(modelReference, ctx);
    if ("reason" in resolved) return { outcome: "no_verdict", ...resolved };
    const { selected } = resolved;
    model = modelName(selected);

    const responsesApi =
      selected.api === "openai-responses" || selected.api === "openai-codex-responses" || selected.api === "azure-openai-responses";
    const systemPrompt = loadPrompt();
    const messages: Message[] = [{ role: "user", content: packet, timestamp: Date.now() }];
    let correction: string | undefined;
    while (true) {
      const reader = !correction && reads.length < maxReads ? readEvidence : undefined;
      const prompt = correction
        ? `${systemPrompt}\n\nThe previous response was rejected: ${correction} This is the final round. Call submit_goal_verdict exactly once. If the available evidence is insufficient, submit an unverified verdict.`
        : systemPrompt;
      rounds++;
      const response = await untilAborted(reviewSignal, () =>
        completeSimple(
          selected,
          { systemPrompt: prompt, messages: [...messages], tools: reader ? [verdictTool, evidenceTool] : [verdictTool] },
          {
            signal: reviewSignal,
            reasoning: selected.reasoning && reasoning !== "off" ? reasoning : undefined,
            maxRetries: 0,
            maxTokens: Math.min(selected.maxTokens, 4096),
            transport: "sse",
            cacheRetention: "none",
            onPayload: responsesApi
              ? payload => {
                  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid Responses payload.");
                  return {
                    ...payload,
                    tool_choice: reader ? "required" : { type: "function", name: verdictTool.name },
                    parallel_tool_calls: false,
                  };
                }
              : undefined,
          },
        ),
      );
      usage = addUsage(usage, response.usage);
      const { stopReason, errorMessage } = response;
      if (reviewSignal.aborted) return noVerdict(abortReason());
      if (stopReason !== "pending")
        onEvent?.(
          stopReason === "error" || stopReason === "aborted"
            ? { type: "error", reason: stopReason, error: response }
            : { type: "done", reason: stopReason, message: response },
        );
      if (stopReason === "aborted") return noVerdict(interrupted);
      if (stopReason === "error") return noVerdict(errorMessage || "The goal judge request failed.");
      if (stopReason !== "stop" && stopReason !== "toolUse") return noVerdict("The goal judge did not finish its response.");

      const action = judgeAction(response, reader, criterionCount);
      if ("error" in action) {
        if (correction || rounds >= maxRounds) return noVerdict(`No valid verdict after the final attempt. ${action.error}`);
        // Retry from the accepted evidence history, not the rejected tool calls.
        correction = action.error;
        continue;
      }
      if ("verdict" in action) return { outcome: "verdict", verdict: action.verdict, model, usage, ...activity() };
      const { call, query } = action;
      onToolStart?.(call);
      let text: string;
      let isError = false;
      try {
        text = await untilAborted(reviewSignal, () => action.reader(query, reviewSignal));
        reviewSignal.throwIfAborted();
      } catch (error) {
        if (reviewSignal.aborted) {
          reads.push({ query, chars: 0, isError: true });
          return noVerdict(abortReason());
        }
        text = JSON.stringify({ error: error instanceof Error ? error.message.slice(0, 400) : "Evidence unavailable." });
        isError = true;
      }
      reads.push({ query, chars: text.length, isError });
      const result: ToolResultMessage = {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text }],
        isError,
        timestamp: Date.now(),
      };
      onToolResult?.(result);
      messages.push(response, result);
    }
  } catch (error) {
    if (reviewSignal.aborted) return noVerdict(abortReason());
    return noVerdict(
      error instanceof Error && error.name === "AbortError"
        ? interrupted
        : error instanceof Error && error.message
          ? error.message
          : "The goal judge request failed.",
    );
  }
};
