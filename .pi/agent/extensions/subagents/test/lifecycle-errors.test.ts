import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createBackendSession } from "../backend-session.ts";
import { cleanupFailure } from "../cleanup-error.ts";
import { parseSubagentSettings } from "../config.ts";
import { DELEGATE } from "../definitions.ts";
import { createRunRegistry } from "../registry.ts";
import { createSubagentRuntime, type ChildSession } from "../run.ts";
import type { TranscriptSource } from "../transcript-view.ts";

type Message = ReturnType<TranscriptSource["messages"]>[number];
const input = { task: "offline", label: "offline", cwd: "/tmp", background: false };
const activity = { status: "offline", output: [] };
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
};
const child = (messages: Message[]): ChildSession => ({
  activity: () => activity,
  prompt: async () => "done",
  steer: async () => {},
  lastReply: () => "",
  dispose: async () => {},
  transcript: {
    messages: () => messages,
    streaming: () => undefined,
    running: () => false,
    subscribe: () => () => {},
    toolDefinition: () => undefined,
    cwd: "/tmp",
    display: { outputPad: 0, hideThinking: false, codeBlockIndent: "  " },
  },
});
const runtimeFor = (session: ChildSession, onError: (error: unknown) => void) =>
  createSubagentRuntime({
    settings: parseSubagentSettings({ subagents: { maxLiveRuns: 1, quietAfterSeconds: 0 } }).value,
    definitions: new Map([[DELEGATE.name, DELEGATE]]),
    notify: () => {},
    onError,
    spawn: async () => session,
  });

test("checkpoint failure preserves the completed transcript and releases the executor", async t => {
  const messages: Message[] = [{ role: "user", content: "retained conversation", timestamp: 1 }];
  const session = child(messages);
  const failure = new Error("checkpoint unavailable");
  let disposed = 0;
  session.checkpoint = async () => {
    throw failure;
  };
  session.dispose = async () => {
    disposed++;
  };
  const errors: unknown[] = [];
  const runtime = runtimeFor(session, error => errors.push(error));
  t.after(() => runtime.shutdown());
  const result = await runtime.launch(input, { context: null });
  assert.equal(result.error, false);
  assert.equal(disposed, 1);
  assert.deepEqual(errors, [failure]);
  const finished = runtime.registry.get(result.id!);
  assert.ok(finished?.state === "done");
  assert.deepEqual(finished.retained?.transcript.messages(), messages);
  assert.equal(finished.retained?.resume, undefined);
  await assert.rejects(runtime.message(result.id!, "follow up"), /no resumable conversation checkpoint/);
});

test("stopped transcripts include final messages appended while cancellation unwinds", async t => {
  const messages: Message[] = [];
  const session = child(messages);
  const entered = deferred();
  const release = deferred();
  let disposed = 0;
  session.prompt = async () => {
    entered.resolve();
    await release.promise;
    messages.push({ role: "user", content: "final cancellation message", timestamp: 1 });
    throw new Error("cancelled");
  };
  session.dispose = async () => {
    disposed++;
    release.resolve();
  };
  const runtime = runtimeFor(session, error => assert.fail(String(error)));
  t.after(async () => {
    release.resolve();
    await runtime.shutdown();
  });
  const work = runtime.launch(input, { context: null });
  await entered.promise;
  const run = runtime.registry.snapshot()[0];
  assert.ok(run);
  const id = run.id;
  runtime.stop(id);
  const result = await work;
  assert.equal(result.error, true);
  assert.equal(disposed, 1);
  const stopped = runtime.registry.get(id);
  assert.ok(stopped?.state === "stopped");
  assert.equal(stopped.retained?.transcript.messages().length, 1);
  assert.deepEqual(stopped.retained?.transcript.messages(), messages);
});

test("resume uses current owner authorization while preserving the conversation and launch restrictions", async t => {
  const manager = SessionManager.inMemory("/tmp");
  const first = { trusted: true };
  const current = { trusted: false };
  const contexts: { trusted: boolean }[] = [];
  const runtime = createSubagentRuntime<{ trusted: boolean }>({
    settings: parseSubagentSettings({ subagents: { quietAfterSeconds: 0 } }).value,
    definitions: new Map([[DELEGATE.name, DELEGATE]]),
    notify: () => {},
    onError: error => assert.fail(String(error)),
    async spawn(request) {
      contexts.push(request.context);
      assert.equal(request.model, "provider/original");
      assert.deepEqual(request.inherited, { tools: ["write"], skills: [], mcp: [] });
      if (request.resume) assert.equal(request.resume.manager, manager);
      const session = child([]);
      session.checkpoint = async () => ({ manager });
      return session;
    },
  });
  t.after(() => runtime.shutdown());
  const result = await runtime.launch(
    { ...input, model: "provider/original" },
    {
      context: first,
      deny: { tools: ["write"], skills: [], mcp: [] },
    },
  );
  await runtime.message(result.id!, "follow up", undefined, undefined, current);
  assert.deepEqual(contexts, [first, current]);
});

