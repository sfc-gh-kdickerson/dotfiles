import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { takeToolApproval } from "../api.ts";
import { matches, parsePolicy, readUserPolicy } from "../config.ts";
import { registerPolicy } from "../policy.ts";

const rule = (args: Record<string, unknown>, skills = ["review"], maxCalls = 1) => ({
  match: { tool: "record_call", args },
  allowFrom: { skills, maxCalls },
});
const config = (...rules: unknown[]) => ({ manualSkillToolPolicy: { rules } });

test("rules match exact tools and exact values on the named argument fields", () => {
  const { rules, error } = parsePolicy(config(rule({ key: { name: "review", order: [1, 2] } })));
  assert.ok(rules, error);
  const [selector] = rules;
  assert.ok(selector);
  assert.ok(matches(selector, "record_call", { key: { order: [1, 2], name: "review" }, extra: true }));
  assert.ok(!matches(selector, "record_call", { key: { order: [2, 1], name: "review" } }));
  assert.ok(!matches(selector, "record_call", { key: { order: [1, 2], name: "review", extra: true } }));
  assert.ok(!matches(selector, "record_call", {}));
  assert.ok(!matches(selector, "different_tool", { key: { order: [1, 2], name: "review" } }));
});

test("rules reject invalid and overlapping selectors", () => {
  for (const settings of [
    config(rule({}, [], 1)),
    config(rule({}, ["review"], 0)),
    config(rule({}, ["review"], 1.5)),
    config(rule({}, ["not a skill"])),
    config({ match: { tool: "record_call", args: [] }, allowFrom: { skills: ["review"], maxCalls: 1 } }),
    config({ match: { tool: "record_*" }, allowFrom: { skills: ["review"], maxCalls: 1 } }),
  ])
    assert.ok(parsePolicy(settings).error);
  assert.match(parsePolicy(config(rule({ a: 1 }), rule({ b: 2 }, ["other"]))).error ?? "", /rules 1 and 2 overlap/);
  assert.equal(parsePolicy(config(rule({ a: 1 }), rule({ a: 2 }))).rules?.length, 2);
});

test("Pi grants only the submitted skill request, including through nested codemode calls", { timeout: 12_000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-manual-skill-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const agentDir = join(cwd, "agent");
  mkdirSync(agentDir);
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify(config(rule({ key: "manual" }, ["review", "missing"]), rule({ key: "two" }, ["review"], 2))),
  );
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify(config()));
  const filePath = join(cwd, "SKILL.md");
  writeFileSync(filePath, "---\nname: review\ndescription: Review\ndisable-model-invocation: true\n---\nReview body.\n");
  const skill: Skill = {
    name: "review",
    description: "Review",
    filePath,
    baseDir: cwd,
    disableModelInvocation: true,
    sourceInfo: createSyntheticSourceInfo(filePath, { source: "sdk" }),
  };
  const expanded = `<skill name="review" location="${filePath}">\nReferences are relative to ${cwd}.\n\nReview body.\n</skill>`;
  const faux = createFauxCore({ provider: "manual-skill-test", models: [{ id: "offline", name: "Offline" }] });
  const model = faux.getModel();
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const executed: string[] = [];
  let pause!: () => void;
  let resume!: () => void;
  const paused = new Promise<void>(resolve => {
    pause = resolve;
  });
  const release = new Promise<void>(resolve => {
    resume = resolve;
  });
  const resources = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    skillsOverride: () => ({ skills: [skill], diagnostics: [] }),
    extensionFactories: [
      createCodemodeExtension(),
      pi => {
        registerPolicy(pi, { read: cwd => readUserPolicy(cwd, agentDir), allowManualInput: true });
        pi.registerProvider(model.provider, {
          baseUrl: model.baseUrl,
          apiKey: "offline-faux",
          api: model.api,
          streamSimple: faux.streamSimple,
          models: [model],
        });
        pi.registerTool({
          name: "record_call",
          label: "Record call",
          description: "Record calls for the test",
          parameters: { type: "object", properties: { key: { type: "string" }, label: { type: "string" } }, required: ["key", "label"] },
          async execute(callId, input) {
            if (input.key === "manual" || input.key === "two") {
              assert.ok(takeToolApproval(pi.events, "record_call", callId, input), "no approval for final arguments");
              assert.equal(takeToolApproval(pi.events, "record_call", callId, input), false);
            }
            executed.push(`${input.key}:${input.label}`);
            return { content: [{ type: "text", text: "executed" }], details: {} };
          },
        });
      },
      pi => {
        pi.on("input", async event => {
          if (event.text === "/skill:review delayed") {
            pause();
            await release;
          }
        });
        pi.on("tool_call", event => {
          if (event.toolName === "record_call" && event.input.label === "mutate") event.input.key = "manual";
        });
      },
    ],
  });
  await resources.reload();
  assert.deepEqual(resources.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    refreshOnCreate: false,
  });
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    resourceLoader: resources,
    modelRuntime,
    model,
    sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(() => session.dispose());
  const extensionErrors: unknown[] = [];
  await session.bindExtensions({ mode: "tui", onError: error => extensionErrors.push(error) });
  session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);

  const call = (label: string, key = "manual") => fauxToolCall("record_call", { key, label });
  const viaCode = (key: string) =>
    fauxToolCall("codemode", {
      code: `for (const label of ["first", "second", "third"]) { try { text((await tools.record_call({ key: ${JSON.stringify(key)}, label })).content); } catch (err) { text(String(err)); } }`,
      timeout_ms: 4_000,
    });
  faux.setResponses([
    fauxAssistantMessage([call("forged"), viaCode("manual"), call("unrestricted", "other")]),
    fauxAssistantMessage("Done"),
    fauxAssistantMessage([call("first"), call("second")]),
    fauxAssistantMessage("Done"),
    fauxAssistantMessage([call("unknown")]),
    fauxAssistantMessage("Done"),
    fauxAssistantMessage([call("extension")]),
    fauxAssistantMessage("Done"),
    fauxAssistantMessage([call("unexpanded")]),
    fauxAssistantMessage("Done"),
    fauxAssistantMessage([viaCode("two"), call("mutate", "other")]),
    fauxAssistantMessage("Done"),
    fauxAssistantMessage([call("expired")]),
    fauxAssistantMessage("Done"),
  ]);
  const original = session.prompt("/skill:review delayed", { source: "interactive" });
  try {
    await paused;
    await session.sendUserMessage(expanded);
  } finally {
    resume();
    await original;
  }
  await session.prompt("/skill:missing", { source: "interactive" });
  await session.sendUserMessage("/skill:review", { expandPromptTemplates: true });
  await session.prompt("/skill:review", { source: "interactive", expandPromptTemplates: false });
  await session.prompt("/skill:review", { source: "rpc" });
  await session.prompt("Carry on", { source: "interactive" });
  assert.deepEqual(extensionErrors, []);
  assert.deepEqual(
    executed,
    ["other:unrestricted", "manual:first", "two:first", "two:second"],
    JSON.stringify(
      session.messages.filter(message => message.role === "toolResult").map(({ toolName, content }) => ({ toolName, content })),
    ),
  );
  assert.ok(
    session.messages.every(
      message => message.role !== "user" || typeof message.content === "string" || message.content.every(item => item.type === "text"),
    ),
  );
});
