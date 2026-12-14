import assert from "node:assert/strict";
import { test } from "node:test";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { rgbColor, visibleWidth } from "@earendil-works/pi-tui";
import toast, { parseRequest } from "../agent/extensions/toast/index.ts";

function setup(settings = {}) {
  const handlers = new Map();
  const events = new Map();
  const overlays = [];
  const pi = {
    on: (name, fn) => handlers.set(name, fn),
    events: { on: (name, fn) => events.set(name, fn), emit: (name, value) => events.get(name)?.(value) },
    registerCommand: () => {},
    getSettings: () => settings,
  };
  const theme = {
    appearance: "dark",
    colors: {
      text: rgbColor(255, 255, 255),
      borderMuted: rgbColor(128, 128, 128),
      accent: rgbColor(203, 166, 247),
      success: rgbColor(166, 227, 161),
      warning: rgbColor(249, 226, 175),
      error: rgbColor(243, 139, 168),
    },
    style: text => text,
  };
  const tui = { requestRender: () => {} };
  const ctx = {
    mode: "tui",
    ui: {
      custom: (factory, options) =>
        new Promise(resolve => {
          const overlay = { options: options.overlayOptions, closed: false };
          overlay.component = factory(tui, theme, {}, () => {
            overlay.closed = true;
            resolve();
          });
          overlays.push(overlay);
        }),
    },
  };
  toast(pi);
  handlers.get("session_start")({}, ctx);
  const open = () => overlays.filter(overlay => !overlay.closed);
  return { pi, overlays, open, shutdown: () => handlers.get("session_shutdown")() };
}

test("newer toasts sit below older ones", () => {
  const { pi, open, shutdown } = setup();
  pi.events.emit("toast:show", "first");
  pi.events.emit("toast:show", "second");
  pi.events.emit("toast:show", "third");
  assert.deepEqual(
    open().map(overlay => overlay.options.margin.bottom),
    [12, 9, 6],
  );
  open()[1].component.dispose();
  assert.deepEqual(
    open().map(overlay => overlay.options.margin.bottom),
    [9, 6],
  );
  shutdown();
  assert.equal(open().length, 0);
});

test("caps the stack by dropping the oldest toast", () => {
  const { pi, overlays, open, shutdown } = setup();
  for (const message of ["a", "b", "c", "d", "e"]) pi.events.emit("toast:show", message);
  assert.equal(open().length, 4);
  assert.equal(overlays[0].closed, true);
  shutdown();
});

test("reload and transcript view statuses become toasts, other status stays native", () => {
  const { open, shutdown } = setup();
  const chat = Object.create(InteractiveMode.prototype);
  chat.showStatus("Tool output: expanded");
  assert.equal(open().length, 1);
  assert.match(open()[0].component.render(40).join("\n"), /Tool output: expanded/u);
  for (const visibility of ["hidden", "visible"]) {
    const status = `Thinking blocks: ${visibility}`;
    chat.showStatus(status);
    assert.equal(open().length, 1);
    assert.ok(open()[0].component.render(40).join("\n").includes(status));
  }
  chat.showStatus("Reloaded keybindings, extensions");
  assert.equal(open().length, 1);
  assert.match(open()[0].component.render(40).join("\n"), /Reloaded keybindings/u);
  assert.throws(() => chat.showStatus("Thinking level: high"), TypeError);
  assert.equal(open().length, 1);
  shutdown();
});

test("tool view changes toast once per switch, without notices on startup or same-state requests", () => {
  const { overlays, open, shutdown } = setup();
  const chat = Object.assign(Object.create(InteractiveMode.prototype), {
    toolOutputExpanded: false,
    builtInHeader: {},
    loadedResourcesContainer: { children: [] },
    chatContainer: { children: [] },
    pendingMessagesContainer: { children: [] },
  });
  assert.equal(open().length, 0);
  chat.setToolsExpanded(false);
  assert.equal(open().length, 0);
  chat.toggleToolOutputExpansion();
  assert.equal(overlays.length, 1);
  assert.match(open()[0].component.render(40).join("\n"), /Tool output: expanded/u);
  chat.setToolsExpanded(true);
  assert.equal(overlays.length, 1);
  chat.toggleToolOutputExpansion();
  assert.equal(overlays.length, 2);
  assert.equal(open().length, 1);
  assert.match(open()[0].component.render(40).join("\n"), /Tool output: collapsed/u);
  shutdown();
});

test("settings set the stack size and turn off status routing", () => {
  const { pi, open, shutdown } = setup({ toast: { maxVisible: 2, reloadStatus: false, hideToolViewStatus: false } });
  for (const message of ["a", "b", "c"]) pi.events.emit("toast:show", message);
  assert.equal(open().length, 2);
  const chat = Object.create(InteractiveMode.prototype);
  assert.throws(() => chat.showStatus("Reloaded keybindings"), TypeError);
  assert.throws(() => chat.showStatus("Tool output: expanded"), TypeError);
  assert.throws(() => chat.showStatus("Thinking blocks: hidden"), TypeError);
  assert.equal(open().length, 2);
  shutdown();
});

test("a title sits in the top border in the accent color", () => {
  const { pi, open, shutdown } = setup();
  pi.events.emit("toast:show", { title: "Stamp", message: "Timestamps off" });
  const [top, body, bottom] = open()[0].component.render(40);
  assert.match(top, /^\S*╭─ Stamp ─+╮/u);
  assert.equal(visibleWidth(top), visibleWidth(body));
  assert.equal(visibleWidth(bottom), visibleWidth(body));
  assert.match(body, /Timestamps off/);
  shutdown();
});

test("terminal escape sequences are removed from titles and bodies", () => {
  const { pi, open, shutdown } = setup();
  pi.events.emit("toast:show", {
    title: "\x1b[1mBuild\x1b[0m",
    message: "\x1b[31mfailed\x1b[0m \x1b]8;;https://x.test\x07link\x1b]8;;\x07",
  });
  const text = open()[0].component.render(40).join("\n");
  assert.match(text, /Build/);
  assert.match(text, /failed link/);
  assert.doesNotMatch(text, /\[31m|\[1m|\]8;;/);
  shutdown();
});

test("the same key replaces the toast on screen instead of stacking", () => {
  const { pi, overlays, open, shutdown } = setup();
  pi.events.emit("toast:show", { title: "Sync", message: "syncing", key: "sync" });
  pi.events.emit("toast:show", { title: "Sync", message: "synced", key: "sync" });
  assert.equal(open().length, 1);
  assert.equal(overlays[0].closed, true);
  assert.match(open()[0].component.render(40).join("\n"), /synced/);
  shutdown();
});

test("request decoding drops invalid optional fields", () => {
  assert.deepEqual(parseRequest({ message: "hello", title: "  ", tone: "loud", durationMs: Infinity, key: 42 }), { message: "hello" });
  assert.deepEqual(parseRequest({ message: "hello", title: "Title", tone: "warning", durationMs: 100, key: "notice" }), {
    message: "hello",
    title: "Title",
    tone: "warning",
    durationMs: 100,
    key: "notice",
  });
  assert.equal(parseRequest({ message: 42 }), undefined);
});

test("tone picks the edge color and malformed requests are ignored", () => {
  const { pi, open, shutdown } = setup();
  pi.events.emit("toast:show", { message: "Could not save", tone: "error" });
  const errorEdge = open()[0].component.render(40)[1];
  assert.match(errorEdge, /│/u);
  pi.events.emit("toast:show", { message: 42 });
  pi.events.emit("toast:show", undefined);
  assert.equal(open().length, 1);
  shutdown();
});
