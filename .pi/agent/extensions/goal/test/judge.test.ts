import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type Model,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { streamSimple as anthropicStream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { parseFrontmatter, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { requestJudge, resolveJudgeModel, type GoalVerdict, type JudgeResult } from "../judge.ts";

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { input: 20, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 28, cost: { ...cost, total: 0 } };
const judgeModel: Model<Api> = {
  api: "openai-responses",
  provider: "example",
  id: "judge",
  name: "Judge",
  baseUrl: "https://example.test",
  reasoning: false,
  input: ["text"],
  cost,
  contextWindow: 128_000,
  maxTokens: 4096,
};
const modelReference = "example/judge";
const packet = "Original user request\nUse the existing settings convention.\n\nCurrent proposal\nImplemented and tested.";
const pass = { verdict: "pass", reason: "The targeted checks passed." } satisfies GoalVerdict;
const call = (args: ToolCall["arguments"] = pass, overrides?: Partial<ToolCall>): ToolCall => ({
  type: "toolCall",
  id: "call-1",
  name: "submit_goal_verdict",
  arguments: args,
  ...overrides,
});
const reply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "toolUse"): AssistantMessage => ({
  role: "assistant",
  api: judgeModel.api,
  provider: judgeModel.provider,
  model: judgeModel.id,
  content,
  usage,
  stopReason,
  timestamp: 1,
});

type CompleteSimple = NonNullable<Parameters<typeof requestJudge>[1]>;
type Registry = ExtensionContext["modelRegistry"];
const context = (models: Model<Api>[] = [judgeModel], available = models, streamSimple?: Registry["streamSimple"]): ExtensionContext => {
  const modelRegistry = { getAll: () => models, getAvailable: () => available, streamSimple } satisfies Pick<
    Registry,
    "getAll" | "getAvailable"
  > & { streamSimple?: Registry["streamSimple"] };
  return { modelRegistry, model: judgeModel } as ExtensionContext;
};
const input = { ctx: context(), modelReference, criterionCount: 2, packet };
const assertNoVerdict = (result: JudgeResult, reason: RegExp) => {
  assert.equal(result.outcome, "no_verdict");
  assert.match(result.reason, reason);
};

test("runs one registry-backed completion with only the bundled prompt, packet, and forced verdict tool", async () => {
  const controller = new AbortController();
  const requests: Parameters<Registry["streamSimple"]>[] = [];
  const ctx = context(undefined, undefined, (...args) => {
    requests.push(args);
    const stream = createAssistantMessageEventStream();
    stream.end(reply([{ type: "thinking", thinking: "Reviewing the evidence." }, call()]));
    return stream;
  });
  const result = await requestJudge({ ...input, ctx, signal: controller.signal });
  assert.deepEqual(result, { outcome: "verdict", verdict: pass, model: modelReference, usage });
  assert.equal(requests.length, 1);
  const [model, request, options] = requests[0]!;
  assert.equal(model, judgeModel);
  assert.equal(resolveJudgeModel(modelReference, ctx), judgeModel);
  const { body } = parseFrontmatter(readFileSync(new URL("../judge.md", import.meta.url), "utf8"));
  assert.equal(request.systemPrompt, body.trim());
  assert.match(body, /Call `submit_goal_verdict` exactly once/);
  assert.deepEqual(request.messages, [{ role: "user", content: packet, timestamp: request.messages[0]?.timestamp }]);
  assert.deepEqual(
    request.tools?.map(tool => tool.name),
    ["submit_goal_verdict"],
  );
  assert.equal(options?.signal, controller.signal);
  assert.equal(options?.reasoning, undefined);
  assert.equal(options?.maxRetries, 0);
  assert.equal(options?.transport, "sse");
  assert.ok(options.onPayload);
  assert.deepEqual(await options.onPayload({ model: judgeModel.id, tool_choice: "auto", parallel_tool_calls: true }, model), {
    model: judgeModel.id,
    tool_choice: { type: "function", name: "submit_goal_verdict" },
    parallel_tool_calls: false,
  });
});

test("uses a unique bare model ID and does not send Responses options to other APIs", async () => {
  const other = { ...judgeModel, api: "anthropic-messages", provider: "other" } satisfies Model<Api>;
  const ctx = context([other]);
  const requests: Parameters<CompleteSimple>[] = [];
  const result = await requestJudge({ ...input, ctx, modelReference: " judge " }, async (...args) => {
    requests.push(args);
    return reply([call()]);
  });
  assert.equal(result.model, "other/judge");
  assert.equal(result.outcome, "verdict");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.[0], other);
  assert.equal(requests[0]?.[2]?.onPayload, undefined);
});

test("configured reasoning is forwarded and off disables reasoning", async () => {
  const model = { ...judgeModel, reasoning: true };
  for (const reasoning of ["low", "medium", "high", "off"] as const) {
    let requests = 0;
    await requestJudge({ ...input, ctx: context([model]), reasoning }, async (_selected, _request, options) => {
      requests++;
      assert.equal(options?.reasoning, reasoning === "off" ? undefined : reasoning);
      return reply([call()]);
    });
    assert.equal(requests, 1);
  }
});

