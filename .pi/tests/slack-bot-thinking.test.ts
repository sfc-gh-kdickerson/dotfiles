import assert from "node:assert/strict";
import { test } from "node:test";
import type { SlackThread } from "../agent/work-extensions/slack-track/bot/protocol.ts";
import { createSlackApi, SlackApiError, type SlackCall } from "../agent/work-extensions/slack-track/bot/slack.ts";
import { createThinking, SKIP_THINKING_START } from "../agent/work-extensions/slack-track/bot/thinking.ts";

const ownerId = "U12345678";
const teamId = "T12345678";
const thread: SlackThread = { channelId: "D12345678", ts: "1700000000.000000", permalink: "unused" };
const streamTs = "1700000001.123456";
const progress = (title: string, status = "in_progress") => [{ type: "task_update", id: "pi-turn", title, status }];
const params = (title: string, status?: string) => ({ channel: thread.channelId, ts: streamTs, chunks: progress(title, status) });

function clock() {
  let now = 0;
  const tasks = new Map<symbol, { run: () => void; at: number; keepAlive: boolean }>();
  return {
    now: () => now,
    schedule(run: () => void, delayMs: number, keepAlive: boolean) {
      const id = Symbol();
      tasks.set(id, { run, at: now + delayMs, keepAlive });
      return () => void tasks.delete(id);
    },
    tick(ms: number) {
      now += ms;
      for (const [id, task] of tasks) {
        if (task.at > now) continue;
        tasks.delete(id);
        task.run();
      }
    },
    pending: () => tasks.size,
    referenced: () => [...tasks.values()].filter(task => task.keepAlive).length,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(slack?: SlackCall) {
  const time = clock();
  const calls: Array<[string, Record<string, unknown>]> = [];
  const warnings: string[] = [];
  const thinking = createThinking({
    thread,
    ownerId,
    teamId,
    ...time,
    callTimeoutMs: 50,
    warn: label => warnings.push(label),
    async slack(method, args) {
      calls.push([method, args]);
      return slack ? slack(method, args) : { ok: true, ts: streamTs };
    },
  });
  return { thinking, time, calls, warnings };
}

test("a short turn is silent, including after finish", async () => {
  const { thinking, time, calls } = setup();
  thinking.update("Working");
  assert.equal(time.pending(), 1);
  assert.equal(time.referenced(), 0);
  time.tick(1_499);
  assert.equal(await thinking.finish("complete", "Short answer"), "fallback");
  thinking.update("Writing response");
  time.tick(100_000);
  assert.deepEqual(calls, []);
  assert.equal(time.pending(), 0);
});

test("the Slack wire payload updates one stable task ID with coalesced phases", async () => {
  const time = clock();
  const calls: Array<[string, Record<string, string | unknown[]>]> = [];
  const slack = createSlackApi("xoxb-test", {
    async fetch(url, init) {
      assert.equal(init.method, "POST");
      assert.match(String(new Headers(init.headers).get("content-type")), /^application\/x-www-form-urlencoded/);
      assert.ok(init.body instanceof URLSearchParams);
      const args = Object.fromEntries([...init.body].map(([key, value]) => [key, key === "chunks" ? JSON.parse(value) : value]));
      calls.push([new URL(url).pathname, args]);
      return Response.json({ ok: true, ts: streamTs });
    },
  });
  const thinking = createThinking({ thread, ownerId, teamId, slack, ...time });
  thinking.update("Working");
  time.tick(1_499);
  thinking.update("Reading context");
  assert.deepEqual(calls, []);
  time.tick(1);
  await thinking.idle();
  assert.deepEqual(calls, [
    [
      "/api/chat.startStream",
      {
        channel: thread.channelId,
        thread_ts: thread.ts,
        task_display_mode: "plan",
        chunks: [{ type: "plan_update", title: "Thinking steps" }, ...progress("Reading context")],
      },
    ],
  ]);

  thinking.update("Reading context");
  assert.equal(time.pending(), 1); // Only automatic stream cleanup.
  assert.equal(time.referenced(), 1);
  thinking.update("Checking output");
  time.tick(999);
  thinking.update("Running checks");
  assert.equal(calls.length, 1);
  time.tick(1);
  await thinking.idle();
  assert.deepEqual(calls[1], ["/api/chat.appendStream", params("Running checks")]);

  thinking.update("Writing response");
  const finish = thinking.finish("complete", "**Done** <@UOTHER000> & confirmed");
  assert.equal(thinking.finish("interrupted"), finish);
  assert.equal(await finish, "delivered");
  time.tick(100_000);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], [
    "/api/chat.stopStream",
    {
      ...params("Writing response", "complete"),
      chunks: [...progress("Writing response", "complete"), { type: "markdown_text", text: "**Done** &lt;@UOTHER000&gt; &amp; confirmed" }],
    },
  ]);
  assert.equal(time.pending(), 0);
});

