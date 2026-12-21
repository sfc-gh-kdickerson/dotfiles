import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSubagentSettings } from "../config.ts";
import { createRunRegistry } from "../registry.ts";
import { describeRunStatus, recentActions } from "../status.ts";

const setup = (maxLiveRuns = 4, maxDepth = 2, now?: () => number) => {
  const disposed: string[] = [];
  const registry = createRunRegistry<string, { conversation: string }>({
    maxLiveRuns,
    maxDepth,
    now,
    retain: async session => ({ conversation: session }),
    dispose: async session => {
      disposed.push(session);
    },
    onError: error => {
      throw error;
    },
  });
  const input = { definition: "delegate", label: "Check tests", task: "Run the tests", cwd: "/tmp", background: true };
  return { registry, disposed, input };
};
const activity = { status: "Thinking…", output: [] };

test("runtime and preview settings have validated defaults and overrides", () => {
  const read = (subagents: unknown) => parseSubagentSettings({ subagents });
  assert.deepEqual(read(undefined), {
    value: {
      allowedModels: [],
      blockedModels: [],
      maxDepth: 2,
      quietAfterSeconds: 300,
      maxLiveRuns: 4,
      maxRetainedRuns: 20,
      transcripts: "persist",
      activityWidget: { maxRuns: 3, outputLayout: "off", stackedPreviewLines: 3, contextThreshold: 70 },
    },
    problems: [],
  });
  assert.deepEqual(
    read({
      maxLiveRuns: 7,
      maxDepth: 1,
      quietAfterSeconds: 0,
      allowedModels: ["q/n", "p/m", "q/n"],
      blockedModels: [{ model: "p/m", message: "Use q/n." }],
      maxRetainedRuns: 5,
      transcripts: "memory",
      activityWidget: { maxRuns: 2, outputLayout: "inline", stackedPreviewLines: 5, contextThreshold: 90 },
    }).value,
    {
      allowedModels: ["p/m", "q/n"],
      blockedModels: [{ model: "p/m", message: "Use q/n." }],
      maxDepth: 1,
      quietAfterSeconds: 0,
      maxLiveRuns: 7,
      maxRetainedRuns: 5,
      transcripts: "memory",
      activityWidget: { maxRuns: 2, outputLayout: "inline", stackedPreviewLines: 5, contextThreshold: 90 },
    },
  );
  assert.equal(read({ defaultModel: " p/m " }).value.defaultModel, "p/m");
  assert.equal("defaultModel" in read({}).value, false);
  for (const invalid of [
    { defaultModel: "" },
    { defaultModel: " " },
    { defaultModel: 3 },
    { allowedModels: ["bare"] },
    { maxLiveRuns: 0 },
    { maxDepth: 2.5 },
    { maxDepth: 3 },
    { quietAfterSeconds: -1 },
    { quietAfterSeconds: 2.5 },
    { quietAfterSeconds: 2_147_484 },
    { activityWidget: { stackedPreviewLines: 6 } },
    { activityWidget: { outputLayout: "hidden" } },
    { activityWidget: { maxRuns: 0 } },
    { activityWidget: { contextThreshold: 101 } },
    { transcripts: "disk" },
    { maxRetainedRuns: -1 },
    { activityWidget: null },
    { unknown: true },
  ]) {
    const { value, problems } = read(invalid);
    assert.equal(problems.length, 1, JSON.stringify(invalid));
    assert.deepEqual(value, read({}).value);
  }
});

test("reserves slots during startup and while waiting, and enforces depth and ownership", async () => {
  const { registry, input } = setup(3);
  const parent = registry.start(input);
  registry.attach(parent.id, parent.attempt, "parent", activity);
  const child = registry.start({ ...input, parentId: parent.id });
  assert.equal(child.background, true);
  assert.equal(child.depth, 2);
  registry.attach(child.id, child.attempt, "child", activity);
  for (const background of [true, false]) {
    assert.throws(() => registry.start({ ...input, parentId: child.id, background }), /depth is 2/);
  }
  assert.throws(() => registry.stop(child.id), /No child subagent/);
  registry.wait(child.id, child.attempt, { id: "question", text: "Which test?", finish: () => {} });
  const third = registry.start(input);
  assert.throws(
    () => registry.start(input),
    new RegExp(
      `All 3 subagent slots are occupied:\n${parent.id} · Check tests · running\n${child.id} · Check tests · waiting\n${third.id} · Check tests · starting$`,
    ),
  );
  await registry.shutdown();
});

test("nested resume requires a live owner", async () => {
  const { registry, input } = setup();
  const parent = registry.start(input);
  registry.attach(parent.id, parent.attempt, "parent", activity);
  const child = registry.start({ ...input, parentId: parent.id });
  registry.attach(child.id, child.attempt, "child", activity);
  await registry.complete(child.id, child.attempt, { state: "done", result: "child result" });
  await registry.complete(parent.id, parent.attempt, { state: "done", result: "parent result" });
  assert.throws(() => registry.resume(child.id, parent.id), /Only an active subagent can resume a child/);
  await registry.shutdown();
});