test("reasoning judges serialize adaptive thinking with low effort before any network request", async () => {
  const model: Model<"anthropic-messages"> = {
    ...judgeModel,
    api: "anthropic-messages",
    reasoning: true,
    compat: { forceAdaptiveThinking: true },
  };
  const payloads: { thinking?: { type: string }; output_config?: { effort: string } }[] = [];
  const result = await requestJudge({ ...input, ctx: context([model]) }, async (_selected, request, options) => {
    assert.equal(options?.reasoning, "low");
    return anthropicStream(model, normalizeContext(request), {
      ...options,
      apiKey: "offline",
      onPayload(payload) {
        payloads.push(structuredClone(payload) as (typeof payloads)[number]);
        throw new Error("Captured offline; no network request");
      },
    }).result();
  });
  assertNoVerdict(result, /Captured offline/);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0]?.thinking?.type, "adaptive");
  assert.equal(payloads[0]?.output_config?.effort, "low");
});

test("does not request a verdict without an available unambiguous configured model", async () => {
  let requests = 0;
  const complete: CompleteSimple = async () => {
    requests++;
    return reply([call()]);
  };
  const other = { ...judgeModel, provider: "other" };
  const virtual = { ...judgeModel, api: "pi-virtual" };
  for (const [ctx, reference, reason] of [
    [context(), "  ", /no goal judge model/i],
    [context(), "wrong/judge", /not found/i],
    [context([judgeModel, other]), "judge", /ambiguous/i],
    [context([judgeModel, other], [other]), modelReference, /unavailable/i],
    [context([virtual]), modelReference, /does not route/i],
  ] as const) {
    assert.equal(resolveJudgeModel(reference, ctx), undefined);
    assertNoVerdict(await requestJudge({ ...input, ctx, modelReference: reference }, complete), reason);
  }
  assert.equal(requests, 0);
});

test("accepts the verdict shapes and valid criterion endpoints", async () => {
  const verdicts: GoalVerdict[] = [
    pass,
    { verdict: "fail", target: 1, reason: "The diff adds an undesired dependency." },
    { verdict: "fail", target: "original_request", reason: "The change adds retries." },
    { verdict: "unverified", target: 2, needed: "The test result from the current worktree." },
    { verdict: "ask", question: "Which default should this use?" },
  ];
  for (const verdict of verdicts) {
    assert.deepEqual(await requestJudge(input, async () => reply([call(verdict)])), {
      outcome: "verdict",
      verdict,
      model: modelReference,
      usage,
    });
  }
});

test("does not retry prose, extra calls, other tools, or malformed verdicts", async () => {
  const cases: AssistantMessage["content"][] = [
    [{ type: "text", text: JSON.stringify(pass) }],
    [call(), call()],
    [call(), call(pass, { name: "other_tool" })],
    [call(pass, { name: "other_tool" })],
    [call(pass, { namespace: "other" })],
    [call(pass, { argumentsError: "Invalid JSON" })],
    [call({ verdict: "pass" })],
    [call({ ...pass, target: 1 })],
    [call({ verdict: "pass", reason: "   " })],
    [call({ verdict: "pass", reason: 123 })],
    [call({ verdict: "ask", question: "Yes?", extra: true })],
    [call({ verdict: "unverified", target: 1, reason: "Wrong field." })],
    [call({ verdict: "unknown", reason: "Not a verdict." })],
    ...[0, -1, 3, 1.5, "2", "other", null].map(target => [call({ verdict: "fail", target, reason: "Gap." })]),
  ];
  for (const content of cases) {
    let requests = 0;
    const result = await requestJudge(input, async () => {
      requests++;
      return reply(content);
    });
    assertNoVerdict(result, /verdict (call|arguments)/i);
    assert.equal(result.model, modelReference);
    assert.deepEqual(result.usage, usage);
    assert.equal(requests, 1);
  }
});

test("request errors and incomplete responses produce no verdict without retries", async () => {
  let requests = 0;
  assertNoVerdict(
    await requestJudge(input, async () => {
      requests++;
      throw new Error("Connection lost.");
    }),
    /connection lost/i,
  );
  for (const [stopReason, expectedReason] of [
    ["length", /did not finish/i],
    ["error", /request failed/i],
    ["aborted", /interrupted/i],
  ] as const) {
    const result = await requestJudge(input, async () => {
      requests++;
      return reply([call()], stopReason);
    });
    assertNoVerdict(result, expectedReason);
    assert.deepEqual(result.usage, usage);
  }
  assert.equal(requests, 4);
});

test("skips a pre-aborted request and discards a verdict returned after cancellation", async () => {
  const controller = new AbortController();
  let requests = 0;
  let requestSignal: AbortSignal | undefined;
  const complete: CompleteSimple = async (_model, _request, options) => {
    requests++;
    requestSignal = options?.signal;
    controller.abort();
    return reply([call()]);
  };
  const result = await requestJudge({ ...input, signal: controller.signal }, complete);
  assertNoVerdict(result, /interrupted/i);
  assert.deepEqual(result.usage, usage);
  assert.equal(requestSignal, controller.signal);
  assertNoVerdict(await requestJudge({ ...input, signal: controller.signal }, complete), /interrupted/i);
  assert.equal(requests, 1);
});
