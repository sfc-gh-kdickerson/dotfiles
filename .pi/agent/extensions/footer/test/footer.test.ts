import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import installContextBar from "../../context-bar/index.ts";
import { publishFooterSection } from "../api.ts";
import { gitPhrases, phraseText } from "../git.ts";
import installFooter from "../index.ts";
import { sessionRow } from "../layout.ts";
import { mcpHealth } from "../mcp.ts";
import { noRouting, recordRouted, routedLabel, routedModelId, startPrompt } from "../routing.ts";

const theme = { fg: (_color: string, text: string) => text } as unknown as ExtensionContext["ui"]["theme"];

test("the footer renders published sections in order below the session row and forwards lifecycle calls", () => {
  type FooterFactory = NonNullable<Parameters<ExtensionContext["ui"]["setFooter"]>[0]>;
  const start: Array<(event: { type: "session_start" }, ctx: ExtensionContext) => void> = [];
  const pi = {
    events: createEventBus(),
    on: (event: string, handler: (typeof start)[number]) => {
      if (event === "session_start") start.push(handler);
    },
    getSettings: () => ({ footer: { git: false } }),
    getThinkingLevel: () => "off",
    getAllTools: () => [],
  } as unknown as ExtensionAPI;
  installFooter(pi);
  installContextBar(pi);
  const lifecycle: string[] = [];
  publishFooterSection(pi, {
    id: "extra",
    mount: () => ({
      render: width => [`extra ${width}`],
      invalidate: () => lifecycle.push("invalidate"),
      dispose: () => lifecycle.push("dispose"),
    }),
  });

  let component: ReturnType<FooterFactory> | undefined;
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: process.cwd(),
    getContextUsage: () => ({ tokens: 0, contextWindow: 500_000, percent: 0 }),
    sessionManager: { getSessionId: () => "footer-test" },
    ui: {
      setFooter: (factory: FooterFactory) => {
        component = factory({ requestRender() {} } as Parameters<FooterFactory>[0], theme, {
          getGitBranch: () => null,
          getAvailableProviderCount: () => 0,
          getExtensionStatuses: () => new Map(),
          onBranchChange: () => () => {},
        });
      },
    },
  } as unknown as ExtensionContext;
  start.forEach(handler => handler({ type: "session_start" }, ctx));

  assert.ok(component);
  try {
    const rows = component.render(80);
    assert.match(rows.at(-3) ?? "", /^no model /);
    assert.equal(rows.at(-2), "extra 80");
    assert.match(rows.at(-1) ?? "", /^ctx ·+ · 0 \/ 500K · folds \?$/);
    assert.equal(visibleWidth(rows.at(-1) ?? ""), 80);
    component.invalidate();
  } finally {
    component.dispose?.();
  }
  assert.deepEqual(lifecycle, ["invalidate", "dispose"]);
});

test("routed label names the latest model and the mix when it is not uniform", () => {
  const names: Record<string, string> = { opus: "Claude Opus 5.5", haiku: "Claude Haiku 5" };
  const name = (id: string) => names[id];
  assert.equal(routedLabel("Auto (router)", noRouting, name), "Auto (router)");
  let routing = recordRouted(recordRouted(noRouting, "opus"), "opus");
  assert.equal(routedLabel("Auto (router)", routing, name), "Auto → Opus 5.5");
  routing = recordRouted(routing, "haiku");
  assert.equal(routedLabel("Auto", routing, name), "Auto → Haiku 5 (O2 H1)");
  assert.equal(routedLabel("Auto", startPrompt(routing), name), "Auto → Haiku 5");
  assert.equal(routedModelId({ type: "message_start", message: { model: "opus" } }), "opus");
  assert.equal(routedModelId({ type: "content_block_delta" }), undefined);
});

