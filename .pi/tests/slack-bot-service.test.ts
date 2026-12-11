import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createBotTransport } from "../agent/work-extensions/slack-track/bot/client.ts";
import { timestamp, type Binding, type BotEvent, type Json } from "../agent/work-extensions/slack-track/bot/protocol.ts";
import { createService } from "../agent/work-extensions/slack-track/bot/service.ts";
import { SlackApiError } from "../agent/work-extensions/slack-track/bot/slack.ts";

const owner = "U12345678",
  botId = "U44556677",
  teamId = "T12345678",
  appId = "A12345678",
  channel = "D12345678";
const origin = 1_800_000_000_000;
const ts = (offset: number) => timestamp(origin + offset);
const questionId = `Q${"A".repeat(24)}`;
const questions = [
  {
    question: "Which test?",
    header: "Tests",
    multiSelect: false,
    options: [
      { label: "Focused", description: "Faster", hasPreview: false },
      { label: "Everything", description: "Slower", hasPreview: true },
    ],
  },
];

async function until(predicate: () => boolean, attempts = 200) {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return;
    await delay(2);
  }
  assert.fail("Expected bridge activity did not occur");
}

async function setup(t: TestContext, postError?: SlackApiError, startStream?: () => Promise<Json>) {
  const dir = mkdtempSync(join(tmpdir(), "pi-slack-"));
  const path = join(dir, "bridge.sock");
  const calls: Array<[string, Json]> = [];
  const map = new Map<string, Binding>();
  const warnings: string[] = [];
  let seq = 0;
  let event = 0;
  let clock = origin;
  const service = createService({
    ownerId: owner,
    botId,
    teamId,
    appId,
    now: () => clock,
    cardIntervalMs: 15,
    warn: label => warnings.push(label),
    bindings: { get: id => map.get(id), put: (id, b) => map.set(id, b), entries: () => map.entries() },
    async slack(method, args) {
      calls.push([method, args]);
      if (method === "chat.startStream") return startStream?.() ?? { ts: ts(500) };
      if (method === "chat.stopStream") return { ok: true };
      if (method === "chat.postMessage") {
        if (postError) throw postError;
        return { channel, ts: ts(++seq) };
      }
      return {};
    },
  });
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    service.accept(socket);
  });
  await new Promise<void>(resolve => server.listen(path, resolve));
  service.onState(true);
  const clients: ReturnType<typeof createBotTransport>[] = [];
  t.after(async () => {
    for (const c of clients) await c.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    await service.drain();
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(warnings, []);
  });
  const signal = new AbortController().signal;
  const create = (sessionId: string, pairCode?: string) => {
    const client = createBotTransport({ sessionId, title: "Pi tests", pairCode }, { path, retryMs: 5, timeoutMs: 500 });
    clients.push(client);
    const events: BotEvent[] = [];
    client.onEvent(e => events.push(e));
    return { client, events };
  };
  const open = async (sessionId: string, pairCode?: string) => {
    const ctx = create(sessionId, pairCode);
    const thread = await ctx.client.open(owner, signal);
    return { ...ctx, thread };
  };
  const emit = (e: Json, overrides: Json = {}) =>
    service.onEnvelope({
      type: "events_api",
      payload: { api_app_id: appId, team_id: teamId, event_id: `event${++event}`, event: e, ...overrides },
    });
  const act = (payload: Json) =>
    service.onEnvelope({ type: "interactive", payload: { api_app_id: appId, team: { id: teamId }, user: { id: owner }, ...payload } });
  const posts = () => calls.filter(([name]) => name === "chat.postMessage").map(([, a]) => a);
  const statuses = () => calls.filter(([name]) => name === "agents.sessions.setStatus").map(([, a]) => a);
  return {
    service,
    sockets,
    bindings: map,
    calls,
    signal,
    create,
    open,
    emit,
    act,
    posts,
    statuses,
    advance: (offset: number) => {
      clock = origin + offset;
    },
  };
}

