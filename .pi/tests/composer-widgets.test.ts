import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import extension from "../agent/extensions/composer-layout/index.ts";
import { setComposerWidget, type WidgetContent } from "../agent/extensions/composer-layout/api.ts";
import { createComposerHost } from "../agent/extensions/composer-layout/host.ts";
import { dockActivity, dockGoal, dockQueue, dockWorking } from "../agent/extensions/composer-layout/roles.ts";
import { HEADER_FILL } from "../agent/extensions/composer-layout/header-fill.ts";

const theme = {} as Theme;
const tui = () => ({ requestRender() {}, terminal: { rows: 10 } }) as unknown as TUI;
const events = () => {
  const emitter = new EventEmitter();
  return {
    emit: (name: string, data: unknown) => {
      emitter.emit(name, data);
    },
    on(name: string, handler: (data: unknown) => void) {
      emitter.on(name, handler);
      return () => {
        emitter.off(name, handler);
      };
    },
  } satisfies ExtensionAPI["events"];
};

test("host constructs deferred children, sorts roles and keys, and keeps updates in their slots", () => {
  const host = createComposerHost();
  let made = 0;
  host.set("queue", () => ({ [dockQueue]: true, render: () => ["queued"], invalidate() {} }));
  host.set("goal", () => {
    made++;
    return { [dockGoal]: true, render: () => ["goal"], invalidate() {} };
  });
  host.set("z-reference", ["reference Z"]);
  host.set("a-reference", ["reference A"]);
  host.set("working", () => ({ [dockWorking]: true, render: () => ["working"], invalidate() {} }));
  host.set("processes", () => ({ [dockActivity]: true, render: () => ["processes"], invalidate() {} }));
  assert.equal(made, 0);
  const component = host.mount(tui(), theme);
  assert.equal(made, 1);
  assert.deepEqual(
    component.render(80).map(line => line.trimEnd()),
    ["goal", "reference A", "reference Z", "", "processes", "", "working", "queued"],
  );
  host.set("a-reference", ["updated"]);
  assert.deepEqual(
    component.render(40).map(line => line.trimEnd()),
    ["goal", "updated", "reference Z", "", "processes", "", "working", "queued"],
  );
  host.set("a-reference", undefined);
  host.set("a-reference", ["returned"]);
  assert.deepEqual(
    component
      .render(80)
      .map(line => line.trimEnd())
      .slice(0, 3),
    ["goal", "returned", "reference Z"],
  );
  host.clear();
  assert.deepEqual(
    component.render(80).map(line => line.trimEnd()),
    [],
  );
  component.dispose();
});

test("child replacement, removal, invalidation, and host remount dispose resources exactly once", () => {
  const host = createComposerHost();
  let created = 0,
    disposed = 0,
    invalidated = 0,
    redraws = 0;
  const terminal = tui();
  terminal.requestRender = () => {
    redraws++;
  };
  const factory = () => {
    created++;
    return {
      render: (width: number) => [`width ${width}`],
      invalidate() {
        invalidated++;
      },
      dispose() {
        disposed++;
      },
    };
  };
  host.set("item", factory);
  const first = host.mount(terminal, theme);
  assert.deepEqual(first.render(30), ["width 30"]);
  first.invalidate();
  assert.equal(invalidated, 1);
  host.set("item", factory);
  assert.equal(created, 2);
  assert.equal(disposed, 1);
  assert.equal(redraws, 1);
  host.set("item", undefined);
  assert.equal(disposed, 2);
  host.set("item", factory);
  first.dispose();
  assert.equal(disposed, 3);
  const second = host.mount(terminal, theme);
  assert.equal(created, 4);
  assert.deepEqual(second.render(10), ["width 10"]);
  host.clear();
  second.dispose();
  assert.equal(disposed, 4);
});

