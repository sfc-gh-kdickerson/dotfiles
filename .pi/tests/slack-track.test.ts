import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionCommandContext,
  type InputEvent,
  type InputEventResult,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { PR_SNAPSHOT, type PrSnapshot } from "../agent/extensions/session-prs/snapshot.ts";
import { publishDockProvider } from "../agent/extensions/work-dock/api.ts";
import type { BotTransport } from "../agent/work-extensions/slack-track/bot/client.ts";
import type { BotEvent, TrackState, TurnOutcome } from "../agent/work-extensions/slack-track/bot/protocol.ts";
import { registerSlackTrack } from "../agent/work-extensions/slack-track/index.ts";
import { messageParts } from "../agent/work-extensions/slack-track/markdown.ts";
import {
  parseAnswers,
  QUESTION_ANSWER,
  QUESTION_BLOCKED,
  QUESTION_PROMPT,
  QUESTION_RESULT,
  type Question,
} from "../agent/work-extensions/slack-track/questions.ts";
import { fakePi } from "./fake-pi.ts";

const owner = "U12345678";
const stamp = (n: number) => `1700000000.${String(n).padStart(6, "0")}`;
const thread = { channelId: "D12345678", ts: stamp(0), permalink: "https://slack.com/archives/D12345678/p1700000000000000" };
const question: Question = {
  question: "How should I run the tests?",
  header: "Scope",
  multiSelect: false,
  options: [
    { label: "Focused tests", description: "Just the changed files", hasPreview: false },
    { label: "Full suite", description: "Every test", hasPreview: true },
  ],
};
async function waitFor(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await setTimeout(5);
  }
  assert.fail("Expected bridge activity did not occur");
}

