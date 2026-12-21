import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { AgentSession, SessionManager, type ExtensionAPI, type McpExtensionOptions } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parseSubagentSettings } from "../config.ts";
import { DELEGATE } from "../definitions.ts";
import { createSubagentRuntime, type SpawnRequest } from "../run.ts";
import { createChild, type Transcripts } from "../session.ts";

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
};

type Transport = ReturnType<NonNullable<McpExtensionOptions["createTransport"]>>;
type Request = Parameters<Transport["send"]>[0];

/** Real SDK sessions and MCP clients; all provider and transport I/O stays in this process. */
const fixture = (t: TestContext, options: { transcripts?: Transcripts; maxLiveRuns?: number; slowInitialize?: boolean } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-native-lifecycle-"));
  const offline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  const cleanup: (() => void | Promise<void>)[] = [];
  t.mock.method(globalThis, "fetch", async () => assert.fail("native lifecycle tests must not use network"));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
  const faux = createFauxCore({ provider: "native-lifecycle-offline", models: [{ id: "fixture", name: "Offline fixture" }] });
  const model = faux.getModel();
  const context = {
    cwd: dir,
    isProjectTrusted: () => true,
    model,
    modelRegistry: { getAll: () => [model] },
    thinkingLevel: "off" as const,
    sessionManager: { getSessionFile: () => join(dir, "parent.jsonl") },
  };
  const packets: TranscriptContext[] = [];
  const sessions: AgentSession[] = [];
  const disposed = new Map<AgentSession, number>();
  const shutdowns: AgentSession[] = [];
  const lifecycle: string[] = [];
  const runtimeErrors: unknown[] = [];
  const activeSessions = new Set<AgentSession>();
  let peakSessions = 0;
  let extensionSetup: (pi: ExtensionAPI) => void = () => {};
  const bind = AgentSession.prototype.bindExtensions;
  t.mock.method(AgentSession.prototype, "bindExtensions", async function (this: AgentSession, ...args: Parameters<typeof bind>) {
    sessions.push(this);
    activeSessions.add(this);
    peakSessions = Math.max(peakSessions, activeSessions.size);
    return bind.apply(this, args);
  });
  const dispose = AgentSession.prototype.dispose;
  t.mock.method(AgentSession.prototype, "dispose", function (this: AgentSession) {
    assert.equal(this.isIdle, true, "native session disposal must wait for prompt/tool idle");
    disposed.set(this, (disposed.get(this) ?? 0) + 1);
    activeSessions.delete(this);
    lifecycle.push("dispose");
    return dispose.call(this);
  });
  const initializeStarted = deferred();
  const initializeRelease = deferred();
  if (!options.slowInitialize) initializeRelease.resolve();
  const transports: { closeCount: number; closed: boolean; pendingInitialize: boolean }[] = [];
  let activeTransports = 0;
  let peakTransports = 0;
  const mcp: McpExtensionOptions = {
    logPath: join(dir, "mcp.log"),
    loadConfig: () => ({
      errors: [],
      servers: [{ name: "fixture", source: "offline", config: { type: "stdio", command: "not-a-real-process", exposure: "direct" } }],
    }),
    createTransport() {
      const record = { closeCount: 0, closed: false, pendingInitialize: false };
      transports.push(record);
      activeTransports++;
      peakTransports = Math.max(peakTransports, activeTransports);
      let receive: Parameters<Transport["onMessage"]>[0] | undefined;
      const respond = (request: Request, result: object) => {
        if ("id" in request) queueMicrotask(() => receive?.({ jsonrpc: "2.0", id: request.id, result }));
      };
      return {
        async start() {},
        async close() {
          record.closeCount++;
          if (!record.closed) activeTransports--;
          record.closed = true;
          lifecycle.push("transport:close");
        },
        onMessage(fn) {
          receive = fn;
          return () => {
            receive = undefined;
          };
        },
        onError: () => () => {},
        onClose: () => () => {},
        async send(request) {
          if (!("method" in request) || !("id" in request)) return;
          if (request.method === "initialize") {
            record.pendingInitialize = true;
            initializeStarted.resolve();
            void initializeRelease.promise.then(() => {
              record.pendingInitialize = false;
              if (!record.closed) {
                respond(request, {
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: {} },
                  serverInfo: { name: "offline fixture", version: "1" },
                });
              }
            });
          } else if (request.method === "tools/list") {
            respond(request, {
              tools: [{ name: "ping", description: "Offline ping", inputSchema: { type: "object", properties: {} } }],
            });
          } else if (request.method === "tools/call") {
            respond(request, { content: [{ type: "text", text: "offline pong" }] });
          } else assert.fail(`Unexpected offline MCP method: ${request.method}`);
        },
      };
    },
  };
  const spawn = async (request: SpawnRequest<typeof context>) =>
    createChild(request, {
      piAgentDir: dir,
      transcripts: options.transcripts ?? "memory",
      mcp,
      controls: () => pi => {
        pi.registerProvider(model.provider, {
          baseUrl: model.baseUrl,
          apiKey: "offline-fixture-not-a-credential",
          api: model.api,
          models: [model],
          streamSimple(current, packet, streamOptions) {
            packets.push(structuredClone(packet));
            return faux.streamSimple(current, packet, streamOptions);
          },
        });
        pi.on("session_shutdown", (_event, ctx) => {
          assert.equal(ctx.isIdle(), true, "extension shutdown must not race a prompt or tool");
          const session = sessions.find(candidate => candidate.sessionManager === ctx.sessionManager && !shutdowns.includes(candidate));
          assert.ok(session, "every shutdown belongs to a fresh native session");
          shutdowns.push(session);
          lifecycle.push("shutdown");
        });
        extensionSetup(pi);
      },
    });
  const runtime = createSubagentRuntime({
    settings: parseSubagentSettings({ subagents: { maxLiveRuns: options.maxLiveRuns ?? 1, quietAfterSeconds: 0 } }).value,
    definitions: new Map([[DELEGATE.name, DELEGATE]]),
    notify: () => {},
    onError: error => runtimeErrors.push(error),
    spawn,
  });
  t.after(async () => {
    initializeRelease.resolve();
    try {
      for (const finish of cleanup) await finish();
      await runtime.shutdown();
      assert.deepEqual(runtimeErrors, []);
    } finally {
      if (offline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = offline;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const request = (signal = new AbortController().signal): SpawnRequest<typeof context> => ({
    context,
    run: { id: "direct", cwd: dir, label: "offline native", definition: DELEGATE.name, depth: 1, background: false, task: "task" },
    definition: DELEGATE,
    signal,
    ask: async () => "offline answer",
  });
  return {
    dir,
    context,
    faux,
    runtime,
    spawn,
    request,
    sessions,
    disposed,
    shutdowns,
    packets,
    transports,
    lifecycle,
    initializeStarted,
    initializeRelease,
    cleanup(fn: () => void | Promise<void>) {
      cleanup.push(fn);
    },
    setup(fn: typeof extensionSetup) {
      extensionSetup = fn;
    },
    resources: () => ({ sessions: activeSessions.size, transports: activeTransports, peakSessions, peakTransports }),
  };
};

const conversation = (packet: TranscriptContext) =>
  packet.messages.flatMap(message => {
    if (message.role !== "user" && message.role !== "assistant") return [];
    const content =
      typeof message.content === "string"
        ? message.content
        : message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
    return content ? [`${message.role}:${content}`] : [];
  });

for (const transcripts of ["memory", "persist"] as const) {
  test(`native foreground completion and repeated ${transcripts} resume release executors but keep the conversation`, async t => {
    const f = fixture(t, { transcripts });
    const prompts = ["first prompt", "second prompt", "third prompt", "fourth prompt"];
    const replies = ["first reply", "second reply", "third reply", "fourth reply"];
    let id: string | undefined;
    let manager: SessionManager | undefined;
    const expected: string[] = [];
    for (let index = 0; index < prompts.length; index++) {
      f.faux.setResponses([fauxAssistantMessage(replies[index]!)]);
      const result =
        index === 0
          ? await f.runtime.launch(
              { task: prompts[index]!, label: "offline lifecycle", cwd: f.dir, background: false },
              { context: f.context },
            )
          : await f.runtime.message(id!, prompts[index]!);
      assert.equal(result.error, false);
      id ??= result.id;
      assert.equal(result.id, id);
      assert.match(result.text, new RegExp(replies[index]!));
      expected.push(`user:${prompts[index]}`);
      assert.deepEqual(conversation(f.packets[index]!), expected, "fresh executor must send every previous turn to the fake provider");
      expected.push(`assistant:${replies[index]}`);
      assert.equal(f.resources().sessions, 0, "foreground tool result must not precede native disposal");
      assert.equal(f.resources().transports, 0, "foreground tool result must not retain an MCP transport");
      assert.equal(f.transports.length, index + 1, "each fresh executor opens its own MCP transport");
      assert.deepEqual(
        f.transports.map(transport => transport.closeCount),
        Array(index + 1).fill(1),
      );
      assert.equal(f.shutdowns.length, index + 1);
      assert.equal(f.sessions.length, index + 1);
      assert.equal(new Set(f.sessions).size, index + 1, "resume must construct a new AgentSession");
      const current = f.sessions[index]!;
      manager ??= current.sessionManager;
      assert.equal(current.sessionManager, manager, "the data-only checkpoint reuses the same SessionManager");
      assert.equal(f.disposed.get(current), 1);
      const run = f.runtime.registry.get(id!);
      assert.equal(run?.state, "done");
      assert.ok(run && "retained" in run && run.retained);
      assert.equal("session" in run, false);
      assert.equal(run.retained.resume?.state.manager, manager);
      assert.equal(run.retained.transcript.running(), false);
      assert.equal(run.retained.transcript.streaming(), undefined);
      const saved = run.retained.transcript.messages();
      assert.deepEqual(
        saved
          .filter(message => message.role === "user" || message.role === "assistant")
          .map(message => {
            const text =
              typeof message.content === "string"
                ? message.content
                : message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
            return `${message.role}:${text}`;
          }),
        expected,
        "completed transcript remains browseable after disposal",
      );
      if (transcripts === "persist") {
        const file = manager.getSessionFile();
        assert.ok(file);
        const persisted = readFileSync(file, "utf8")
          .split("\n")
          .filter(Boolean)
          .map(line => JSON.parse(line));
        assert.equal(
          persisted.filter(entry => entry.type === "message" && ["user", "assistant"].includes(entry.message.role)).length,
          expected.length,
        );
        const reopened = SessionManager.open(file);
        const restored = reopened.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
        assert.equal(restored.filter(message => message.role === "user" || message.role === "assistant").length, expected.length);
      } else assert.equal(manager.isPersisted(), false);
    }
    assert.deepEqual(f.resources(), { sessions: 0, transports: 0, peakSessions: 1, peakTransports: 1 });
    await f.runtime.shutdown();
    assert.deepEqual([...f.disposed.values()], [1, 1, 1, 1]);
    assert.deepEqual(
      f.transports.map(transport => transport.closeCount),
      [1, 1, 1, 1],
    );
  });
}

test(
  "native async nesting delivers child results in the owning conversation before releasing both executors",
  { timeout: 10_000 },
  async t => {
    const f = fixture(t, { maxLiveRuns: 2 });
    const childStarted = deferred();
    const releaseChild = deferred();
    const ownerSettled = deferred();
    const ownerDone = deferred();
    f.cleanup(() => releaseChild.resolve());
    f.setup(pi => {
      pi.on("agent_settled", (_event, ctx) => {
        if (ctx.sessionManager === f.sessions[0]?.sessionManager) ownerSettled.resolve();
      });
      pi.registerTool({
        name: "launch_background_child",
        label: "Launch background child",
        description: "Launch an offline nested child",
        parameters: Type.Object({}),
        async execute() {
          const owner = f.runtime.registry.snapshot().find(run => run.depth === 1);
          assert.ok(owner);
          const child = await f.runtime.launch(
            { task: "Nested offline task", label: "nested native", cwd: f.dir },
            { context: f.context, parentId: owner.id },
          );
          await childStarted.promise;
          return { content: [{ type: "text", text: child.text }], details: {} };
        },
      });
      pi.registerTool({
        name: "hold_background_child",
        label: "Hold background child",
        description: "Hold the offline child while its owner finishes a turn",
        parameters: Type.Object({}),
        async execute() {
          childStarted.resolve();
          await releaseChild.promise;
          return { content: [{ type: "text", text: "released" }], details: {} };
        },
      });
    });
    f.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("launch_background_child", {})]),
      fauxAssistantMessage([fauxToolCall("hold_background_child", {})]),
      fauxAssistantMessage("Waiting for the nested result"),
      fauxAssistantMessage("Native nested result"),
      fauxAssistantMessage("Native parent synthesis"),
    ]);
    const owner = await f.runtime.launch({ task: "Parent offline task", label: "parent native", cwd: f.dir }, { context: f.context });
    const unsubscribe = f.runtime.registry.subscribe(() => {
      if (f.runtime.registry.get(owner.id!)?.state === "done") ownerDone.resolve();
    });
    t.after(unsubscribe);
    await ownerSettled.promise;
    assert.equal(f.runtime.registry.get(owner.id!)?.state, "running");
    assert.equal(f.resources().sessions, 2);
    releaseChild.resolve();
    await ownerDone.promise;
    await f.runtime.registry.released(owner.id!);
    assert.equal(f.resources().sessions, 0);
    assert.equal(f.resources().transports, 0);
    assert.equal(f.shutdowns.length, 2);
    assert.equal(f.sessions.length, 2, "the owner processes the completion in its existing executor");
    assert.ok(conversation(f.packets.at(-1)!).some(message => /user:Subagent done:[\s\S]*Native nested result/.test(message)));
    const finished = f.runtime.registry.get(owner.id!);
    assert.ok(finished?.state === "done");
    assert.match(finished.result, /Native parent synthesis/);
  },
);

