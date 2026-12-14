import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, setKeybindings, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { createInspector, openInspector, type InspectorSnapshot } from "../agent/extensions/lib/inspector.ts";

const theme = { fg: (_tone: string, text: string) => text } as Theme;
const logs = Array.from({ length: 20 }, (_, i) => ({ text: `event ${String(i + 1).padStart(2, "0")}` }));
const setup = () => {
  let snapshot: InspectorSnapshot = {
    title: "Process · fixtures",
    status: "running",
    live: true,
    output: logs,
    empty: "No process output yet",
    details: [{ label: "Command", text: "run fixtures" }],
  };
  let height = 12;
  let closed = false;
  const inspector = createInspector({
    read: () => snapshot,
    height: () => height,
    theme,
    render() {},
    back() {
      closed = true;
    },
  });
  const frame = (width = 85) => inspector.render(width).join("\n");
  return {
    inspector,
    frame,
    closed: () => closed,
    update(next: Partial<InspectorSnapshot>) {
      snapshot = { ...snapshot, ...next };
      inspector.refresh();
    },
    resize(rows: number) {
      height = rows;
    },
  };
};

const installExpandKey = (key: "ctrl+o" | "ctrl+y") =>
  setKeybindings(new KeybindingsManager({ ...TUI_KEYBINDINGS, "app.tools.expand": { defaultKeys: key } }));

test("a live view renders above the output blocks and Ctrl+O toggles its expansion", () => {
  installExpandKey("ctrl+o");
  const { inspector, frame, update } = setup();
  let expanded = false;
  const view = {
    render: (width: number) => [`transcript ${expanded ? "expanded" : "collapsed"} at ${width}`],
    get toggleLabel() {
      return expanded ? "collapse" : "expand";
    },
    toggle() {
      expanded = !expanded;
    },
  };
  update({ output: [{ label: "Supervisor question", text: "Which branch?" }], view });
  assert.match(frame(), /transcript collapsed at 81[\s\S]*Supervisor question[\s\S]*Which branch\?/);
  assert.match(frame(120), /ctrl\+o expand/);
  inspector.handleInput("\x0f"); // Ctrl+O
  assert.match(frame(), /transcript expanded/);
  assert.match(frame(120), /ctrl\+o collapse/);
  inspector.handleInput("\t");
  inspector.handleInput("\x0f");
  assert.equal(expanded, true);
  assert.doesNotMatch(frame(), /transcript/);
});

test("opens on the live tail; scrolling freezes the viewport until End", () => {
  const { inspector, frame, update } = setup();
  assert.match(frame(), /\[Output\].*Following.*16–20 \/ 20/);
  assert.match(frame(), /event 20/);
  assert.doesNotMatch(frame(), /event 01|run fixtures/);
  inspector.handleInput("\x1b[5~"); // Page Up
  const paused = frame();
  assert.match(paused, /Paused.*12–16 \/ 20/);
  // A rolling log may evict the line currently being read.
  update({ output: [...logs.slice(12), { text: "new event" }] });
  assert.equal(frame(), paused);
  inspector.handleInput("\x1b[H");
  assert.match(frame(), /event 01/);
  update({ live: false, status: "finished (0)" });
  inspector.handleInput("\x1b[F");
  assert.match(frame(), /Latest/);
  assert.match(frame(), /finished \(0\)/);
  assert.match(frame(), /new event/);
  assert.doesNotMatch(frame(), /Paused|event 01/);
});

test("tabs keep their own scroll position; Esc returns and the mouse can switch tabs and scroll", () => {
  const { inspector, frame, closed } = setup();
  frame();
  inspector.handleMouse({ type: "wheel", wheelDelta: -3 } as Parameters<typeof inspector.handleMouse>[0]);
  assert.match(frame(), /Paused.*13–17 \/ 20/);
  inspector.handleMouse({ type: "click", button: "left", x: 13, y: 2 } as Parameters<typeof inspector.handleMouse>[0]);
  assert.match(frame(), /\[Details\][\s\S]+Command[\s\S]+run fixtures/);
  inspector.handleInput("\t");
  assert.match(frame(), /Paused.*13–17 \/ 20/);
  inspector.handleInput("\x1b");
  assert.equal(closed(), true);
});

