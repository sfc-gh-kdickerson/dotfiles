import assert from "node:assert/strict";
import { test } from "node:test";
import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { collectFooterSections } from "../../footer/api.ts";
import { installContextUsageCache } from "../../hyper-pi/usage.ts";
import installContextBar, { projectStatus, readFoldStatus } from "../index.ts";

const sessionId = "current-session";
const status = {
  ok: true,
  conversationId: sessionId,
  sessionId: "proxy-session",
  blocks: [
    { id: "b1", tier: 1, active: true },
    { id: "b2", tier: 2, active: true },
    { id: "b3", tier: 3, active: false },
    { id: "b4", tier: 3, active: true },
  ],
};

test("live status counts active folds and their tiers", () => {
  assert.deepEqual(projectStatus(status, sessionId), { folds: 3, foldTiers: [1, 2, 3] });
  assert.deepEqual(projectStatus({ ...status, blocks: [] }, sessionId), { folds: 0, foldTiers: [] });
});

test("unrelated, pre-request, unsupported, and malformed live state remain unknown", () => {
  for (const value of [
    null,
    { ...status, ok: false },
    { ...status, conversationId: "another-session" },
    { ...status, fallback: true },
    { ok: true, conversationId: sessionId, phase: "pre-first-request" },
    { ...status, blocks: null },
    { ...status, blocks: [null] },
    { ...status, blocks: [{ id: "b1", tier: 4, active: true }] },
    { ...status, blocks: [{ id: "b1", tier: 1, active: "true" }] },
    { ...status, blocks: [status.blocks[0], status.blocks[0]] },
  ]) {
    assert.equal(projectStatus(value, sessionId), undefined);
  }
});

test("the live reader binds the exact session, uses a deadline, and never requests latest-session fallback", async t => {
  const id = "session / 漢字";
  const fetch = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "http://proxy.test");
    assert.equal(url.pathname, "/__bili/plugin/status");
    assert.deepEqual([...url.searchParams], [["conversationId", id]]);
    assert.ok(init?.signal instanceof AbortSignal);
    return Response.json({ ...status, conversationId: id });
  });
  assert.equal((await readFoldStatus("http://proxy.test/", id))?.folds, 3);
  assert.equal(fetch.mock.callCount(), 1);
});

test("missing, invalid, or unavailable native status remains unknown", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  assert.equal(await readFoldStatus(undefined, sessionId), undefined);
  assert.equal(await readFoldStatus("", sessionId), undefined);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(await readFoldStatus("http://proxy.test", sessionId), undefined);
  fetch.mock.mockImplementation(async () => {
    throw new Error("unavailable");
  });
  assert.equal(await readFoldStatus("http://proxy.test", sessionId), undefined);
  fetch.mock.mockImplementation(async () => new Response("not json"));
  assert.equal(await readFoldStatus("http://proxy.test", sessionId), undefined);
});

function mountContextBar(
  getContextUsage: ExtensionContext["getContextUsage"] = () => ({ tokens: 250_000, contextWindow: 500_000, percent: 50 }),
) {
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const pi = {
    events: createEventBus(),
    on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(name, handler),
  } as unknown as ExtensionAPI;
  const ctx = {
    getContextUsage,
    sessionManager: {
      getSessionId: () => sessionId,
    },
  } as unknown as ExtensionContext;
  const colors: string[] = [];
  const theme = {
    fg: (color: string, text: string) => {
      colors.push(color);
      return text;
    },
  } as ExtensionContext["ui"]["theme"];
  let ready!: () => void;
  const updated = new Promise<void>(resolve => {
    ready = resolve;
  });
  const disposeCache = installContextUsageCache();
  installContextBar(pi);
  const section = collectFooterSections(pi).find(section => section.id === "context-bar");
  assert.ok(section);
  const mounted = section.mount(ctx, { requestRender: () => ready() } as never, theme);
  const component = {
    ...mounted,
    dispose() {
      mounted.dispose?.();
      disposeCache();
    },
  };
  return { component, updated, colors, emit: (name: string, event: unknown = {}) => handlers.get(name)?.(event, ctx) };
}