test("mouse routing follows painted order, skips gaps, and preserves child coordinates after trimming", () => {
  const host = createComposerHost();
  const seen: TuiMouseEvent[] = [];
  const child = {
    [dockActivity]: true as const,
    render: () => ["", "activity", ""],
    invalidate() {},
    handleMouse(event: TuiMouseEvent) {
      seen.push(event);
      return { focus: true, capture: true };
    },
    handleInput() {},
  };
  host.set("activity", () => child);
  host.set("goal", () => ({ [dockGoal]: true, render: () => ["goal"], invalidate() {} }));
  const component = host.mount(tui(), theme);
  assert.deepEqual(
    component.render(50).map(line => line.trimEnd()),
    ["goal", "", "activity"],
  );
  const event: TuiMouseEvent = {
    type: "click",
    button: "left",
    x: 2,
    y: 1,
    screenX: 2,
    screenY: 11,
    width: 50,
    height: 3,
    shift: false,
    alt: false,
    ctrl: false,
  };
  assert.equal(component.handleMouse(event), undefined);
  assert.equal(seen.length, 0);
  const result = component.handleMouse({ ...event, y: 2, screenY: 12 });
  assert.equal(seen[0]?.y, 1);
  assert.equal(seen[0]?.height, 3);
  assert.equal(result?.target.component, child);
  assert.equal(result?.target.originY, 11);
  assert.equal(result?.focusTarget, child);
  assert.equal(result?.capture, true);
  component.dispose();
});

test("ordinary widgets are the fallback without a host; RPC arrays never enter the compositor", () => {
  const bus = events();
  const calls: unknown[][] = [];
  const ctx = {
    mode: "tui",
    ui: {
      setWidget: (...args: unknown[]) => {
        calls.push(args);
      },
    },
  } as unknown as ExtensionContext;
  const content = () => ({ render: () => ["hello"], invalidate() {} });
  setComposerWidget(bus, ctx, "hello", content);
  assert.deepEqual(calls, [["hello", content, { placement: "aboveEditor" }]]);
  const host = createComposerHost();
  bus.on("kaleb:composer-widgets:v1:set", data => {
    const request = data as { key: string; content: WidgetContent; accept(): void };
    host.set(request.key, request.content);
    request.accept();
  });
  setComposerWidget(bus, ctx, "hello", content);
  assert.equal(calls.length, 1);
  const rpc = { ...ctx, mode: "rpc" as const };
  setComposerWidget(bus, rpc, "hello", ["plain RPC"]);
  setComposerWidget(bus, rpc, "hello", undefined);
  assert.deepEqual(calls.slice(1), [
    ["hello", ["plain RPC"], { placement: "aboveEditor" }],
    ["hello", undefined, { placement: "aboveEditor" }],
  ]);
  const component = host.mount(tui(), theme);
  assert.deepEqual(
    component.render(80).map(line => line.trimEnd()),
    ["hello"],
  );
  component.dispose();
});

for (const pinBottom of [undefined, false, true]) {
  test(`extension owns one widget with pinBottom=${pinBottom ?? "default"} and restores frame rendering on shutdown`, () => {
    const bus = events();
    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
    const pi = {
      events: bus,
      getSettings: () => (pinBottom === undefined ? {} : { startup: { pinBottom } }),
      on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => void) => handlers.set(name, handler),
    } as unknown as ExtensionAPI;
    const terminal = tui();
    const render = () => ["header", HEADER_FILL, "editor"];
    terminal.render = render;
    const widgets = new Map<string, ReturnType<ReturnType<typeof createComposerHost>["mount"]>>();
    const ctx = {
      mode: "tui",
      hasUI: true,
      ui: {
        setWidget(key: string, content: WidgetContent) {
          widgets.get(key)?.dispose();
          widgets.delete(key);
          if (typeof content === "function")
            widgets.set(key, content(terminal, theme) as ReturnType<ReturnType<typeof createComposerHost>["mount"]>);
        },
      },
    } as unknown as ExtensionContext;
    extension(pi);
    setComposerWidget(bus, ctx, "reference", ["reference"]);
    assert.equal(widgets.size, 0);
    handlers.get("session_start")!({}, ctx);
    assert.deepEqual([...widgets.keys()], ["composer-layout"]);
    assert.deepEqual(
      widgets
        .get("composer-layout")!
        .render(80)
        .map(line => line.trimEnd()),
      ["reference"],
    );
    assert.equal(terminal.render(80).length, pinBottom ? 10 : 3);
    if (!pinBottom) assert.equal(terminal.render, render);
    handlers.get("session_shutdown")!({}, ctx);
    assert.equal(widgets.size, 0);
    assert.equal(terminal.render, render);
    if (!pinBottom) delete (terminal as Partial<TUI>).render;
    setComposerWidget(bus, ctx, "next-session", ["fresh"]);
    handlers.get("session_start")!({}, ctx);
    assert.deepEqual(
      widgets
        .get("composer-layout")!
        .render(80)
        .map(line => line.trimEnd()),
      ["fresh"],
    );
    handlers.get("session_shutdown")!({}, ctx);
  });
}
