import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, getCurrentTools, normalizeContext, type Context } from "@earendil-works/pi-ai";
import { streamSimple as responsesStream } from "@earendil-works/pi-ai/api/openai-responses";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { publishSubagentRuns } from "../../lib/subagent-runs.ts";
import goalMode from "../index.ts";
import { STATE, restoreGoal, type Goal, type Snapshot } from "../state.ts";

const definition = { objective: "Explain four", verification: ["Answer is four"] };
const proposal = {
  action: "propose_completion",
  summary: "It is four",
  evidence: [{ criterion: 1, finding: "The constant is four", refs: [] }],
};
const propose = () => fauxAssistantMessage([fauxToolCall("goal", proposal)]);
const goal: Goal = {
  id: "g",
  originalRequest: "GOAL_ONLY_IN_STATE",
  corrections: [],
  definition,
  reviews: 0,
  revisionUsed: false,
  phase: { kind: "active" },
};

async function fixture(t: TestContext, initial?: Goal, extra: ExtensionFactory[] = []) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-goal-session-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const agentDir = join(cwd, "agent");
  mkdirSync(agentDir);
  const faux = createFauxCore({ provider: "goal-test", models: [{ id: "offline", name: "Offline" }] });
  const model = faux.getModel();
  const packets: Context[] = [];
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const resources = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    extensionFactories: [
      ...extra,
      goalMode,
      pi =>
        pi.registerProvider(model.provider, {
          baseUrl: model.baseUrl,
          apiKey: "offline",
          api: model.api,
          models: [model],
          streamSimple(current, context, options) {
            assert.ok(packets.length < 12, "a reminder must not cause an unbounded test loop");
            packets.push(structuredClone(context));
            return faux.streamSimple(current, context, options);
          },
        }),
    ],
  });
  await resources.reload();
  assert.deepEqual(resources.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(agentDir, "models-store.json"),
    refreshOnCreate: false,
  });
  const manager = SessionManager.inMemory(cwd);
  if (initial) manager.appendCustomEntry(STATE, { version: 1, goal: initial } satisfies Snapshot);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    resourceLoader: resources,
    modelRuntime,
    model,
    sessionManager: manager,
  });
  t.after(() => session.dispose());
  const errors: unknown[] = [];
  await session.bindExtensions({
    mode: "tui",
    onError: error => errors.push(error),
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      select: async () => assert.fail("goal completion must not ask for user review"),
      confirm: async () => true,
    },
  });
  assert.equal(packets.length, 0, "resume must not start a model request");
  const settled = () =>
    new Promise<void>(resolve => {
      const off = session.subscribe(event => {
        if (event.type === "agent_settled") {
          off();
          resolve();
        }
      });
    });
  return { faux, packets, model, session, manager, errors, settled };
}

test("tool declarations and serialized request prefix stay stable before, during, and after goal mode", { timeout: 15000 }, async t => {
  const h = await fixture(t);
  assert.ok(h.session.getActiveToolNames().includes("goal"));
  h.faux.setResponses([fauxAssistantMessage("Hello")]);
  await h.session.prompt("Hello");
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("goal", { action: "define", ...definition })]), propose()]);
  const done = h.settled();
  await h.session.prompt("/goal Explain four");
  await done;
  assert.equal(restoreGoal(h.manager.getBranch())?.phase.kind, "completed");
  assert.equal(h.packets.length, 3, "the standalone completion tool skips a wrap-up request");
  h.faux.setResponses([fauxAssistantMessage("You're welcome")]);
  await h.session.prompt("Thanks");
  assert.equal(h.packets.length, 4);
  assert.deepEqual(h.errors, []);
  const head = h.packets[0]!.messages[0];
  for (const packet of h.packets) {
    assert.deepEqual(packet.messages[0], head);
    assert.deepEqual(getCurrentTools(packet.messages), getCurrentTools(h.packets[0]!.messages));
  }
  type Wire = { tools: unknown; instructions?: string; input: unknown[] };
  const serialized: Wire[] = [];
  for (const packet of h.packets) {
    const response = await responsesStream(
      { ...h.model, api: "openai-responses", baseUrl: "https://example.test" },
      normalizeContext(packet),
      {
        apiKey: "offline",
        maxTokens: 1,
        onPayload(payload) {
          serialized.push(structuredClone(payload) as Wire);
          throw new Error("Captured offline; no network request");
        },
      },
    ).result();
    assert.match(response.errorMessage ?? "", /Captured offline/);
  }
  for (const payload of serialized) {
    assert.deepEqual(payload.tools, serialized[0]!.tools);
    assert.equal(payload.instructions, serialized[0]!.instructions);
    assert.deepEqual(payload.input.slice(0, serialized[0]!.input.length), serialized[0]!.input);
  }
  assert.equal(h.manager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "goal-reminder").length, 1);
});

