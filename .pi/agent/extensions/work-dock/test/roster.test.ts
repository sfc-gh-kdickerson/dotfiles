import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { publishDockProvider, type DockProvider } from "../../lib/dock-provider.ts";
import workDock from "../index.ts";

const setup = (kill?: DockProvider["kill"], provider: Partial<DockProvider> = {}) => {
  const bus = new EventEmitter();
  const hooks = new EventEmitter();
  const events = {
    emit: (channel: string, payload: unknown) => {
      bus.emit(channel, payload);
    },
    on: (channel: string, listener: (payload: unknown) => void) => {
      bus.on(channel, listener);
      return () => {
        bus.off(channel, listener);
      };
    },
  };
  const notices: Array<{ message: string; type?: string }> = [];
  type Component = { handleInput(data: string): void; render?(width: number): string[] };
  let draft = "";
  const composer = {
    getText: () => draft,
    setText() {},
    handleInput(data: string) {
      draft += data;
    },
  };
  let focus: Component = composer;
  let widget: Component | undefined;
  let terminalInput: ((data: string) => { consume: boolean } | undefined) | undefined;
  const tui = {
    terminal: { rows: 40 },
    requestRender() {},
    hasOverlay: () => false,
    getFocusedComponent: () => focus,
    setFocus: (component: Component) => {
      focus = component;
    },
  };
  const styles: { color: string; label: string }[] = [];
  const theme = {
    fg: (color: string, label: string) => {
      styles.push({ color, label });
      return label;
    },
  };
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      notify: (message: string, type?: string) => void notices.push({ message, type }),
      setWidget(_id: string, create?: (tui: unknown, theme: unknown) => Component) {
        widget = create?.(tui, theme);
      },
      getEditorText: () => composer.getText(),
      onTerminalInput(listener: typeof terminalInput) {
        terminalInput = listener;
        return () => {
          terminalInput = undefined;
        };
      },
    },
  } as unknown as ExtensionContext;
  const withdraw = publishDockProvider(events, {
    id: "tests",
    singular: "job",
    plural: "jobs",
    subscribe: () => () => {},
    kill,
    snapshot: () => [
      { id: "first", label: "one", status: "running" },
      { id: "second", label: "二番", status: "running" },
    ],
    ...provider,
  });
  workDock({ events, on: hooks.on.bind(hooks) } as unknown as ExtensionAPI);
  hooks.emit("session_start", {}, ctx);
  return {
    press(data: string) {
      if (!terminalInput?.(data)?.consume) focus.handleInput(data);
    },
    clearDraft() {
      draft = "";
    },
    frame(width: number) {
      return widget?.render?.(width) ?? [];
    },
    draft: () => draft,
    notices,
    styles,
    publish: (provider: DockProvider) => publishDockProvider(events, provider),
    ctx,
    close() {
      hooks.emit("session_shutdown");
      withdraw();
    },
  };
};

test("provider identity is shared by counts and rows, separate from selection and status", t => {
  const dock = setup(undefined, { icon: "◇", color: "accent" });
  t.after(dock.close);
  const withdraw = dock.publish({
    id: "processes",
    singular: "process",
    plural: "processes",
    icon: "$",
    color: "syntaxFunction",
    snapshot: () => [{ id: "server", label: "Dev server", status: "stopping", tone: "warning" }],
    subscribe: () => () => {},
  });
  t.after(withdraw);
  assert.deepEqual(dock.frame(80), ["◇ 2 jobs · $ 1 process · ↓/← expand"]);
  assert.ok(dock.styles.some(({ color, label }) => color === "accent" && label === "◇ 2 jobs"));
  assert.ok(dock.styles.some(({ color, label }) => color === "syntaxFunction" && label === "$ 1 process"));

  dock.styles.length = 0;
  dock.press(down);
  assert.deepEqual(dock.frame(80).slice(1, 4), [
    "› ◇ job · one · running",
    "  ◇ job · 二番 · running",
    "  $ process · Dev server · stopping",
  ]);
  for (const style of [
    { color: "accent", label: "› " },
    { color: "accent", label: "◇ job" },
    { color: "syntaxFunction", label: "$ process" },
    { color: "text", label: "one" },
    { color: "warning", label: "stopping" },
  ])
    assert.ok(dock.styles.some(entry => entry.color === style.color && entry.label === style.label));
  dock.press(down);
  dock.press(down);
  assert.equal(dock.frame(80)[3], "› $ process · Dev server · stopping");
  assert.ok(!dock.styles.some(({ color, label }) => color === "accent" && label === "Dev server"));
});