for (const work of ["provider", "tool"] as const) {
  test(`direct native AbortSignal cancels a controlled ${work} and shutdown waits for idle`, async t => {
    const f = fixture(t);
    const started = deferred();
    const aborted = deferred();
    const release = deferred();
    let active = false;
    const hold = async (signal?: AbortSignal) => {
      assert.ok(signal);
      active = true;
      f.lifecycle.push(`${work}:start`);
      signal.addEventListener(
        "abort",
        () => {
          f.lifecycle.push(`${work}:abort`);
          aborted.resolve();
        },
        { once: true },
      );
      started.resolve();
      await release.promise;
      active = false;
      f.lifecycle.push(`${work}:idle`);
    };
    f.setup(pi => {
      pi.on("session_shutdown", () => assert.equal(active, false, "shutdown must wait for controlled work to leave its finally block"));
      if (work === "tool")
        pi.registerTool({
          name: "controlled_offline_tool",
          label: "Controlled offline tool",
          description: "Wait for deterministic cancellation",
          parameters: Type.Object({}),
          async execute(_id, _args, signal) {
            await hold(signal);
            return { content: [{ type: "text", text: "released" }], details: {} };
          },
        });
    });
    if (work === "provider") {
      f.faux.setResponses([
        async (_context, streamOptions) => {
          await hold(streamOptions?.signal);
          return fauxAssistantMessage("cancelled reply");
        },
      ]);
    } else f.faux.setResponses([fauxAssistantMessage([fauxToolCall("controlled_offline_tool", {})])]);
    const child = await f.spawn(f.request());
    f.cleanup(() => release.resolve());
    f.cleanup(() => child.dispose());
    const controller = new AbortController();
    const prompt = child.prompt("start controlled work", () => {}, controller.signal);
    const rejected = assert.rejects(prompt, /abort/iu);
    await started.promise;
    controller.abort();
    await aborted.promise;
    const closing = child.dispose();
    assert.equal(active, true);
    assert.equal(f.shutdowns.length, 0, "dispose must not emit shutdown while cancellation is unwinding");
    assert.equal(f.disposed.size, 0);
    release.resolve();
    await rejected;
    await closing;
    await child.dispose();
    assert.equal(f.shutdowns.length, 1);
    assert.equal(f.disposed.get(f.sessions[0]!), 1);
    assert.ok(f.lifecycle.indexOf(`${work}:idle`) < f.lifecycle.indexOf("shutdown"));
    assert.ok(f.lifecycle.indexOf("shutdown") < f.lifecycle.indexOf("dispose"));
    assert.equal(f.resources().transports, 0);
    assert.deepEqual(
      f.transports.map(transport => transport.closeCount),
      [1],
    );
  });
}