test("wraps long output and preserves status at narrow widths without emitting control characters", () => {
  const { inspector, frame, update, resize } = setup();
  update({
    title: "Process · a very long name",
    status: "running",
    output: [{ text: "\x1b[31m日本語の長いログ message\r\nfinal line\x07" }],
  });
  const text = frame(27);
  assert.match(text, /running/);
  assert.match(text, /日本語の長いログ/);
  assert.match(text, /final line/);
  assert.doesNotMatch(text, /\x1b\[31m|\x07|\r/);
  for (const [width, height] of [
    [27, 12],
    [20, 6],
    [9, 4],
    [2, 2],
  ] as const) {
    resize(height);
    const rows = inspector.render(width);
    assert.ok(rows.length <= height);
    assert.ok(rows.every(line => visibleWidth(line) <= width));
  }
});

test("opening an inspector unsubscribes on close", async () => {
  let subscribed = false;
  type TestTui = { terminal: { rows: number }; requestRender(): void };
  type Factory = (tui: TestTui, theme: Theme, keys: undefined, done: () => void) => ReturnType<typeof createInspector>;
  const ui = {
    async custom(factory: Factory) {
      const component = factory({ terminal: { rows: 14 }, requestRender() {} }, theme, undefined, () => {});
      assert.equal(subscribed, true);
      assert.match(component.render(60).join("\n"), /No output yet/);
      component.handleInput("\x1b");
    },
  } as unknown as ExtensionContext["ui"];
  await openInspector({ ui } as ExtensionContext, {
    read: () => ({ title: "Subagent", status: "starting", live: true, empty: "No output yet", output: [], details: [] }),
    subscribe: () => {
      subscribed = true;
      return () => {
        subscribed = false;
      };
    },
  });
  assert.equal(subscribed, false);
});

test("the header shows elapsed time, counting while live and frozen once ended", () => {
  let now = 125_000;
  let renders = 0;
  let snapshot: InspectorSnapshot = {
    title: "Subagent · demo",
    status: "running",
    live: true,
    output: [],
    empty: "",
    details: [],
    runtime: { startedAt: 0 },
  };
  const inspector = createInspector({
    read: () => snapshot,
    height: () => 12,
    theme,
    now: () => now,
    render() {
      renders++;
    },
    back() {},
  });
  assert.match(inspector.render(85)[1]!, /running · 2m 5s/);
  now = 130_000;
  inspector.tick();
  assert.equal(renders, 1);
  assert.match(inspector.render(85)[1]!, /running · 2m 10s/);

  snapshot = { ...snapshot, live: false, status: "done", runtime: { startedAt: 0, endedAt: 3_000 } };
  inspector.refresh();
  inspector.render(85);
  renders = 0;
  inspector.tick();
  assert.equal(renders, 0);
  now = 999_000;
  assert.match(inspector.render(85)[1]!, /done · 3s/);
});

test("the view toggle follows the remapped tools-expand key", () => {
  installExpandKey("ctrl+y");
  const { inspector, frame, update } = setup();
  let expanded = false;
  update({ view: { render: () => ["transcript"], toggleLabel: "expand", toggle: () => void (expanded = true) } });
  assert.match(frame(120), /ctrl\+y expand/);
  inspector.handleInput("\x0f");
  assert.equal(expanded, false);
  inspector.handleInput("\x19"); // Ctrl+Y
  assert.equal(expanded, true);
  installExpandKey("ctrl+o");
});

test("pausing freezes the rendered view rows too", () => {
  installExpandKey("ctrl+o");
  const { inspector, frame, update } = setup();
  let text = "first";
  update({ view: { render: () => [`transcript ${text}`] } });
  frame();
  inspector.handleInput("\x1b[5~"); // Page Up
  text = "second";
  inspector.handleInput("\x1b[H"); // Home
  assert.match(frame(), /Paused/);
  assert.match(frame(), /transcript first/);
  assert.doesNotMatch(frame(), /transcript second/);
  inspector.handleInput("\x1b[F"); // End
  frame();
  inspector.handleInput("\x1b[H"); // Home
  assert.match(frame(), /transcript second/);
});
