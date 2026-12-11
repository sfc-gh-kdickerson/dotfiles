import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createBotTransport } from "../agent/work-extensions/slack-track/bot/client.ts";
import {
  readFrames,
  timestamp,
  type Attach,
  type Binding,
  type BotEvent,
  type Json,
} from "../agent/work-extensions/slack-track/bot/protocol.ts";
import { createService } from "../agent/work-extensions/slack-track/bot/service.ts";
import { registerSlackTrack } from "../agent/work-extensions/slack-track/index.ts";

const ownerId = "U12345678";
const botId = "U44556677";
const teamId = "T12345678";
const appId = "A12345678";
const channel = "D12345678";
const now = 1_800_000_000_000;
const ts = (offset: number) => timestamp(now + offset);
const signal = new AbortController().signal;

async function until(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail("Expected rename activity did not occur");
}

async function fixture(t: TestContext, rename = async (): Promise<Json> => ({})) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-slack-rename-"));
  const path = join(cwd, "bridge.sock");
  const bindings = new Map<string, Binding>();
  const calls: Array<[string, Json]> = [];
  const warnings: string[] = [];
  let posted = 0;
  let event = 0;
  const service = createService({
    ownerId,
    botId,
    teamId,
    appId,
    now: () => now,
    cardIntervalMs: 0,
    warn: label => warnings.push(label),
    bindings: { get: id => bindings.get(id), put: (id, b) => bindings.set(id, b), entries: () => bindings.entries() },
    async slack(method, params) {
      calls.push([method, params]);
      if (method === "chat.postMessage") return { channel, ts: ts(++posted) };
      if (method === "agents.sessions.rename") return rename();
      return {};
    },
  });
  const sockets = new Set<Socket>();
  const clients: ReturnType<typeof createBotTransport>[] = [];
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    service.accept(socket);
  });
  await new Promise<void>(resolve => server.listen(path, resolve));
  service.onState(true);
  t.after(async () => {
    for (const client of clients) await client.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    await service.drain();
    await rm(cwd, { recursive: true, force: true });
    assert.deepEqual(warnings, []);
  });
  const clientFor = (options: Pick<Attach, "sessionId" | "title" | "pairCode">) => {
    const client = createBotTransport(options, { path, timeoutMs: 1_000 });
    clients.push(client);
    return client;
  };
  const emit = (e: Json, overrides: Json = {}) =>
    service.onEnvelope({
      type: "events_api",
      payload: { api_app_id: appId, team_id: teamId, event_id: `event${++event}`, event: e, ...overrides },
    });
  const emitRename = (root: string, title: string, at: number, e: Json = {}, envelope: Json = {}) =>
    emit({ type: "agent_session_title_changed", user: ownerId, channel, thread_ts: root, title, event_ts: ts(at), ...e }, envelope);
  return {
    cwd,
    sockets,
    bindings,
    service,
    calls,
    clientFor,
    emit,
    emitRename,
    callsTo: (method: string) => calls.filter(([name]) => name === method).map(([, args]) => args),
  };
}

await test("Pi SDK names update Slack and owner renames update Pi without echo or reattach overwrites", async t => {
  const bridge = await fixture(t);
  const sentTitles: string[] = [];
  const { cwd } = bridge;
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    extensionFactories: [
      pi =>
        registerSlackTrack(pi, {
          readConfig: () => ({ ownerUserId: ownerId }),
          botFor(options) {
            const client = bridge.clientFor(options);
            return {
              ...client,
              rename(title, signal) {
                sentTitles.push(title);
                return client.rename(title, signal);
              },
            };
          },
        }),
    ],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(cwd, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(cwd, "models-store.json"),
    refreshOnCreate: false,
  });
  const manager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    settingsManager,
    resourceLoader,
    modelRuntime,
    sessionManager: manager,
  });
  t.after(() => session.dispose());
  const notices: unknown[][] = [];
  const uiContext = { setStatus() {}, notify: (...args: unknown[]) => notices.push(args) } as unknown as ExtensionCommandContext["ui"];
  await session.bindExtensions({ mode: "tui", uiContext });
  const id = manager.getSessionId();
  session.setSessionName("Starting title");
  await session.prompt("/track");
  const thread = bridge.bindings.get(id)?.thread;
  assert.ok(thread);
  assert.equal(bridge.bindings.get(id)?.title, "Starting title");
  assert.deepEqual(bridge.callsTo("agents.sessions.rename"), []);

  bridge.emit({ type: "app_home_opened", user: ownerId, tab: "home" });
  session.setSessionName("Title from Pi");
  await until(() => bridge.bindings.get(id)?.title === "Title from Pi");
  await bridge.service.drain();
  assert.deepEqual(bridge.callsTo("agents.sessions.rename"), [{ channel_id: channel, thread_ts: thread.ts, title: "Title from Pi" }]);
  assert.match(JSON.stringify(bridge.callsTo("chat.update").at(-1)), /Title from Pi/);
  assert.match(JSON.stringify(bridge.callsTo("views.publish").at(-1)), /Title from Pi/);

  const slackTitle = `Title from Slack ${"🌲".repeat(183)}`;
  bridge.emitRename(thread.ts, ` ${slackTitle}🌲 `, 10, { previous_title: "Title from Pi" });
  await until(() => manager.getSessionName() === slackTitle);
  await bridge.service.drain();
  assert.equal(bridge.bindings.get(id)?.title, slackTitle);
  assert.deepEqual(sentTitles, ["Title from Pi"]);
  assert.match(JSON.stringify(bridge.callsTo("chat.update").at(-1)), /Title from Slack/);
  assert.match(JSON.stringify(bridge.callsTo("views.publish").at(-1)), /Title from Slack/);

  await session.prompt("/track off");
  await until(() => bridge.sockets.size === 0);
  bridge.emitRename(thread.ts, "Slack rename while detached", 20);
  await session.prompt("/track");
  await bridge.service.drain();
  assert.equal(bridge.bindings.get(id)?.title, "Slack rename while detached");
  assert.equal(manager.getSessionName(), slackTitle);
  assert.equal(bridge.callsTo("chat.postMessage").length, 1);
  assert.deepEqual(sentTitles, ["Title from Pi"]);
  assert.equal(bridge.callsTo("agents.sessions.setStatus").at(-1)?.title, "Slack rename while detached");

  // Explicit changes still work even when the requested title matches the service's cache.
  bridge.emitRename(thread.ts, "Slack rename while detached", 30, { previous_title: "Changed independently" });
  await until(() => manager.getSessionName() === "Slack rename while detached");
  session.setSessionName("Slack rename while detached");
  await until(() => bridge.callsTo("agents.sessions.rename").length === 2);
  assert.deepEqual(sentTitles, ["Title from Pi", "Slack rename while detached"]);
  assert.equal(
    notices.some(([, level]) => level === "error" || level === "warning"),
    false,
  );
  await session.prompt("/track off");
});