for (const cancellation of ["signal", "dispose"] as const) {
  test(`native ${cancellation} during controlled input preflight never starts the provider and shutdown waits`, async t => {
    const f = fixture(t);
    const entered = deferred();
    const release = deferred();
    const nativeAbortFinished = deferred();
    let inInput = false;
    f.cleanup(() => release.resolve());
    f.setup(pi => {
      pi.on("input", async () => {
        inInput = true;
        f.lifecycle.push("input:start");
        entered.resolve();
        await release.promise;
        inInput = false;
        f.lifecycle.push("input:idle");
        return { action: "continue" };
      });
      pi.on("session_shutdown", () => assert.equal(inInput, false, "shutdown must wait for input preflight ownership"));
    });
    f.faux.setResponses([fauxAssistantMessage("must not request this reply")]);
    const child = await f.spawn(f.request());
    f.cleanup(() => child.dispose());
    const session = f.sessions[0]!;
    const abort = session.abort.bind(session);
    t.mock.method(session, "abort", async () => {
      await abort();
      nativeAbortFinished.resolve();
    });
    const controller = new AbortController();
    const prompt = child.prompt("held offline input", () => {}, controller.signal);
    const rejected = assert.rejects(prompt, /abort|closed/iu);
    await entered.promise;
    assert.equal(session.isIdle, true, "installed SDK is native-idle while input preflight owns the prompt");
    if (cancellation === "signal") controller.abort();
    const closing = child.dispose();
    await nativeAbortFinished.promise;
    assert.equal(inInput, true);
    assert.equal(f.shutdowns.length, 0);
    assert.equal(f.disposed.size, 0);
    assert.equal(f.packets.length, 0);
    release.resolve();
    await rejected;
    await closing;
    assert.equal(f.packets.length, 0, "cancellation must precede the provider, not just suppress its result");
    assert.equal(f.faux.state.callCount, 0);
    assert.equal(f.shutdowns.length, 1);
    assert.equal(f.disposed.get(session), 1);
    assert.ok(f.lifecycle.indexOf("input:idle") < f.lifecycle.indexOf("shutdown"));
    assert.ok(f.lifecycle.indexOf("shutdown") < f.lifecycle.indexOf("dispose"));
    assert.equal(f.resources().transports, 0);
    assert.deepEqual(
      f.transports.map(transport => transport.closeCount),
      [1],
    );
  });
}