test("MCP servers without tools are connecting during the grace period, then down", () => {
  const servers = [
    { name: "web-search", key: "web_search" },
    { name: "calendar", key: "calendar" },
  ];
  const pi = { getAllTools: () => [{ name: "mcp__web_search__search" }] } as never;
  assert.deepEqual(mcpHealth(servers, pi, 1000, 15_000), { kind: "connecting", live: 1, total: 2 });
  assert.deepEqual(mcpHealth(servers, pi, 20_000, 15_000), { kind: "down", names: ["calendar"] });
  assert.deepEqual(mcpHealth(servers.slice(0, 1), pi, 20_000, 15_000), { kind: "up" });
});

test("session row drops statuses, then shrinks the cwd, before the left side", () => {
  const row = {
    left: "Opus 200K High · 12.0%",
    statuses: "mcp down: calendar",
    cwd: "/repo/a/b/c/project",
    branch: "main",
    git: { fit: [] },
  };
  const wide = sessionRow(row, 100, theme);
  assert.equal(visibleWidth(wide), 100);
  assert.match(wide, /mcp down: calendar · \/repo\/a\/b\/c\/project · main$/);
  const narrow = sessionRow(row, 50, theme);
  assert.doesNotMatch(narrow, /mcp/);
  assert.match(narrow, /…\/[a-z/]*project · main$/);
  assert.equal(visibleWidth(sessionRow(row, 20, theme)), 20);
});

const clean = { branch: "main", ahead: 0, behind: 0, changed: 0, untracked: 0, conflicts: 0, detached: false };
const phrases = (git: Parameters<typeof gitPhrases>[0]) => {
  const { wide, fit } = gitPhrases(git);
  return { ...(wide ? { wide: phraseText(wide) } : {}), fit: fit.map(phraseText) };
};

test("git state reads as words, adds nothing when clean, and keeps the stack position for wide rows", () => {
  assert.deepEqual(phrases(clean), { fit: [] });
  assert.deepEqual(phrases({ ...clean, ahead: 2 }), { fit: ["2 ahead"] });
  const busy = { ...clean, ahead: 2, behind: 1, changed: 3, untracked: 1, stack: { at: 2, of: 3, restack: false } };
  assert.deepEqual(phrases(busy), {
    wide: "2 of 3 in stack · 2 ahead, 1 behind · 3 changed, 1 untracked",
    fit: ["2 ahead, 1 behind · 3 changed, 1 untracked", "3 changed, 1 untracked"],
  });
});

test("only conflicts and a needed restack take a colour", () => {
  const git = { ...clean, ahead: 1, changed: 2, conflicts: 1, stack: { at: 1, of: 2, restack: true } };
  const colors = gitPhrases(git)
    .wide!.flat()
    .map(p => `${p.text}:${p.color}`);
  assert.deepEqual(colors, ["1 of 2 in stack:dim", "needs restack:warning", "1 ahead:dim", "1 conflict:error", "2 changed:dim"]);
  assert.equal(phrases(git).fit.at(-1), "needs restack · 1 conflict, 2 changed");
});

test("the stack position goes before the cwd shrinks; the cwd shrinks before the phrase shortens", () => {
  const git = { wide: "1 of 2 in stack · 2 ahead · 3 changed", fit: ["2 ahead · 3 changed", "3 changed"] };
  const row = { left: "Opus", statuses: "", cwd: "/repo/a/b/c/project", branch: "main", git };
  assert.match(sessionRow(row, 80, theme), /\/repo\/a\/b\/c\/project · main · 1 of 2 in stack · 2 ahead · 3 changed$/);
  assert.match(sessionRow(row, 60, theme), /\/repo\/a\/b\/c\/project · main · 2 ahead · 3 changed$/);
  assert.match(sessionRow(row, 48, theme), / …\/[a-z/]*project · main · 2 ahead · 3 changed$/);
  assert.match(sessionRow(row, 38, theme), /\/project · main · 3 changed$/);
  assert.match(sessionRow(row, 26, theme), /^Opus +main · 3 changed$/);
});
