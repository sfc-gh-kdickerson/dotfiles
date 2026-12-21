import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { parseSubagentSettings } from "../config.ts";
import { DELEGATE } from "../definitions.ts";
import { createSubagentRuntime, type ChildSession, type Notice, type SpawnRequest } from "../run.ts";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
};

const input = { task: "Check the tests", label: "test run", cwd: "/tmp" };
const settings = parseSubagentSettings({}).value;
const setup = (
  prompt: (request: SpawnRequest<null>, task: string, turn: number) => Promise<string>,
  onSteer?: (request: SpawnRequest<null>, message: string) => ReturnType<ChildSession["steer"]>,
) => {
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
      const manager = request.resume?.manager ?? SessionManager.inMemory(request.run.cwd);
      let turn = Number(request.resume?.backend?.turn ?? 0);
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
          return onSteer?.(request, message);
        },
        async dispose() {
          disposals.push(request.run.id);
        },
        checkpoint: async () => ({ manager, backend: { turn } }),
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

test("background asks, releases its executor, and resumes its conversation in a fresh executor", async () => {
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
  assert.deepEqual(completion.details, { model: "Mock", attempt: 1 });
  assert.deepEqual(disposals, [launch.id]);
  assert.match(completion.content, /Answer: unit tests/);
  await runtime.message(launch.id, "Check integration too");
  await setImmediate();
  assert.deepEqual(touched, [input.task, "Check integration too"]);
  const resumed = notices.at(-1);
  assert.equal(resumed?.type, "complete");
  assert.match(resumed.content, /Resumed: Check integration too/);
  assert.equal(resumed.details.attempt, 2);
  await runtime.shutdown();
  assert.deepEqual(disposals, [launch.id, launch.id]);
});

test("a foreground call rejects supervisor requests instead of deadlocking", async () => {
  const { runtime, notices } = setup(async request => request.ask("Which test?"));
  const result = await runtime.launch({ ...input, background: false }, { context: null });
  assert.equal(result.error, true);
  assert.match(result.text, /blocked on a foreground subagent/);
  assert.deepEqual(notices, []);
  await runtime.shutdown();
});

for (const background of [true, false]) {
  test(`a ${background ? "background" : "foreground"} parent waits for async children and receives their results`, async t => {
    const child = deferred<string>();
    let childId: string | undefined;
    const { runtime, notices, touched, disposals } = setup(async (request, task, turn) => {
      if (request.run.depth === 2) return child.promise;
      if (turn === 1) {
        const launched = runtime.launch({ ...input, label: "nested" }, { context: null, parentId: request.run.id });
        assert.equal(launched instanceof Promise, false, "nested launches default to background");
        childId = (await launched).id;
        return "Waiting for the child";
      }
      assert.match(task, /Subagent done: delegate · test run → delegate · nested/);
      assert.match(task, /Nested result/);
      return "Parent synthesis";
    });
    t.after(() => runtime.shutdown());
    const launched = runtime.launch({ ...input, background }, { context: null });
    await setImmediate();
    const parent = runtime.registry.snapshot().find(run => run.depth === 1);
    assert.ok(parent && childId);
    assert.equal(parent.state, "running");
    assert.equal(runtime.registry.get(childId)?.state, "running");
    assert.deepEqual(disposals, []);
    assert.equal(notices.length, 0);
    child.resolve("Nested result");
    const response = await launched;
    await setImmediate();
    assert.equal(runtime.registry.get(parent.id)?.state, "done");
    assert.equal(runtime.registry.get(childId)?.state, "done");
    assert.equal(touched.length, 3);
    assert.deepEqual(disposals, [childId, parent.id]);
    const completions = notices.filter(notice => notice.type === "complete");
    assert.equal(completions.length, background ? 1 : 0);
    if (background) assert.match(completions[0]!.content, /Parent synthesis/);
    else assert.match(response.text, /Parent synthesis/);
  });
}

test("async child results wait for the owner's active turn and do not leak to the root", async t => {
  const ownerTurn = deferred<string>();
  const children = [deferred<string>(), deferred<string>()];
  const { runtime, notices, touched } = setup(async (request, task, turn) => {
    if (request.run.depth === 2) return children[Number(request.run.label)]!.promise;
    if (turn === 1) {
      for (const label of ["0", "1"]) {
        await runtime.launch({ ...input, label, background: true }, { context: null, parentId: request.run.id });
      }
      return ownerTurn.promise;
    }
    assert.match(task, /child [01]/);
    return "Synthesis";
  });
  t.after(() => runtime.shutdown());
  const owner = await runtime.launch(input, { context: null });
  await setImmediate();
  children[0]!.resolve("child 0");
  await setImmediate();
  assert.equal(touched.length, 3, "no overlapping prompts while the owner is streaming");
  assert.deepEqual(notices, []);
  ownerTurn.resolve("Turn finished");
  await setImmediate();
  assert.equal(runtime.registry.get(owner.id!)?.state, "running");
  assert.equal(touched.length, 4);
  assert.deepEqual(notices, []);
  children[1]!.resolve("child 1");
  await setImmediate();
  assert.equal(touched.length, 5);
  assert.equal(notices.length, 1);
  assert.equal(runtime.registry.get(owner.id!)?.state, "done");
});