test("native shutdown closes an MCP client that is still initializing without reviving it", async t => {
  const f = fixture(t, { slowInitialize: true });
  const child = await f.spawn(f.request());
  f.cleanup(() => child.dispose());
  await f.initializeStarted.promise;
  assert.equal(f.resources().transports, 1);
  assert.equal(f.transports[0]?.pendingInitialize, true);
  await child.dispose();
  assert.equal(f.resources().sessions, 0);
  assert.equal(f.resources().transports, 0);
  assert.equal(f.transports[0]?.closeCount, 1);
  f.initializeRelease.resolve();
  await f.initializeRelease.promise;
  await child.dispose();
  assert.equal(f.resources().transports, 0);
  assert.equal(f.transports.length, 1);
  assert.equal(f.transports[0]?.closeCount, 1);
  assert.equal(f.disposed.get(f.sessions[0]!), 1);
});

test("native concurrent foreground executors never exceed the configured session and transport bound", async t => {
  const f = fixture(t, { maxLiveRuns: 2 });
  const started = [deferred(), deferred()];
  const released = [deferred(), deferred()];
  for (const release of released) f.cleanup(() => release.resolve());
  f.faux.setResponses(
    started.map((start, index) => async () => {
      start.resolve();
      await released[index]!.promise;
      return fauxAssistantMessage(`reply ${index}`);
    }),
  );
  const launch = (label: string) => f.runtime.launch({ task: label, label, cwd: f.dir, background: false }, { context: f.context });
  const first = launch("first concurrent executor");
  await started[0]!.promise;
  const second = launch("second concurrent executor");
  await started[1]!.promise;
  assert.deepEqual(f.resources(), { sessions: 2, transports: 2, peakSessions: 2, peakTransports: 2 });
  assert.throws(() => launch("over capacity"), /All 2 subagent slots are occupied/);
  assert.equal(f.sessions.length, 2);
  assert.equal(f.transports.length, 2);
  released[0]!.resolve();
  assert.equal((await first).error, false);
  assert.equal(f.resources().sessions, 1);
  assert.equal(f.resources().transports, 1);
  released[1]!.resolve();
  assert.equal((await second).error, false);
  assert.deepEqual(f.resources(), { sessions: 0, transports: 0, peakSessions: 2, peakTransports: 2 });
  assert.deepEqual([...f.disposed.values()], [1, 1]);
  assert.deepEqual(
    f.transports.map(transport => transport.closeCount),
    [1, 1],
  );
});

