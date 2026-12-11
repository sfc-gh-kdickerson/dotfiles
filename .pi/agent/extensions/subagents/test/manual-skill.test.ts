import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { fakePi } from "../../../../tests/fake-pi.ts";
import { parseSubagentSettings } from "../config.ts";
import { DELEGATE, parseDefinition } from "../definitions.ts";
import { createSubagentRuntime, type ChildSession } from "../run.ts";
import { registerSubagentTools } from "../tools.ts";

const reviewer = parseDefinition(
  `---\nname: inspect\ndescription: Inspect a change\nhidden: true\nguarded: true\nresumable: false\n---\nReview carefully.`,
  "inspect.md",
);
const definitions = new Map([DELEGATE, reviewer].map(def => [def.name, def]));

test("hidden definitions stay out of advertised subagent definitions", () => {
  const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
  const pi = {
    on(name: string, handler: (event: unknown) => void) {
      if (name === "before_agent_start") handler(event);
    },
    registerTool() {},
  } as unknown as ExtensionAPI;
  registerSubagentTools(pi, {
    runtime: () => assert.fail("runtime is not used"),
    definitions: () => definitions,
    canLaunch: true,
    settings: parseSubagentSettings({}).value,
  });
  assert.match(event.systemPromptOptions.sections.subagent_definitions ?? "", /delegate/);
  assert.doesNotMatch(event.systemPromptOptions.sections.subagent_definitions ?? "", /inspect/);
});

test("missing or empty model allowlist keeps the free-form model field", () => {
  for (const subagents of [{}, { allowedModels: [] }]) {
    const pi = fakePi();
    registerSubagentTools(pi, {
      runtime: () => assert.fail("runtime is not used"),
      definitions: () => definitions,
      canLaunch: true,
      settings: parseSubagentSettings({ subagents }).value,
    });
    const schema = pi.tools.find(tool => tool.name === "subagent")?.parameters;
    assert.ok(schema);
    const launch = { label: "Read file", task: "Inspect a file" };
    assert.ok(Value.Check(schema, launch));
    assert.ok(Value.Check(schema, { ...launch, model: "provider/model" }));
    assert.ok(Value.Check(schema, { ...launch, model: "bare-id" }));
    assert.ok(!Value.Check(schema, { ...launch, model: 1 }));
  }
});

const session = (): ChildSession => ({
  prompt: async task => `Done: ${task}`,
  steer: async () => {},
  activity: () => ({ status: "Thinking…", output: [], model: "Fake", effort: "low" }),
  lastReply: () => "",
  dispose: async () => {},
  transcript: {
    messages: () => [],
    streaming: () => undefined,
    running: () => false,
    subscribe: () => () => {},
    toolDefinition: () => undefined,
    cwd: "/tmp",
    display: { outputPad: 0, hideThinking: false, codeBlockIndent: "  " },
  },
});

test("guarded launches require root approval; nonresumable runs cannot restart", async t => {
  const runtime = createSubagentRuntime<null>({
    settings: parseSubagentSettings({}).value,
    definitions,
    notify: () => {},
    onError: (error: unknown) => assert.fail(String(error)),
    spawn: async () => session(),
  });
  t.after(() => runtime.shutdown());
  const launch = { task: "Inspect this change", label: "manual inspection", cwd: "/tmp", definition: "inspect", background: false };
  assert.throws(() => runtime.launch(launch, { context: null }), /requires manual tool approval/);
  assert.throws(() => runtime.launch(launch, { context: null, parentId: "child", approved: true }), /requires manual tool approval/);
  assert.equal(runtime.registry.snapshot().length, 0);

  const result = await runtime.launch(launch, { context: null, approved: true });
  assert.match(result.text, /Done: Inspect this change/);
  assert.ok(result.id);
  assert.equal(runtime.registry.get(result.id)?.state, "done");
  await assert.rejects(runtime.message(result.id, "Review it again"), /Cannot resume inspect/);

  const normal = await runtime.launch({ ...launch, definition: "delegate" }, { context: null });
  assert.match(normal.text, /Done: Inspect this change/);
});
