import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { browseSubagents, readRun } from "../browser.ts";
import { createRunRegistry } from "../registry.ts";
import type { ChildSession, RetainedChild } from "../run.ts";
import { createInspector, type InspectorSnapshot } from "../../lib/inspector.ts";
import type { QuietTranscript, TranscriptTiming } from "../../quiet-transcript/api.ts";
import type { TranscriptSource } from "../transcript-view.ts";

const theme = { fg: (_tone: string, text: string) => text } as Theme;
const view = { render: () => [], invalidate() {}, dispose() {} };

test("elapsed time uses the registry clock, not the wall clock", async () => {
  let now = 1_000;
  const registry = createRunRegistry<ChildSession, RetainedChild>({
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
  await registry.complete(run.id, run.attempt, { state: "done", result: "done" });
  const finished = readRun(source, run.id, () => view);
  assert.match(header(() => finished) ?? "", /done · 8s/);
  void registry.shutdown();
});

test("the /subagents inspector advances on the run clock and stops ticking after Back", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 1_000;
  let renders = 0;
  const registry = createRunRegistry<ChildSession, RetainedChild>({
    maxDepth: 2,
    maxLiveRuns: 4,
    now: () => now,
    dispose: async () => {},
    onError: error => {
      throw error;
    },
  });
  const run = registry.start({ definition: "delegate", label: "demo", task: "Work", cwd: "/tmp", background: true });
  const transcript: TranscriptSource = {
    messages: () => [],
    streaming: () => undefined,
    running: () => true,
    subscribe: () => () => {},
    toolDefinition: () => undefined,
    cwd: "/tmp",
    display: { outputPad: 0, hideThinking: true, codeBlockIndent: "  " },
  };
  registry.attach(run.id, run.attempt, { transcript } as ChildSession, { status: "Thinking…", output: [] });
  const quiet = (): QuietTranscript => {
    let timing: TranscriptTiming | undefined;
    return {
      restore(_messages, next) {
        timing = next;
      },
      renderersFor: () => undefined,
      observe() {},
      liveRows: () => [`Live elapsed: ${timing?.elapsedMs?.()}`],
      nextViewLabel: () => "expanded",
      cycleView: () => ({ expanded: true, label: "expanded" }),
    };
  };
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
        assert.match(browser.render(85)[1] ?? "", /Thinking… · 5s/);
        assert.match(browser.render(85).join("\n"), /Live elapsed: 5000/);
        now += 1_000;
        const before = renders;
        t.mock.timers.tick(1_000);
        assert.equal(renders, before + 1);
        assert.match(browser.render(85)[1] ?? "", /Thinking… · 6s/);
        assert.match(browser.render(85).join("\n"), /Live elapsed: 6000/);
        browser.handleInput("\x1b");
        assert.match(browser.render(85)[0] ?? "", /\/subagents/);
        const afterBack = renders;
        t.mock.timers.tick(1_000);
        assert.equal(renders, afterBack);
        now = 12_000;
        browser.handleInput("\r");
        assert.match(browser.render(85)[1] ?? "", /Thinking… · 11s/);
        assert.match(browser.render(85).join("\n"), /Live elapsed: 11000/);
        browser.handleInput("\x1b");
      },
    },
  } as unknown as ExtensionContext;
  await browseSubagents(ctx, { ...registry, quiet, definitions: new Map(), saved: [], piAgentDir: "/tmp" });
  await registry.shutdown();
});