await test("only newer owner events for the bound DM thread mutate names", async t => {
  const bridge = await fixture(t);
  const client = bridge.clientFor({ sessionId: "new-session", title: "Initial" });
  const events: BotEvent[] = [];
  client.onEvent(e => events.push(e));
  const thread = await client.open(ownerId, signal);
  const rename = (at: number, e: Json = {}, envelope: Json = {}) => bridge.emitRename(thread.ts, "Ignore me", at, e, envelope);
  rename(60, { user: "U87654321" });
  rename(60, { user: botId });
  rename(60, { bot_id: "B12345678" });
  rename(60, { channel: "C12345678" });
  rename(60, { channel: "D87654321" });
  rename(60, { thread_ts: ts(50) });
  rename(60, {}, { team_id: "T87654321" });
  rename(60, {}, { api_app_id: "A87654321" });
  rename(60, { event_ts: "invalid" });
  rename(60, { title: " \u001b\u009b\n " });
  assert.equal(bridge.bindings.get("new-session")?.title, "Initial");
  await assert.rejects(client.rename("   ", signal), /Invalid Pi session title/);

  bridge.emitRename(thread.ts, "Actual\u001b\u009b rename", 30, {}, { event_id: "rename" });
  rename(40, {}, { event_id: "rename" });
  rename(20);
  await until(() => events.some(e => e.type === "renamed"));
  assert.deepEqual(
    events.filter(e => e.type === "renamed"),
    [{ type: "renamed", title: "Actual   rename" }],
  );
  assert.equal(bridge.bindings.get("new-session")?.title, "Actual   rename");
  assert.deepEqual(bridge.callsTo("agents.sessions.rename"), []);
});

await test("a Slack rename invalidates queued Pi renames and stale in-flight completions", async t => {
  let finishRename!: (value: Json) => void;
  const reply = new Promise<Json>(resolve => (finishRename = resolve));
  t.after(() => finishRename({}));
  const bridge = await fixture(t, () => reply);
  const client = bridge.clientFor({ sessionId: "race-session", title: "Original" });
  const events: BotEvent[] = [];
  client.onEvent(e => events.push(e));
  const thread = await client.open(ownerId, signal);
  const pending = client.rename("Pi request in flight", signal);
  await until(() => bridge.callsTo("agents.sessions.rename").length === 1);
  const queued = client.rename("Queued Pi request", signal);
  await client.setStatus({ state: "Idle", queued: 0, remote: false }, signal);
  bridge.emitRename(thread.ts, "Owner rename wins", 30, { previous_title: "Original" });
  await until(() => events.some(e => e.type === "renamed"));
  finishRename({ title: "Pi request in flight" });
  await Promise.all([pending, queued]);
  await bridge.service.drain();
  assert.equal(bridge.bindings.get("race-session")?.title, "Owner rename wins");
  assert.match(JSON.stringify(bridge.callsTo("chat.update").at(-1)), /Owner rename wins/);
  assert.deepEqual(
    bridge.callsTo("agents.sessions.rename").map(args => args.title),
    ["Pi request in flight"],
  );
});

await test("client delivers a rename bundled with a confirmed attach response", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-slack-rename-wire-"));
  const path = join(dir, "bridge.sock");
  const server = createServer(socket =>
    readFrames(socket, frame => {
      socket.write(
        `${JSON.stringify({ seq: frame.seq, ok: true, value: { thread: { channelId: channel, ts: ts(1) }, ready: true } })}\n${JSON.stringify({ type: "renamed", title: "Right after attach" })}\n`,
      );
    }),
  );
  const client = createBotTransport({ sessionId: "wire-session", title: "Original" }, { path, timeoutMs: 1_000 });
  await new Promise<void>(resolve => server.listen(path, resolve));
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    await rm(dir, { recursive: true, force: true });
  });
  await client.open(ownerId, signal);
  const events: BotEvent[] = [];
  client.onEvent(e => events.push(e));
  await until(() => events.some(e => e.type === "renamed"));
  assert.deepEqual(events, [
    { type: "connection", ready: true, reattached: false },
    { type: "renamed", title: "Right after attach" },
  ]);
});