function setup(t: TestContext, options: Partial<BotTransport> = {}) {
  const pi = fakePi();
  const posts: string[] = [];
  const reactions: Array<[string, string]> = [];
  const notifications: string[] = [];
  const status: Array<string | undefined> = [];
  const states: TrackState[] = [];
  const outcomes: TurnOutcome[] = [];
  const streamAnswers: (string | undefined)[] = [];
  let leaf = 0;
  let branch: unknown[] = [];
  const shown: Array<{ id: string; label: string; questions: Question[] }> = [];
  const closedQuestions: Array<[string, string]> = [];
  const droppedReplies: string[][] = [];
  const pairCodes: Array<string | undefined> = [];
  let push: ((event: BotEvent) => void) | undefined;
  let next = 1;
  let closed = 0;
  let opens = 0;
  let aborts = 0;
  let declines = 0;
  let clock = 1_700_000_000_000;
  let idle = true;
  let pending = false;
  let contextPercent: number | null = null;
  const emit = (event: BotEvent) => push?.(event);
  const reply = (text: string, userId = owner) => {
    const ts = stamp(next++);
    emit({ type: "reply", reply: { text, userId, ts } });
    return ts;
  };
  const transport: BotTransport = {
    async open(userId) {
      assert.equal(userId, owner);
      opens++;
      return thread;
    },
    onEvent(handler) {
      push = handler;
      emit({ type: "connection", ready: true });
    },
    async rename() {},
    async send(text) {
      posts.push(text);
      return stamp(next++);
    },
    async react(ts, emoji) {
      reactions.push([ts, emoji]);
    },
    async setStatus(value) {
      states.push(value);
    },
    async finishTurn(outcome, _signal, answer) {
      outcomes.push(outcome);
      streamAnswers.push(answer);
      return false;
    },
    async stopDeclined() {
      declines++;
    },
    async showQuestion(id, label, questions) {
      shown.push({ id, label, questions });
    },
    async closeQuestion(id, outcome) {
      closedQuestions.push([id, outcome]);
    },
    async dropReplies(replies) {
      droppedReplies.push(replies);
    },
    async close() {
      closed++;
    },
    ...options,
  };
  const context = {
    hasUI: true,
    mode: "tui",
    cwd: "/test/project",
    model: { id: "example-model" },
    sessionManager: {
      getSessionId: () => "test-session",
      getLeafId: () => String(leaf),
      getBranch: () => branch,
      getSessionName: () => undefined,
      getHeader: () => ({ timestamp: "2026-12-04T17:00:00.000Z" }),
    },
    isIdle: () => idle,
    abort: () => {
      aborts++;
    },
    hasPendingMessages: () => pending,
    getContextUsage: () => ({ percent: contextPercent }),
    ui: {
      setStatus: (key: string, value: string | undefined) => {
        assert.equal(key, "slack-track");
        status.push(value);
      },
      notify: (message: string) => notifications.push(message),
    },
  } as unknown as ExtensionCommandContext;
  registerSlackTrack(pi, {
    botFor(options) {
      assert.equal(options.sessionId, "test-session");
      assert.equal(options.title, "project · 12-04 17:00 UTC");
      pairCodes.push(options.pairCode);
      return transport;
    },
    readConfig: () => ({ ownerUserId: owner }),
    queueTickMs: 2,
    now: () => clock,
  });
  const cmd = (name: string, args = "") => pi.commands.find(c => c.name === name)!.options.handler(args, context);
  const toggle = () => pi.shortcuts.find(([key]) => key === "ctrl+t")![1].handler(context);
  const remote = async (index = 0) => {
    await waitFor(() => pi.messages.length > index);
    const [message, options] = pi.messages[index]!;
    assert.deepEqual(options, { triggerTurn: true });
    idle = false;
    await pi.emit("message_start", { message: { role: "custom", ...message } });
    return message;
  };
  const input = (text: string, extra: Partial<InputEvent> = {}) =>
    pi.handler("input")({ type: "input", source: "interactive", text, ...extra }, context) as InputEventResult | undefined;
  const user = async (text: string) => {
    idle = false;
    await pi.emit("message_start", { message: { role: "user", content: [{ type: "text", text }] } });
  };
  const terminal = async (text: string, expanded = text) => {
    const result = input(text);
    await pi.emit("before_agent_start", {
      messageType: "user",
      prompt: expanded,
      images: result?.action === "transform" ? result.images : undefined,
    });
    await user(expanded);
  };
  const finish = async (text: string) => {
    await pi.emit("message_end", {
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [
          { type: "thinking", thinking: "private thinking" },
          { type: "text", text },
        ],
      },
    });
    idle = true;
    await pi.emit("agent_settled", { aborted: false });
  };
  t.after(() => pi.emit("session_shutdown"));
  return {
    pi,
    cmd,
    toggle,
    start: () => pi.emit("session_start", { reason: "startup" }, context),
    remote,
    input,
    user,
    terminal,
    finish,
    reply,
    posts,
    reactions,
    notifications,
    status,
    states,
    outcomes,
    streamAnswers,
    setTodos: (tasks: unknown[]) => {
      branch = [{ type: "custom", customType: "rpiv-todo-state", data: { tasks } }];
      leaf++;
    },
    setContextPercent: (percent: number | null) => {
      contextPercent = percent;
    },
    shown,
    closedQuestions,
    droppedReplies,
    pairCodes,
    emit,
    get declines() {
      return declines;
    },
    setIdle: (value: boolean) => {
      idle = value;
    },
    setPending: (value: boolean) => {
      pending = value;
    },
    advanceClock: (ms: number) => {
      clock += ms;
    },
    get closed() {
      return closed;
    },
    get opens() {
      return opens;
    },
    get aborts() {
      return aborts;
    },
  };
}

test("track queues owner replies and forwards only final answers to Slack", async t => {
  const b = setup(t);
  await b.cmd("track", "#somewhere");
  assert.equal(b.opens, 0);
  await b.cmd("track");
  await b.cmd("track");
  assert.equal(b.opens, 1);
  assert.deepEqual(b.pairCodes, [undefined]);
  assert.deepEqual(b.notifications, ["Use /track, /track off, or /track PAIR_CODE."]);
  b.setIdle(false);
  const first = b.reply("/reload");
  const second = b.reply("another question");
  b.reply("not the owner", "U99999999");
  await waitFor(() => b.states.some(state => state.state === "Working" && state.queued === 2));
  assert.equal(b.pi.messages.length, 0);
  assert.deepEqual(b.reactions, [
    [first, "eyes"],
    [second, "eyes"],
  ]);
  await b.finish("unrelated terminal answer");
  assert.equal((await b.remote()).content, "/reload");
  await b.pi.emit("message_end", {
    message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "tool preamble" }] },
  });
  await b.finish("**Final answer**");
  assert.equal((await b.remote(1)).content, "another question");
  await b.finish("second answer");
  await waitFor(() => b.reactions.some(([ts, emoji]) => ts === second && emoji === "white_check_mark"));
  await b.cmd("track", "off");
  assert.equal(b.closed, 1);
  assert.equal(b.status.at(-1), undefined);
  assert.equal(b.pi.messages.length, 2);
  assert.ok(b.posts.includes("**Final answer**"));
  assert.ok(b.posts.every(p => !/private thinking|unrelated terminal answer|tool preamble/.test(p)));
});