test("recipient IDs are included for a non-DM stream", async () => {
  const time = clock();
  const calls: Record<string, unknown>[] = [];
  const thinking = createThinking({
    thread: { ...thread, channelId: "C12345678" },
    ownerId,
    teamId,
    ...time,
    async slack(_method, args) {
      calls.push(args);
      return { ok: true, ts: streamTs };
    },
  });
  thinking.update("Working");
  time.tick(1_500);
  await thinking.idle();
  await thinking.finish("complete");
  assert.equal(calls[0]?.recipient_user_id, ownerId);
  assert.equal(calls[0]?.recipient_team_id, teamId);
});

test("finish during start waits for the stream timestamp and closes with the latest phase", async () => {
  const opening = deferred<Record<string, unknown>>();
  const { thinking, time, calls } = setup(async method => (method === "chat.startStream" ? opening.promise : { ok: true }));
  thinking.update("Working");
  time.tick(1_500);
  await Promise.resolve();
  for (let i = 0; i < 100; i++) thinking.update(i % 2 ? "Running checks" : "Reading context");
  assert.equal(time.pending(), 1); // Only the Slack call deadline.
  assert.equal(time.referenced(), 1);
  const finish = thinking.finish("stopped");
  thinking.update("Writing response");
  assert.equal(calls.length, 1);
  opening.resolve({ ok: true, ts: streamTs });
  await finish;
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ["chat.stopStream", params("Running checks · Stopped", "error")]);
  assert.equal(time.pending(), 0);
});

test("suspension cancels a pending start but updates a stream that was already opening", async () => {
  const opening = deferred<Record<string, unknown>>();
  const { thinking, time, calls } = setup(async method => (method === "chat.startStream" ? opening.promise : { ok: true }));
  thinking.update("Working");
  time.tick(1_000);
  thinking.update("Waiting for your answer", { allowStart: false });
  assert.equal(time.pending(), 0);
  time.tick(2_000);
  assert.deepEqual(calls, []);

  thinking.update("Reading context", { allowStart: true });
  time.tick(0);
  await Promise.resolve();
  assert.equal(calls[0]?.[0], "chat.startStream");
  thinking.update("Waiting for your answer", { allowStart: false });
  opening.resolve({ ok: true, ts: streamTs });
  await thinking.idle();
  time.tick(1_000);
  await thinking.idle();
  assert.deepEqual(calls[1], ["chat.appendStream", params("Waiting for your answer")]);
  await thinking.finish("complete");
  assert.equal(time.pending(), 0);
});

test("a Slack Stop received before the start response skips cleanup only for the named stream", async () => {
  for (const match of [true, false]) {
    const opening = deferred<Record<string, unknown>>();
    const { thinking, time, calls, warnings } = setup(async method => (method === "chat.startStream" ? opening.promise : { ok: true }));
    thinking.update("Working");
    time.tick(1_500);
    await Promise.resolve();
    thinking.noteSlackStop([match ? streamTs : "1700000001.123457"]);
    const stopped = thinking.wasStoppedBySlack();
    const finished = thinking.finish("stopped");
    opening.resolve({ ok: true, ts: streamTs });
    assert.equal(await stopped, match);
    await finished;
    assert.deepEqual(
      calls.map(([name]) => name),
      match ? ["chat.startStream"] : ["chat.startStream", "chat.stopStream"],
    );
    assert.equal(time.pending(), 0);
    assert.deepEqual(warnings, []);
  }
});

