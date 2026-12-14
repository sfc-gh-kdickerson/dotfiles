import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { browserDefaults, readReview } from "../config.ts";
import { acpThresholds, createAcpReader, readAcpConfig } from "../context-acp.ts";
import { buildTimeline, createContextView } from "../context.ts";
import { startReviewServer } from "../server.ts";

const fixtures = (rows: object[]) =>
  rows.map((row, i) => ({
    id: String(i),
    parentId: i ? String(i - 1) : null,
    timestamp: new Date(i * 1000).toISOString(),
    ...row,
  })) as SessionEntry[];
const prompt = { role: "user", content: "private fixture prompt", timestamp: 0 } as const;
const request = (usage: object, stopReason = "stop", timestamp?: number) => ({
  type: "message",
  message: { role: "assistant", provider: "fixture", model: "small", usage, stopReason, timestamp },
});

test("records first request and follow-ups separately with model and compaction boundaries", () => {
  const entries = fixtures([
    { type: "model_change", provider: "fixture", modelId: "small" },
    { type: "message", message: prompt },
    request({ input: 40, cacheRead: 0, cacheWrite: 12, output: 3 }, "toolUse"),
    { type: "model_change", provider: "fixture", modelId: "large" },
    request({ input: 6, cacheRead: 52, cacheWrite: 0, output: 7 }),
    { type: "compaction", tokensBefore: 65, summary: "private fixture compaction" },
    { type: "message", message: prompt },
    request({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, "aborted"),
    request({ input: 40, output: 8 }),
  ]);
  const { items } = buildTimeline(entries);
  assert.deepEqual(
    items.map(item => item.kind),
    ["model", "turn", "model", "compact", "turn"],
  );
  const first = items[1],
    switchModel = items[2],
    second = items[4];
  assert.ok(first?.kind === "turn" && second?.kind === "turn" && switchModel?.kind === "model");
  const firstRequest = first.requests[0];
  const secondRequest = first.requests[1];
  assert.ok(firstRequest && secondRequest);
  assert.deepEqual([firstRequest.order, switchModel.order, secondRequest.order], [2, 3, 4]);
  assert.deepEqual(
    first.requests.map(r => [r.id, r.at]),
    [
      ["2", 2000],
      ["4", 4000],
    ],
  );
  assert.deepEqual(
    first.requests.map(r => [r.input, r.read, r.write, r.prompt]),
    [
      [40, 0, 12, 52],
      [6, 52, 0, 58],
    ],
  );
  assert.deepEqual(
    second.requests.map(r => [r.input, r.read, r.prompt]),
    [
      [null, null, null],
      [40, null, null],
    ],
  );
  assert.doesNotMatch(JSON.stringify(items), /private fixture/);
});

test("sums recorded costs and whole turns, keeps partial counters unknown, and explains misses without claiming a TTL", () => {
  const costs = { input: 0.1, output: 0.2, cacheRead: 0.03, cacheWrite: 0.02, total: 0.6, totalFromProvider: true };
  const entries = fixtures([
    { type: "message", message: prompt },
    request({ input: 10, output: 5, cacheRead: 20, cacheWrite: 10, cost: costs, cacheWrite1h: 3, reasoning: 2 }, "toolUse", 700),
    request({ input: 1, output: 2, cacheRead: 40, cacheWrite: 0, cost: { ...costs, total: 0.4, totalFromProvider: false } }, "stop", 1200),
    { type: "compaction", tokensBefore: 73, usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } } },
    { type: "message", message: prompt },
    request({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, "aborted"),
    { ...request({ input: 18, output: 4, cacheRead: 0, cacheWrite: 0 }, "stop", 602000), timestamp: new Date(603000).toISOString() },
  ]);
  const timeline = buildTimeline(entries);
  const [turn, compact, second] = timeline.items;
  assert.ok(turn?.kind === "turn" && compact?.kind === "compact" && second?.kind === "turn");
  assert.deepEqual(turn.totals.processed, { value: 88, missing: 0 });
  assert.deepEqual(turn.totals.cost, { value: 1, missing: 0 });
  assert.equal(turn.duration, 2000);
  assert.equal(turn.requests[0]?.duration, 300);
  assert.equal(turn.requests[0]?.reasoning, 2);
  assert.equal(turn.requests[0]?.write1h, 3);
  assert.equal(turn.requests[0]?.cost.billed, true);
  assert.equal(compact.nextPrompt, 18);
  assert.deepEqual(second.requests[1]?.miss, { reasons: ["compact", "gap"], gap: 600000 });
  assert.deepEqual(timeline.summary.cost, { value: 1.5, missing: 2 });
  assert.equal(timeline.summary.estimated, 2);
  assert.equal(timeline.summary.peak?.id, turn.id);
});

