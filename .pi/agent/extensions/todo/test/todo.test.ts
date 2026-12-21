import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { visibleWidth } from "@earendil-works/pi-tui";
import { fakeCtx, fakePi } from "../../../../tests/fake-pi.ts";
import todo from "../index.ts";
import { CHANGED, type TodoSnapshot } from "../api.ts";
import { getMaxWidgetLines, resolveCollapseKey } from "../config.ts";
import { replayFromBranch } from "../state/replay.ts";
import { applyTaskMutation } from "../state/state-reducer.ts";
import { __resetState, getState } from "../state/store.ts";
import type { TaskState } from "../state/state.ts";
import { prepareTodoArguments } from "../tool/normalize-params.ts";
import type { TodoParams } from "../tool/types.ts";
import { buildToolResult } from "../tool/response-envelope.ts";
import { SET_WIDGET, type WidgetRequest } from "../../composer-layout/api.ts";
import { createComposerHost } from "../../composer-layout/host.ts";

const theme = { fg: (_: string, text: string) => text, strikethrough: (text: string) => text, bold: (text: string) => text } as Theme;
const empty = (): TaskState => ({ tasks: [], nextId: 1 });
beforeEach(() => __resetState());

function harness(mode: "tui" | "rpc" = "tui") {
  const pi = fakePi();
  const host = createComposerHost();
  let redraws = 0;
  const tui = { requestRender: () => redraws++, terminal: { rows: 40 } } as unknown as TUI;
  pi.events.on(SET_WIDGET, data => {
    const request = data as WidgetRequest;
    host.set(request.key, request.content);
    request.accept();
  });
  const component = host.mount(tui, theme);
  const branch: unknown[] = [];
  const widgets: unknown[] = [];
  const notices: string[] = [];
  const context = (id: string, hasUI = true) =>
    fakeCtx({
      mode,
      hasUI,
      sessionManager: { getSessionId: () => id, getBranch: () => branch },
      ui: {
        theme,
        getToolsExpanded: () => false,
        setWidget: (...args: unknown[]) => widgets.push(args),
        notify: (text: string) => notices.push(text),
      },
    });
  const ctx = context("foreground");
  todo(pi);
  const run = (params: TodoParams, caller: ExtensionContext = ctx) =>
    pi.tools[0]!.execute("call", params, undefined, undefined, {
      ...caller,
      tools: [],
      async executeTool() {
        throw new Error("unexpected nested tool execution");
      },
    });
  const lines = (width = 80) => [...component.render(width)];
  return { pi, ctx, context, run, branch, host, component, lines, widgets, notices, redraws: () => redraws };
}

