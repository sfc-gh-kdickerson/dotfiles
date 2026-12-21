import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { loadBackends } from "../backends.ts";
import { parseSubagentSettings } from "../config.ts";
import { DELEGATE } from "../definitions.ts";
import { createSubagentRuntime } from "../run.ts";
import { listSaved, savedSource } from "../saved.ts";
import { createChild, transcriptDir } from "../session.ts";

const alias = "test-backend/exact";
const backendPath = "agent/subagent-backends/test-backend";
const manifest = {
  version: 1,
  id: "test-backend",
  models: [
    { alias, name: "Test backend", model: "provider-model", enabled: true },
    { alias: "test-backend/disabled", name: "Disabled", model: "disabled" },
  ],
};
const fixture = (t: { after(fn: () => void): void }) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-backends-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path: string, contents: string) => {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  write(`${backendPath}/backend.json`, JSON.stringify(manifest));
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  return { dir, cwd, write, piAgentDir: join(dir, "agent") };
};

test("only explicit exact user aliases are admitted, blocks win, and discovery does not import backend code", async t => {
  const { dir, piAgentDir, write } = fixture(t);
  write(`${backendPath}/index.mjs`, 'throw new Error("import marker")');
  const backends = loadBackends(piAgentDir);
  assert.deepEqual(backends.errors, []);
  assert.deepEqual(backends.choices([]), [alias]);
  assert.deepEqual(backends.choices([{ model: "provider-model" }]), []);
  assert.equal(backends.select("exact", []), undefined);
  assert.equal(backends.select("native/model", []), undefined);
  assert.throws(() => backends.select("test-backend/disabled", []), /not enabled/);
  assert.throws(() => backends.select("test-backend/typo", []), /not enabled/);
  assert.throws(() => backends.select(alias, [{ model: "exact", message: "Blocked here" }]), /Blocked here/);
  assert.throws(() => backends.select(alias, [{ model: "provider-model" }]), /blocked/);
  await assert.rejects(backends.select(alias, [])!.load(), /Could not load subagent backend test-backend: import marker/);

  write("work/.pi/subagent-backends/project/backend.json", JSON.stringify({ version: 1, id: "project", models: [] }));
  assert.equal(loadBackends(piAgentDir).claims("project/model"), false);
  rmSync(join(dir, backendPath, "index.mjs"));
  write("work/index.mjs", 'throw new Error("must not import me")');
  symlinkSync(join(dir, "work", "index.mjs"), join(dir, backendPath, "index.mjs"));
  await assert.rejects(loadBackends(piAgentDir).select(alias, [])!.load(), /must resolve inside/);

  write(`${backendPath}/backend.json`, JSON.stringify({ ...manifest, models: [manifest.models[0], manifest.models[0]] }));
  const invalid = loadBackends(piAgentDir);
  assert.match(invalid.errors.join("\n"), /Duplicate model alias/);
  assert.throws(() => invalid.select(alias, []), /not enabled/);
});

const fakeBackend = `
  export async function createBackend({ cwd, model, thinking, systemPrompt, authorizeTool, resume }) {
    if (model !== "provider-model" || thinking !== "low" || !systemPrompt.includes("fixture definition")) {
      throw new Error("wrong backend options");
    }
    let runs = resume?.runs ?? 0;
    let closed = false;
    let steer;
    return {
      async run(task, { signal, onEvent }) {
        if (closed) throw new Error("closed");
        if (task === "wait") {
          onEvent({ type: "text", delta: "partial" });
          return new Promise((resolve, reject) => {
            steer = () => { steer = undefined; resolve("done"); };
            signal.addEventListener("abort", () => {
              onEvent({ type: "text", delta: "late callback" });
              reject(signal.reason);
            }, { once: true });
          });
        }
        for (const [name, args, pattern, scope] of [
          ["grep", {}, /denied/],
          ["read", {path: cwd + "/restricted"}, /manual approval/],
          ["read", {path: "./line-restricted"}, /manual approval/, "projection"],
          ["read", {path: "safe"}, null],
        ]) {
          try {
            authorizeTool(name, args, scope);
            if (pattern) throw new Error("Expected denial");
          } catch (error) {
            if (!pattern?.test(error.message)) throw error;
          }
        }
        onEvent({ type: "thinking", delta: "considering" });
        onEvent({ type: "tool-start", id: "same-id-each-run", name: "read", args: {path: "safe"} });
        onEvent({ type: "tool-end", id: "same-id-each-run", text: "file text", isError: false });
        const result = "reply " + (++runs);
        onEvent({ type: "text", delta: result });
        onEvent({ type: "usage", outputTokens: 7 });
        return result;
      },
      async steer(text) {
        if (text === "not submitted") return "followup";
        if (text === "unknown delivery") throw new Error("Steering delivery unknown");
        const finish = steer;
        if (!finish) return "followup";
        queueMicrotask(finish);
        return "delivered";
      },
      async close() { closed = true; },
      async checkpoint() { closed = true; return { runs }; },
    };
  }
`;

