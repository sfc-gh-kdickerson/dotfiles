import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { browseSubagents, readRun } from "../browser.ts";
import { createRunRegistry } from "../registry.ts";
import type { ChildSession } from "../run.ts";
import { createInspector, type InspectorSnapshot } from "../../lib/inspector.ts";

const theme = { fg: (_tone: string, text: string) => text } as Theme;
const view = { render: () => [], invalidate() {}, dispose() {} };

test("elapsed time uses the registry clock, not the wall clock", () => {
  let now = 1_000;
  const registry = createRunRegistry<ChildSession>({
    maxDepth: 2,
    maxLiveRuns: 4,
    now: () => now,
    dispose: async () => {},
    onError: error => {
      throw error;
    },
  });
  const run = registry.start({ definition: "delegate", label: "demo", task: "Work", cwd: "/tmp", background: true });
  now = 6_000;
  const session = { transcript: { messages: () => [], subscribe: () => () => {}, dispose() {} } } as unknown as ChildSession;
  registry.attach(run.id, run.attempt, session, { status: "Thinking…", output: [] });

  const wall = Date.now();
  const source = { ...registry, quiet: () => undefined };
  const snapshot = readRun(source, run.id, () => ({
    render: () => [],
    invalidate() {},
    dispose() {},
  }));
  const header = (read: () => InspectorSnapshot) =>
    createInspector({ read, height: () => 12, theme, now: source.now, render() {}, back() {} }).render(85)[1];
  assert.match(header(() => snapshot) ?? "", /Thinking… · 5s/);
  assert.ok(wall - snapshot.runtime!.startedAt > 60_000);

  now = 9_000;
  registry.complete(run.id, run.attempt, { state: "done", result: "done" });
  const finished = readRun(source, run.id, () => view);
  assert.match(header(() => finished) ?? "", /done · 8s/);
  void registry.shutdown();
});

test("the /subagents inspector advances on the run clock and stops ticking after Back", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 1_000;
  let renders = 0;
  const registry = createRunRegistry<ChildSession>({
    maxDepth: 2,
    maxLiveRuns: 4,
    now: () => now,
    dispose: async () => {},
    onError: error => {
      throw error;
    },
  });
  registry.start({ definition: "delegate", label: "demo", task: "Work", cwd: "/tmp", background: true });
  now = 6_000;
  const tui = { terminal: { rows: 12 }, requestRender: () => renders++ };
  type Browser = { render(width: number): string[]; handleInput(data: string): void };
  const ctx = {
    hasUI: true,
    mode: "tui",
    ui: {
      async custom(factory: (terminal: typeof tui, theme: Theme) => Browser) {
        const browser = factory(tui, theme);
        browser.handleInput("\r");
        assert.match(browser.render(85)[1] ?? "", /starting · 5s/);
        now += 1_000;
        const before = renders;
        t.mock.timers.tick(1_000);
        assert.equal(renders, before + 1);
        assert.match(browser.render(85)[1] ?? "", /starting · 6s/);
        browser.handleInput("\x1b");
        assert.match(browser.render(85)[0] ?? "", /\/subagents/);
        const afterBack = renders;
        t.mock.timers.tick(1_000);
        assert.equal(renders, afterBack);
      },
    },
  } as unknown as ExtensionContext;
  await browseSubagents(ctx, { ...registry, quiet: () => undefined, definitions: new Map(), saved: [], piAgentDir: "/tmp" });
  await registry.shutdown();
});
