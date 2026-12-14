import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { COLLECT, type CollectProviders, type DockProvider } from "../../lib/dock-provider.ts";
import subagents from "../../subagents/index.ts";
import { requestSubagentTracking } from "../../subagents/tracking.ts";
import subagentDock from "../index.ts";

test("reload aborts old runs and publishes exactly one provider for the next session", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-subagent-dock-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const faux = createFauxCore({ provider: "dock-test", models: [{ id: "offline", name: "Offline" }] });
  const model = faux.getModel();
  const settingsManager = SettingsManager.inMemory();
  let events: ExtensionAPI["events"];
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    extensionFactories: [
      subagentDock,
      subagents,
      pi => {
        events = pi.events;
      },
    ],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(cwd, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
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
  await session.bindExtensions({
    mode: "rpc",
    uiContext: session.extensionRunner.getUIContext(),
    onError: error => assert.fail(JSON.stringify(error)),
  });
  const providers = () => {
    const found: DockProvider[] = [];
    events.emit(COLLECT, {
      add: provider => {
        found.push(provider);
      },
    } satisfies CollectProviders);
    return found;
  };
  const start = (label: string) => {
    const tracking = requestSubagentTracking(events);
    assert.ok(tracking);
    const run = tracking.track({
      label,
      definition: "test",
      task: "Track a request",
      cwd,
      activity: { status: "running", output: [] },
      transcript: {
        messages: () => [],
        streaming: () => undefined,
        running: () => true,
        subscribe: () => () => {},
        toolDefinition: () => undefined,
        cwd,
        display: { outputPad: 0, hideThinking: false, codeBlockIndent: "  " },
      },
    });
    t.after(() => run.finish({ state: "done", result: "" }));
    return run;
  };
  const first = start("Before reload");
  const [firstProvider] = providers();
  assert.ok(firstProvider);
  assert.deepEqual(
    firstProvider.snapshot().map(row => row.id),
    [first.id],
  );

  await session.reload();
  assert.equal(first.signal.aborted, true);
  assert.deepEqual(firstProvider.snapshot(), []);
  const second = start("After reload");
  const [secondProvider] = providers();
  assert.equal(providers().length, 1);
  assert.notEqual(secondProvider, firstProvider);
  assert.deepEqual(
    secondProvider?.snapshot().map(row => row.id),
    [second.id],
  );
});