test("groups price estimates once per request without inferring miss costs or using billed totals as components", () => {
  const spend = {
    input: 8,
    cacheRead: 90,
    cacheWrite: 2,
    output: 2,
    cost: { input: 0.25, cacheWrite: 0.125, total: 20, totalFromProvider: true },
  };
  const entries = fixtures([
    { type: "model_change", provider: "fixture", modelId: "small" },
    request(spend, "stop", 500),
    { type: "compaction", usage: { ...spend } },
    { ...request(spend, "stop", 302000), timestamp: new Date(303000).toISOString() },
    request({ ...spend, cost: { input: 0.25, total: 15, totalFromProvider: true } }),
    request({ ...spend, cost: { total: 10, totalFromProvider: true } }),
  ]);
  const { cache } = buildTimeline(entries).summary;
  assert.deepEqual(cache, {
    cost: { value: 1, missing: 3 },
    groups: [
      { signal: "first", requests: 1, cost: { value: 0.375, missing: 0 } },
      { signal: "multiple", requests: 1, cost: { value: 0.375, missing: 0 } },
      { signal: "unknown", requests: 2, cost: { value: 0.25, missing: 3 } },
    ],
  });
  const billedOnly = buildTimeline(fixtures([entries.at(-1)!])).summary.cache;
  assert.deepEqual(billedOnly.cost, { value: null, missing: 2 });
});

test("ACP thresholds follow documented config layers without treating them as a live token budget", t => {
  const dir = mkdtempSync(join(tmpdir(), "review-acp-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "global");
  const cwd = join(dir, "project");
  const model = { provider: "fixture", id: "small" };
  const thresholds = (selected = model) => acpThresholds(readAcpConfig(cwd, home), selected);
  assert.deepEqual(thresholds(), { nudge: 0.75, emergency: 0.95 });
  const write = (root: string, config: unknown) => {
    const folder = join(root, ".pi");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "acp.json"), JSON.stringify(config));
  };
  write(home, {
    compress: {
      maxContextLimit: 0.55,
      providers: { fixture: { maxContextLimit: 0.65, emergencyThresholdPercent: "88%", models: { small: { maxContextLimit: "70%" } } } },
    },
  });
  write(cwd, {
    modelContextLimit: 20000,
    compress: { maxContextLimit: "60%", providers: { fixture: { emergencyThresholdPercent: 0.9 } } },
  });
  assert.deepEqual(thresholds(), { nudge: 0.7, emergency: 0.9 });
  assert.deepEqual(thresholds({ provider: "other", id: "small" }), { nudge: 0.6, emergency: 0.95 });
  write(cwd, { compress: { providers: { fixture: { models: { small: { maxContextLimit: null } } } } } });
  assert.equal(thresholds(), null);
  write(cwd, { enabled: false });
  assert.equal(thresholds(), null);
});

