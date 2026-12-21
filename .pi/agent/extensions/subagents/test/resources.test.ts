import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSubagentSettings } from "../config.ts";
import { DELEGATE } from "../definitions.ts";
import { createRunRegistry } from "../registry.ts";
import { createSubagentRuntime, type ChildSession } from "../run.ts";

const input = { task: "offline task", label: "resource test", cwd: "/tmp", background: false };

test("completed children release their executor before returning and retain no live session", async t => {
  let open = 0;
  let created = 0;
  let disposed = 0;
  const runtime = createSubagentRuntime({
    settings: parseSubagentSettings({ subagents: { maxLiveRuns: 1, quietAfterSeconds: 0 } }).value,
    definitions: new Map([[DELEGATE.name, DELEGATE]]),
    notify: () => {},
    onError: error => assert.fail(String(error)),
    async spawn(): Promise<ChildSession> {
      open++;
      created++;
      return {
        activity: () => ({ status: "offline", output: [] }),
        lastReply: () => "offline result",
        prompt: async () => "offline result",
        steer: async () => {},
        dispose: async () => {
          open--;
          disposed++;
        },
        transcript: {
          messages: () => [],
          streaming: () => undefined,
          running: () => false,
          subscribe: () => () => {},
          toolDefinition: () => undefined,
          cwd: "/tmp",
          display: { outputPad: 0, hideThinking: false, codeBlockIndent: "  " },
        },
      };
    },
  });
  t.after(() => runtime.shutdown());
  for (let n = 1; n <= 6; n++) {
    const result = await runtime.launch(input, { context: null });
    assert.equal(result.error, false);
    assert.equal(open, 0, "finished conversations must not retain executors");
    assert.equal(disposed, n);
    const finished = runtime.registry.get(result.id!);
    assert.equal(finished?.state, "done");
    assert.equal("session" in finished!, false);
  }
  assert.equal(created, 6);
  await runtime.shutdown();
  assert.equal(disposed, created, "shutdown does not dispose completed executors twice");
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
};
const starting = { definition: "delegate", label: "offline", task: "offline", cwd: "/tmp", background: true };
const activity = { status: "offline", output: [] };

test("closing executors hold their slot until cleanup finishes, independently of result retention", async t => {
  const closing = deferred();
  const release = deferred();
  let disposals = 0;
  const registry = createRunRegistry<string>({
    maxDepth: 2,
    maxLiveRuns: 1,
    maxRetainedRuns: 0,
    dispose: async () => {
      disposals++;
      closing.resolve();
      await release.promise;
    },
    onError: error => assert.fail(String(error)),
  });
  t.after(async () => {
    release.resolve();
    await registry.shutdown();
  });
  const run = registry.start(starting);
  registry.attach(run.id, run.attempt, "executor", activity);
  const complete = registry.complete(run.id, run.attempt, { state: "done", result: "offline" });
  await closing.promise;
  assert.equal(registry.get(run.id), undefined);
  assert.throws(() => registry.start(starting), /releasing resources/);
  assert.equal(await registry.complete(run.id, run.attempt, { state: "done", result: "late" }), false);
  release.resolve();
  assert.equal(await complete, true);
  const next = registry.start(starting);
  await registry.complete(next.id, next.attempt, { state: "failed", error: "no executor allocated" });
  await registry.shutdown();
  assert.equal(disposals, 1);
});

test("cancelled startup retains its resource lease until the late executor is released", async t => {
  const closing = deferred();
  const release = deferred();
  let disposals = 0;
  const registry = createRunRegistry<string>({
    maxDepth: 2,
    maxLiveRuns: 1,
    dispose: async () => {
      disposals++;
      closing.resolve();
      await release.promise;
    },
    onError: error => assert.fail(String(error)),
  });
  t.after(async () => {
    release.resolve();
    await registry.shutdown();
  });
  const run = registry.start(starting);
  registry.stop(run.id);
  assert.equal(run.attempt.controller.signal.aborted, true);
  assert.throws(() => registry.start(starting), /stopping startup/);
  assert.equal(registry.attach(run.id, run.attempt, "late executor", activity), false);
  await closing.promise;
  assert.throws(() => registry.start(starting), /releasing resources/);
  release.resolve();
  await registry.released(run.id);
  const next = registry.start(starting);
  await registry.complete(next.id, next.attempt, { state: "failed", error: "offline startup failed" });
  assert.equal(disposals, 1);
});

test("completion, duplicate completion, stop, and shutdown share one executor release", async () => {
  const closing = deferred();
  const release = deferred();
  let disposals = 0;
  const registry = createRunRegistry<string, { conversation: string }>({
    maxDepth: 2,
    maxLiveRuns: 1,
    retain: async conversation => ({ conversation }),
    dispose: async () => {
      disposals++;
      closing.resolve();
      await release.promise;
    },
    onError: error => assert.fail(String(error)),
  });
  const run = registry.start(starting);
  registry.attach(run.id, run.attempt, "conversation data", activity);
  const complete = registry.complete(run.id, run.attempt, { state: "done", result: "offline" });
  await closing.promise;
  const done = registry.get(run.id);
  assert.ok(done?.state === "done");
  assert.equal("session" in done, false);
  assert.deepEqual(done.retained, { conversation: "conversation data" });
  assert.throws(() => registry.resume(run.id), /resources are still being released/);
  assert.equal(registry.stop(run.id), false);
  assert.equal(await registry.complete(run.id, run.attempt, { state: "failed", error: "late" }), false);
  const shutdown = registry.shutdown();
  release.resolve();
  await Promise.all([complete, shutdown]);
  assert.equal(disposals, 1);
});