test("stop cascades, resolves a waiting child once, and cannot be undone by late completion", async () => {
  const { registry, input, disposed } = setup();
  const parent = registry.start(input);
  registry.attach(parent.id, parent.attempt, "parent", activity);
  const child = registry.start({ ...input, parentId: parent.id, background: false });
  registry.attach(child.id, child.attempt, "child", activity);
  const answers: Array<string | undefined> = [];
  registry.wait(child.id, child.attempt, { id: "question", text: "Which test?", finish: answer => answers.push(answer) });
  assert.equal(registry.stop(parent.id), true);
  assert.equal(registry.reply("question", "too late"), false);
  assert.deepEqual(answers, [undefined]);
  assert.equal(await registry.complete(child.id, child.attempt, { state: "done", result: "too late" }), false);
  assert.equal(registry.get(child.id)?.state, "stopped");
  assert(parent.attempt.controller.signal.aborted && child.attempt.controller.signal.aborted);
  await registry.shutdown();
  assert.deepEqual(disposed, ["child", "parent"]);
});

test("resume retains conversation data, creates a fresh executor, and rejects stale attempts", async () => {
  const { registry, input, disposed } = setup();
  const run = registry.start(input);
  registry.attach(run.id, run.attempt, "session", activity);
  const answers: Array<string | undefined> = [];
  registry.wait(run.id, run.attempt, { id: "question", text: "Which test?", finish: answer => answers.push(answer) });
  assert.equal(registry.reply("question", "focused"), true);
  assert.equal(registry.reply("question", "duplicate"), false);
  assert.deepEqual(answers, ["focused"]);
  await registry.complete(run.id, run.attempt, { state: "done", result: "done" });
  assert.deepEqual(disposed, ["session"]);
  assert.equal("session" in registry.get(run.id)!, false);
  const resumed = registry.resume(run.id);
  assert.equal(resumed.state, "starting");
  assert.deepEqual(resumed.retained, { conversation: "session" });
  assert.equal(resumed.attemptNumber, 2);
  assert.notEqual(resumed.attempt, run.attempt);
  registry.attach(run.id, resumed.attempt, "fresh session", activity);
  assert.equal(await registry.complete(run.id, run.attempt, { state: "failed", error: "late" }), false);
  await registry.shutdown();
  assert.deepEqual(disposed, ["session", "fresh session"]);
  assert.throws(() => registry.start(input), /closed/);
});

test("status reports observed activity, bounded previews, and fresh timing on resume", async () => {
  let now = 100;
  const { registry, input } = setup(4, 2, () => now);
  const run = registry.start(input);
  const describe = (includeOutput = false) => describeRunStatus(registry.own(run.id), now, includeOutput);
  assert.match(describe(), /starting[\s\S]*No activity observed yet/);
  registry.attach(run.id, run.attempt, "session", activity);
  now = 2_100;
  registry.update(run.id, run.attempt, {
    status: "bash",
    activeTools: [{ name: "bash", startedAt: 1_100 }],
    lastOutputAt: now,
    progress: { at: 1_100, detail: "bash started" },
    output: ["old line", "two", "three", "four", "five", "\x1b[31m" + "a".repeat(1_000)],
  });
  now = 65_100;
  assert.match(
    describe(),
    /Elapsed: 1m 5s\nActive tools: bash \(1m 4s\)\nLast activity: 1m 3s ago\nLast output: 1m 3s ago\nLast progress: 1m 4s ago \(bash started\)$/,
  );
  assert.doesNotMatch(describe(true), /old line|\x1b|a{512}/);
  assert.match(describe(true), /two\nthree\nfour\nfive\na+…$/);
  await registry.complete(run.id, run.attempt, { state: "done", result: "not repeated" });
  now += 2_000;
  assert.match(describe(), /Duration: 1m 5s$/);
  assert.doesNotMatch(describe(), /Active tools|not repeated/);
  const resumed = registry.resume(run.id);
  registry.attach(run.id, resumed.attempt, "fresh session", activity);
  assert.match(
    describe(true),
    /running \(Thinking…\)[\s\S]*Elapsed: 0s\nNo activity observed yet\nLast progress: 0s ago[^\n]*\nNo output observed$/,
  );
  await registry.shutdown();
});

test("shutdown disposes late startup and only retains the 20 latest results", async () => {
  const { registry, input, disposed } = setup();
  for (let i = 0; i < 21; i++) {
    const run = registry.start(input);
    registry.attach(run.id, run.attempt, String(i), activity);
    await registry.complete(run.id, run.attempt, { state: "done", result: "done" });
  }
  assert.equal(registry.snapshot().length, 20);
  const starting = registry.start(input);
  await registry.shutdown();
  assert.equal(registry.attach(starting.id, starting.attempt, "late", activity), false);
  await registry.shutdown();
  assert.equal(disposed.length, 22);
  assert.equal(new Set(disposed).size, 22);
});

test("recent actions list tool calls oldest first with their outcome", () => {
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const call = (id: string, name: string, args: Record<string, string>) => ({ type: "toolCall" as const, id, name, arguments: args });
  const result = (id: string, isError: boolean) => ({
    role: "toolResult" as const,
    toolCallId: id,
    toolName: "x",
    content: [],
    isError,
    timestamp: 0,
  });
  const messages = [
    {
      role: "assistant" as const,
      content: [
        call("1", "bash", { command: "npm test" }),
        call("2", "edit", { path: "src/a.ts" }),
        call("3", "read", { path: "notes.md" }),
      ],
      api: "openai-completions" as const,
      provider: "fixture",
      model: "fixture",
      usage,
      stopReason: "toolUse" as const,
      timestamp: 0,
    },
    result("1", false),
    result("2", true),
  ];
  assert.deepEqual(recentActions(messages), ["✓ bash: npm test", "✗ edit: src/a.ts", "… read: notes.md"]);
  assert.deepEqual(recentActions(messages, 1), ["(2 earlier calls)", "… read: notes.md"]);
});