test("uses confirmed native final delivery without posting a duplicate", async t => {
  const answers: (string | undefined)[] = [];
  const b = setup(t, {
    async finishTurn(outcome, _signal, answer) {
      assert.equal(outcome, "complete");
      answers.push(answer);
      return true;
    },
  });
  await b.cmd("track");
  const ts = b.reply("start a turn here");
  await b.remote();
  await b.finish("Settled answer");
  await waitFor(() => b.reactions.some(([id, name]) => id === ts && name === "white_check_mark"));
  assert.deepEqual(answers, ["Settled answer"]);
  assert.deepEqual(b.posts, []);
});

test("only projects bounded dashboard fields from the current tracked session", async t => {
  const b = setup(t);
  const removeProcesses = b.pi.events.on("processes:request:list", payload => {
    (payload as { reply(rows: unknown[]): void }).reply([
      { id: "p1", name: "dev-server", status: "running", command: "private command", cwd: "/private/path" },
      { id: "p2", name: "test-build", status: "exited", exitCode: 2 },
    ]);
  });
  const removeSubagents = publishDockProvider(b.pi.events, {
    id: "subagents",
    singular: "subagent",
    plural: "subagents",
    subscribe: () => () => {},
    snapshot: () => [{ id: "a1", label: "verify code", status: "waiting", secondary: "hidden detail" }],
  });
  const removePrs = b.pi.events.on(PR_SNAPSHOT, payload => {
    (payload as PrSnapshot).reply([{ url: "https://github.com/team/repo/pull/12", state: "OPEN", ci: "passed", review: "APPROVED" }]);
  });
  b.setTodos([
    { id: 1, subject: "Verify config", status: "in_progress", description: "hidden description" },
    { id: 2, subject: "Run checks", status: "pending" },
    { id: 3, subject: "Delete me", status: "deleted" },
  ]);
  await b.cmd("track");
  await waitFor(() => Boolean(b.states.at(-1)?.dashboard?.plan));
  assert.deepEqual(b.states.at(-1)?.dashboard, {
    model: "example-model",
    processes: [
      { name: "dev-server", state: "running" },
      { name: "test-build", state: "failed" },
    ],
    subagents: [{ name: "verify code", state: "waiting" }],
    prs: [{ url: "https://github.com/team/repo/pull/12", label: "team/repo#12", state: "OPEN", ci: "passed", review: "APPROVED" }],
    plan: [
      { id: 1, title: "Verify config", state: "in_progress" },
      { id: 2, title: "Run checks", state: "pending" },
    ],
  });
  removeProcesses();
  removeSubagents();
  removePrs();
  b.setTodos([]);
  await waitFor(() => JSON.stringify(b.states.at(-1)?.dashboard) === '{"model":"example-model"}');
});

