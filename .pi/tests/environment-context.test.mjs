import assert from "node:assert/strict";
import { test } from "node:test";
import { dateContext } from "../agent/extensions/environment-context/date.ts";
import { registerContextReminder } from "../agent/extensions/environment-context/reminder.ts";

const harness = () => {
  const handlers = new Map();
  const messages = [];
  const renderers = new Map();
  const persist = message => messages.push({ role: "custom", ...message });
  const pi = {
    on: (event, handler) => handlers.set(event, handler),
    registerMessageRenderer: (type, render) => renderers.set(type, render),
    sendMessage: (message, options) => {
      assert.equal(options.triggerTurn, false);
      persist(message);
    },
  };
  registerContextReminder(pi, dateContext, () => ({ enabled: true, display: true }));
  const ctx = { sessionManager: { buildSessionProjection: () => ({ messages }) } };
  const run = async () => {
    const result = await handlers.get("before_agent_start")({}, ctx);
    if (result) persist(result.message);
    return result;
  };
  return { messages, renderers, run, compact: () => handlers.get("session_compact")({}, ctx) };
};

test("date context follows the local calendar and visible session history", async t => {
  const originalTZ = process.env.TZ;
  t.after(() => {
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
  });
  process.env.TZ = "America/Chicago";
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-27T05:59:00Z") });
  const h = harness();

  const first = await h.run();
  assert.equal(first.message.display, true);
  const render = h.renderers.get(first.message.customType);
  const text = render(first.message, { outputPad: 0 }, { fg: (_color, value) => value });
  assert.deepEqual(
    text.render(80).map(line => line.trimEnd()),
    ["▸ date · 2026-11-26 · America/Chicago"],
  );
  assert.match(first.message.content, /Current local date: 2026-11-26/);
  assert.match(first.message.content, /Timezone: America\/Chicago/);
  assert.equal("systemPrompt" in first, false);
  assert.equal(await h.run(), undefined);

  t.mock.timers.setTime(new Date("2026-11-27T06:01:00Z").getTime());
  assert.match((await h.run()).message.content, /Current local date: 2026-11-27/);
  assert.equal(await h.run(), undefined);

  process.env.TZ = "America/New_York";
  assert.match((await h.run()).message.content, /Timezone: America\/New_York/);

  // Restoring a visible reminder suppresses duplicates even in a new runtime.
  const resumed = harness();
  resumed.messages.push(...h.messages);
  assert.equal(await resumed.run(), undefined);

  // Navigating to an older branch refreshes its stale reminder.
  h.messages.splice(1);
  assert.match((await h.run()).message.content, /Current local date: 2026-11-27/);

  // Compaction that removes the reminder restores it without starting a run.
  h.messages.length = 0;
  await h.compact();
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0].display, true);
  assert.equal(await h.run(), undefined);
  await h.compact();
  assert.equal(h.messages.length, 1);

  // A run following compaction also restores context if no reminder survived.
  h.messages.length = 0;
  assert.ok(await h.run());
});

test("environment context settings control injection and transcript visibility independently", async t => {
  const { default: environmentContext } = await import("../agent/extensions/environment-context/index.ts");
  const originalBlock = process.env.REX_BLOCK;
  t.after(() => {
    if (originalBlock === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = originalBlock;
  });
  process.env.REX_BLOCK = "test-pane";
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-27T12:00:00Z") });
  const handlers = [];
  const renderers = new Set();
  const messages = [];
  const settings = { environmentContext: { date: { enabled: false }, rex: { enabled: false } } };
  environmentContext({
    on: (event, handler) => handlers.push({ event, handler }),
    registerMessageRenderer: type => renderers.add(type),
    getSettings: () => settings,
    exec: async () => ({ code: 0, stdout: JSON.stringify({ block_id: "test-pane", session_id: "session" }) }),
    sendMessage: (message, options) => {
      assert.equal(options.triggerTurn, false);
      messages.push({ role: "custom", ...message });
    },
  });
  assert.deepEqual([...renderers], ["date-context", "rex-context"]);
  const ctx = { sessionManager: { buildSessionProjection: () => ({ messages }) } };
  const emit = event => Promise.all(handlers.filter(h => h.event === event).map(h => h.handler({}, ctx)));
  assert.deepEqual(await emit("before_agent_start"), [undefined, undefined]);

  settings.environmentContext.date.enabled = true;
  const [date, rex] = await emit("before_agent_start");
  assert.equal(date.message.display, true);
  assert.equal(rex, undefined);

  settings.environmentContext.display = false;
  settings.environmentContext.rex.enabled = true;
  const injected = (await emit("before_agent_start")).map(result => result.message);
  assert.deepEqual(
    injected.map(message => [message.customType, message.display]),
    [
      ["date-context", false],
      ["rex-context", false],
    ],
  );
  assert.match(injected[0].content, /Current local date: /);
  assert.match(injected[1].content, /Running in Rex/);

  await emit("session_compact");
  assert.deepEqual(
    messages,
    injected.map(message => ({ role: "custom", ...message })),
  );
  assert.deepEqual(await emit("before_agent_start"), [undefined, undefined]);
});

test("an expanded context reminder shows the text the model received", async () => {
  const h = harness();
  const { message } = await h.run();
  const render = h.renderers.get(message.customType);
  const rows = render(message, { outputPad: 0, expanded: true }, { fg: (_color, value) => value })
    .render(120)
    .map(line => line.trimEnd());
  assert.match(rows[0], /^▾ date · \d{4}-\d{2}-\d{2} · /);
  assert.match(rows[1], /^│ Current local date: /);
  assert.equal(rows.at(-1), "╰ For the current time or time-sensitive calculations, run `date` using bash.");
});