test("only opted-in clients can fetch bounded previews; reset revokes grants", async t => {
  const view = createContextView();
  const entries = fixtures([{ type: "message", message: prompt }]);
  const makeContext = () =>
    ({
      cwd: process.cwd(),
      model: { id: "small", provider: "fixture", name: "Fixture" },
      getContextUsage: () => ({ tokens: 17, contextWindow: 40, percent: 42.5 }),
      sessionManager: {
        getBranch: () => entries,
        buildSessionProjection: () => ({
          entries: [{ sourceEntry: entries[0]!, messages: [prompt] }],
          messages: [prompt],
          thinkingLevel: "off",
          model: null,
        }),
      } satisfies Pick<ExtensionContext["sessionManager"], "getBranch" | "buildSessionProjection">,
    }) as unknown as ExtensionContext;
  const server = await startReviewServer(
    process.cwd(),
    { isIdle: () => true, hasModel: () => true, sendPrompt: () => {} },
    browserDefaults(readReview({ getSettings: () => ({}) })),
    view.routes(makeContext()),
  );
  t.after(() => server.close());
  const url = new URL(server.url);
  const Authorization = `Bearer ${url.hash.slice(1)}`;
  const { epoch } = await (await fetch(new URL("/api/session", url), { headers: { Authorization } })).json();
  const raw = (path: string, extra: RequestInit = {}, auth = true) =>
    fetch(new URL(path, url), {
      ...extra,
      headers: { ...(auth && { Authorization }), "X-Pi-Session": epoch, ...extra.headers },
    });
  const post = (body: object) =>
    raw("/api/context/inspection", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const content = (grant: string) => raw("/api/context/content", { headers: { "X-Pi-Inspection": grant } });
  assert.equal((await raw("/context")).status, 200);
  assert.equal((await raw("/api/context/usage", {}, false)).status, 401);
  const reconstructed = await (await raw("/api/context/usage")).json();
  assert.deepEqual(reconstructed.breakdown, {
    source: "reconstructed",
    groups: [{ role: "user", messages: 1, tokens: Math.ceil(prompt.content.length / 4) }],
    largest: [{ role: "user", tokens: Math.ceil(prompt.content.length / 4), at: 0 }],
  });
  assert.equal((await content("")).status, 403);
  view.observe([{ role: "user", content: "earlier hidden capture", timestamp: 1 }]);
  const { grant } = await (await post({ enabled: true })).json();
  assert.equal((await content("another-browser")).status, 403);
  assert.deepEqual(await (await content(grant)).json(), {
    source: "reconstructed",
    total: 1,
    acp: false,
    messages: [
      { id: "user::0:0", role: "user", at: 0, tokens: Math.ceil(prompt.content.length / 4), text: prompt.content, truncated: false },
    ],
  });
  view.observe([
    {
      role: "user",
      timestamp: 2,
      content: [
        { type: "text", text: "<private>" + "a".repeat(3000) },
        { type: "image", data: "private image bytes", mimeType: "image/png" },
      ],
    },
  ]);
  const result = await (await content(grant)).json();
  assert.equal(result.source, "observed");
  assert.equal(result.messages[0].text.length, 2400);
  assert.equal(result.messages[0].truncated, true);
  const usage = await raw("/api/context/usage");
  assert.equal(usage.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(await usage.text(), /private fixture prompt|earlier hidden capture|<private>|private image bytes/);
  await post({ enabled: false, grant });
  assert.equal((await content(grant)).status, 403);
  const second = await (await post({ enabled: true })).json();
  assert.equal((await (await content(second.grant)).json()).source, "reconstructed");
  view.reset();
  assert.equal((await content(second.grant)).status, 403);
  await server.close();
  await assert.rejects(content(second.grant));
});

test("reads supported ACP sidecars atomically, reports only metadata, and ignores folds from other branches", t => {
  const dir = mkdtempSync(join(tmpdir(), "review-acp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const session = join(dir, "fixture.jsonl");
  const path = `${session}.acp.json`;
  const rows = fixtures([
    { type: "message", message: prompt },
    {
      type: "message",
      message: {
        ...request({ input: 1, output: 2, cacheRead: 30, cacheWrite: 0 }).message,
        content: [{ type: "toolCall", name: "compress", id: "branch-call", arguments: { summary: "private fixture args" } }],
      },
    },
    { type: "custom", customType: "acp-nudge", data: { text: "[ACP nudge] EMERGENCY 95% · T1 · private fixture nudge" } },
    request({ input: 0, output: 1, cacheRead: 0, cacheWrite: 20, cost: { input: 0, cacheWrite: 0.5 } }, "stop", 2100),
  ]);
  const payments = {
    active: true,
    expanded: false,
    tier: 1,
    createdAt: 1500,
    compressedTokens: 1200,
    topic: "private fixture topic",
    summary: "private fixture summary",
    directMessageIds: ["private fixture message id"],
  };
  const blocks = [
    { ...payments, blockId: "b1", runId: "private fixture run", compressCallId: "branch-call" },
    { ...payments, blockId: "b2", runId: "private fixture run", compressCallId: "branch-call", compressedTokens: 200, expanded: true },
    { ...payments, blockId: "b3", runId: "other-run", compressCallId: "abandoned-call", active: false },
  ];
  const ctx = {
    cwd: dir,
    model: { id: "small", provider: "fixture", name: "Fixture" },
    getContextUsage: () => ({ tokens: 17, contextWindow: 40, percent: 42.5 }),
    sessionManager: {
      getSessionFile: () => session,
      getBranch: () => rows,
      buildSessionProjection: () => ({ messages: [prompt] }),
    },
  } as unknown as ExtensionContext;
  let settings: unknown = { compaction: { reserveTokens: 15, modelOverrides: { "fixture/small": { reserveTokens: 9 } } } };
  const routes = createContextView().routes(ctx, () => settings);
  const read = () => routes.usage() as { acp: unknown; occupancy: { reserve: number | null }; timeline: ReturnType<typeof buildTimeline> };
  const write = (data: unknown) => {
    writeFileSync(`${path}.tmp`, JSON.stringify(data));
    renameSync(`${path}.tmp`, path);
  };
  assert.equal(read().occupancy.reserve, null); // A recorded nudge is evidence ACP can own compaction.
  rows[2] = { ...rows[2]!, customType: "other" } as SessionEntry;
  rows.push(fixtures([{ type: "custom", customType: "other" }])[0]!);
  assert.equal(read().acp, null);
  assert.equal(read().occupancy.reserve, 9);
  settings = { compaction: { enabled: false } };
  assert.equal(read().occupancy.reserve, null);
  rows.pop();
  rows[2] = fixtures([
    {},
    {},
    { type: "custom", customType: "acp-nudge", data: { text: "[ACP nudge] EMERGENCY 95% · T1 · private fixture nudge" } },
  ])[2]!;
  write({ schemaVersion: 3, blocks });
  assert.deepEqual(read().acp, { status: "unsupported", nudges: 1 });
  write({ blocks }); // Missing schemaVersion is the documented legacy v1 format.
  const usage = read();
  assert.deepEqual(usage.acp, {
    status: "available",
    nudges: 1,
    folded: [
      { tier: 1, blocks: 1, tokens: 1200 },
      { tier: 2, blocks: 0, tokens: 0 },
      { tier: 3, blocks: 0, tokens: 0 },
    ],
    latest: { kind: "nudge", id: "2", at: 2000, order: 2, percent: 95, tier: 1, emergency: true },
  });
  const folds = usage.timeline.items.filter(item => item.kind === "fold");
  assert.deepEqual(folds, [
    { kind: "fold", id: "acp-b1", at: 1500, order: 1.5, blocks: 2, tokens: 1400, tiers: [1], prompts: { before: 31, after: 20 } },
  ]);
  assert.deepEqual(
    buildTimeline(rows, createAcpReader()(session)).summary.cache.groups.find(group => group.signal === "fold"),
    {
      signal: "fold",
      requests: 1,
      cost: { value: 0.5, missing: 0 },
    },
  );
  const readAcp = createAcpReader();
  const ambiguous = buildTimeline(
    [
      rows[0]!,
      rows[1]!,
      {
        type: "compaction",
        id: "compaction",
        parentId: "1",
        timestamp: new Date(1700).toISOString(),
        tokensBefore: 31,
        firstKeptEntryId: "1",
        summary: "fixture",
      },
      rows[3]!,
    ],
    readAcp(session),
  );
  assert.equal(ambiguous.items.find(item => item.kind === "fold")?.prompts, null);
  const overlapping = buildTimeline(
    rows.map((row, i) =>
      i === 3
        ? ({
            ...request({ input: 0, output: 1, cacheRead: 0, cacheWrite: 20 }, "stop", 1300),
            id: "3",
            parentId: "2",
            timestamp: row.timestamp,
          } as SessionEntry)
        : row,
    ),
    readAcp(session),
  );
  assert.equal(overlapping.items.find(item => item.kind === "fold")?.prompts, null);
  const turn = usage.timeline.items.find(item => item.kind === "turn");
  assert.ok(turn?.kind === "turn");
  assert.deepEqual(turn.requests[1]?.miss?.reasons, ["fold"]);
  assert.doesNotMatch(JSON.stringify(usage), /private fixture|branch-call|abandoned-call|other-run/);
  writeFileSync(path, "invalid json");
  assert.deepEqual(read().acp, { status: "unavailable", nudges: 1 });
});
