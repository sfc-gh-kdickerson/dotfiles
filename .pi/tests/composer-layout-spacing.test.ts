import assert from "node:assert/strict";
import { test } from "node:test";
import { layoutDock } from "../agent/extensions/composer-layout/dock-spacing.ts";
import { expandFill, HEADER_FILL } from "../agent/extensions/composer-layout/header-fill.ts";
import {
  dockActivity,
  dockGoal,
  dockQueue,
  dockTurnSummary,
  dockWorking,
  type DockWidget,
} from "../agent/extensions/composer-layout/roles.ts";

const activity = { [dockActivity]: true } as const;
const summary = { [dockTurnSummary]: true } as const;
const queue = { [dockQueue]: true } as const;
const spacer: DockWidget = {};

const rows = (children: readonly DockWidget[], parts: readonly (readonly string[])[], working: readonly string[] = [], statusGap = false) =>
  layoutDock(children, parts, working, statusGap).flatMap(segment => segment.rows);

test("groups go reference, activity, then the turn group, with one gap between groups", () => {
  const children = [spacer, summary, activity, {}, queue, activity];
  const parts = [[""], ["Usage", ""], ["Agents", "╰ demo", ""], ["", "PR #1"], ["↳ 1 queued"], ["Processes", "╰ dev"]];
  assert.deepEqual(rows(children, parts), ["", "PR #1", "", "Agents", "╰ demo", "", "Processes", "╰ dev", "", "Usage", "↳ 1 queued"]);
});

test("goal stays above TODOs regardless of registration order, preserving other dock groups", () => {
  const goal = { [dockGoal]: true } as const;
  const todo = {};
  const working = { [dockWorking]: true } as const;
  const content = new Map<DockWidget, string[]>([
    [spacer, [""]],
    [goal, ["Goal", "╰ demo"]],
    [todo, ["Todos", "#18 pending"]],
    [activity, ["Processes", "╰ tests"]],
    [summary, ["Usage"]],
    [working, ["working"]],
    [queue, ["↳ 1 queued"]],
  ]);
  for (const children of [
    [spacer, todo, activity, goal, queue, working, summary],
    [spacer, goal, summary, activity, working, todo, queue],
  ]) {
    const parts = children.map(child => content.get(child)!);
    const segments = layoutDock(children, parts, [], false);
    assert.deepEqual(
      segments.flatMap(segment => segment.rows),
      ["", "Goal", "╰ demo", "Todos", "#18 pending", "", "Processes", "╰ tests", "", "Usage", "working", "↳ 1 queued"],
    );
    assert.equal(segments.find(segment => segment.rows[0] === "Goal")?.source, children.indexOf(goal));
    assert.equal(segments.find(segment => segment.rows[0] === "Todos")?.source, children.indexOf(todo));
    const hidden = parts.map((part, index) => (children[index] === goal ? [] : part));
    assert.deepEqual(rows(children, hidden), [
      "",
      "Todos",
      "#18 pending",
      "",
      "Processes",
      "╰ tests",
      "",
      "Usage",
      "working",
      "↳ 1 queued",
    ]);
  }
});

test("the working line takes the summary slot, flush-left, between activity and queued input", () => {
  const children = [spacer, activity, queue];
  const parts = [[""], ["Agents", "╰ demo"], ["↳ 1 queued"]];
  assert.deepEqual(rows(children, parts, ["", " \x1b[36m⠧\x1b[0m 2.0s", ""]), [
    "",
    "Agents",
    "╰ demo",
    "",
    "\x1b[36m⠧\x1b[0m 2.0s",
    "↳ 1 queued",
  ]);
  assert.deepEqual(rows(children, parts, [" ⠧ 2.0s"]).slice(-2), ["⠧ 2.0s", "↳ 1 queued"]);
  assert.deepEqual(rows([spacer], [[""]], [" ⠧ 2.0s"]), ["", "⠧ 2.0s"]);
});

test("the live working widget stays below other widgets and above queued input regardless of registration order", () => {
  const working = { [dockWorking]: true } as const;
  for (const children of [
    [spacer, working, queue, {}, activity, summary],
    [spacer, summary, activity, {}, queue, working],
  ]) {
    const parts = children.map(child =>
      child === spacer
        ? [""]
        : child === working
          ? ["working", "╰ preview"]
          : child === queue
            ? ["↳ 1 queued"]
            : child === activity
              ? ["Agents"]
              : child === summary
                ? ["Usage"]
                : ["PR #1"],
    );
    const segments = layoutDock(children, parts, [], false);
    assert.deepEqual(
      segments.flatMap(segment => segment.rows),
      ["", "PR #1", "", "Agents", "", "Usage", "working", "╰ preview", "↳ 1 queued"],
    );
    assert.equal(segments.find(segment => segment.rows[0] === "working")?.source, children.indexOf(working));
  }
});

test("one separator on top, reusing a blank row the status area ends with", () => {
  assert.deepEqual(rows([spacer, {}], [[], ["Stock"]]), ["", "Stock"]);
  assert.deepEqual(rows([spacer, {}], [[""], ["Stock"]], [], true), ["Stock"]);
  assert.deepEqual(rows([spacer, {}], [[""], []]), [""]);
  assert.deepEqual(rows([spacer, {}, {}], [[""], ["PR #1", ""], ["", "Stock"]]), ["", "PR #1", "Stock"]);
});

test("blank-only widgets keep their rows and sit first without gaps", () => {
  const hold = ["", ""];
  assert.deepEqual(rows([spacer, {}, {}], [[""], ["Stock"], hold]), ["", ...hold, "Stock"]);
});

test("internal breaks survive trimming, and segments map rows back to their widgets", () => {
  const segments = layoutDock([spacer, {}, activity], [[""], ["Title", "", "Body", ""], ["Agents"]], [], false);
  assert.deepEqual(segments, [
    { source: 0, rows: [""] },
    { source: 1, rows: ["Title", "", "Body"] },
    { source: "gap", rows: [""] },
    { source: 2, rows: ["Agents"] },
  ]);
});

test("the header fill row becomes the screen's spare rows and vanishes once the frame is full", () => {
  assert.deepEqual(expandFill(["header", HEADER_FILL, "editor"], 5), ["header", "", "", "", "editor"]);
  assert.deepEqual(expandFill(["header", HEADER_FILL, "a", "b", "c"], 3), ["header", "a", "b", "c"]);
  const plain = ["a", "b"];
  assert.equal(expandFill(plain, 10), plain);
});
