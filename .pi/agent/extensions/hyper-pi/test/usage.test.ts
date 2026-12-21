import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import installContextBar from "../../context-bar/index.ts";
import installFooter from "../../footer/index.ts";
import { invalidateContextUsage, readContextUsage } from "../api.ts";
import { installContextUsageCache } from "../usage.ts";

type Usage = ReturnType<ExtensionContext["getContextUsage"]>;
const usage = (tokens: number): Usage => ({ tokens, contextWindow: 500_000, percent: (tokens / 500_000) * 100 });
const context = (read: () => Usage, sessionId = "session"): ExtensionContext =>
  ({ getContextUsage: read, sessionManager: { getSessionId: () => sessionId } }) as unknown as ExtensionContext;

test("without a provider, reads directly and invalidation is harmless", () => {
  let reads = 0;
  const ctx = context(() => usage(++reads));
  invalidateContextUsage(ctx);
  invalidateContextUsage();
  assert.equal(readContextUsage(ctx)?.tokens, 1);
  assert.equal(readContextUsage(ctx)?.tokens, 2);
});

test("isolated module copies share a dynamically installed provider; reinstall and disposal are ownership-safe", async t => {
  const isolatedApi: typeof import("../api.ts") = await import(new URL("../api.ts?isolated", import.meta.url).href);
  const isolatedUsage: typeof import("../usage.ts") = await import(new URL("../usage.ts?isolated", import.meta.url).href);
  let reads = 0;
  const ctx = context(() => usage(++reads));
  assert.equal(isolatedApi.readContextUsage(ctx)?.tokens, 1);
  const disposeFirst = installContextUsageCache();
  t.after(disposeFirst);
  const first = readContextUsage(ctx);
  assert.strictEqual(isolatedApi.readContextUsage(ctx), first);
  assert.equal(reads, 2);
  const disposeSecond = isolatedUsage.installContextUsageCache();
  t.after(disposeSecond);
  assert.equal(readContextUsage(ctx)?.tokens, 3);
  disposeFirst();
  disposeFirst();
  assert.equal(isolatedApi.readContextUsage(ctx)?.tokens, 3);
  isolatedApi.invalidateContextUsage(ctx);
  assert.equal(readContextUsage(ctx)?.tokens, 4);
  disposeSecond();
  disposeSecond();
  assert.equal(readContextUsage(ctx)?.tokens, 5);
  assert.equal(isolatedApi.readContextUsage(ctx)?.tokens, 6);
});

test("the shared TTL is 500ms, including undefined usage", t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.after(installContextUsageCache());
  let reads = 0;
  let value: Usage;
  const ctx = context(() => {
    reads++;
    return value;
  });
  assert.equal(readContextUsage(ctx), undefined);
  value = usage(25);
  now = 499;
  assert.equal(readContextUsage(ctx), undefined);
  assert.equal(reads, 1);
  now = 500;
  assert.strictEqual(readContextUsage(ctx), value);
  assert.strictEqual(readContextUsage(ctx), value);
  assert.equal(reads, 2);
  now = 999;
  readContextUsage(ctx);
  assert.equal(reads, 2);
  now = 1000;
  readContextUsage(ctx);
  assert.equal(reads, 3);
});