const setup = (t: { after(fn: () => void): void }, mode: "memory" | "persist", nativeTools = false) => {
  const { dir, cwd, piAgentDir, write } = fixture(t);
  write(
    `${backendPath}/index.mjs`,
    nativeTools
      ? `export async function createBackend({ requireUnrestrictedTools }) {
          requireUnrestrictedTools();
          return { run: async () => "started", steer: async () => "followup", close: async () => {}, checkpoint: async () => ({}) };
        }`
      : fakeBackend,
  );
  write(
    "agent/settings.json",
    JSON.stringify({
      manualSkillToolPolicy: {
        rules: [{ path: "restricted" }, { path: "line-restricted", offset: 2 }].map(args => ({
          match: { tool: "read", args },
          allowFrom: { skills: ["test"], maxCalls: 1 },
        })),
      },
    }),
  );
  const parentFile = join(dir, "parent.jsonl");
  const context = {
    cwd,
    isProjectTrusted: () => true,
    model: undefined,
    modelRegistry: { getAll: () => [] },
    thinkingLevel: "max" as const,
    sessionManager: { getSessionFile: () => parentFile },
  };
  const definition = { ...DELEGATE, model: alias, prompt: "fixture definition", thinking: "low" as const };
  const runtime = createSubagentRuntime<typeof context>({
    settings: parseSubagentSettings({ subagents: { transcripts: mode, quietAfterSeconds: 0 } }).value,
    definitions: new Map([[definition.name, definition]]),
    onError: error => assert.fail(String(error)),
    notify: () => {},
    spawn: request =>
      createChild(request, {
        piAgentDir,
        backends: loadBackends(piAgentDir),
        allowedModels: ["native/model"],
        transcripts: mode,
        controls: () => assert.fail("external launches must not load native controls"),
      }),
  });
  t.after(() => runtime.shutdown());
  const owner = { context, deny: { tools: ["grep"], mcp: [], skills: [] } };
  return { runtime, dir, cwd, owner, parentFile, write };
};

test("a backend with native tools cannot launch a run with Pi tool restrictions", async t => {
  const { runtime, cwd, owner, write } = setup(t, "memory", true);
  const run = { label: "native tools", task: "run", cwd, background: false };
  const unrestricted = { ...owner, deny: { tools: [], mcp: [], skills: [] } };
  assert.match((await runtime.launch(run, unrestricted)).text, /cannot enforce the Pi tool restrictions/);

  write(
    "agent/settings.json",
    JSON.stringify({
      manualSkillToolPolicy: {
        rules: [{ match: { tool: "subagent" }, allowFrom: { skills: ["test"], maxCalls: 1 } }],
      },
    }),
  );
  assert.match((await runtime.launch(run, owner)).text, /cannot enforce the Pi tool restrictions/);
  assert.match((await runtime.launch(run, unrestricted)).text, /^started/);
});