test("a guarded start skipped before dispatch may open after suspension ends", async () => {
  const opening = deferred<Record<string, unknown>>();
  let starts = 0;
  const { thinking, time, calls, warnings } = setup(async method => {
    if (method === "chat.startStream" && starts++ === 0) return opening.promise;
    return { ok: true, ts: streamTs };
  });
  thinking.update("Working");
  time.tick(1_500);
  await Promise.resolve();
  thinking.update("Waiting for your answer", { allowStart: false });
  opening.resolve(SKIP_THINKING_START);
  await thinking.idle();
  time.tick(1_000);
  assert.equal(calls.length, 1);
  thinking.update("Reading context");
  time.tick(0);
  await thinking.idle();
  await thinking.finish("complete");
  assert.deepEqual(
    calls.map(([method]) => method),
    ["chat.startStream", "chat.startStream", "chat.stopStream"],
  );
  assert.deepEqual(warnings, []);
});

test("a long turn closes its stream early without indicating the turn finished", async () => {
  const time = clock();
  const opening = deferred<Record<string, unknown>>();
  const calls: string[] = [];
  let closing: unknown;
  const thinking = createThinking({
    thread,
    ownerId,
    teamId,
    ...time,
    callTimeoutMs: 0,
    async slack(method, params) {
      calls.push(method);
      if (method === "chat.stopStream") closing = params.chunks;
      return method === "chat.startStream" ? opening.promise : { ok: true };
    },
  });
  thinking.update("Working");
  time.tick(1_500);
  await Promise.resolve();
  assert.deepEqual(calls, ["chat.startStream"]);
  assert.equal(time.pending(), 0);
  time.tick(20_000); // The serialized start can wait before its Slack wire timeout begins.
  opening.resolve({ ok: true, ts: streamTs });
  await thinking.idle();
  time.tick(9 * 60_000 - 20_000 - 1);
  assert.equal(calls.length, 1);
  time.tick(1);
  await thinking.idle();
  thinking.update("Writing response");
  time.tick(1_500);
  assert.equal(await thinking.finish("complete", "Answer after stream closed"), "fallback");
  assert.deepEqual(calls, ["chat.startStream", "chat.stopStream"]);
  assert.deepEqual(closing, [{ type: "task_update", id: "pi-turn", title: "Work continues · see live status", status: "complete" }]);
  assert.equal(time.pending(), 0);
});

test("oversized markdown and stopped turns close progress without sending answer text", async () => {
  for (const [outcome, answer] of [
    ["complete", "<".repeat(3_001)],
    ["stopped", "Aborted output"],
  ] as const) {
    const { thinking, time, calls } = setup();
    thinking.update("Working");
    time.tick(1_500);
    await thinking.idle();
    assert.equal(await thinking.finish(outcome, answer), "fallback");
    assert.deepEqual(calls[1], [
      "chat.stopStream",
      outcome === "stopped" ? params("Working · Stopped", "error") : params("Working", "complete"),
    ]);
  }
});

test("a rejected final stop permits fallback, but indeterminate writes must not duplicate the answer", async () => {
  for (const [error, expected] of [
    [new SlackApiError("slack", "chat.stopStream", "message_not_in_streaming_state"), "fallback"],
    [new SlackApiError("slack", "chat.stopStream", "internal_error"), "unknown"],
    [new SlackApiError("timeout", "chat.stopStream", "timeout"), "unknown"],
  ] as const) {
    const { thinking, time, calls } = setup(async method => {
      if (method === "chat.stopStream") throw error;
      return { ok: true, ts: streamTs };
    });
    thinking.update("Working");
    time.tick(1_500);
    await thinking.idle();
    assert.equal(await thinking.finish("complete", "Settled text"), expected);
    assert.deepEqual(
      calls.map(([method]) => method),
      ["chat.startStream", "chat.stopStream"],
    );
  }
});

test("a completed turn falls back when Slack already stopped its Thinking Steps stream", async () => {
  const { thinking, time, calls } = setup();
  thinking.update("Working");
  time.tick(1_500);
  await thinking.idle();
  thinking.noteSlackStop([streamTs]);
  assert.equal(await thinking.finish("complete", "Settled before Stop could take effect"), "fallback");
  assert.deepEqual(
    calls.map(([method]) => method),
    ["chat.startStream"],
  );
});

const step = (id: number, title: string, state: "pending" | "in_progress" | "completed") => ({ id, title, state });
const todoChunk = (id: number, title: string, status: string) => ({ type: "task_update", id: `pi-todo-${id}`, title, status });