const msg = (root: string, at: string, text: string, extra: Json = {}) => ({
  type: "message",
  user: owner,
  channel,
  thread_ts: root,
  ts: at,
  text,
  ...extra,
});
const stop = (root: string, at: string, extra: Json = {}) => ({
  type: "agent_session_stopped",
  user: owner,
  channel,
  thread_ts: root,
  event_ts: at,
  ...extra,
});

await test("a disabled Slack Messages Tab explains how to enable it and does not bind the session", async t => {
  const a = await setup(t, new SlackApiError("slack", "chat.postMessage", "messages_tab_disabled"));
  await assert.rejects(a.open("first-session"), /Enable the Messages Tab.*retry \/track/);
  assert.equal(a.bindings.size, 0);
  assert.equal(a.posts().length, 1);
});

await test("routable owner replies are scoped by workspace, app and bound thread, deduplicated, and not replayed", async t => {
  const a = await setup(t);
  await assert.rejects(a.create("bad-session").client.open("UOTHER111", a.signal), /Invalid Pi connection/);
  const one = await a.open("first-session");
  const two = await a.open("other-session");
  assert.notEqual(one.thread.ts, two.thread.ts);
  assert.deepEqual(
    a.posts().map(p => p.channel),
    [owner, owner],
  );
  await assert.rejects(a.create("first-session").client.open(owner, a.signal), /already has a live/);
  const raw = "`a &lt; b &amp;&amp; c &gt; d` &amp;lt; <https://example.com?a=1&amp;b=2|Example>";
  const decoded = "`a < b && c > d` &lt; Example (https://example.com?a=1&b=2)";
  const legitimate = msg(one.thread.ts, ts(110), raw);
  a.emit(legitimate, { api_app_id: "AOTHER000" });
  a.emit(legitimate, { team_id: "TOTHER000" });
  a.emit({ ...legitimate, user: "UOTHER000" });
  a.emit({ ...legitimate, channel: "DOTHER000" });
  a.emit({ ...legitimate, thread_ts: ts(5) });
  a.emit({ ...legitimate, bot_id: "BOTHER000" });
  a.emit({ ...legitimate, subtype: "message_changed" });
  a.emit(legitimate);
  a.emit(legitimate);
  a.emit(msg(two.thread.ts, ts(111), "right thread"));
  await until(() => one.events.length === 2 && two.events.length === 2);
  assert.deepEqual(one.events[1], { type: "reply", reply: { ts: ts(110), userId: owner, text: decoded } });
  assert.deepEqual(two.events[1], { type: "reply", reply: { ts: ts(111), userId: owner, text: "right thread" } });
  await assert.rejects(one.client.react(ts(111), "eyes", a.signal), /Invalid reaction/);
  await one.client.react(ts(110), "eyes", a.signal);
  const replyTs = await one.client.send("**Hello** <@UOTHER000>", a.signal);
  assert.equal(replyTs, ts(4));
  const rich = a.posts().at(-1);
  assert.equal(rich?.thread_ts, one.thread.ts);
  assert.deepEqual(rich?.blocks, [{ type: "markdown", text: "**Hello** &lt;@UOTHER000&gt;" }]);
  a.service.onState(false);
  a.advance(200);
  a.service.onState(true);
  a.emit(msg(one.thread.ts, ts(150), "offline"));
  a.emit(msg(one.thread.ts, ts(220), "fresh"));
  await until(() => one.events.length >= 5);
  assert.deepEqual(
    one.events.flatMap(e => (e.type === "reply" ? [e.reply.text] : [])),
    [decoded, "fresh"],
  );
  assert.ok(a.posts().some(p => String(p.text).includes("before Pi’s current connection")));
});