test("mirrors terminal chat and final responses into the tracked thread, then picks up a Slack reply", async t => {
  const b = setup(t);
  await b.cmd("track");
  await b.terminal("Check my changes", "Check my changes\n(expanded context, not for Slack)");
  await waitFor(() => b.states.some(s => s.state === "Working" && !s.remote && s.activity === "prepare"));
  await b.pi.emit("message_start", { message: { role: "custom", customType: "date-context", content: "hidden context" } });
  await b.pi.emit("message_start", { message: { role: "custom", customType: "session-prs.status.v1", content: "hidden PR context" } });
  await b.pi.emit("tool_execution_start", { toolName: "read", args: { path: "/private/path" } });
  await waitFor(() => b.states.at(-1)?.activity === "inspect");
  assert.ok(!JSON.stringify(b.states).includes("/private/path"));
  await b.pi.emit("message_end", {
    message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "tool preamble" }] },
  });
  b.pi.events.emit(QUESTION_PROMPT, { toolCallId: "terminal", questions: [question] });
  await waitFor(() => b.shown.length === 1);
  b.emit({ type: "stop", ts: stamp(30) });
  assert.equal(b.aborts, 0);
  await b.finish("Looks good");
  await waitFor(() => b.posts.includes("Looks good") && b.closedQuestions.length === 1);
  assert.deepEqual(b.posts, ["**You · Pi terminal**\n\n─────────\n\nCheck my changes\n\n─────────", "Looks good"]);
  assert.deepEqual(b.closedQuestions, [[b.shown[0]?.id, "ended"]]);
  assert.deepEqual(b.reactions, []);
  const reply = b.reply("What about the tests?");
  assert.equal((await b.remote()).content, "What about the tests?");
  await b.finish("They passed");
  await waitFor(() => b.reactions.some(([id, emoji]) => id === reply && emoji === "white_check_mark"));
  assert.deepEqual(b.posts, ["**You · Pi terminal**\n\n─────────\n\nCheck my changes\n\n─────────", "Looks good", "They passed"]);
});

test("a terminal turn can finish in its Thinking Steps message without a duplicate", async t => {
  const answers: (string | undefined)[] = [];
  const b = setup(t, {
    async finishTurn(outcome, _signal, answer) {
      assert.equal(outcome, "complete");
      answers.push(answer);
      return true;
    },
  });
  await b.cmd("track");
  await b.terminal("Start from Pi");
  await b.finish("Settled terminal answer");
  await waitFor(() => answers.length === 1 && b.states.at(-1)?.state === "Idle");
  assert.deepEqual(answers, ["Settled terminal answer"]);
  assert.deepEqual(b.posts, ["**You · Pi terminal**\n\n─────────\n\nStart from Pi\n\n─────────"]);
  assert.deepEqual(b.reactions, []);
});

test("native Stop can stop a verified terminal turn but not a stale event or queued terminal input", async t => {
  const b = setup(t);
  await b.cmd("track");
  b.advanceClock(1);
  await b.terminal("Start from Pi");
  b.emit({ type: "stop", ts: stamp(80) });
  b.setPending(true);
  b.emit({ type: "stop", ts: stamp(1010) });
  assert.equal(b.aborts, 0);
  b.setPending(false);
  b.emit({ type: "stop", ts: stamp(1011) });
  assert.equal(b.aborts, 1);
  b.setIdle(true);
  await b.pi.emit("agent_settled", { aborted: true });
  await waitFor(() => b.posts.some(post => post === "Pi stopped this turn."));
  assert.deepEqual(b.outcomes, ["stopped"]);
});

test("Pi preserves terminal provenance and delivers Slack-started answers with injected context", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-slack-terminal-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const posts: string[] = [];
  let onBotEvent: ((event: BotEvent) => void) | undefined;
  const transport: BotTransport = {
    async open() {
      return thread;
    },
    onEvent(handler) {
      onBotEvent = handler;
      handler({ type: "connection", ready: true });
    },
    async rename() {},
    async send(text) {
      posts.push(text);
      return stamp(1);
    },
    async setStatus() {},
    async close() {},
    async react() {},
    async dropReplies() {},
    async finishTurn() {
      return false;
    },
    async stopDeclined() {},
    async showQuestion() {},
    async closeQuestion() {},
  };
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
      pi => registerSlackTrack(pi, { readConfig: () => ({ ownerUserId: owner }), botFor: () => transport }),
      pi => {
        pi.on("before_agent_start", event => {
          if (event.messageType === "custom") {
            return { message: { customType: "date-context", content: "Offline injected context", display: false } };
          }
        });
      },
    ],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(cwd, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(cwd, "models-store.json"),
    refreshOnCreate: false,
  });
  await modelRuntime.setRuntimeApiKey("openai", "not-a-real-key");
  const model = modelRuntime.getModels("openai")[0];
  assert.ok(model);
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    settingsManager,
    resourceLoader,
    modelRuntime,
    model,
    sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(() => session.dispose());
  const uiContext = { setStatus() {}, notify() {} } as unknown as ExtensionCommandContext["ui"];
  await session.bindExtensions({ mode: "tui", uiContext });
  const submitted: unknown[] = [];
  session.agent.streamFunction = (_model, context) => {
    submitted.push(context.messages.at(-1)?.content);
    const stream = createAssistantMessageEventStream();
    const message = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "Offline answer" }],
      model: model.id,
      api: model.api,
      provider: model.provider,
      timestamp: Date.now(),
      stopReason: "stop" as const,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    stream.push({ type: "done", reason: "stop", message });
    stream.end(message);
    return stream;
  };
  await session.prompt("private before enabling");
  await session.prompt("/track");
  await session.prompt("chat from the terminal");
  await waitFor(() => posts.length === 2);
  await session.sendUserMessage("private input from an extension");
  assert.ok(onBotEvent);
  onBotEvent({ type: "reply", reply: { ts: stamp(2), userId: owner, text: "chat from Slack" } });
  await waitFor(() => posts.length === 3);
  await session.prompt("/track off");
  await session.prompt("private after disabling");
  assert.deepEqual(submitted[1], [{ type: "text", text: "chat from the terminal" }]);
  assert.deepEqual(submitted[3], [{ type: "text", text: "Offline injected context" }]);
  assert.deepEqual(posts, [
    "**You · Pi terminal**\n\n─────────\n\nchat from the terminal\n\n─────────",
    "Offline answer",
    "Offline answer",
  ]);
});

