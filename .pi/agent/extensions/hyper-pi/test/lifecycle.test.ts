import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme, UserMessageComponent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, TuiMainScreen, type Terminal } from "@earendil-works/pi-tui";
import hyperPi from "../index.ts";
import { readConfig } from "../config.ts";
import { decorativeInterval, readContextUsage } from "../api.ts";

type Handler = (event: Record<string, unknown>, ctx: ExtensionContext) => unknown;
const setup = (settings: Record<string, unknown> = {}) => {
  initTheme("dark", false);
  const handlers = new Map<string, Handler[]>();
  const listeners = new Map<string, Set<() => void>>();
  const pi = {
    getSettings: () => settings,
    events: {
      on(name: string, fn: () => void) {
        const set = listeners.get(name) ?? new Set<() => void>();
        listeners.set(name, set);
        set.add(fn);
        return () => {
          set.delete(fn);
        };
      },
      emit(name: string) {
        listeners.get(name)?.forEach(fn => fn());
      },
    },
    on(name: string, handler: Handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
  } as unknown as ExtensionAPI;
  const screen = new TuiMainScreen({ columns: 80, rows: 24, write() {} } as unknown as Terminal);
  screen.requestRender = () => {};
  const document = new Container();
  const chat = new Container();
  for (const child of [new Container(), new Container(), chat]) document.addChild(child);
  for (let i = 0; i < 110; i++) chat.addChild(new UserMessageComponent(`message ${i}`));
  screen.addChild(document);
  const reference = new Proxy(screen, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, target, args) : value;
    },
  });
  let reads = 0;
  const ctx = {
    mode: "tui",
    sessionManager: { getSessionId: () => "session" },
    getContextUsage: () => ({ tokens: ++reads, contextWindow: 1000, percent: 0 }),
    ui: {
      setWidget(_key: string, factory: unknown) {
        if (typeof factory === "function") factory(reference);
      },
    },
  } as unknown as ExtensionContext;
  return {
    pi,
    ctx,
    chat,
    screen,
    settings,
    async emit(name: string, event: Record<string, unknown> = {}) {
      for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
    },
    reads: () => reads,
  };
};

test("legacy trim preference is preserved unless the hyper-pi setting is explicit", () => {
  const config = (raw: Record<string, unknown>) => readConfig({ getSettings: () => raw });
  assert.equal(config({ trimOutput: { enabled: false } }).trimOutput, false);
  assert.equal(config({ trimOutput: { enabled: false }, hyperPi: { trimOutput: true } }).trimOutput, true);
  assert.equal(config({ hyperPi: { enabled: false } }).enabled, false);
  assert.equal(config({}).prefixCache, false);
  assert.equal(config({}).animationIntervalMs, 80);
  assert.equal(config({ hyperPi: { animationIntervalMs: 200 } }).animationIntervalMs, 200);
});

test("entrypoint invalidation, session transitions, reload, and master disable restore direct behavior", async t => {
  const f = setup({ hyperPi: { prefixCache: true } });
  const nativeRender = f.screen.render;
  hyperPi(f.pi);
  t.after(() => f.emit("session_shutdown"));
  await f.emit("session_start");
  assert.equal(decorativeInterval(), 80);
  assert.notEqual(f.screen.render, nativeRender);
  const expected = f.screen.render(80);
  assert.deepEqual(f.screen.render(80), expected);
  const first = f.chat.children[0]!;
  assert.equal(Object.hasOwn(first, "render"), true);
  const containerRender = Container.prototype.render;
  try {
    Container.prototype.render = function (width) {
      return containerRender.call(this, width);
    };
    f.pi.events.emit("transcript:renderers-changed", undefined);
    assert.deepEqual(f.screen.render(80), expected);
    assert.equal(Object.hasOwn(first, "render"), true);
  } finally {
    Container.prototype.render = containerRender;
    f.pi.events.emit("transcript:renderers-changed", undefined);
  }
  for (const event of [
    "message_end",
    "turn_end",
    "model_select",
    "session_compact",
    "session_compact_failed",
    "session_tree",
    "after_provider_response",
    "agent_settled",
  ]) {
    const before = f.reads();
    readContextUsage(f.ctx);
    readContextUsage(f.ctx);
    assert.equal(f.reads(), before + 1);
    await f.emit(event);
  }
  readContextUsage(f.ctx);
  const before = f.reads();
  await f.emit("tool_execution_end", { toolName: "compress", isError: true });
  readContextUsage(f.ctx);
  assert.equal(f.reads(), before);
  await f.emit("tool_execution_end", { toolName: "compress", isError: false });
  readContextUsage(f.ctx);
  assert.equal(f.reads(), before + 1);
  await f.emit("session_shutdown");
  assert.equal(f.screen.render, nativeRender);
  assert.equal(Object.hasOwn(first, "render"), false);
  assert.equal(decorativeInterval(), 80);
  const direct = f.reads();
  readContextUsage(f.ctx);
  readContextUsage(f.ctx);
  assert.equal(f.reads(), direct + 2);
  await f.emit("session_start");
  f.screen.render(80);
  assert.equal(Object.hasOwn(first, "render"), true);
  f.settings.hyperPi = { enabled: false };
  await f.emit("session_shutdown");
  await f.emit("session_start");
  assert.equal(f.screen.render, nativeRender);
  assert.equal(Object.hasOwn(first, "render"), false);
  assert.equal(decorativeInterval(), 80);
});

test("reload replaces prior hooks without duplicate render layers and disposes the legacy standalone hook", async t => {
  const f = setup({ hyperPi: { prefixCache: false, animationIntervalMs: 200 } });
  const runtime = globalThis as Record<symbol, unknown>;
  let legacyStops = 0;
  runtime[Symbol.for("kaleb.trim-output.patch")] = () => legacyStops++;
  hyperPi(f.pi);
  t.after(() => f.emit("session_shutdown"));
  await f.emit("session_start");
  assert.equal(legacyStops, 1);
  assert.equal(decorativeInterval(), 200);
  const original = setup({ hyperPi: { enabled: false } });
  hyperPi(original.pi);
  assert.equal(decorativeInterval(), 80);
  const before = original.reads();
  readContextUsage(original.ctx);
  readContextUsage(original.ctx);
  assert.equal(original.reads(), before + 2);
  await original.emit("session_shutdown");
});