await test("pairing consumes a code once and local socket reconnect reuses the thread", async t => {
  const a = await setup(t);
  a.emit({ type: "message", channel, user: owner, ts: ts(5), text: "!pair" });
  const code = /\/track ([0-9A-F]{8})/.exec(String(a.posts()[0]?.text))?.[1];
  assert.ok(code);
  const ctx = await a.open("paired-session", code);
  assert.equal(ctx.thread.ts, ts(5));
  await assert.rejects(a.create("another-session", code).client.open(owner, a.signal), /expired or is invalid/);
  for (const socket of a.sockets) socket.destroy();
  await until(() => ctx.events.some(e => e.type === "connection" && e.ready && e.reattached));
  assert.equal(a.posts().length, 2);
  a.emit(msg(ctx.thread.ts, ts(10), "still connected"));
  await until(() => ctx.events.some(e => e.type === "reply"));
});

await test("unbound messages get onboarding and overlong replies get a length notice without reaching Pi", async t => {
  const a = await setup(t);
  const ctx = await a.open("help-session");
  a.emit({ type: "message", channel, user: owner, ts: ts(10), text: "Where do I start?" });
  a.emit(msg(ctx.thread.ts, ts(11), "x".repeat(32_001)));
  assert.equal(
    ctx.events.some(e => e.type === "reply"),
    false,
  );
  assert.equal(a.posts()[1]?.thread_ts, ts(10));
  assert.match(String(a.posts()[1]?.text), /Reply in a connected thread:/);
  assert.ok(String(a.posts()[1]?.text).includes(ctx.thread.permalink));
  assert.equal(a.posts()[2]?.thread_ts, ctx.thread.ts);
  assert.match(String(a.posts()[2]?.text), /too long for Pi/);
});

await test("disconnect marks pending replies and limits subsequent delivery notices", async t => {
  const a = await setup(t);
  const ctx = await a.open("disconnect-session");
  a.emit(msg(ctx.thread.ts, ts(10), "queued"));
  await until(() => ctx.events.some(event => event.type === "reply"));
  await ctx.client.react(ts(10), "eyes", a.signal);
  await ctx.client.dropReplies([ts(10)], a.signal);
  assert.ok(a.calls.some(([name, args]) => name === "reactions.remove" && args.timestamp === ts(10) && args.name === "eyes"));
  assert.ok(a.calls.some(([name, args]) => name === "reactions.add" && args.timestamp === ts(10) && args.name === "warning"));
  assert.match(String(a.posts().at(-1)?.text), /disconnected before sending 1 pending answer/);
  await ctx.client.close();
  await until(() => a.statuses().at(-1)?.status === "closed");
  a.emit(msg(ctx.thread.ts, ts(11), "did you answer?"));
  a.emit(msg(ctx.thread.ts, ts(12), "hello?"));
  assert.equal(a.posts().filter(p => String(p.text).includes("aren’t delivered or replayed")).length, 1);
  assert.equal(ctx.events.filter(event => event.type === "reply").length, 1);
});

await test("a reconnect never switches threads and reports a terminal mismatch", async t => {
  const a = await setup(t);
  const ctx = await a.open("reconnect-session");
  const saved = a.bindings.get("reconnect-session")!;
  a.bindings.set("reconnect-session", { ...saved, thread: { ...saved.thread, ts: ts(50) } });
  for (const socket of a.sockets) socket.destroy();
  await until(() => ctx.events.some(e => e.type === "threadMismatch"));
  assert.equal(
    ctx.events.some(e => e.type === "connection" && e.reattached),
    false,
  );
  await assert.rejects(ctx.client.send("must stay local", a.signal), /disconnected/);
  assert.equal(a.posts().length, 1);
});

