import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { watchQuietRuns } from "../quiet.ts";
import { createRunRegistry, type Activity } from "../registry.ts";
import { describeQuietRun } from "../status.ts";

const input = { definition: "delegate", label: "Check tests", task: "Run the tests", cwd: "/tmp", background: true };
const activity: Activity = { status: "Thinking…", output: [] };
const setup = (t: TestContext, threshold = 1000) => {
  let now = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const registry = createRunRegistry<null>({
    maxDepth: 2,
    maxLiveRuns: 4,
    now: () => now,
    dispose: async () => {},
    onError: error => {
      throw error;
    },
  });
  const notices: { id: string; rootId: string; quietFor: number }[] = [];
  const messages: string[] = [];
  const stopWatching = watchQuietRuns(registry, threshold, (run, root, quietFor) => {
    notices.push({ id: run.id, rootId: root.id, quietFor });
    messages.push(describeQuietRun(run, root, run.label, quietFor).content);
  });
  t.after(stopWatching);
  const advance = (ms: number) => {
    now += ms;
    t.mock.timers.tick(ms);
  };
  return { registry, notices, messages, advance, now: () => now };
};

test("alerts without incoming events, once per quiet stretch, and re-arms on progress", async t => {
  const { registry, notices, advance, now } = setup(t);
  const run = registry.start(input);
  const expectNotice = { id: run.id, rootId: run.id, quietFor: 1000 };
  advance(999);
  assert.deepEqual(notices, []);
  advance(1);
  assert.deepEqual(notices, [expectNotice]);
  advance(1000);
  registry.attach(run.id, run.attempt, null, activity);
  advance(900);
  const progress = { at: now(), detail: "model streamed reasoning" };
  registry.update(run.id, run.attempt, { ...activity, progress });
  advance(900);
  assert.deepEqual(notices, [expectNotice]);
  // Re-rendering or receiving a heartbeat is activity, but not progress.
  registry.update(run.id, run.attempt, { ...activity, progress, lastOutputAt: now() });
  assert.equal(registry.get(run.id)?.lastActivityAt, now());
  advance(100);
  assert.deepEqual(notices, [expectNotice, expectNotice]);
  advance(1000);
  assert.equal(notices.length, 2);
  await registry.complete(run.id, run.attempt, { state: "done", result: "ok" });
  const resumed = registry.resume(run.id);
  registry.attach(run.id, resumed.attempt, null, activity);
  registry.update(run.id, run.attempt, { ...activity, progress: { at: now(), detail: "stale callback" } });
  advance(1000);
  assert.deepEqual(notices, [expectNotice, expectNotice, expectNotice]);
  registry.update(run.id, resumed.attempt, { ...activity, progress: { at: now(), detail: "resumed work" } });
  registry.stop(run.id);
  advance(1000);
  assert.equal(notices.length, 3);
});

test("only watches the nested leaf, skips a supervisor wait, and defers to the retry deadline", t => {
  const { registry, notices, messages, advance, now } = setup(t);
  const parent = registry.start(input);
  registry.attach(parent.id, parent.attempt, null, activity);
  const child = registry.start({ ...input, parentId: parent.id, background: false });
  registry.attach(child.id, child.attempt, null, activity);
  registry.wait(child.id, child.attempt, { id: "question", text: "What next?", finish() {} });
  advance(5000);
  assert.deepEqual(notices, []);
  registry.reply("question", "Try again");
  advance(500);
  registry.update(child.id, child.attempt, { ...activity, retryUntil: now() + 900 });
  advance(899);
  assert.deepEqual(notices, []);
  advance(1);
  assert.deepEqual(notices, [{ id: child.id, rootId: parent.id, quietFor: 1400 }]);
  assert.match(messages[0] ?? "", /^Subagent quiet for 1s: Check tests/m);
  assert.ok(messages[0]?.includes(`Run ID: ${parent.id}\nQuiet child run ID: ${child.id}\nLast progress:`));
  registry.stop(parent.id);
  advance(1000);
  assert.equal(notices.length, 1);
});

test("the watchdog can be disabled or disposed with a timer pending", t => {
  const disabled = setup(t, 0);
  const existing = disabled.registry.start(input);
  disabled.advance(5000);
  assert.deepEqual(disabled.notices, []);

  // Use the same test's clock for a second watcher to verify cleanup.
  const seen: string[] = [];
  const stopWatching = watchQuietRuns(disabled.registry, 1000, run => seen.push(run.id));
  disabled.registry.stop(existing.id);
  disabled.registry.start(input);
  stopWatching();
  disabled.advance(5000);
  assert.deepEqual(seen, []);
});