test("a cancelled native executor keeps its capacity slot until provider cancellation has unwound", async t => {
  const f = fixture(t);
  const started = deferred();
  const aborted = deferred();
  const release = deferred();
  f.cleanup(() => release.resolve());
  f.faux.setResponses([
    async (_packet, options) => {
      assert.ok(options?.signal);
      options.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      started.resolve();
      await release.promise;
      return fauxAssistantMessage("cancelled reply");
    },
  ]);
  const controller = new AbortController();
  const first = f.runtime.launch(
    { task: "cancel while running", label: "cancelled", cwd: f.dir, background: false },
    { context: f.context },
    controller.signal,
  );
  await started.promise;
  controller.abort();
  await aborted.promise;
  assert.equal(f.resources().sessions, 1);
  assert.equal(f.resources().transports, 1);
  assert.throws(
    () => f.runtime.launch({ task: "too early", label: "too early", cwd: f.dir, background: false }, { context: f.context }),
    /All 1 subagent slots are occupied:[\s\S]*releasing resources/,
  );
  release.resolve();
  assert.equal((await first).error, true);
  assert.equal(f.resources().sessions, 0);
  assert.equal(f.resources().transports, 0);
  f.faux.setResponses([fauxAssistantMessage("fresh executor reply")]);
  const next = await f.runtime.launch(
    { task: "after release", label: "after release", cwd: f.dir, background: false },
    { context: f.context },
  );
  assert.equal(next.error, false);
  assert.deepEqual(f.resources(), { sessions: 0, transports: 0, peakSessions: 1, peakTransports: 1 });
  assert.equal(f.sessions.length, 2);
  assert.deepEqual([...f.disposed.values()], [1, 1]);
  assert.deepEqual(
    f.transports.map(transport => transport.closeCount),
    [1, 1],
  );
});