test("an idle response gets one persisted goal reminder, not per-request injection", { timeout: 12000 }, async t => {
  const h = await fixture(t, goal);
  h.faux.setResponses([fauxAssistantMessage("Done"), propose()]);
  await h.session.prompt("Continue");
  assert.equal(h.packets.length, 2);
  assert.doesNotMatch(JSON.stringify(h.packets[0]), /GOAL_ONLY_IN_STATE/);
  assert.match(JSON.stringify(h.packets[1]), /GOAL_ONLY_IN_STATE/);
  assert.equal(restoreGoal(h.manager.getBranch())?.phase.kind, "completed");
  assert.deepEqual(h.errors, []);
});

test("a goal waiting for user input gets at most one automatic reminder per turn", { timeout: 12000 }, async t => {
  const h = await fixture(t, goal);
  const question = fauxAssistantMessage("Which input should I use?");
  h.faux.setResponses([question, question, propose()]);
  await h.session.prompt("Continue");
  assert.equal(h.packets.length, 2);
  assert.equal(restoreGoal(h.manager.getBranch())?.phase.kind, "active");

  h.faux.setResponses([fauxAssistantMessage("I have the input now"), propose()]);
  await h.session.prompt("Use the first one");
  assert.equal(h.packets.length, 4, "a new turn can send another reminder");
  assert.equal(restoreGoal(h.manager.getBranch())?.phase.kind, "completed");
  assert.deepEqual(h.errors, []);
});

test("idle reminders preserve entries supplied by earlier boundary handlers", { timeout: 12000 }, async t => {
  let recorded = false;
  const h = await fixture(t, goal, [
    pi => {
      pi.on("agent_before_settle", () => {
        if (recorded) return;
        recorded = true;
        return { entries: [{ type: "custom", customType: "other-extension-marker", data: { kept: true } }] };
      });
    },
  ]);
  h.faux.setResponses([fauxAssistantMessage("Done"), propose()]);
  await h.session.prompt("Continue");
  assert.equal(h.packets.length, 2);
  assert.ok(h.manager.getBranch().some(entry => entry.type === "custom" && entry.customType === "other-extension-marker"));
  assert.deepEqual(h.errors, []);
});

test("a queued extension notification is not duplicated by a goal reminder", { timeout: 12000 }, async t => {
  let sent = false;
  const h = await fixture(t, goal, [
    pi => {
      pi.on("agent_before_settle", () => {
        if (sent) return;
        sent = true;
        pi.sendMessage(
          { customType: "test-notification", content: "A notification is already pending", display: false },
          { triggerTurn: false },
        );
      });
    },
  ]);
  h.faux.setResponses([fauxAssistantMessage("Waiting")]);
  await h.session.prompt("Continue");
  assert.equal(h.packets.length, 1);
  assert.ok(h.manager.getBranch().some(entry => entry.type === "custom_message" && entry.customType === "test-notification"));
  assert.ok(!h.manager.getBranch().some(entry => entry.type === "custom_message" && entry.customType === "goal-reminder"));
  assert.equal(restoreGoal(h.manager.getBranch())?.phase.kind, "active");
  h.faux.setResponses([propose()]);
  await h.session.prompt("Handle the notification");
  assert.equal(h.packets.length, 2);
  assert.equal(restoreGoal(h.manager.getBranch())?.phase.kind, "completed");
  assert.deepEqual(h.errors, []);
});

for (const kind of ["process", "subagent"] as const)
  test(`running ${kind} permits idle; its normal notification can resume the goal`, { timeout: 12000 }, async t => {
    let live = true;
    const h = await fixture(t, goal, [
      pi => {
        if (kind === "process")
          pi.events.on("processes:request:list", request =>
            (request as { reply(value: unknown): void }).reply([{ id: "p", name: "Tests", status: live ? "running" : "exited" }]),
          );
        else
          publishSubagentRuns(pi.events, {
            snapshot: () => (live ? [{ id: "r", label: "Research", state: "running" }] : []),
            subscribe: () => () => {},
            inspect() {},
            stop: () => false,
          });
      },
    ]);
    h.faux.setResponses([fauxAssistantMessage("Waiting")]);
    await h.session.prompt("Continue");
    assert.equal(h.packets.length, 1);
    assert.equal(restoreGoal(h.manager.getBranch())?.phase.kind, "active");
    live = false;
    h.faux.setResponses([fauxAssistantMessage("The job finished"), propose()]);
    const done = h.settled();
    h.session.sendCustomMessage({ customType: "test-result", content: "Background job completed", display: false }, { triggerTurn: true });
    await done;
    assert.equal(h.packets.length, 3);
    assert.equal(restoreGoal(h.manager.getBranch())?.phase.kind, "completed");
    assert.deepEqual(h.errors, []);
  });