test("ignores unproven input and stops mirroring as soon as tracking is off", async t => {
  const b = setup(t);
  await b.terminal("before tracking");
  await b.cmd("track");
  await b.finish("answer to a pre-track prompt");
  assert.equal(b.input("extension prompt", { source: "extension" }), undefined);
  assert.equal(b.input("RPC prompt", { source: "rpc" }), undefined);
  assert.equal(b.input("/reload"), undefined);
  assert.equal(b.input("!ls"), undefined);
  assert.equal(b.input("look at this", { images: [{ type: "image", mimeType: "image/png", data: "x" }] }), undefined);
  assert.equal(b.input("an in-flight steer", { streamingBehavior: "steer" }), undefined);
  const unused = b.input("same as the next programmatic prompt");
  assert.equal(unused?.action, "transform");
  await b.pi.emit("before_agent_start", { messageType: "user", prompt: "same as the next programmatic prompt", images: [] });
  await b.user("same as the next programmatic prompt");
  await b.finish("unproven response");
  assert.deepEqual(b.posts, []);
  await b.cmd("track", "off");
  await b.terminal("private after track off");
  await b.finish("also private");
  assert.deepEqual(b.posts, []);
});

test("overlapping root preparations are not eligible for terminal mirroring", async t => {
  const b = setup(t);
  await b.pi.emit("before_agent_start", { messageType: "user", prompt: "new prompt" });
  await b.cmd("track");
  const result = b.input("new prompt");
  assert.equal(result?.action, "transform");
  await b.pi.emit("before_agent_start", { messageType: "user", prompt: "new prompt", images: result.images });
  await b.user("new prompt");
  await b.finish("ambiguous response");
  assert.deepEqual(b.posts, []);
  await b.terminal("fresh prompt");
  await b.finish("shared answer");
  await waitFor(() => b.posts.length === 2);
  assert.deepEqual(b.posts, ["**You · Pi terminal**\n\n─────────\n\nfresh prompt\n\n─────────", "shared answer"]);
});

test("does not relay a terminal answer mixed with a new, unverified prompt", async t => {
  const b = setup(t);
  await b.cmd("track");
  await b.terminal("tracked prompt");
  await waitFor(() => b.states.at(-1)?.activity === "prepare");
  await b.user("unverified message");
  await waitFor(() => b.states.at(-1)?.state === "Working" && !b.states.at(-1)?.activity);
  b.emit({ type: "stop", ts: stamp(1010) });
  assert.equal(b.aborts, 0);
  await b.finish("private answer");
  await waitFor(() => b.states.at(-1)?.state === "Idle");
  assert.deepEqual(b.streamAnswers, []);
  assert.deepEqual(b.posts, ["**You · Pi terminal**\n\n─────────\n\ntracked prompt\n\n─────────"]);
});

