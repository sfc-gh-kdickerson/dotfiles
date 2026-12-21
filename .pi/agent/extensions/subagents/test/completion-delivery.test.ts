import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { createAssistantMessageEventStream, createFauxCore, fauxAssistantMessage, type Context } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { renderSubagentCompletion } from "../completion-notice.ts";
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

const mailbox = <T>() => {
  const items: T[] = [];
  const readers: ((value: T) => void)[] = [];
  return {
    put(value: T) {
      const reader = readers.shift();
      if (reader) reader(value);
      else items.push(value);
    },
    next(): Promise<T> {
      if (items.length) return Promise.resolve(items.shift()!);
      return new Promise(resolve => readers.push(resolve));
    },
  };
};

type Completion = Extract<Notice, { type: "complete" }>;
type CompletionMessage = {
  role: "custom";
  customType: string;
  content: string;
  display: boolean;
  details?: unknown;
  timestamp: number;
};
const isCompletion = (message: { role: string }): message is CompletionMessage =>
  message.role === "custom" && "customType" in message && message.customType === "subagents-complete";

// Load the UI component beside the installed coding-agent, not the workspace's separate pi-tui version.
const { CustomMessageComponent } = (await import(
  new URL("./modes/interactive/components/custom-message.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href
)) as {
  CustomMessageComponent: new (
    message: CompletionMessage,
    renderer: typeof renderSubagentCompletion,
  ) => { render(width: number): string[]; setExpanded(value: boolean): void; invalidate(): void };
};

const render = (message: CompletionMessage, expanded: boolean, width = 120) => {
  const component = new CustomMessageComponent(message, renderSubagentCompletion);
  component.setExpanded(expanded);
  const lines = () => component.render(width).map(stripVTControlCharacters);
  const first = lines();
  component.invalidate();
  assert.deepEqual(lines(), first, "render invalidation must replace content rather than append it");
  return first;
};

// This is bridge integration, not full-index integration: the inline extension mirrors index.ts's
// complete-notice sendMessage call. Real child creation, MCP, user extensions and provider I/O are excluded.
const fixture = async (t: TestContext, steer: "delivered" | "followup" = "delivered") => {
  const dir = mkdtempSync(join(tmpdir(), "pi-completion-delivery-"));
  const model = createFauxCore({ provider: "completion-delivery-offline", models: [{ id: "parent" }] }).getModel();
  const requests: { context: Context; finish(): void }[] = [];
  const requestInbox = mailbox<(typeof requests)[number]>();
  const children = mailbox<{
    id: string;
    task: string;
    signal: AbortSignal;
    finish: (reply: string) => void;
  }>();
  const notices: Completion[] = [];
  const completionInbox = mailbox<Completion>();
  const events: AgentSessionEvent[] = [];
  const firstAssistantStart = deferred<void>();
  const errors: unknown[] = [];
  const activeParents: AgentSession[] = [];
  let autoFinish = false;
  let api: ExtensionAPI | undefined;

  const startParent = async (manager = SessionManager.inMemory(dir)) => {
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noExtensions: true,
      disabledBuiltinExtensions: ["mcp"],
      noContextFiles: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      systemPrompt: "Offline completion delivery fixture.",
      extensionFactories: [
        pi => {
          api = pi;
          pi.registerMessageRenderer("subagents-complete", renderSubagentCompletion);
          pi.registerProvider(model.provider, {
            baseUrl: model.baseUrl,
            apiKey: "offline",
            api: model.api,
            models: [model],
            streamSimple(current, context) {
              assert.ok(requests.length < 32, "unexpected unbounded parent continuation");
              const stream = createAssistantMessageEventStream();
              const partial = { ...fauxAssistantMessage(""), api: current.api, provider: current.provider, model: current.id };
              stream.push({ type: "start", partial });
              let finished = false;
              const request = {
                context: structuredClone(context),
                finish() {
                  if (finished) return;
                  finished = true;
                  const message = { ...partial, content: [{ type: "text" as const, text: "Offline parent response" }] };
                  stream.push({ type: "done", reason: "stop", message });
                },
              };
              requests.push(request);
              requestInbox.put(request);
              if (autoFinish) request.finish();
              return stream;
            },
          });
        },
      ],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const modelRuntime = await ModelRuntime.create({
      authPath: join(dir, "auth.json"),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const { session } = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      resourceLoader,
      modelRuntime,
      model,
      sessionManager: manager,
      tools: [],
    });
    await session.bindExtensions({ onError: error => errors.push(error) });
    session.subscribe(event => {
      events.push(event);
      if (event.type === "message_start" && event.message.role === "assistant") firstAssistantStart.resolve();
    });
    activeParents.push(session);
    return session;
  };

  const runtime = createSubagentRuntime({
    settings: parseSubagentSettings({ subagents: { quietAfterSeconds: 0, maxLiveRuns: 4 } }).value,
    definitions: new Map([[DELEGATE.name, DELEGATE]]),
    onError: error => errors.push(error),
    notify(notice) {
      if (notice.type !== "complete") return;
      notices.push(notice);
      assert.ok(api);
      api.sendMessage(
        { customType: "subagents-complete", content: notice.content, display: true, details: notice.details },
        { triggerTurn: true, deliverAs: "steer" },
      );
      completionInbox.put(notice);
    },
    async spawn(request: SpawnRequest<null>): Promise<ChildSession> {
      const activity = { status: "Offline fake child", output: [], model: "Offline child" };
      let reply = "";
      return {
        activity: () => activity,
        lastReply: () => reply,
        prompt(task, emit, signal) {
          emit(activity);
          const done = deferred<string>();
          children.put({
            id: request.run.id,
            task,
            signal,
            finish(result) {
              reply = result;
              done.resolve(result);
            },
          });
          return done.promise;
        },
        async steer() {
          return steer;
        },
        async dispose() {},
        checkpoint: async () => ({ manager: request.resume?.manager ?? SessionManager.inMemory(dir) }),
        transcript: {
          messages: () => [],
          streaming: () => undefined,
          running: () => false,
          subscribe: () => () => {},
          toolDefinition: () => undefined,
          cwd: dir,
          display: { outputPad: 0, hideThinking: false, codeBlockIndent: "  " },
        },
      };
    },
  });
  t.after(async () => {
    await runtime.shutdown();
    for (const session of activeParents) session.dispose();
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  const session = await startParent();
  const launch = async (label = "same visible label") => {
    const result = await runtime.launch({ label, task: label, cwd: dir, background: true }, { context: null });
    assert.ok(result.id);
    return result.id;
  };
  const drainParent = () => {
    autoFinish = true;
    for (const request of requests) request.finish();
  };
  return {
    session,
    runtime,
    dir,
    events,
    notices,
    completionInbox,
    children,
    requests,
    requestInbox,
    launch,
    drainParent,
    startParent,
    streamStarted: firstAssistantStart.promise,
  };
};

const assertDeliveredOnce = (f: Awaited<ReturnType<typeof fixture>>, expected: Completion[]) => {
  const contents = expected.map(notice => notice.content);
  const actual = (kind: "message_start" | "message_end") =>
    f.events
      .filter(event => event.type === kind && isCompletion(event.message))
      .map(event => {
        assert.ok(event.type === "message_start" || event.type === "message_end");
        return (event.message as CompletionMessage).content;
      });
  assert.deepEqual(actual("message_start"), contents);
  assert.deepEqual(actual("message_end"), contents);
  assert.deepEqual(
    f.session.messages.filter(isCompletion).map(message => message.content),
    contents,
  );
  assert.deepEqual(
    f.session.sessionManager
      .getEntries()
      .filter(entry => entry.type === "custom_message" && entry.customType === "subagents-complete")
      .map(entry => {
        assert.equal(entry.type, "custom_message");
        return entry.content;
      }),
    contents,
  );
  for (const request of f.requests) {
    for (const content of contents) {
      const occurrences = request.context.messages.filter(message =>
        typeof message.content === "string"
          ? message.content === content
          : message.content.some(block => block.type === "text" && block.text === content),
      );
      assert.ok(occurrences.length <= 1, "a completion can reappear as history across requests, but only once per context");
    }
  }
};

test("busy-stream completion is queued, then starts and persists exactly once", async t => {
  const f = await fixture(t);
  await f.launch();
  const child = await f.children.next();
  const parent = f.session.prompt("Hold this parent response open");
  await f.requestInbox.next();
  await f.streamStarted;
  assert.equal(f.session.isStreaming, true);
  child.finish("The child finished while the parent was streaming");
  const completion = await f.completionInbox.next();
  assertDeliveredOnce(f, []);
  f.drainParent();
  await parent;
  await f.session.waitForIdle();
  assertDeliveredOnce(f, [completion]);
  assert.equal(f.requests.length, 2);
});

test("idle completion starts one parent turn and replay preserves one entry without another delivery", async t => {
  initTheme("dark");
  const f = await fixture(t);
  await f.launch();
  (await f.children.next()).finish("One idle completion");
  const completion = await f.completionInbox.next();
  await f.requestInbox.next();
  f.drainParent();
  await f.session.waitForIdle();
  assertDeliveredOnce(f, [completion]);
  assert.equal(f.requests.length, 1);

  const live = f.session.messages.filter(isCompletion);
  const entries = JSON.parse(JSON.stringify([f.session.sessionManager.getHeader(), ...f.session.sessionManager.getEntries()]));
  f.session.dispose();
  const replay = await f.startParent(SessionManager.inMemory(f.dir, undefined, entries));
  const restored = replay.messages.filter(isCompletion);
  assert.equal(restored.length, 1);
  assert.deepEqual(
    restored.map(message => message.content),
    live.map(message => message.content),
  );
  assert.equal(f.requests.length, 1, "replay must not start a provider request");
  assertDeliveredOnce(f, [completion]);
  for (const expanded of [false, true]) {
    for (const width of [36, 120]) {
      assert.deepEqual(render(restored[0]!, expanded, width), render(live[0]!, expanded, width));
    }
  }
});

for (const mode of ["one-at-a-time", "all"] as const) {
  for (const busy of [false, true]) {
    test(`${busy ? "busy" : "idle"} simultaneous completions drain once each with steering mode ${mode}`, async t => {
      const f = await fixture(t);
      f.session.setSteeringMode(mode);
      const ids = await Promise.all([f.launch("first"), f.launch("second"), f.launch("third")]);
      const children = await Promise.all([f.children.next(), f.children.next(), f.children.next()]);
      const parent = busy ? f.session.prompt("Hold the parent stream") : undefined;
      if (busy) {
        await f.requestInbox.next();
        await f.streamStarted;
      }
      for (const [index, child] of children.entries()) child.finish(`Result ${index}`);
      const completions = await Promise.all([f.completionInbox.next(), f.completionInbox.next(), f.completionInbox.next()]);
      if (!busy) await f.requestInbox.next();
      f.drainParent();
      await parent;
      await f.session.waitForIdle();
      assertDeliveredOnce(f, completions);
      assert.equal(new Set(ids).size, 3);
      assert.equal(f.notices.length, 3);
    });
  }
}

test("resume and queued follow-up legitimately complete the same run ID once per attempt", async t => {
  initTheme("dark");
  const f = await fixture(t, "followup");
  const id = await f.launch();
  (await f.children.next()).finish("First attempt result");
  await f.completionInbox.next();
  await f.requestInbox.next();
  f.drainParent();
  await f.session.waitForIdle();

  await f.runtime.message(id, "Resume this run");
  const second = await f.children.next();
  assert.equal(second.id, id);
  const queued = await f.runtime.message(id, "One backend follow-up");
  assert.match(queued.text, /Queued a follow-up/);
  second.finish("Second attempt result");
  await f.completionInbox.next();
  const third = await f.children.next();
  assert.equal(third.id, id);
  assert.equal(third.task, "One backend follow-up");
  third.finish("Third attempt result");
  await f.completionInbox.next();
  await f.session.waitForIdle();
  assertDeliveredOnce(f, f.notices);
  assert.equal(f.notices.length, 3);
  assert.ok(f.notices.every(notice => notice.content.includes(`Run ID: ${id}`)));
  assert.equal(new Set(f.notices.map(notice => notice.content)).size, 3);
  assert.deepEqual(
    f.notices.map(notice => notice.details.attempt),
    [1, 2, 3],
  );
  const messages = f.session.messages.filter(isCompletion);
  const entries = JSON.parse(JSON.stringify([f.session.sessionManager.getHeader(), ...f.session.sessionManager.getEntries()]));
  const requestsBeforeReplay = f.requests.length;
  f.session.dispose();
  const replay = await f.startParent(SessionManager.inMemory(f.dir, undefined, entries));
  const restored = replay.messages.filter(isCompletion);
  assert.equal(restored.length, 3);
  assert.equal(f.requests.length, requestsBeforeReplay);
  assertDeliveredOnce(f, f.notices);
  for (const width of [36, 120]) {
    for (const expanded of [false, true]) {
      const rows = messages.map(message => render(message, expanded, width));
      assert.equal(new Set(rows.map(lines => lines[1])).size, 3, "attempt indicators must distinguish the notice headings");
      assert.deepEqual(
        restored.map(message => render(message, expanded, width)),
        rows,
      );
      for (const [index, lines] of rows.entries()) assert.match(lines.join("\n"), new RegExp(`attempt ${index + 1}`));
    }
  }
});

test("completion attempt headings preserve legacy notices and reject invalid attempt metadata", () => {
  initTheme("dark");
  const message: CompletionMessage = {
    role: "custom",
    customType: "subagents-complete",
    content: "Subagent done: delegate · Legacy result\nRun ID: a2a46c81-b450-4c94-9841-e738c16dc78b\n\nThe saved result",
    display: true,
    details: { model: "Offline child" },
    timestamp: 0,
  };
  const legacy = render(message, false);
  assert.match(legacy.join("\n"), /subagent · done · Offline child · delegate · Legacy result/);
  assert.doesNotMatch(legacy.join("\n"), /attempt/);
  for (const attempt of [undefined, "2", 0, -1, 1.5, Number.NaN]) {
    assert.deepEqual(render({ ...message, details: { model: "Offline child", attempt } }, false), legacy);
  }
  for (const outcome of ["done", "failed"]) {
    const content = message.content.replace("Subagent done:", `Subagent ${outcome}:`);
    for (const expanded of [false, true]) {
      for (const width of [36, 120]) {
        const lines = render({ ...message, content, details: { model: "Offline child", attempt: 2 } }, expanded, width);
        assert.match(lines.join("\n"), new RegExp(`subagent · ${outcome} · attempt 2`));
        assert.ok(lines.every(line => line.length <= width));
      }
    }
  }
});

test("stopped and shutdown attempts suppress late completion instead of delivering a stale notice", async t => {
  const f = await fixture(t);
  const id = await f.launch("stop this attempt");
  const old = await f.children.next();
  f.runtime.stop(id);
  assert.equal(old.signal.aborted, true);
  await assert.rejects(f.runtime.message(id, "Cannot resume a stopped run"), /Only a completed run can be resumed/);
  await f.launch("replacement run");
  const replacement = await f.children.next();
  assert.notEqual(replacement.id, id);
  old.finish("Stale result");
  replacement.finish("Replacement result");
  const completion = await f.completionInbox.next();
  assert.match(completion.content, /Replacement result/);
  await f.requestInbox.next();
  f.drainParent();
  await f.session.waitForIdle();

  await f.launch("finish during shutdown");
  const closing = await f.children.next();
  const shutdown = f.runtime.shutdown();
  assert.equal(closing.signal.aborted, true);
  closing.finish("Too late for a notice");
  await shutdown;
  assertDeliveredOnce(f, [completion]);
  assert.equal(f.notices.length, 1);
});
