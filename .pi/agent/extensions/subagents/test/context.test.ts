import assert from "node:assert/strict";
import { test } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { parseSubagentSettings } from "../config.ts";
import { snapshotChildContext, type ChildContext } from "../context.ts";
import { DELEGATE } from "../definitions.ts";
import type { SubagentRuntime } from "../run.ts";
import { registerSubagentTools } from "../tools.ts";

const model = createFauxCore({ provider: "offline-context", models: [{ id: "fixture", name: "Context fixture" }] }).getModel();

const source = ({
  cwd = "/workspace",
  trusted = true,
  sessionFile = "/sessions/parent.jsonl",
}: {
  cwd?: string;
  trusted?: boolean;
  sessionFile?: string;
} = {}) => {
  const models = [model];
  const reads: string[] = [];
  let revoked = false;
  const read = (field: string) => {
    assert.equal(revoked, false, `raw owning executor was accessed after revocation: ${field}`);
    reads.push(field);
  };
  const raw: ChildContext = {
    get cwd() {
      read("cwd");
      return cwd;
    },
    get model() {
      read("model");
      return model;
    },
    get thinkingLevel() {
      read("thinkingLevel");
      return "off" as const;
    },
    isProjectTrusted() {
      read("isProjectTrusted");
      return trusted;
    },
    modelRegistry: {
      getAll() {
        read("modelRegistry.getAll");
        return models;
      },
    },
    sessionManager: {
      getSessionFile() {
        read("sessionManager.getSessionFile");
        return sessionFile;
      },
    },
  };
  for (const method of [raw.isProjectTrusted, raw.modelRegistry.getAll, raw.sessionManager.getSessionFile]) {
    Object.defineProperty(method, "bind", { get: () => assert.fail("snapshot must evaluate methods, never bind the owning executor") });
  }
  return {
    raw,
    models,
    reads,
    revoke: () => {
      revoked = true;
    },
  };
};

const inspect = (context: ChildContext) => ({
  cwd: context.cwd,
  model: context.model,
  thinking: context.thinkingLevel,
  trusted: context.isProjectTrusted(),
  models: context.modelRegistry.getAll(),
  sessionFile: context.sessionManager.getSessionFile(),
});

test("child context snapshots evaluate the SDK view once and remain usable after its getters and methods are revoked", () => {
  const original = source();
  const snapshot = snapshotChildContext(original.raw);
  assert.deepEqual(original.reads, [
    "cwd",
    "model",
    "thinkingLevel",
    "isProjectTrusted",
    "modelRegistry.getAll",
    "sessionManager.getSessionFile",
  ]);
  original.revoke();
  assert.deepEqual(inspect(snapshot), {
    cwd: "/workspace",
    model,
    thinking: "off",
    trusted: true,
    models: [model],
    sessionFile: "/sessions/parent.jsonl",
  });
  assert.deepEqual(inspect(snapshot), inspect(snapshot));
  assert.notEqual(snapshot.isProjectTrusted, original.raw.isProjectTrusted);
  assert.notEqual(snapshot.modelRegistry.getAll, original.raw.modelRegistry.getAll);
  assert.notEqual(snapshot.sessionManager.getSessionFile, original.raw.sessionManager.getSessionFile);
  assert.equal(snapshot.isProjectTrusted.call(undefined), true);
  assert.deepEqual(snapshot.modelRegistry.getAll.call(undefined), [model]);
  assert.equal(snapshot.sessionManager.getSessionFile.call(undefined), "/sessions/parent.jsonl");
  assert.equal(original.reads.length, 6);
});

test("child context snapshots copy the model descriptor array rather than retaining the mutable registry collection", () => {
  const original = source();
  const snapshot = snapshotChildContext(original.raw);
  assert.notEqual(snapshot.modelRegistry.getAll(), original.models);
  original.models.length = 0;
  original.revoke();
  assert.deepEqual(snapshot.modelRegistry.getAll(), [model]);
  assert.equal(snapshot.model, model);
});

