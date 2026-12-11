import assert from "node:assert/strict";
import test from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSessionEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Activity } from "../../subagents/registry.ts";
import { createJudgeDisplay } from "../judge-display.ts";
import { requestJudge } from "../judge.ts";

test("the one-shot judge streams into the normal subagent transcript and finishes its verdict tool", async () => {
  const faux = createFauxCore({ provider: "goal-display", models: [{ id: "judge", name: "Judge" }] });
  const model = faux.getModel();
  faux.setResponses([
    fauxAssistantMessage([
      { type: "thinking", thinking: "Check the original request against the packet." },
      fauxToolCall("submit_goal_verdict", { verdict: "pass", reason: "The cited evidence supports the requirements." }),
    ]),
  ]);
  const activity: Activity[] = [];
  const events: AgentSessionEvent[] = [];
  const display = createJudgeDisplay({
    cwd: "/tmp",
    packet: "Original request and cited evidence",
    model,
    update: value => activity.push(value),
  });
  let requests = 0;
  const ctx = {
    modelRegistry: {
      getAll: () => [model],
      getAvailable: () => [model],
      streamSimple: (...args: Parameters<typeof faux.streamSimple>) => {
        requests++;
        return faux.streamSimple(...args);
      },
    },
  } as ExtensionContext;
  display.transcript.subscribe(event => events.push(event));
  const result = await requestJudge({
    ctx,
    modelReference: `${model.provider}/${model.id}`,
    criterionCount: 1,
    packet: "Original request and cited evidence",
    onEvent: event => display.observe(event),
  });
  assert.equal(result.outcome, "verdict");
  assert.equal(requests, 1);
  assert.ok(events.some(event => event.type === "message_update"));
  assert.equal(events.filter(event => event.type === "message_end").length, 1);
  assert.equal(display.transcript.messages().length, 2);
  assert.equal(display.transcript.streaming(), undefined);
  assert.ok(activity.length > 1);
  assert.equal(activity.at(-1)?.model, `${model.provider}/${model.id}`);
  display.finish("Judge: pass\nThe cited evidence supports the requirements.", false);
  assert.equal(display.transcript.running(), false);
  const tool = display.transcript.messages().at(-1);
  assert.equal(tool?.role, "toolResult");
  assert.match(JSON.stringify(tool), /Judge: pass/);
  assert.ok(events.some(event => event.type === "tool_execution_end" && !event.isError));
  assert.equal(events.at(-1)?.type, "agent_end");
  assert.match(activity.at(-1)?.output.join("\n") ?? "", /Judge: pass/);
  assert.equal(requests, 1, "displaying a verdict must not start a follow-up request");
});
