import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { parseSubagentSettings } from "../config.ts";
import { DELEGATE } from "../definitions.ts";
import { createSubagentRuntime, type ChildSession, type Notice, type SpawnRequest } from "../run.ts";

const input = { task: "Check the tests", label: "test run", cwd: "/tmp" };
const settings = parseSubagentSettings({}).value;
const setup = (prompt: (request: SpawnRequest<null>, task: string, turn: number) => Promise<string>) => {
  const notices: Notice[] = [];
  const disposals: string[] = [];
  const steers: string[] = [];
  const touched: string[] = [];
  const activity = { status: "Thinking…", output: [], model: "Mock", effort: "high" };
  const runtime = createSubagentRuntime({
    settings,
    definitions: new Map([[DELEGATE.name, DELEGATE]]),
    notify: notice => notices.push(notice),
    onError: error => {
      throw error;
    },
    async spawn(request: SpawnRequest<null>): Promise<ChildSession> {
      let turn = 0;
      let reply = "";
      return {
        activity: () => activity,
        lastReply: () => reply,
        async prompt(task, emit) {
          touched.push(task);
          reply = `working on ${task}`;
          emit({ ...activity, status: "responding", output: [task] });
          return prompt(request, task, ++turn);
        },
        async steer(message) {
          steers.push(message);
        },
        async dispose() {
          disposals.push(request.run.id);
        },
        transcript: {
          messages: () => [],
          streaming: () => undefined,
          running: () => false,
          subscribe: () => () => {},
          toolDefinition: () => undefined,
          cwd: request.run.cwd,
          display: { outputPad: 0, hideThinking: false, codeBlockIndent: "  " },
        },
      };
    },
  });
  return { runtime, notices, disposals, steers, touched };
};
const questionId = (notices: Notice[]) => {
  const question = notices.findLast(({ type }) => type === "question");
  assert.equal(question?.type, "question");
  return question.details.questionId;
};

test("background asks, completes, and resumes with its original session", async () => {
  const { runtime, notices, touched, disposals } = setup(async (request, task, turn) => {
    if (turn === 1) return `Answer: ${await request.ask("Which test?", "One test is flaky")}`;
    return `Resumed: ${task}`;
  });
  const launch = await runtime.launch(input, { context: null });
  assert.ok(launch.id);
  await setImmediate();
  const question = questionId(notices);
  assert.deepEqual(notices[0], {
    type: "question",
    details: {
      questionId: question,
      subagentPath: "delegate · test run",
      question: "Which test?",
      context: "One test is flaky",
    },
  });
  assert.equal(runtime.registry.get(launch.id)?.state, "waiting");
  assert.match(runtime.status(launch.id).text, /waiting for supervisor/);
  runtime.reply(question, "unit tests");
  assert.throws(() => runtime.reply(question, "duplicate"), /No pending question/);
  assert.deepEqual(notices.slice(1), [
    {
      type: "answered",
      details: {
        questionId: question,
        subagentPath: "delegate · test run",
        answer: "unit tests",
      },
    },
  ]);
  await setImmediate();
  assert.equal(runtime.registry.get(launch.id)?.state, "done");
  const completion = notices.at(-1);
  assert.equal(completion?.type, "complete");
  assert.deepEqual(completion.details, { model: "Mock" });
  assert.match(completion.content, /Answer: unit tests/);
  await runtime.message(launch.id, "Check integration too");
  await setImmediate();
  assert.deepEqual(touched, [input.task, "Check integration too"]);
  const resumed = notices.at(-1);
  assert.equal(resumed?.type, "complete");
  assert.match(resumed.content, /Resumed: Check integration too/);
  await runtime.shutdown();
  assert.deepEqual(disposals, [launch.id]);
});