test("cache keys isolate managers and invalidate exact session and model tuple changes", t => {
  t.mock.method(performance, "now", () => 0);
  t.after(installContextUsageCache());
  let reads = 0;
  let sessionId = "same-session";
  type ModelKey = Pick<NonNullable<ExtensionContext["model"]>, "provider" | "id" | "contextWindow">;
  let model: ModelKey | undefined = { provider: "provider", id: "model", contextWindow: 500_000 };
  const manager = { getSessionId: () => sessionId };
  const ctx = {
    getContextUsage: () => usage(++reads),
    sessionManager: manager,
    get model() {
      return model;
    },
  } as unknown as ExtensionContext;
  const sameManager = {
    ...ctx,
    get model() {
      return model;
    },
  } as ExtensionContext;
  assert.equal(readContextUsage(ctx)?.tokens, 1);
  assert.equal(readContextUsage(sameManager)?.tokens, 1);
  const other = context(() => usage(++reads), sessionId);
  assert.equal(readContextUsage(other)?.tokens, 2);
  assert.equal(readContextUsage(ctx)?.tokens, 1);
  for (const next of [
    { provider: "other-provider", id: "model", contextWindow: 500_000 },
    { provider: "other-provider", id: "other-model", contextWindow: 500_000 },
    { provider: "other-provider", id: "other-model", contextWindow: 272_000 },
    undefined,
    { provider: "provider", id: "model", contextWindow: 500_000 },
  ]) {
    model = next;
    const before = reads;
    assert.equal(readContextUsage(ctx)?.tokens, before + 1);
    readContextUsage(sameManager);
    assert.equal(reads, before + 1);
  }
  model = { ...model! };
  readContextUsage(ctx);
  const before = reads;
  sessionId = "new-session";
  assert.equal(readContextUsage(ctx)?.tokens, before + 1);
  sessionId = "same-session";
  assert.equal(readContextUsage(ctx)?.tokens, before + 2);
});

test("invalidation clears one manager or all managers", t => {
  t.mock.method(performance, "now", () => 0);
  t.after(installContextUsageCache());
  let reads = 0;
  const a = context(() => usage(++reads));
  const b = context(() => usage(++reads));
  readContextUsage(a);
  readContextUsage(b);
  invalidateContextUsage(a);
  assert.equal(readContextUsage(b)?.tokens, 2);
  assert.equal(readContextUsage(a)?.tokens, 3);
  invalidateContextUsage();
  assert.equal(readContextUsage(a)?.tokens, 4);
  assert.equal(readContextUsage(b)?.tokens, 5);
});

test("footer and bar share one read per frame and preserve explicit event invalidation", async t => {
  t.mock.method(performance, "now", () => 0);
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  t.after(installContextUsageCache());
  type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
  type FooterFactory = NonNullable<Parameters<ExtensionContext["ui"]["setFooter"]>[0]>;
  const handlers = new Map<string, Handler[]>();
  const pi = {
    events: createEventBus(),
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    getSettings: () => ({ footer: { git: false } }),
    getThinkingLevel: () => "off",
    getAllTools: () => [],
  } as unknown as ExtensionAPI;
  installFooter(pi);
  installContextBar(pi);
  let reads = 0;
  let tokens = 100_000;
  let component: ReturnType<FooterFactory> | undefined;
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: process.cwd(),
    getContextUsage: () => {
      reads++;
      return usage(tokens);
    },
    sessionManager: { getSessionId: () => "footer-usage-test" },
    ui: {
      setFooter: (factory: FooterFactory) => {
        component = factory(
          { requestRender() {} } as Parameters<FooterFactory>[0],
          { fg: (_color: string, text: string) => text } as ExtensionContext["ui"]["theme"],
          {
            getGitBranch: () => null,
            getAvailableProviderCount: () => 0,
            getExtensionStatuses: () => new Map(),
            onBranchChange: () => () => {},
          },
        );
      },
    },
  } as unknown as ExtensionContext;
  const emit = async (name: string, event: unknown = {}) => {
    for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
  };
  await emit("session_start");
  assert.ok(component);
  const footer = component;
  t.after(() => footer.dispose?.());
  const render = () => {
    const rows = footer.render(100);
    assert.match(rows[0] ?? "", new RegExp(`${((tokens / 500_000) * 100).toFixed(1)}%`));
    assert.match(rows.at(-1) ?? "", new RegExp(`${tokens / 1000}K / 500K`));
  };
  render();
  render();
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
    render();
    render();
    assert.equal(reads, before + 1, event);
  }
});