test("the footer shows connection activity only while tracking is enabled", async t => {
  const b = setup(t);
  await b.start();
  await b.cmd("track", "off");
  assert.equal(b.status.length, 0);
  assert.equal(b.opens, 0);
  assert.equal(b.closed, 0);
  await b.cmd("track");
  assert.ok(b.status.includes("Slack · connecting"));
  assert.equal(b.status.at(-1), "Slack · on · Idle");
  b.emit({ type: "connection", ready: false });
  assert.equal(b.status.at(-1), "Slack · reconnecting");
  b.emit({ type: "connection", ready: true, reattached: true });
  assert.equal(b.status.at(-1), "Slack · on · Idle");
  await b.cmd("track", "off");
  b.reply("after disconnect");
  assert.equal(b.status.at(-1), undefined);
  assert.equal(b.pi.messages.length, 0);
  assert.equal(b.closed, 1);
});

test("Ctrl+T starts and stops Slack tracking in the footer without notices", async t => {
  const b = setup(t);
  await b.toggle();
  assert.equal(b.opens, 1);
  assert.equal(b.status.at(-1), "Slack · on · Idle");
  await b.toggle();
  await b.cmd("track", "off");
  assert.equal(b.closed, 1);
  assert.equal(b.status.at(-1), undefined);
  assert.deepEqual(b.notifications, []);
});

test("tracking off reports the unfinished reply and drops every queued reply", async t => {
  const b = setup(t);
  await b.cmd("track");
  const current = b.reply("working");
  await b.remote();
  const queued = b.reply("queued");
  await b.cmd("track", "off");
  assert.deepEqual(b.droppedReplies, [[current, queued]]);
  assert.equal(b.pi.messages.length, 1);
});

test("a failed attach clears the connection status", async t => {
  const b = setup(t, {
    async open() {
      throw new Error("Slack service is disconnected");
    },
  });
  await b.cmd("track");
  assert.deepEqual(b.status, ["Slack · connecting", undefined]);
  assert.match(b.notifications.at(-1)!, /Slack service is disconnected/);
});

test("track can attach with a pairing code from Slack", async t => {
  const b = setup(t);
  await b.cmd("track", "a123bc45");
  assert.deepEqual(b.pairCodes, ["A123BC45"]);
  assert.equal(b.status.at(-1), "Slack · on · Idle");
  assert.deepEqual(b.notifications, []);
});

test("numbered replies settle only the question tool, while other prompts stay local", async t => {
  const b = setup(t);
  const { pi } = b;
  await b.cmd("track");
  b.reply("run tests");
  await b.remote();
  const answers: unknown[] = [];
  pi.events.on(QUESTION_ANSWER, data => {
    answers.push(data);
    const { requestId, toolCallId } = data as { requestId: string; toolCallId: string };
    pi.events.emit(QUESTION_RESULT, { requestId, toolCallId, ok: true });
    pi.events.emit(QUESTION_BLOCKED, { toolCallId, active: false });
  });
  pi.events.emit(QUESTION_PROMPT, { toolCallId: "call-1", questions: [question] });
  await pi.emit("ui_prompt_start", { kind: "custom" });
  await waitFor(() => b.shown.length === 1);
  assert.equal(b.shown[0]?.label, "Q1");
  assert.deepEqual(b.shown[0]?.questions, [question]);
  assert.ok(b.status.includes("Slack · on · Waiting for your answer"));
  const plain = b.reply("2");
  await waitFor(() => b.posts.some(p => p.includes("Your message wasn’t queued.")));
  assert.ok(b.posts.some(p => p.includes("waiting for an answer to Q1")));
  assert.ok(!b.reactions.some(([ts]) => ts === plain));
  b.reply("pi: answer Q1 3");
  await waitFor(() => b.posts.some(p => p.includes("pi: answer Q1 1")));
  const requestId = b.reply("pi: answer Q1 2");
  await waitFor(() => b.reactions.some(([ts, emoji]) => ts === requestId && emoji === "white_check_mark"));
  assert.deepEqual(answers, [{ requestId, toolCallId: "call-1", answers: [{ questionIndex: 0, optionIndexes: [1] }] }]);
  assert.deepEqual(b.closedQuestions, [[b.shown[0]?.id, "answered"]]);
  await pi.emit("ui_prompt_end", { kind: "custom" });
  await pi.emit("ui_prompt_start", { kind: "confirm", title: "private approval details" });
  b.reply("pi: answer Q1 1");
  await waitFor(() => b.posts.some(p => p.includes("no longer open")));
  assert.ok(b.posts.some(p => p.includes("You can’t approve this from Slack.")));
  assert.ok(b.posts.every(p => !p.includes("private approval details")));
  assert.equal(pi.messages.length, 1);
  assert.equal(answers.length, 1);
});

