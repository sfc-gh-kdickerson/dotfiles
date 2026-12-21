import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { COLLECT, type CollectProviders, type DockProvider } from "../../lib/dock-provider.ts";
import processDock from "../index.ts";
import { renderProcessNotification } from "../process-notice.ts";

type Listener = (payload: unknown) => void;
class FakeEvents {
  private listeners = new Map<string, Set<Listener>>();
  on(event: string, listener: Listener) {
    const listeners = this.listeners.get(event) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return () => listeners.delete(listener);
  }
  emit(event: string, payload?: unknown) {
    for (const listener of this.listeners.get(event) ?? []) listener(payload);
  }
}

function setup(status: string, enabled = true) {
  const events = new FakeEvents();
  const renderers = new Map<string, unknown>();
  const lifecycle = new Map<string, ((event: unknown, ctx: ExtensionContext) => void)[]>();
  events.on("processes:request:list", payload => {
    (payload as { reply(data: unknown[]): void }).reply([{ id: "proc-1", name: "dev server", status }]);
  });
  const pi = {
    events,
    getSettings: () => ({ workDock: { processes: { enabled } } }),
    registerMessageRenderer: (type: string, renderer: unknown) => renderers.set(type, renderer),
    on(event: string, listener: (event: unknown, ctx: ExtensionContext) => void) {
      const handlers = lifecycle.get(event) ?? [];
      handlers.push(listener);
      lifecycle.set(event, handlers);
    },
  } as unknown as ExtensionAPI;
  processDock(pi);
  const ctx = { hasUI: true, mode: "rpc", ui: { setWidget() {} } } as unknown as ExtensionContext;
  for (const listener of lifecycle.get("session_start") ?? []) listener({}, ctx);
  const provider = () => {
    let found: DockProvider | undefined;
    events.emit(COLLECT, {
      add(value) {
        found = value;
      },
    } satisfies CollectProviders);
    return found;
  };
  const shutdown = () => {
    for (const listener of lifecycle.get("session_shutdown") ?? []) listener({}, ctx);
  };
  return { events, ctx, provider, renderers, shutdown };
}

test("the bridge publishes live rows independently and withdraws them on shutdown", () => {
  const { provider, shutdown } = setup("running");
  assert.equal(provider()?.icon, "\uf0ae");
  assert.equal(provider()?.color, "bashMode");
  assert.deepEqual(provider()?.snapshot()[0], { id: "proc-1", label: "dev server", status: "running", tone: undefined });
  shutdown();
  assert.equal(provider(), undefined);
});

test("current and legacy notices use the quiet renderer even when live rows are disabled", () => {
  const { provider, renderers } = setup("running", false);
  assert.equal(provider(), undefined);
  assert.equal(renderers.get("pi-processes:notification"), renderProcessNotification);
  assert.equal(renderers.get("ad-process:notification"), renderProcessNotification);
});

test("managed process stop uses the graceful kill command and waits for its async reply", async () => {
  const { events, ctx, provider, shutdown } = setup("running");
  let command:
    { id: string; signal: string; timeoutMs: number; reply(result: { ok: true } | { ok: false; reason?: string }): void } | undefined;
  events.on("processes:command:kill", payload => {
    command = payload as typeof command;
  });

  const stop = provider()?.kill?.("proc-1", ctx);
  assert.ok(stop instanceof Promise);
  assert.deepEqual(command && { id: command.id, signal: command.signal, timeoutMs: command.timeoutMs }, {
    id: "proc-1",
    signal: "SIGTERM",
    timeoutMs: 3000,
  });
  command?.reply({ ok: true });
  assert.equal(await stop, true);
  shutdown();
});

test("managed processes in terminate timeout use SIGKILL with a short timeout", async () => {
  const { events, ctx, provider, shutdown } = setup("terminate_timeout");
  let command: { signal: string; timeoutMs: number; reply(result: { ok: true } | { ok: false; reason?: string }): void } | undefined;
  events.on("processes:command:kill", payload => {
    command = payload as typeof command;
  });

  const stop = provider()?.kill?.("proc-1", ctx);
  assert.ok(stop instanceof Promise);
  assert.deepEqual(command && { signal: command.signal, timeoutMs: command.timeoutMs }, { signal: "SIGKILL", timeoutMs: 200 });
  command?.reply({ ok: true });
  assert.equal(await stop, true);
  shutdown();
});

test("process-stop failures report the backend reason without repeating the process id", async () => {
  const { events, ctx, provider, shutdown } = setup("running");
  let command: { reply(result: { ok: true } | { ok: false; reason?: string }): void } | undefined;
  events.on("processes:command:kill", payload => {
    command = payload as typeof command;
  });

  const stop = provider()?.kill?.("proc-1", ctx);
  assert.ok(stop instanceof Promise);
  command?.reply({ ok: false, reason: "timeout" });
  await assert.rejects(stop, { message: "timeout" });
  shutdown();
});

test("returns false when no managed-process stop handler is available", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { ctx, provider, shutdown } = setup("running");
  const stop = provider()?.kill?.("proc-1", ctx);
  assert.ok(stop instanceof Promise);
  shutdown();
  t.mock.timers.tick(5000);
  assert.equal(await stop, false);
});