await test("App Home distinguishes disconnected sessions and Slack Stop is scoped to a processing reply", async t => {
  const a = await setup(t);
  const ctx = await a.open("status-session");
  const home = () => a.calls.filter(([method]) => method === "views.publish").map(([, req]) => JSON.stringify(req.view));
  a.emit({ type: "app_home_opened", user: "UOTHER000", tab: "home" });
  assert.equal(home().length, 0);
  a.emit({ type: "app_home_opened", user: owner, tab: "home" });
  assert.ok(home()[0]?.includes("Idle"));
  await ctx.client.setStatus({ state: "Working", queued: 0, remote: false }, a.signal);
  await until(() => Boolean(home().at(-1)?.includes("Busy in the terminal")));
  a.emit(stop(ctx.thread.ts, ts(12)));
  await ctx.client.setStatus({ state: "Working", queued: 1, remote: true }, a.signal);
  await until(() => a.statuses().some(s => s.status === "processing"));
  a.emit(stop(ctx.thread.ts, ts(13), { user: "UOTHER000" }));
  a.emit(stop(ctx.thread.ts, ts(15)));
  await until(() => ctx.events.some(e => e.type === "stop"));
  assert.deepEqual(
    ctx.events.filter(e => e.type === "stop"),
    [{ type: "stop", ts: ts(15) }],
  );
  const beforeDecline = a.statuses().length;
  await ctx.client.stopDeclined(a.signal);
  await until(() => a.statuses().length === beforeDecline + 2);
  assert.deepEqual(
    a
      .statuses()
      .slice(-2)
      .map(s => s.status),
    ["active", "processing"],
  );
  assert.ok(String(a.posts().at(-1)?.text).includes("can’t stop"));
  a.service.refreshWorking();
  await until(() => a.statuses().length === beforeDecline + 3);
  assert.equal(a.statuses().at(-1)?.status, "processing");
  await ctx.client.setStatus({ state: "Waiting for your answer", queued: 1, remote: true }, a.signal);
  await until(() => a.statuses().at(-1)?.status === "suspended");
  await ctx.client.close();
  await until(() => a.statuses().at(-1)?.status === "closed" && Boolean(home().at(-1)?.includes("Disconnected")));
});

await test("dashboard-only changes reach only the owner's App Home and clear on disconnect", async t => {
  const a = await setup(t);
  const ctx = await a.open("dashboard-session");
  const home = () => a.calls.filter(([method]) => method === "views.publish").map(([, args]) => args);
  const state = { state: "Idle", remote: false, queued: 0 } as const;
  await ctx.client.setStatus({ ...state, dashboard: { processes: [{ name: "build", state: "running" }] } }, a.signal);
  a.emit({ type: "app_home_opened", user: "UOTHER000", tab: "home" });
  assert.equal(home().length, 0);
  a.emit({ type: "app_home_opened", user: owner, tab: "home" });
  assert.match(JSON.stringify(home().at(-1)?.view), /Background processes.*build.*running/);
  await ctx.client.setStatus({ ...state, dashboard: { processes: [{ name: "build", state: "failed" }] } }, a.signal);
  await until(() => JSON.stringify(home().at(-1)?.view).includes("build · *failed*"));
  assert.ok(home().every(args => args.user_id === owner));
  await ctx.client.close();
  await until(() => JSON.stringify(home().at(-1)?.view).includes("Disconnected"));
  assert.doesNotMatch(JSON.stringify(home().at(-1)?.view), /Background processes|build/);
});

await test("live root card and App Home show safe footer data; !status and !help never reach Pi", async t => {
  const a = await setup(t);
  const ctx = await a.open("footer-session");
  const { ts: root } = ctx.thread;
  const rootCards = () => a.calls.filter(([method, args]) => method === "chat.update" && args.ts === root);
  const homeHas = (text: string) => a.calls.some(([method, args]) => method === "views.publish" && JSON.stringify(args).includes(text));
  a.emit({ type: "app_home_opened", user: owner, tab: "home" });
  await ctx.client.setStatus({ state: "Waiting at the terminal", queued: 2, remote: false, contextPercent: 41 }, a.signal);
  a.emit(msg(root, ts(11), "!status", { user: "UOTHER000" }));
  a.emit(msg(root, ts(12), "!status"));
  a.emit(msg(root, ts(13), "!help"));
  await until(() => rootCards().length > 0 && a.posts().length === 3);
  const label = "Waiting at the terminal · 2 queued · 41% context";
  assert.match(String(rootCards().at(-1)?.[1].text), new RegExp(label));
  assert.ok(homeHas("*Waiting at the terminal · 2 queued* · 41% context"));
  assert.equal(a.posts()[1]?.text, label);
  assert.match(String(a.posts()[2]?.text), /Reply here to talk to Pi/);
  assert.equal(
    ctx.events.some(e => e.type === "reply"),
    false,
  );
  await ctx.client.close();
  await until(() => String(rootCards().at(-1)?.[1].text).includes("Disconnected"));
  assert.ok(homeHas("Disconnected"));
});