test("native abort and runtime shutdown during MCP startup close after the controlled handshake unwinds", async t => {
  const f = fixture(t, { slowInitialize: true });
  const preparing = deferred();
  const abortRequested = deferred();
  f.setup(pi => {
    pi.on("before_agent_start", () => preparing.resolve());
  });
  f.faux.setResponses([fauxAssistantMessage("must not request during MCP cancellation")]);
  const controller = new AbortController();
  const run = f.runtime.launch(
    { task: "await offline MCP", label: "slow MCP", cwd: f.dir, background: false },
    { context: f.context },
    controller.signal,
  );
  await f.initializeStarted.promise;
  await preparing.promise;
  const session = f.sessions[0]!;
  const abort = session.abort.bind(session);
  t.mock.method(session, "abort", async () => {
    abortRequested.resolve();
    return abort();
  });
  controller.abort();
  const shutdown = f.runtime.shutdown();
  await abortRequested.promise;
  assert.equal(f.packets.length, 0);
  assert.equal(f.transports[0]?.pendingInitialize, true);
  assert.equal(f.resources().sessions, 1, "native preparation owns the executor until the handshake unwinds");
  // Native abort waits for preparation; the in-process handshake is explicitly released, never timed out.
  f.initializeRelease.resolve();
  const result = await run;
  await shutdown;
  assert.equal(result.error, true);
  assert.equal(f.packets.length, 0);
  assert.equal(f.faux.state.callCount, 0);
  assert.equal(f.shutdowns.length, 1);
  assert.equal(f.resources().sessions, 0);
  assert.equal(f.resources().transports, 0);
  assert.equal(f.transports[0]?.pendingInitialize, false);
  assert.equal(f.transports[0]?.closeCount, 1);
  assert.equal(f.disposed.get(session), 1);
});

test("pre-aborted native startup opens no executor or MCP transport", async t => {
  const f = fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.spawn(f.request(controller.signal)), /abort/iu);
  assert.deepEqual(f.resources(), { sessions: 0, transports: 0, peakSessions: 0, peakTransports: 0 });
  assert.equal(f.sessions.length, 0);
  assert.equal(f.transports.length, 0);
});