test("a parent waiting on async children accepts messages and stops its descendants without late completions", async t => {
  const { runtime, notices, touched, steers, disposals } = setup(async (request, _task, turn) => {
    if (request.run.depth === 2) {
      await new Promise<void>(resolve => request.signal.addEventListener("abort", () => resolve(), { once: true }));
      return "Late child result";
    }
    if (turn === 1) await runtime.launch(input, { context: null, parentId: request.run.id });
    return "Waiting";
  });
  t.after(() => runtime.shutdown());
  const parent = await runtime.launch(input, { context: null });
  await setImmediate();
  await runtime.message(parent.id!, "Focus on errors");
  await setImmediate();
  assert.ok(touched.includes("Focus on errors"));
  assert.deepEqual(steers, [], "idle owners start a new prompt rather than steering a settled executor");
  runtime.stop(parent.id!);
  await runtime.shutdown();
  assert.equal(disposals.length, 2);
  assert.deepEqual(notices, []);
  assert.ok(runtime.registry.snapshot().every(run => run.state === "stopped"));
});

for (const finish of ["complete", "stop-before-followup", "stop-after-followup"] as const) {
  test(`queued nested follow-ups keep their owner alive and scoped: ${finish}`, async t => {
    const first = deferred<string>();
    const followup = deferred<string>();
    let childId: string | undefined;
    let parentId: string | undefined;
    let followupStarted = false;
    const { runtime, notices } = setup(
      async (request, _task, turn) => {
        if (request.run.depth === 2) {
          if (turn === 1) return first.promise;
          followupStarted = true;
          assert.equal(runtime.registry.get(parentId!)?.state, "running");
          return followup.promise;
        }
        if (turn === 1) {
          childId = (await runtime.launch(input, { context: null, parentId: request.run.id })).id;
          return "Waiting";
        }
        return "Parent synthesis";
      },
      async () => "followup",
    );
    t.after(() => runtime.shutdown());
    parentId = (await runtime.launch(input, { context: null })).id;
    await setImmediate();
    assert.ok(parentId && childId);
    assert.match((await runtime.message(childId, "Check again", parentId)).text, /Queued a follow-up/);
    const unsubscribe = runtime.registry.subscribe(() => {
      if (
        finish === "stop-before-followup" &&
        runtime.registry.get(childId!)?.state === "done" &&
        runtime.registry.get(parentId!)?.state === "running"
      ) {
        runtime.stop(parentId!);
      }
    });
    t.after(unsubscribe);
    first.resolve("Initial nested result");
    await setImmediate();
    assert.equal(followupStarted, finish !== "stop-before-followup");
    assert.equal(notices.length, 0, "the first child completion cannot finish the owner");
    if (finish === "stop-after-followup") runtime.stop(parentId);
    followup.resolve("Follow-up result");
    await setImmediate();
    if (finish === "complete") {
      assert.equal(runtime.registry.get(parentId)?.state, "done");
      assert.equal(runtime.registry.get(childId)?.attemptNumber, 2);
      assert.equal(notices.length, 1);
      assert.ok(notices[0]?.type === "complete");
      assert.match(notices[0].content, /Parent synthesis/);
    } else {
      assert.equal(runtime.registry.get(parentId)?.state, "stopped");
      assert.equal(notices.length, 0);
    }
  });
}

test("queued nested follow-ups survive the owner's supervisor wait", async t => {
  const first = deferred<string>();
  const followup = deferred<string>();
  const beginWait = deferred<void>();
  let childId: string | undefined;
  const { runtime, notices } = setup(
    async (request, _task, turn) => {
      if (request.run.depth === 2) return turn === 1 ? first.promise : followup.promise;
      if (turn === 1) {
        childId = (await runtime.launch(input, { context: null, parentId: request.run.id })).id;
        await beginWait.promise;
        await request.ask("Continue with the nested result?");
        return "Supervisor replied";
      }
      assert.match(_task, /Follow-up result/);
      return "Parent synthesis";
    },
    async () => "followup",
  );
  t.after(() => runtime.shutdown());
  const parent = await runtime.launch(input, { context: null });
  await setImmediate();
  assert.ok(childId && parent.id);
  await runtime.message(childId, "Check again", parent.id);
  beginWait.resolve();
  await setImmediate();
  assert.equal(runtime.registry.get(parent.id)?.state, "waiting");
  first.resolve("Initial result");
  await setImmediate();
  assert.equal(runtime.registry.get(childId)?.attemptNumber, 2);
  assert.equal(runtime.registry.get(parent.id)?.state, "waiting");
  followup.resolve("Follow-up result");
  await setImmediate();
  const question = notices.find(notice => notice.type === "question");
  assert.ok(question?.type === "question");
  runtime.reply(question.details.questionId, "Continue");
  await setImmediate();
  assert.equal(runtime.registry.get(parent.id)?.state, "done");
  const completions = notices.filter(notice => notice.type === "complete");
  assert.equal(completions.length, 1);
  assert.match(completions[0]!.content, /Parent synthesis/);
});

test("explicit foreground nested calls still return their results directly", async t => {
  const { runtime, notices, touched } = setup(async (request, _task) => {
    if (request.run.depth === 2) return "Foreground child result";
    const child = await runtime.launch({ ...input, background: false }, { context: null, parentId: request.run.id });
    assert.match(child.text, /Foreground child result/);
    return "Parent finished";
  });
  t.after(() => runtime.shutdown());
  const result = await runtime.launch({ ...input, background: false }, { context: null });
  assert.match(result.text, /Parent finished/);
  assert.equal(touched.length, 2);
  assert.deepEqual(notices, []);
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
