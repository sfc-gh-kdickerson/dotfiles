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
const rows = (children: readonly DockWidget[], parts: readonly (readonly string[])[]) =>
  layoutDock(children, parts).flatMap(segment => segment.rows);

test("groups go reference, activity, then the turn group, with one gap between groups", () => {
  const children = [summary, activity, {}, queue, activity];
  const parts = [["Usage", ""], ["Agents", "╰ demo", ""], ["", "PR #1"], ["↳ 1 queued"], ["Processes", "╰ dev"]];
  assert.deepEqual(rows(children, parts), ["PR #1", "", "Agents", "╰ demo", "", "Processes", "╰ dev", "", "Usage", "↳ 1 queued"]);
});

test("goal precedes reference widgets regardless of registration order", () => {
  const goal = { [dockGoal]: true } as const;
  const reference = {};
  const working = { [dockWorking]: true } as const;
  const content = new Map<DockWidget, string[]>([
    [goal, ["Goal", "╰ demo"]],
    [reference, ["PR #1"]],
    [activity, ["Processes", "╰ tests"]],
    [summary, ["Usage"]],
    [working, ["working"]],
    [queue, ["↳ 1 queued"]],
  ]);
  for (const children of [
    [reference, activity, goal, queue, working, summary],
    [goal, summary, activity, working, reference, queue],
  ]) {
    const parts = children.map(child => content.get(child)!);
    const segments = layoutDock(children, parts);
    assert.deepEqual(
      segments.flatMap(segment => segment.rows),
      ["Goal", "╰ demo", "PR #1", "", "Processes", "╰ tests", "", "Usage", "working", "↳ 1 queued"],
    );
    assert.equal(segments.find(segment => segment.rows[0] === "Goal")?.source, children.indexOf(goal));
    assert.equal(segments.find(segment => segment.rows[0] === "PR #1")?.source, children.indexOf(reference));
    const hidden = parts.map((part, index) => (children[index] === goal ? [] : part));
    assert.deepEqual(rows(children, hidden), ["PR #1", "", "Processes", "╰ tests", "", "Usage", "working", "↳ 1 queued"]);
  }
});

test("the live working widget stays above queued input regardless of registration order", () => {
  const working = { [dockWorking]: true } as const;
  for (const children of [
    [working, queue, {}, activity, summary],
    [summary, activity, {}, queue, working],
  ]) {
    const parts = children.map(child =>
      child === working
        ? ["working", "╰ preview"]
        : child === queue
          ? ["↳ 1 queued"]
          : child === activity
            ? ["Agents"]
            : child === summary
              ? ["Usage"]
              : ["PR #1"],
    );
    const segments = layoutDock(children, parts);
    assert.deepEqual(
      segments.flatMap(segment => segment.rows),
      ["PR #1", "", "Agents", "", "Usage", "working", "╰ preview", "↳ 1 queued"],
    );
    assert.equal(segments.find(segment => segment.rows[0] === "working")?.source, children.indexOf(working));
  }
});

test("empty children add no rows, and adjacent reference widgets share a group", () => {
  assert.deepEqual(rows([], []), []);
  assert.deepEqual(rows([{}], [[]]), []);
  assert.deepEqual(
    rows(
      [{}, {}],
      [
        ["PR #1", ""],
        ["", "Stock"],
      ],
    ),
    ["PR #1", "Stock"],
  );
});

test("blank-only widgets keep their rows and sit first without gaps", () => {
  const hold = ["", ""];
  assert.deepEqual(rows([{}, {}], [["Stock"], hold]), [...hold, "Stock"]);
});

test("internal breaks survive trimming, and segments map rows back to their widgets", () => {
  const segments = layoutDock([{}, activity], [["Title", "", "Body", ""], ["Agents"]]);
  assert.deepEqual(segments, [
    { source: 0, rows: ["Title", "", "Body"] },
    { source: "gap", rows: [""] },
    { source: 1, rows: ["Agents"] },
  ]);
});

test("the header fill row becomes the screen's spare rows and vanishes once the frame is full", () => {
  assert.deepEqual(expandFill(["header", HEADER_FILL, "editor"], 5), ["header", "", "", "", "editor"]);
  assert.deepEqual(expandFill(["header", HEADER_FILL, "a", "b", "c"], 3), ["header", "a", "b", "c"]);
  const plain = ["a", "b"];
  assert.equal(expandFill(plain, 10), plain);
});