test("Thinking Steps projects multiple todos as native task updates, including final changes", async () => {
  const { thinking, time, calls } = setup();
  const inspect = { ...step(17, "Inspect\nfiles", "in_progress"), output: "private tool output" };
  const checks = step(22, "Run checks", "pending");
  thinking.update("Working", { plan: [inspect] });
  time.tick(1_500);
  await thinking.idle();
  assert.deepEqual(calls[0]?.[1].chunks, [{ type: "plan_update", title: "Thinking steps" }, ...progress("Working")]);

  thinking.update("Working", { plan: [inspect, checks] });
  time.tick(1_000);
  await thinking.idle();
  assert.deepEqual(calls[1], [
    "chat.appendStream",
    {
      ...params("Working"),
      chunks: [todoChunk(17, "Inspect files", "in_progress"), todoChunk(22, "Run checks", "pending")],
    },
  ]);
  thinking.update("Working", { plan: [{ ...inspect }, { ...checks }] });
  time.tick(1_000);
  assert.equal(calls.length, 2);

  thinking.update("Working", { plan: [step(17, inspect.title, "completed"), checks] });
  time.tick(0);
  await thinking.idle();
  assert.deepEqual(calls[2], ["chat.appendStream", { ...params("Working"), chunks: [todoChunk(17, "Inspect files", "complete")] }]);

  thinking.update("Writing response", { plan: [step(17, inspect.title, "completed"), step(22, checks.title, "completed")] });
  assert.equal(await thinking.finish("complete", "Done"), "delivered");
  assert.deepEqual(calls[3], [
    "chat.stopStream",
    {
      ...params("Writing response", "complete"),
      chunks: [
        ...progress("Writing response", "complete"),
        todoChunk(22, "Run checks", "complete"),
        { type: "markdown_text", text: "Done" },
      ],
    },
  ]);
});

test("stopping a plan does not falsely complete remaining steps", async () => {
  const { thinking, time, calls } = setup();
  const plan = [step(1, "Read", "completed"), step(2, "Edit", "in_progress"), step(3, "Verify", "pending")];
  thinking.update("Working", { plan });
  time.tick(1_500);
  await thinking.idle();
  assert.deepEqual(calls[0]?.[1].chunks, [
    { type: "plan_update", title: "Thinking steps" },
    ...progress("Working"),
    todoChunk(1, "Read", "complete"),
    todoChunk(2, "Edit", "in_progress"),
    todoChunk(3, "Verify", "pending"),
  ]);
  await thinking.finish("stopped");
  assert.deepEqual(calls[1]?.[1].chunks, [
    ...progress("Working · Stopped", "error"),
    todoChunk(2, "Edit", "error"),
    todoChunk(3, "Verify", "error"),
  ]);
});

test("a failed or malformed start never retries and never attempts to stop an unknown stream", async () => {
  for (const slack of [
    () => Promise.reject(new Error("untrusted error details")),
    async () => ({ ok: true }),
    async () => ({ ok: false, ts: streamTs }),
  ]) {
    const { thinking, time, calls, warnings } = setup(slack);
    thinking.update("Working");
    time.tick(1_500);
    await thinking.idle();
    thinking.update("Running checks");
    time.tick(1_000);
    await thinking.finish("complete");
    assert.deepEqual(
      calls.map(([name]) => name),
      ["chat.startStream"],
    );
    assert.deepEqual(warnings, ["Slack Thinking Steps: chat.startStream"]);
    assert.equal(time.pending(), 0);
  }
});

test("a stalled append and stop have finite deadlines; no writes are retried", async () => {
  const append = deferred<Record<string, unknown>>();
  const { thinking, time, calls, warnings } = setup(async method => {
    if (method === "chat.startStream") return { ok: true, ts: streamTs };
    if (method === "chat.appendStream") return append.promise;
    return new Promise(() => {});
  });
  thinking.update("Working");
  time.tick(1_500);
  await thinking.idle();
  thinking.update("Running checks");
  time.tick(1_000);
  await Promise.resolve();
  assert.equal(calls.at(-1)?.[0], "chat.appendStream");
  time.tick(50);
  await thinking.idle();
  append.reject(new Error("untrusted late failure"));
  thinking.update("Writing response");
  time.tick(1_000);
  assert.equal(calls.length, 2);

  const finish = thinking.finish("interrupted");
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls[2], ["chat.stopStream", params("Writing response · Interrupted", "error")]);
  time.tick(50);
  await finish;
  assert.deepEqual(warnings, ["Slack Thinking Steps: chat.appendStream", "Slack Thinking Steps: chat.stopStream"]);
  assert.equal(calls.length, 3);
  assert.equal(time.pending(), 0);
});
