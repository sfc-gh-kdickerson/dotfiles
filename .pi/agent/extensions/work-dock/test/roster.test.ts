import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { publishDockProvider, type DockProvider } from "../api.ts";
import workDock from "../index.ts";

const setup = (kill?: DockProvider["kill"]) => {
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
  const theme = { fg: (_tone: string, label: string) => label };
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
  });
  workDock({ events, on: hooks.on.bind(hooks), registerMessageRenderer() {} } as unknown as ExtensionAPI);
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
    ctx,
    close() {
      hooks.emit("session_shutdown");
      withdraw();
    },
  };
};

const up = "\x1b[A";
const down = "\x1b[B";

test("up moves to the first row, then returns focus to the composer", t => {
  const dock = setup();
  t.after(dock.close);
  dock.press(down);
  dock.press(down);
  assert.match(dock.frame(80).join("\n"), /› 二番/);

  dock.press(up);
  assert.match(dock.frame(80).join("\n"), /› one/);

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
  assert.match(dock.frame(80).join("\n"), /› 二番[^\n]*running[\s\S]*x kill/);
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
  assert.match(dock.frame(80).join("\n"), /› one/);
});