test("task actions preserve IDs, dependencies, tombstones, metadata, filtering, and reset", () => {
  let state = empty();
  const run = (action: TodoParams["action"], params: Omit<TodoParams, "action"> = {}) => {
    const before = structuredClone(state);
    const result = applyTaskMutation(state, action, params);
    assert.deepEqual(state, before, "reducer does not mutate its input");
    const envelope = buildToolResult(action, params, result.state, result.op);
    state = result.state;
    return envelope;
  };
  assert.equal(
    run("create", { subject: "Prerequisite", metadata: { keep: 1, drop: 2 } }).content[0]?.text,
    "Created #1: Prerequisite (pending)",
  );
  run("create", {
    tasks: [
      { subject: "Dependent", blockedBy: [1] },
      { subject: "Independent", owner: "worker" },
    ],
  });
  assert.deepEqual(
    state.tasks.map(task => task.id),
    [1, 2, 3],
  );
  assert.match(run("get", { id: 1 }).content[0]!.text, /blocks: #2/);
  run("update", { id: 1, status: "in_progress", activeForm: "checking parity", metadata: { drop: null, added: true } });
  assert.deepEqual(state.tasks[0]?.metadata, { keep: 1, added: true });
  run("update", { id: 1, status: "completed" });
  assert.match(run("update", { id: 1, status: "completed" }).content[0]!.text, /^No change:/);
  run("delete", { id: 3 });
  assert.ok(!run("list").content[0]!.text.includes("Independent"));
  assert.match(run("list", { includeDeleted: true }).content[0]!.text, /\[deleted\] #3 Independent/);
  assert.equal(run("list", { status: "completed" }).content[0]!.text, "[completed] #1 Prerequisite");
  assert.equal(run("clear").content[0]!.text, "Cleared 3 tasks");
  assert.deepEqual(state, empty());
});

test("invalid batches, cycles, self-dependencies, transitions, and empty updates do not mutate state", () => {
  const created = applyTaskMutation(empty(), "create", { tasks: [{ subject: "A" }, { subject: "B" }] }).state;
  const dependent = applyTaskMutation(created, "update", { id: 2, addBlockedBy: [1] }).state;
  const invalid: Array<[TodoParams["action"], Omit<TodoParams, "action">, RegExp]> = [
    ["create", { tasks: [{ subject: "Good" }, { subject: " " }] }, /subject required/],
    ["create", { tasks: [{ subject: "Sibling", blockedBy: [4] }, { subject: "Other" }] }, /another item in this batch/],
    ["update", { id: 1, addBlockedBy: [2] }, /cycle/],
    ["update", { id: 1, addBlockedBy: [1] }, /itself/],
    ["update", { id: 1 }, /at least one mutable field/],
    ["get", { id: 99 }, /not found/],
  ];
  for (const [action, params, error] of invalid) {
    const result = applyTaskMutation(dependent, action, params);
    assert.equal(result.state, dependent);
    assert.equal(result.op.kind, "error");
    assert.match(buildToolResult(action, params, result.state, result.op).details.error!, error);
  }
  const deleted = applyTaskMutation(dependent, "delete", { id: 1 }).state;
  assert.equal(applyTaskMutation(deleted, "update", { id: 1, status: "pending" }).op.kind, "error");
  assert.deepEqual(prepareTodoArguments({ action: "create", tasks: '[{"subject":"Encoded"}]' }), {
    action: "create",
    tasks: [{ subject: "Encoded" }],
  });
});

test("replay accepts legacy tool results, prioritizes authoritative entries, and skips corrupt snapshots", () => {
  const snapshot = { action: "create", params: {}, tasks: [{ id: 7, subject: "Existing task", status: "pending" }], nextId: 8 };
  const branch: unknown[] = [{ type: "message", message: { role: "toolResult", toolName: "todo", details: snapshot } }];
  const ctx = { sessionManager: { getBranch: () => branch } };
  assert.equal(replayFromBranch(ctx).tasks[0]?.id, 7);
  branch.unshift({ type: "custom", customType: "rpiv-todo-state", data: { ...snapshot, tasks: [], nextId: 1 } });
  branch.push({ type: "custom", customType: "rpiv-todo-state", data: { tasks: ["corrupt"], nextId: 9 } });
  assert.deepEqual(replayFromBranch(ctx), empty());
});

test("registration, direct execution, persisted nested-call state, events, and /todos stay compatible", async () => {
  const h = harness();
  const changes: TodoSnapshot[] = [];
  h.pi.events.on(CHANGED, data => changes.push(data as TodoSnapshot));
  await h.pi.emit("session_start", {}, h.ctx);
  assert.equal(h.pi.tools[0]?.name, "todo");
  assert.equal(h.pi.commands[0]?.name, "todos");
  assert.equal(h.pi.shortcuts[0]?.[0], "ctrl+shift+t");
  const result = await h.run({ action: "create", subject: "Existing workflow", description: "Details" });
  assert.equal(result.content.find(part => part.type === "text")?.text, "Created #1: Existing workflow (pending)");
  assert.equal(h.pi.entries[0]?.[0], "rpiv-todo-state");
  assert.deepEqual(h.pi.entries[0]?.[1], result.details);
  assert.equal(changes.at(-1)?.sessionId, "foreground");
  assert.match(h.lines().join("\n"), /Existing workflow/);
  assert.equal(h.widgets.length, 0, "owned task view goes through the composite");
  changes.at(-1)!.tasks[0]!.subject = "changed by consumer";
  assert.equal(getState("foreground").tasks[0]?.subject, "Existing workflow");
  const count = changes.length;
  await h.run({ action: "list" });
  await h.run({ action: "update", id: 1, status: "pending" });
  await h.run({ action: "update", id: 99, status: "completed" });
  assert.equal(changes.length, count, "reads, no-ops and failures do not emit changes");
  await h.pi.commands[0]!.options.handler("", h.ctx as never);
  assert.match(h.notices[0]!, /#1 Existing workflow/);
  h.branch.push({ type: "custom", customType: "rpiv-todo-state", data: result.details });
  await h.pi.emit("session_shutdown", {}, h.ctx);
  assert.deepEqual(h.lines(), []);
  await h.pi.emit("session_start", {}, h.ctx);
  assert.match(h.lines().join("\n"), /Existing workflow/);
  await h.pi.emit("session_shutdown", {}, h.ctx);
  h.component.dispose();
});

test("foreground and child sessions stay isolated through mutation, restore, and child shutdown", async () => {
  const h = harness();
  await h.pi.emit("session_start", {}, h.ctx);
  await h.run({ action: "create", subject: "Foreground task" });
  const child = h.context("child", false);
  await h.pi.emit("session_start", {}, child);
  await h.run({ action: "create", subject: "Child task" }, child);
  assert.match(h.lines().join("\n"), /Foreground task/);
  assert.ok(!h.lines().join("\n").includes("Child task"));
  await h.pi.emit("session_shutdown", {}, child);
  assert.match(h.lines().join("\n"), /Foreground task/);
  assert.deepEqual(getState("child"), empty());
  h.branch.push({ type: "custom", customType: "rpiv-todo-state", data: { tasks: [], nextId: 1 } });
  await h.pi.emit("session_tree", {}, h.ctx);
  assert.deepEqual(h.lines(), []);
  await h.pi.emit("session_compact", {}, h.ctx);
  await h.pi.emit("session_shutdown", {}, h.ctx);
  h.component.dispose();
});

test("child factories keep their settings separate from the foreground panel", async () => {
  const h = harness();
  await h.pi.emit("session_start", {}, h.ctx);
  await h.run({ action: "create", subject: "Foreground task" });
  const childPi = fakePi({ settings: { todo: { maxWidgetLines: 0, collapseKey: "off" } } });
  todo(childPi);
  const childCtx = h.context("child", false);
  await childPi.emit("session_start", {}, childCtx);
  assert.equal(childPi.shortcuts.length, 0);
  assert.equal(getMaxWidgetLines(childPi), 0);
  assert.match(h.lines().join("\n"), /Foreground task/);
  assert.equal(getMaxWidgetLines(h.pi), 12);
  await childPi.emit("session_shutdown", {}, childCtx);
  assert.match(h.lines().join("\n"), /Foreground task/);
  await h.pi.emit("session_shutdown", {}, h.ctx);
  h.component.dispose();
});

test("agent start ignores stale contexts and propagates other session errors", async () => {
  const h = harness();
  await h.pi.emit("session_start", {}, h.ctx);
  const stale = { ...h.ctx };
  Object.defineProperty(stale, "sessionManager", {
    configurable: true,
    get() {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    },
  });
  await h.pi.emit("agent_start", {}, stale);
  Object.defineProperty(stale, "sessionManager", {
    get() {
      throw new Error("unexpected session error");
    },
  });
  await assert.rejects(h.pi.emit("agent_start", {}, stale), /unexpected session error/);
  await h.pi.emit("session_shutdown", {}, h.ctx);
  h.component.dispose();
});

test("composite mouse routing collapses the heading, keeps Unicode bounded, and hides completed tasks next turn", async () => {
  const h = harness();
  await h.pi.emit("session_start", {}, h.ctx);
  await h.run({ action: "create", subject: "界界 Emoji 🦀 task with a long subject" });
  for (const line of h.lines(16)) assert.ok(visibleWidth(line) <= 16);
  h.lines();
  const click: TuiMouseEvent = {
    type: "click",
    button: "left",
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 10,
    width: 80,
    height: h.lines().length,
    shift: false,
    alt: false,
    ctrl: false,
  };
  assert.ok(h.component.handleMouse(click)?.handled);
  assert.match(h.lines().join("\n"), /ctrl\+shift\+t to expand/);
  await h.pi.shortcuts[0]![1].handler(h.ctx as never);
  assert.match(h.lines().join("\n"), /Emoji/);
  await h.run({ action: "update", id: 1, status: "in_progress", activeForm: "verifying" });
  await h.run({ action: "update", id: 1, status: "completed" });
  assert.match(h.lines().join("\n"), /1\/1/);
  await h.pi.emit("agent_start", {}, h.ctx);
  assert.deepEqual(h.lines(), []);
  assert.ok(h.redraws() > 0);
  await h.pi.emit("session_shutdown", {}, h.ctx);
  h.component.dispose();
});

test("settings preserve custom guidance, row budgets, and collapse controls; RPC uses plain rows", async () => {
  const disabled = fakePi({ settings: { todo: { maxWidgetLines: 0, collapseKey: "off" } } });
  assert.equal(getMaxWidgetLines(disabled), 0);
  assert.equal(resolveCollapseKey(disabled), "off");
  const pi = fakePi({
    settings: {
      todo: {
        maxWidgetLines: 1,
        collapseKey: "ctr+q",
        guidance: { promptSnippet: "Custom", promptGuidelines: ["Track meaningful milestones"] },
      },
    },
  });
  todo(pi);
  assert.equal(getMaxWidgetLines(pi), 12);
  assert.equal(resolveCollapseKey(pi), "ctrl+shift+t");
  assert.equal(pi.tools[0]?.promptSnippet, "Custom");
  assert.deepEqual(pi.tools[0]?.promptGuidelines, ["Track meaningful milestones"]);
  const h = harness("rpc");
  await h.pi.emit("session_start", {}, h.ctx);
  await h.run({ action: "create", subject: "RPC task" });
  assert.match(JSON.stringify(h.widgets), /RPC task/);
  assert.deepEqual(h.lines(), []);
  await h.pi.emit("session_shutdown", {}, h.ctx);
  h.component.dispose();
});