test("closing the terminal questionnaire archives the Slack card without an answer payload", async t => {
  const b = setup(t);
  await b.cmd("track");
  b.reply("run tests");
  await b.remote();
  b.pi.events.emit(QUESTION_PROMPT, { toolCallId: "local", questions: [question] });
  await waitFor(() => b.shown.length === 1);
  b.pi.events.emit(QUESTION_BLOCKED, { toolCallId: "local", active: false });
  await waitFor(() => b.closedQuestions.length === 1);
  assert.deepEqual(b.closedQuestions, [[b.shown[0]?.id, "terminal"]]);
});

test("a local steer prevents the mixed answer from going to Slack, and tree navigation disconnects", async t => {
  const b = setup(t);
  await b.cmd("track");
  const ts = b.reply("start something");
  await b.remote();
  await b.pi.emit("message_start", { message: { role: "user", content: "private local steer" } });
  await b.finish("private mixed answer");
  await waitFor(() => b.reactions.some(([id, emoji]) => id === ts && emoji === "warning"));
  assert.ok(b.posts.some(p => p.includes("interrupted")));
  assert.ok(b.posts.every(p => !p.includes("private")));
  assert.ok(b.streamAnswers.every(answer => answer === undefined));
  await b.pi.emit("session_tree");
  b.reply("should never run");
  assert.equal(b.pi.messages.length, 1);
  assert.equal(b.closed, 1);
  assert.equal(b.status.at(-1), undefined);
});

test("projects footer context and only allowlisted activities from Slack-started turns", async t => {
  const b = setup(t);
  b.setContextPercent(37.8);
  await b.cmd("track");
  await waitFor(() => b.states.some(state => state.contextPercent === 38));
  await b.pi.emit("tool_execution_start", { toolName: "bash", args: { command: "secret command" } });
  assert.equal(
    b.states.some(state => state.activity),
    false,
  );
  b.reply("check my work");
  await b.remote();
  await b.pi.emit("tool_execution_start", { toolName: "read", args: { path: "/private/path" } });
  await waitFor(() => b.states.some(state => state.remote && state.activity === "inspect"));
  await b.pi.emit("tool_execution_start", { toolName: "private_tool", args: { token: "secret" } });
  await waitFor(() => b.states.some(state => state.activity === "tool"));
  b.setContextPercent(83);
  await b.finish("done");
  await waitFor(() => b.states.some(state => !state.remote && state.contextPercent === 83) && b.outcomes.length === 1);
  assert.deepEqual(b.outcomes, ["complete"]);
  assert.doesNotMatch(JSON.stringify(b.states), /private|secret/);
});

test("in-session extension messages prevent mixed Slack answers from being forwarded", async t => {
  const b = setup(t);
  await b.cmd("track");
  const ts = b.reply("start something");
  await b.remote();
  await b.pi.emit("message_start", { message: { role: "custom", customType: "unrelated-extension", content: "private alert" } });
  await b.finish("private mixed answer");
  await waitFor(() => b.reactions.some(([id, emoji]) => id === ts && emoji === "warning"));
  assert.equal(
    b.posts.some(p => p.includes("private")),
    false,
  );
});

test("Ctrl+T cancels an opening connection and ignores a late thread confirmation", async t => {
  let signal: AbortSignal | undefined;
  let confirmThread: ((value: typeof thread) => void) | undefined;
  const b = setup(t, {
    open(_owner, requestSignal) {
      signal = requestSignal;
      return new Promise(resolve => {
        confirmThread = resolve;
      });
    },
  });
  const opening = b.cmd("track");
  await b.cmd("track");
  await b.toggle();
  assert.equal(signal?.aborted, true);
  assert.ok(confirmThread);
  confirmThread(thread);
  await opening;
  assert.equal(b.closed, 1);
  assert.equal(b.status.at(-1), undefined);
  assert.deepEqual(b.notifications, []);
});