for (const mode of ["memory", "persist"] as const) {
  test(`external runs use Pi tools and replay transcripts (${mode})`, async t => {
    const { runtime, cwd, owner, parentFile } = setup(t, mode);
    const before = Date.now();
    let toolStartedAt: number | undefined;
    const unsubscribe = runtime.registry.subscribe(() => {
      for (const run of runtime.registry.snapshot()) {
        if (run.state !== "running") continue;
        if (run.activity.activeTools?.length) toolStartedAt = run.session.transcript.toolStartedAt?.("backend-tool-1");
      }
    });
    const launch = await runtime.launch({ label: "first", task: "check", cwd, background: false }, owner);
    unsubscribe();
    assert.ok(toolStartedAt !== undefined && toolStartedAt >= before && toolStartedAt <= Date.now());
    assert.match(launch.text, /^reply 1/);
    assert.ok(launch.id);
    const result = await runtime.message(launch.id, "follow up");
    assert.match(result.text, /^reply 2/);
    const run = runtime.registry.get(launch.id);
    assert.equal(run?.state, "done");
    assert.equal(run.activity.model, "Test backend");
    assert.equal(run.activity.effort, "low");
    assert.equal(run.activity.outputTokens?.count, 7);
    assert.equal(run.retained!.transcript.toolStartedAt?.("backend-tool-1"), undefined);
    const expected = ["user", "assistant", "toolResult", "assistant", "user", "assistant", "toolResult", "assistant"];
    assert.deepEqual(
      run.retained!.transcript.messages().map(message => message.role),
      expected,
    );
    const actions = runtime.status(launch.id, false, undefined, true);
    assert.match(actions.text, /read/);
    const saved = await listSaved(parentFile, new Set());
    if (mode === "memory") {
      assert.equal(run.retained?.resume?.state.manager.isPersisted(), false);
      assert.ok(!existsSync(transcriptDir(parentFile)));
      assert.deepEqual(saved, []);
    } else {
      assert.equal(saved[0]?.id, launch.id);
      const transcript = savedSource(saved[0]!.file, join(cwd, "..", "agent")).messages();
      assert.deepEqual(
        transcript.map(message => message.role),
        expected,
      );
      assert.deepEqual(
        transcript.flatMap(message => (message.role === "toolResult" ? [message.toolCallId] : [])),
        ["backend-tool-1", "backend-tool-2"],
      );
    }
  });
}

test("launches must stay in a trusted workspace; steer reports delivery and stopped attempts ignore late callbacks", async t => {
  const { runtime, dir, cwd, owner } = setup(t, "memory");
  const run = { label: "live", task: "wait", cwd, background: true };
  const outside = await runtime.launch({ ...run, cwd: dir, background: false }, owner);
  assert.match(outside.text, /trusted session and a cwd inside its workspace/);
  const untrusted = await runtime.launch(
    { ...run, background: false },
    { ...owner, context: { ...owner.context, isProjectTrusted: () => false } },
  );
  assert.match(untrusted.text, /trusted session/);
  const invalid = await runtime.launch({ ...run, model: "test-backend/disabled", background: false }, owner);
  assert.match(invalid.text, /not enabled/);

  const launch = await runtime.launch(run, owner);
  assert.ok(launch.id);
  // The first successful launch includes a lazy dynamic import.
  const started = new Promise<void>(resolve => {
    const unsubscribe = runtime.registry.subscribe(() => {
      if (runtime.status(launch.id!, true).text.includes("partial")) {
        unsubscribe();
        resolve();
      }
    });
  });
  await started;
  assert.match(runtime.status(launch.id, true).text, /partial/);
  await assert.rejects(runtime.message(launch.id, "unknown delivery"), /delivery unknown/);
  assert.match((await runtime.message(launch.id, "not submitted")).text, /Queued a follow-up/);
  await assert.rejects(runtime.message(launch.id, "not submitted"), /already queued/);
  assert.match((await runtime.message(launch.id, "deliver")).text, /Steered/);
  await setImmediate();
  const completed = runtime.registry.get(launch.id);
  assert.equal(completed?.state, "done");
  assert.equal(completed.result, "reply 1");
  const prompts = completed.retained!.transcript.messages().flatMap(message => (message.role === "user" ? [message.content] : []));
  assert.deepEqual(prompts, ["wait", "deliver", "not submitted"]);
  await runtime.message(launch.id, "wait");
  await setImmediate();
  const live = runtime.registry.get(launch.id);
  assert.equal(live?.state, "running");
  assert.match((await runtime.message(launch.id, "not submitted")).text, /Queued a follow-up/);
  runtime.stop(launch.id);
  await setImmediate();
  assert.equal(runtime.registry.get(launch.id)?.state, "stopped");
  assert.match(live.session.lastReply(), /partial/);
  assert.doesNotMatch(live.session.lastReply(), /late callback/);
});