test("providers without presentation hints keep a text type marker and secondary details", t => {
  const dock = setup(undefined, {
    snapshot: () => [{ id: "job", label: "Build", status: "running", secondary: "step 2" }],
  });
  t.after(dock.close);
  assert.deepEqual(dock.frame(80), ["1 job · ↓/← expand"]);
  dock.press(down);
  assert.equal(dock.frame(80)[1], "› job · Build · running · step 2");
  assert.ok(dock.styles.some(({ color, label }) => color === "muted" && label === "job"));
});

test("type markers survive narrow widths, sanitize text, and measure wide icons and nested rows", t => {
  const dock = setup(undefined, {
    icon: "\x1b[31m界\x1b[0m\n",
    singular: "job\n",
    snapshot: () => [
      { id: "root", label: "Parent", status: "running", secondary: "detail" },
      { id: "child", parentId: "root", label: "二番", status: "waiting", tone: "warning" },
    ],
  });
  t.after(dock.close);
  assert.deepEqual(dock.frame(80), ["界 2 jobs · ↓/← expand"]);
  dock.press(down);
  assert.equal(dock.frame(80)[2], "    界 job · 二番 · waiting");
  assert.match(dock.frame(20)[1]!, /^› 界 job · /);
  assert.ok(!dock.frame(20)[1]!.includes("detail"));
  for (let width = 0; width <= 80; width++) {
    for (const line of dock.frame(width)) {
      assert.ok(visibleWidth(line) <= width);
      assert.ok(!line.includes("\n") && !line.includes("\x1b[31m"));
    }
  }
  dock.press("\x1b");
  for (let width = 0; width <= 80; width++) assert.ok(dock.frame(width).every(line => visibleWidth(line) <= width));
});

const up = "\x1b[A";
const down = "\x1b[B";

test("up moves to the first row, then returns focus to the composer", t => {
  const dock = setup();
  t.after(dock.close);
  dock.press(down);
  dock.press(down);
  assert.match(dock.frame(80).join("\n"), /› job · 二番/);

  dock.press(up);
  assert.match(dock.frame(80).join("\n"), /› job · one/);

  dock.press(up);
  assert.deepEqual(dock.frame(80), ["2 jobs · ↓/← expand"]);
  dock.press("hello");
  assert.equal(dock.draft(), "hello");
});

test("x kills the selected row only when the roster is focused and skips duplicate requests in flight", async t => {
  const calls: Array<[string, ExtensionContext]> = [];
  let resolvePending = () => {};
  const pending = {
    promise: new Promise<void>(resolve => {
      resolvePending = resolve;
    }),
    resolve: () => resolvePending(),
  };
  const dock = setup((id, ctx) => {
    calls.push([id, ctx]);
    return pending.promise;
  });
  t.after(dock.close);
  dock.press("x");
  assert.equal(dock.draft(), "x");
  assert.deepEqual(calls, []);
  dock.clearDraft();
  dock.press(down);
  dock.press(down);
  assert.match(dock.frame(80).join("\n"), /› job · 二番[^\n]*running[\s\S]*x kill/);
  assert.ok(dock.frame(15).every(line => visibleWidth(line) <= 15));
  dock.press("\x1b[120;1:2u"); // Kitty key repeat.
  assert.deepEqual(calls, []);
  dock.press("x");
  dock.press("x");
  assert.deepEqual(calls, [["second", dock.ctx]]);
  pending.resolve();
  await pending.promise;
  assert.deepEqual(dock.notices, []);
});

test("x shows an unsupported notice for a missing handler or a handler that declines the row", async t => {
  for (const kill of [undefined, async () => false]) {
    const dock = setup(kill);
    t.after(dock.close);
    dock.press(down);
    dock.press("x");
    await Promise.resolve();
    assert.deepEqual(dock.notices, [{ message: "Kill is not available for one.", type: "warning" }]);
  }
});

test("x reports kill failures without closing the roster", async t => {
  const dock = setup(async () => {
    throw new Error("already exited");
  });
  t.after(dock.close);
  dock.press(down);
  dock.press("x");
  await Promise.resolve();
  assert.deepEqual(dock.notices, [{ message: "Could not kill one: already exited", type: "error" }]);
  assert.match(dock.frame(80).join("\n"), /› job · one/);
});