test("child context snapshots preserve missing model, thinking, and session file values", () => {
  const snapshot = snapshotChildContext({
    cwd: "/memory",
    model: undefined,
    thinkingLevel: undefined,
    isProjectTrusted: () => false,
    modelRegistry: { getAll: () => [] },
    sessionManager: { getSessionFile: () => undefined },
  });
  assert.deepEqual(inspect(snapshot), {
    cwd: "/memory",
    model: undefined,
    thinking: undefined,
    trusted: false,
    models: [],
    sessionFile: undefined,
  });
});

test("depth-2 controls expose no subagent launch or management tools", () => {
  const tools: string[] = [];
  const pi = {
    registerTool: tool => {
      tools.push(tool.name);
    },
    on: () => () => {},
    events: { emit() {}, on: () => () => {} },
  } satisfies Pick<ExtensionAPI, "registerTool" | "on" | "events">;
  registerSubagentTools(pi as unknown as ExtensionAPI, {
    runtime: () => assert.fail("depth-2 tools cannot reach the subagent runtime"),
    definitions: () => new Map([[DELEGATE.name, DELEGATE]]),
    parentId: "depth-2-owner",
    canLaunch: false,
    settings: parseSubagentSettings({}).value,
    ask: async () => "answer",
  });
  assert.deepEqual(tools, ["contact_supervisor"]);
});

for (const parentId of [undefined, "nested-owner"]) {
  test(`${parentId ? "nested" : "root"} tools pass detached launch context and fresh owning context on explicit resume`, async () => {
    type Runtime = SubagentRuntime<ChildContext>;
    type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
    const tools = new Map<string, Tool>();
    const pi = {
      registerTool: tool => {
        tools.set(tool.name, tool as Tool);
      },
      on: () => () => {},
      events: { emit() {}, on: () => () => {} },
    } satisfies Pick<ExtensionAPI, "registerTool" | "on" | "events">;
    const launches: Parameters<Runtime["launch"]>[] = [];
    const messages: Parameters<Runtime["message"]>[] = [];
    const runtime = {
      launch(...args: Parameters<Runtime["launch"]>) {
        launches.push(args);
        return { text: "launched", id: "child-run" };
      },
      async message(...args: Parameters<Runtime["message"]>) {
        messages.push(args);
        return { text: "resumed", id: "child-run" };
      },
    } as Runtime;
    registerSubagentTools(pi as unknown as ExtensionAPI, {
      runtime: () => runtime,
      definitions: () => new Map([[DELEGATE.name, DELEGATE]]),
      parentId,
      canLaunch: true,
      settings: parseSubagentSettings({}).value,
    });
    const launch = tools.get("subagent");
    const message = tools.get("subagent_message");
    assert.ok(launch && message);
    const signal = new AbortController().signal;
    const original = source();
    await launch.execute(
      "launch",
      { task: "offline task", label: "offline child", cwd: "child", background: false },
      signal,
      undefined,
      original.raw as ExtensionToolContext,
    );
    original.revoke();
    assert.equal(launches.length, 1);
    const [input, owner, launchSignal] = launches[0]!;
    assert.equal(input.cwd, "/workspace/child");
    assert.equal(owner.parentId, parentId);
    assert.equal(launchSignal, signal);
    assert.notEqual(owner.context, original.raw);
    assert.equal(inspect(owner.context).trusted, true);
    assert.equal(inspect(owner.context).sessionFile, "/sessions/parent.jsonl");

    const current = source({ cwd: "/workspace/current", trusted: false, sessionFile: "/sessions/current.jsonl" });
    await message.execute(
      "resume",
      { id: "child-run", message: "resume after trust revocation" },
      signal,
      undefined,
      current.raw as ExtensionToolContext,
    );
    current.revoke();
    assert.equal(messages.length, 1);
    const [id, text, resumedParent, resumeSignal, currentContext] = messages[0]!;
    assert.equal(id, "child-run");
    assert.equal(text, "resume after trust revocation");
    assert.equal(resumedParent, parentId);
    assert.equal(resumeSignal, signal);
    assert.ok(currentContext);
    assert.notEqual(currentContext, current.raw);
    assert.notEqual(currentContext, owner.context);
    assert.deepEqual(inspect(currentContext), {
      cwd: "/workspace/current",
      model,
      thinking: "off",
      trusted: false,
      models: [model],
      sessionFile: "/sessions/current.jsonl",
    });
    assert.equal(owner.context.isProjectTrusted(), true, "retained launch values do not replace the current resume context");
  });
}