test("the footer shows live counts and tier labels, preserves native usage, and fits narrow widths", async t => {
  const previous = process.env.BILLION_CONTEXT_PROXY;
  process.env.BILLION_CONTEXT_PROXY = "http://proxy.test";
  t.after(() => {
    if (previous === undefined) delete process.env.BILLION_CONTEXT_PROXY;
    else process.env.BILLION_CONTEXT_PROXY = previous;
  });
  let reply: unknown = status;
  t.mock.method(globalThis, "fetch", async () => Response.json(reply));
  const { component, updated, colors, emit } = mountContextBar();
  t.after(() => component.dispose?.());
  assert.match(component.render(100)[0] ?? "", /folds \?/);
  await updated;
  const wide = component.render(100)[0] ?? "";
  assert.match(wide, / · 250K \/ 500K · 3 folds · T1:1 T2:1 T3:1$/);
  assert.ok(colors.includes("success"));
  assert.equal(visibleWidth(wide), 100);
  const bar = /^ctx (─+)(·+) · /.exec(wide);
  assert.ok(bar?.[1] && bar[2]);
  assert.ok(Math.abs(bar[1].length - bar[2].length) <= 1);
  for (const width of [0, 1, 4, 8, 12, 20, 40, 80, 120]) {
    for (const row of component.render(width)) assert.ok(visibleWidth(row) <= width, `width ${width}: ${row}`);
  }
  reply = { ...status, blocks: [] };
  await emit("tool_execution_end", { toolName: "compress" });
  assert.match(component.render(100)[0] ?? "", / · 0 folds$/);
  reply = { ...status, conversationId: "different-session" };
  await emit("session_tree");
  assert.match(component.render(100)[0] ?? "", / · folds \?$/);
  reply = { ...status, blocks: [{ id: "b5", tier: 2, active: true }] };
  await emit("after_provider_response");
  assert.match(component.render(100)[0] ?? "", / · 1 fold · T2:1$/);
  component.dispose?.();
  await emit("agent_settled");
});

test("context usage is cached across redraws for 500ms, including unavailable usage", t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  let reads = 0;
  let usage: ReturnType<ExtensionContext["getContextUsage"]>;
  const { component } = mountContextBar(() => {
    reads++;
    return usage;
  });
  t.after(() => component.dispose?.());

  component.render(0);
  assert.equal(reads, 0);
  component.render(100);
  component.render(80);
  assert.equal(reads, 1);

  usage = { tokens: 250_000, contextWindow: 500_000, percent: 50 };
  now = 499;
  assert.doesNotMatch(component.render(100)[0] ?? "", /250K/);
  assert.equal(reads, 1);
  now = 500;
  assert.match(component.render(100)[0] ?? "", /250K \/ 500K/);
  component.render(80);
  assert.equal(reads, 2);
  now = 1000;
  component.render(100);
  assert.equal(reads, 3);
});

test("context changes invalidate cached usage before its expiry", async t => {
  t.mock.method(performance, "now", () => 0);
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  let reads = 0;
  let tokens = 100_000;
  const { component, emit } = mountContextBar(() => {
    reads++;
    return { tokens, contextWindow: 500_000, percent: (tokens / 500_000) * 100 };
  });
  t.after(() => component.dispose?.());
  component.render(100);
  assert.equal(reads, 1);

  for (const event of [
    "message_end",
    "turn_end",
    "model_select",
    "session_tree",
    "session_compact",
    "session_compact_failed",
    "after_provider_response",
    "agent_settled",
    "tool_execution_end",
  ]) {
    const before: number = reads;
    tokens += 10_000;
    await emit(event, { toolName: "compress", isError: false });
    assert.match(component.render(100)[0] ?? "", new RegExp(`${tokens / 1000}K / 500K`), event);
    component.render(80);
    assert.equal(reads, before + 1, event);
  }
});

test("stale or disposed live requests cannot replace newer footer state", async t => {
  const previous = process.env.BILLION_CONTEXT_PROXY;
  process.env.BILLION_CONTEXT_PROXY = "http://proxy.test";
  t.after(() => {
    if (previous === undefined) delete process.env.BILLION_CONTEXT_PROXY;
    else process.env.BILLION_CONTEXT_PROXY = previous;
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(status));
  const { component, updated, emit } = mountContextBar();
  t.after(() => component.dispose?.());
  await updated;
  let resolvePending!: (response: Response) => void;
  const deferResponse = () =>
    new Promise<Response>(resolve => {
      resolvePending = resolve;
    });
  fetch.mock.mockImplementation(deferResponse);
  const stale = emit("after_provider_response");
  fetch.mock.mockImplementation(async () => Response.json({ ...status, blocks: [] }));
  await emit("agent_settled");
  assert.match(component.render(100)[0] ?? "", / · 0 folds$/);
  resolvePending(Response.json(status));
  await stale;
  assert.match(component.render(100)[0] ?? "", / · 0 folds$/);

  fetch.mock.mockImplementation(deferResponse);
  const pending = emit("after_provider_response");
  component.dispose?.();
  resolvePending(Response.json(status));
  await pending;
  assert.match(component.render(100)[0] ?? "", / · 0 folds$/);
  const calls = fetch.mock.callCount();
  await emit("agent_settled");
  assert.equal(fetch.mock.callCount(), calls);
});