test("bot answers settle the questionnaire and native Stop is limited to the current turn", async t => {
  const b = setup(t);
  const push = b.emit;
  await b.cmd("track");
  push({ type: "stop", ts: stamp(30) });
  assert.equal(b.aborts, 0);
  push({ type: "reply", reply: { ts: stamp(40), userId: owner, text: "do it" } });
  await b.remote();
  await waitFor(() => b.states.some(s => s.state === "Working" && s.remote));
  push({ type: "stop", ts: stamp(39) });
  assert.equal(b.aborts, 0);
  const answers: unknown[] = [];
  b.pi.events.on(QUESTION_ANSWER, data => {
    answers.push(data);
    b.pi.events.emit(QUESTION_RESULT, { requestId: "native-answer", toolCallId: "call", ok: true });
  });
  b.pi.events.emit(QUESTION_PROMPT, { toolCallId: "call", questions: [question] });
  await waitFor(() => b.shown.length === 1);
  const id = b.shown[0]!.id;
  push({ type: "stop", ts: stamp(41) });
  assert.equal(b.aborts, 0);
  push({ type: "answer", id, requestId: "invalid", payload: { answers: [{ questionIndex: 0, optionIndexes: [2] }] } });
  push({ type: "answer", id, requestId: "native-answer", payload: { answers: [{ questionIndex: 0, optionIndexes: [1] }] } });
  push({ type: "answer", id, requestId: "too-late", payload: { cancel: true } });
  await waitFor(() => b.closedQuestions.length === 1 && b.posts.some(post => post.includes("question is no longer open")));
  assert.deepEqual(answers, [{ requestId: "native-answer", toolCallId: "call", answers: [{ questionIndex: 0, optionIndexes: [1] }] }]);
  assert.deepEqual(b.closedQuestions[0], [id, "answered"]);
  await b.pi.emit("ui_prompt_start", { kind: "confirm" });
  push({ type: "stop", ts: stamp(42) });
  assert.equal(b.aborts, 0);
  await b.pi.emit("ui_prompt_end", { kind: "confirm" });
  await waitFor(() => b.declines === 4);
  b.setPending(true);
  push({ type: "stop", ts: stamp(43) });
  assert.equal(b.aborts, 0);
  await waitFor(() => b.declines === 5);
  b.setPending(false);
  push({ type: "stop", ts: stamp(44) });
  assert.equal(b.aborts, 1);
  push({ type: "reply", reply: { ts: stamp(45), userId: owner, text: "next reply" } });
  b.advanceClock(1);
  await b.finish("finished");
  await b.remote(1);
  push({ type: "stop", ts: stamp(80) });
  assert.equal(b.aborts, 1);
  push({ type: "stop", ts: stamp(1_010) });
  assert.equal(b.aborts, 2);
});

test("question answers support multi-select, free text and cancel without partial submissions", () => {
  const questions = [question, { ...question, multiSelect: true }, question];
  assert.deepEqual(parseAnswers("1=2\n2=1, 2\n3=text: both", questions), {
    answers: [
      { questionIndex: 0, optionIndexes: [1] },
      { questionIndex: 1, optionIndexes: [0, 1] },
      { questionIndex: 2, text: "both" },
    ],
  });
  assert.deepEqual(parseAnswers("text: first\nsecond", [question]), { answers: [{ questionIndex: 0, text: "first\nsecond" }] });
  assert.deepEqual(parseAnswers("cancel", questions), { cancel: true });
  assert.equal(parseAnswers("1=2\n2=1,1\n3=2", questions), undefined);
  assert.equal(parseAnswers("1=2\n2=1,2", questions), undefined);
  assert.equal(parseAnswers("1,2", [question]), undefined);
});

test("split Slack Markdown balances code fences and labels every capped part", () => {
  const text = "Intro\n\n```ts\n" + "console.log('hi');\n".repeat(3000) + "```";
  const parts = messageParts(text);
  assert.equal(parts.length, 8);
  parts.forEach((part, i) => {
    assert.ok(part.startsWith(`**Pi (${i + 1}/8)**`));
    assert.ok(part.length < 5000);
    assert.equal((part.match(/```/g) ?? []).length, 2);
  });
  assert.ok(parts.at(-1)?.includes("Output continues in Pi."));
});