await test("a settled answer uses the existing Thinking Steps message, or signals separate-post fallback", async t => {
  const a = await setup(t);
  const { client, thread } = await a.open("thinking-delivery-session");
  const posts = a.posts().length;
  const started = () => a.calls.some(([method]) => method === "chat.startStream");
  const status = { state: "Working", queued: 0, remote: true, activity: "inspect" } as const;
  await client.setStatus(status, a.signal);
  assert.equal(await client.finishTurn("complete", a.signal, "Short answer"), false);
  assert.equal(started(), false);
  await client.setStatus(status, a.signal);
  await until(started, 2500);
  assert.equal(await client.finishTurn("complete", a.signal, "**Final answer**"), true);
  const stop = a.calls.find(([method]) => method === "chat.stopStream")?.[1];
  assert.equal(stop?.channel, thread.channelId);
  assert.equal(stop?.ts, ts(500));
  assert.deepEqual(stop?.chunks, [
    { type: "task_update", id: "pi-turn", title: "Inspecting files", status: "complete" },
    { type: "markdown_text", text: "**Final answer**" },
  ]);
  assert.equal(a.posts().length, posts);
});

await test("a shared terminal prompt gets native Working and Thinking Steps, while unshared work does not", async t => {
  const a = await setup(t);
  const { client, thread } = await a.open("terminal-thinking-session");
  const busy = { state: "Working", queued: 0, remote: false } as const;
  await client.setStatus(busy, a.signal);
  await a.service.drain();
  assert.equal(a.statuses().at(-1)?.status, "active");
  assert.ok(!a.calls.some(([method]) => method === "chat.startStream"));

  await client.setStatus({ ...busy, activity: "edit" }, a.signal);
  const start = () => a.calls.find(([method]) => method === "chat.startStream")?.[1];
  await until(() => Boolean(start()), 2500);
  assert.equal(a.statuses().at(-1)?.status, "processing");
  assert.equal(start()?.thread_ts, thread.ts);
  assert.match(JSON.stringify(start()?.chunks), /Editing files/);
  assert.equal(await client.finishTurn("complete", a.signal, "Terminal answer"), true);
  await client.setStatus({ ...busy, state: "Idle" }, a.signal);
  await a.service.drain();
  assert.equal(a.statuses().at(-1)?.status, "active");
});

await test("Thinking Steps cannot overwrite native waiting or disconnected state", async t => {
  let resolveStart!: (value: Json) => void;
  const start = new Promise<Json>(resolve => {
    resolveStart = resolve;
  });
  const a = await setup(t, undefined, () => start);
  const { client, thread } = await a.open("thinking-session");
  const call = (name: string) => a.calls.find(([method]) => method === name)?.[1];
  try {
    await client.setStatus({ state: "Working", queued: 0, remote: true, activity: "inspect" }, a.signal);
    await until(() => Boolean(call("chat.startStream")), 2500);
    const request = call("chat.startStream")!;
    assert.equal(request.thread_ts, thread.ts);
    assert.match(JSON.stringify(request.chunks), /Inspecting files/);
    await client.setStatus({ state: "Waiting for your answer", queued: 0, remote: true }, a.signal);
    assert.equal(a.statuses().at(-1)?.status, "processing");
    resolveStart({ ts: ts(501) });
    await until(() => a.statuses().at(-1)?.status === "suspended");
    await client.close();
    await until(() => Boolean(call("chat.stopStream")) && a.statuses().at(-1)?.status === "closed");
    assert.equal(call("chat.stopStream")?.session_status, "closed");
  } finally {
    resolveStart({ ts: ts(501) });
  }
});