test("unconfirmed executor cleanup retains capacity and surfaces failure without retrying disposal", async () => {
  const failure = new Error("owned executor exit unconfirmed");
  const errors: unknown[] = [];
  let disposals = 0;
  const registry = createRunRegistry<string, string>({
    maxDepth: 2,
    maxLiveRuns: 1,
    retain: async value => value,
    dispose: async () => {
      disposals++;
      throw failure;
    },
    onError: error => errors.push(error),
  });
  const request = { ...input, definition: "delegate" };
  const run = registry.start(request);
  registry.attach(run.id, run.attempt, "executor", activity);
  await assert.rejects(registry.complete(run.id, run.attempt, { state: "done", result: "done" }), error => error === failure);
  assert.deepEqual(errors, [failure]);
  assert.throws(() => registry.start(request), /resource cleanup failed/);
  assert.throws(
    () => registry.resume(run.id),
    error => error === failure,
  );
  await assert.rejects(registry.released(run.id), error => error === failure);
  await assert.rejects(registry.shutdown(), AggregateError);
  await assert.rejects(registry.shutdown(), AggregateError);
  assert.equal(disposals, 1);
});

test("stopped transcripts remain readable when executor cleanup is unconfirmed", async () => {
  const failure = new Error("cleanup unconfirmed");
  const registry = createRunRegistry<string, string>({
    maxDepth: 2,
    maxLiveRuns: 1,
    retain: async value => value,
    dispose: async () => {
      throw failure;
    },
    onError: () => {},
  });
  const run = registry.start({ ...input, definition: "delegate" });
  registry.attach(run.id, run.attempt, "cancelled conversation", activity);
  registry.stop(run.id);
  await assert.rejects(registry.released(run.id), error => error === failure);
  const stopped = registry.get(run.id);
  assert.ok(stopped?.state === "stopped");
  assert.equal(stopped.retained, "cancelled conversation");
  await assert.rejects(registry.shutdown(), AggregateError);
});

test("failed startup cleanup preserves its resource lease across the factory rejection", async () => {
  const runtime = createSubagentRuntime({
    settings: parseSubagentSettings({ subagents: { maxLiveRuns: 1, quietAfterSeconds: 0 } }).value,
    definitions: new Map([[DELEGATE.name, DELEGATE]]),
    notify: () => {},
    onError: () => {},
    spawn: async () => {
      throw cleanupFailure(new Error("startup executor exit unconfirmed"));
    },
  });
  const result = await runtime.launch(input, { context: null });
  assert.equal(result.error, true);
  assert.throws(() => runtime.launch(input, { context: null }), /resource cleanup failed/);
  await assert.rejects(runtime.shutdown(), AggregateError);
});

test("background cleanup rejection is handled while the failed executor remains owned", async () => {
  const session = child([]);
  const failure = new Error("background exit unconfirmed");
  session.dispose = async () => {
    throw failure;
  };
  const errors: unknown[] = [];
  const runtime = runtimeFor(session, error => errors.push(error));
  await runtime.launch({ ...input, background: true }, { context: null });
  await setImmediate();
  assert.ok(errors.includes(failure));
  assert.throws(() => runtime.launch(input, { context: null }), /resource cleanup failed/);
  await assert.rejects(runtime.shutdown(), AggregateError);
});

test("a failed backend checkpoint does not turn confirmed cleanup into a cleanup failure", async () => {
  const failure = new Error("native checkpoint unavailable");
  let closes = 0;
  const session = await createBackendSession({
    create: async () => ({
      run: async () => "done",
      steer: async () => "followup",
      checkpoint: async () => {
        throw failure;
      },
      close: async () => {
        closes++;
      },
    }),
    options: {
      cwd: "/tmp",
      model: "offline",
      systemPrompt: "offline",
      signal: new AbortController().signal,
      requireUnrestrictedTools() {},
      authorizeTool() {},
    },
    alias: "backend/offline",
    name: "Offline",
    manager: SessionManager.inMemory("/tmp"),
    settings: SettingsManager.inMemory({}),
  });
  await session.prompt("offline", () => {}, new AbortController().signal);
  await assert.rejects(session.checkpoint!(), error => error === failure);
  await session.dispose();
  assert.equal(closes, 1);
});
