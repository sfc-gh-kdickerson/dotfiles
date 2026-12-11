import assert from "node:assert/strict";
import { test } from "node:test";
import { registerContextReminder } from "../agent/extensions/environment-context/reminder.ts";
import { rexContext } from "../agent/extensions/environment-context/rex.ts";

function harness() {
  const handlers = new Map();
  const messages = [];
  const persist = message => messages.push({ role: "custom", ...message });
  const h = { messages, calls: 0 };
  const pi = {
    on: (event, handler) => handlers.set(event, handler),
    registerMessageRenderer: (_type, render) => {
      h.render = render;
    },
    exec: async (command, args, options) => {
      assert.equal(command, "rex");
      assert.deepEqual(args, ["whoami", "--json"]);
      assert.equal(options.timeout, 1000);
      h.calls++;
      if (h.result instanceof Error) throw h.result;
      return h.result;
    },
    sendMessage: (message, options) => {
      assert.equal(options.triggerTurn, false);
      persist(message);
    },
  };
  registerContextReminder(
    pi,
    rexContext(pi, () => 1000),
    () => ({ enabled: true, display: true }),
  );
  const ctx = { sessionManager: { buildSessionProjection: () => ({ messages }) } };
  h.run = async () => {
    const result = await handlers.get("before_agent_start")({}, ctx);
    if (result) persist(result.message);
    return result?.message;
  };
  h.compact = () => handlers.get("session_compact")({}, ctx);
  return h;
}

const identity = (block, session = "session") => ({ code: 0, stdout: JSON.stringify({ block_id: block, session_id: session }) });

test("Rex context verifies the inherited pane and updates when it becomes stale or unavailable", async t => {
  const originalBlock = process.env.REX_BLOCK;
  t.after(() => {
    if (originalBlock === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = originalBlock;
  });
  const h = harness();
  delete process.env.REX_BLOCK;
  assert.equal(await h.run(), undefined);
  assert.equal(h.calls, 0);

  process.env.REX_BLOCK = "test-pane";
  h.result = identity("test-pane");
  const verified = await h.run();
  assert.equal(verified.details, "verified");
  assert.equal(
    verified.content,
    "<environment_context>\nRunning in Rex. `$REX_BLOCK` identifies this terminal pane.\n</environment_context>",
  );
  assert.doesNotMatch(verified.content, /test-pane/);
  const text = h.render(verified, { outputPad: 0 }, { fg: (_color, value) => value });
  assert.equal(text.render(80)[0].trimEnd(), "▸ rex · pane verified");
  assert.equal(await h.run(), undefined);

  h.result = identity("another-pane");
  assert.equal(
    (await h.run()).content,
    "<environment_context>\nRex pane unverified. `$REX_BLOCK` and implicit Rex targets are not reliable for this process.\n</environment_context>",
  );
  assert.equal(await h.run(), undefined);
  for (const [name, result] of [
    ["missing parent", identity("test-pane", null)],
    ["nonzero exit", { code: 1 }],
    ["malformed JSON", { code: 0, stdout: "{" }],
    ["command error", new Error("missing Rex")],
  ]) {
    h.result = identity("test-pane");
    assert.equal((await h.run())?.details, "verified", name);
    h.result = result;
    assert.equal((await h.run())?.details, "unverified", name);
  }

  h.result = identity("test-pane");
  assert.equal((await h.run()).details, "verified");
  h.messages.length = 0;
  await h.compact();
  await h.compact();
  assert.deepEqual(
    h.messages.map(message => message.details),
    ["verified"],
  );

  delete process.env.REX_BLOCK;
  assert.equal((await h.run()).details, "outside");
  assert.equal(await h.run(), undefined);
});