await test("native Stop restarts Thinking Steps only if Pi declines to stop", async t => {
  const streamIds = [ts(500), ts(501)];
  let streams = 0;
  const a = await setup(t, undefined, async () => ({ ts: streamIds[streams++] }));
  const { client, thread, events } = await a.open("stop-thinking-session");
  const stops = () => events.filter(event => event.type === "stop").length;
  await client.setStatus({ state: "Working", queued: 0, remote: true, activity: "inspect" }, a.signal);
  await until(() => streams === 1, 2500);

  a.emit(stop(thread.ts, ts(700), { streaming_message_ts: [streamIds[0]] }));
  await until(() => stops() === 1);
  await client.stopDeclined(a.signal);
  await until(() => streams === 2, 2500);
  assert.deepEqual(
    a
      .statuses()
      .map(status => status.status)
      .slice(-2),
    ["active", "processing"],
  );

  a.emit(stop(thread.ts, ts(701), { streaming_message_ts: [streamIds[1]] }));
  await until(() => stops() === 2);
  await client.finishTurn("stopped", a.signal);
  await client.setStatus({ state: "Idle", queued: 0, remote: false }, a.signal);
  await a.service.drain();
  assert.equal(a.statuses().at(-1)?.status, "active");
  assert.equal(
    a.calls.some(([method]) => method === "chat.stopStream"),
    false,
  );
});

await test("native question actions match the live card and modal, and closing removes the controls", async t => {
  const a = await setup(t);
  const ctx = await a.open("questions-session");
  await ctx.client.showQuestion(questionId, "Q1", questions, a.signal);
  const cardTs = ts(2);
  const click = (action: string, extra: Json = {}) =>
    a.act({
      type: "block_actions",
      container: { type: "message", channel_id: channel, message_ts: cardTs },
      message: { ts: cardTs, thread_ts: ctx.thread.ts },
      actions: [{ action_id: `pi.question.${action}`, value: questionId }],
      trigger_id: "trigger",
      ...extra,
    });
  click("choose.0", { user: { id: "UOTHER000" } });
  click("choose.0", { message: { ts: cardTs, thread_ts: ts(99) } });
  click("open");
  assert.equal(a.calls.at(-1)?.[0], "views.open");
  const submit = (values: Json) =>
    a.act({ type: "view_submission", view: { callback_id: "pi.question.submit", private_metadata: questionId, state: { values } } });
  assert.equal(submit({})?.response_action, "errors");
  assert.equal(submit({ "pi.q.0.text": { text: { type: "plain_text_input", value: "custom" } } }), undefined);
  click("choose.1");
  await until(() => ctx.events.length === 3);
  assert.deepEqual(
    ctx.events.flatMap(e => (e.type === "answer" ? [e.payload] : [])),
    [{ answers: [{ questionIndex: 0, text: "custom" }] }, { answers: [{ questionIndex: 0, optionIndexes: [1] }] }],
  );
  await ctx.client.closeQuestion(questionId, "answered", a.signal);
  const archive = a.calls.find(([method, args]) => method === "chat.update" && args.ts === cardTs)?.[1];
  assert.match(String(archive?.text), /Question Q1[\s\S]+Which test\?[\s\S]+Answered in Slack/);
  assert.ok(Array.isArray(archive?.blocks) && archive.blocks.length > 0);
  assert.doesNotMatch(JSON.stringify(archive.blocks), /pi\.question\./);
  assert.equal(submit({})?.response_action, "update");
});
