import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startBackend } from "./index.mjs";

const fake = fileURLToPath(new URL("./fake-acp.mjs", import.meta.url));
const signal = () => new AbortController().signal;
const firstTask = "First demo";
const options = { model: "gemini-4-neon", systemPrompt: "Fixture advice", signal: signal() };
const runOptions = () => ({ signal: signal(), onEvent() {} });

async function fixture(t, scenario) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-fake-acp-"));
  const log = join(cwd, "messages");
  const counts = { ready: 0, closed: 0 };
  let adapter;
  t.after(async () => {
    await adapter?.close();
    await rm(cwd, { recursive: true, force: true });
  });
  return {
    counts,
    async start(overrides) {
      return (adapter = await startBackend(
        {
          ...options,
          cwd,
          requireUnrestrictedTools() {
            counts.ready++;
          },
          ...overrides,
        },
        async (workspace, startupSignal) => {
          assert.equal(workspace, cwd);
          assert.equal(startupSignal, options.signal);
          return {
            executable: process.execPath,
            args: [fake, scenario, log],
            env: {},
            cwd,
            close() {
              counts.closed++;
            },
          };
        },
      ));
    },
    async calls() {
      return (await readFile(log, "utf8")).trim().split("\n");
    },
  };
}

test("confirms Agent mode and Neon, streams text and reasoning and follows up in the same ACP session", async t => {
  const f = await fixture(t, "normal");
  const backend = await f.start();
  assert.equal(f.counts.ready, 1);
  const events = [];
  assert.equal(await backend.run(firstTask, { signal: signal(), onEvent: event => events.push(event) }), "Demo 1");
  assert.deepEqual(events, [
    { type: "thinking", delta: "Checking" },
    { type: "text", delta: "Demo " },
    { type: "text", delta: "1" },
  ]);
  assert.equal(await backend.steer("Follow-up demo"), "followup");
  assert.equal(await backend.run("Follow-up demo", runOptions()), "Demo 2");
  assert.deepEqual(await f.calls(), [
    "initialize",
    "session/new",
    "session/set_config_option",
    "session/set_config_option",
    "session/prompt",
    "session/prompt",
  ]);
  await Promise.all([backend.close(), backend.close()]);
  assert.equal(f.counts.closed, 1);
  await assert.rejects(backend.run(firstTask, runOptions()), /closed/);
});

for (const [scenario, expected] of [
  ["version", /ACP version 1/],
  ["auth", /check cursor-agent status/],
  ["wrong-mode", /confirm the requested mode/],
  ["wrong-model", /confirm the requested model/],
  ["effort", /unique Gemini 4 Neon model with low thinking/],
]) {
  test(`rejects ${scenario} before prompting without fallback`, async t => {
    const f = await fixture(t, scenario);
    await assert.rejects(f.start(scenario === "effort" ? { thinking: "low" } : {}), expected);
    assert.deepEqual(f.counts, { ready: 1, closed: 1 });
    const calls = await f.calls();
    assert.ok(!calls.includes("session/prompt") && !calls.includes("authenticate"));
  });
}

test("rejects other models without starting ACP", async () => {
  await assert.rejects(
    startBackend({ ...options, model: "other" }, () => assert.fail("spawned")),
    /restricted to Gemini 4 Neon/,
  );
});

test("denies ACP client writes and permission requests", async t => {
  const f = await fixture(t, "client-tools");
  assert.equal(await (await f.start()).run(firstTask, runOptions()), "Denied client tools");
});

test("rejects policy-restricted runs before starting ACP", async () => {
  await assert.rejects(
    startBackend(
      {
        ...options,
        requireUnrestrictedTools() {
          throw new Error("restricted");
        },
      },
      () => assert.fail("spawned"),
    ),
    /restricted/,
  );
});

test("projects Cursor's native tool calls and results into Pi activity", async t => {
  const f = await fixture(t, "native-tool");
  const adapter = await f.start();
  const events = [];
  assert.equal(await adapter.run(firstTask, { signal: signal(), onEvent: event => events.push(event) }), "Demo 1");
  assert.deepEqual(
    events.filter(event => event.type.startsWith("tool-")),
    [
      { type: "tool-start", id: "command", name: "bash", args: { command: "wc -l demo.txt" } },
      { type: "tool-end", id: "command", text: "1 demo.txt", isError: false },
    ],
  );
});

for (const [scenario, expected] of [
  ["change-mode", /left Agent mode/],
  ["change-model", /changed its mode or model/],
  ["disconnect", /Cursor ACP (?:exited|closed)/],
]) {
  test(`closes instead of continuing after ${scenario}`, async t => {
    const f = await fixture(t, scenario);
    await assert.rejects((await f.start()).run(firstTask, runOptions()), expected);
    assert.equal(f.counts.closed, 1);
    if (scenario !== "disconnect") assert.ok((await f.calls()).includes("session/cancel"));
  });
}

test("cancels a stalled turn, retains streamed activity, and closes the profile", async t => {
  const f = await fixture(t, "hang");
  const adapter = await f.start();
  const controller = new AbortController();
  const chunks = [];
  await assert.rejects(
    adapter.run(firstTask, {
      signal: controller.signal,
      onEvent(event) {
        if (event.type === "text") {
          chunks.push(event.delta);
          controller.abort(new Error("fixture cancelled"));
        }
      },
    }),
    /fixture cancelled/,
  );
  assert.deepEqual(chunks, ["Demo "]);
  assert.ok((await f.calls()).includes("session/cancel"));
  assert.equal(f.counts.closed, 1);
});