test("a foreground call rejects supervisor requests instead of deadlocking", async () => {
  const { runtime, notices } = setup(async request => request.ask("Which test?"));
  const result = await runtime.launch({ ...input, background: false }, { context: null });
  assert.equal(result.error, true);
  assert.match(result.text, /blocked on a foreground subagent/);
  assert.deepEqual(notices, []);
  await runtime.shutdown();
});

test("session controls can stop an individual nested run without changing tool ownership", async t => {
  const { runtime } = setup(async request => {
    if (!request.signal.aborted)
      await new Promise<void>(resolve => request.signal.addEventListener("abort", () => resolve(), { once: true }));
    return "stopped";
  });
  t.after(() => runtime.shutdown());
  const parent = await runtime.launch(input, { context: null });
  assert.ok(parent.id);
  await setImmediate();
  const childWork = runtime.launch(input, { context: null, parentId: parent.id });
  await setImmediate();
  const child = runtime.registry.snapshot().find(run => run.parentId === parent.id);
  assert.ok(child);
  assert.throws(() => runtime.stop(child.id), /No child subagent/);
  assert.equal(runtime.stopFromSession(child.id), true);
  await childWork;
  assert.equal(runtime.stopFromSession(child.id), false);
  assert.equal(runtime.registry.get(child.id)?.state, "stopped");
  assert.equal(runtime.registry.get(parent.id)?.state, "running");
});

test("stop unblocks a question without publishing a late completion", async () => {
  const { runtime, notices, disposals } = setup(async request => request.ask("Which test?"));
  const launch = await runtime.launch(input, { context: null });
  assert.ok(launch.id);
  await setImmediate();
  runtime.stop(launch.id);
  assert.throws(() => runtime.reply(questionId(notices), "too late"), /No pending question/);
  await runtime.shutdown();
  assert.deepEqual(disposals, [launch.id]);
  assert.deepEqual(
    notices.map(({ type }) => type),
    ["question"],
  );
});

test("a running child receives steering and shuts down quietly", async () => {
  const { runtime, notices, steers } = setup(async request => {
    await new Promise<void>(resolve => request.signal.addEventListener("abort", () => resolve(), { once: true }));
    return "late result";
  });
  const launch = await runtime.launch(input, { context: null });
  assert.ok(launch.id);
  await setImmediate();
  assert.match(runtime.status(launch.id).text, /running \(responding\)/);
  assert.doesNotMatch(runtime.status(launch.id).text, /Check the tests/);
  assert.match(runtime.status(launch.id, true).text, /Recent output[\s\S]*Check the tests/);
  assert.throws(() => runtime.status(launch.id!, true, "another-owner"), /No child subagent run/);
  assert.equal(runtime.list().text, `${launch.id} · test run · running`);
  assert.equal(runtime.list("another-owner").text, "No live subagent runs");
  assert.deepEqual(launch.data, { id: launch.id, label: "test run" });
  assert.deepEqual(runtime.list().data, { runs: [{ id: launch.id, label: "test run", state: "running" }] });
  assert.equal(runtime.status(launch.id).data?.state, "running");
  await runtime.message(launch.id, "Focus on a single test");
  assert.deepEqual(steers, ["Focus on a single test"]);
  await runtime.shutdown();
  assert.deepEqual(notices, []);
});

test("results close with a stats line, and failures keep the latest reply", async () => {
  const { runtime } = setup(async (_request, task) => {
    if (task === "fail") throw new Error("Provider error");
    return "All green";
  });
  const done = await runtime.launch({ ...input, background: false }, { context: null });
  assert.match(done.text, /^All green\n\n\[Mock · \d+s\]$/);
  assert.deepEqual(done.data, { id: done.id, label: "test run", result: done.text });
  assert.equal(runtime.registry.get(done.id ?? "")?.state, "done");
  const failed = await runtime.launch({ ...input, task: "fail", background: false }, { context: null });
  assert.equal(failed.error, true);
  assert.match(failed.text, /^Provider error\n\nLatest reply before it ended:\nworking on fail\n\n\[Mock · \d+s\]$/);
});
