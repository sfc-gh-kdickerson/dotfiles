import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { parseColor, styleText, visibleWidth } from "@earendil-works/pi-tui";
import { mountProcessActivity, renderProcessActivity, type ActivityProcess } from "../process-activity.ts";

const dot = "\u{F09DE}";
const theme = {
  fg: (_tone: string, text: string) => text,
  style: (text: string, options: Parameters<typeof styleText>[1]) => styleText(text, options, "truecolor"),
  colors: { success: parseColor("#a6e3a1"), userMessageBg: parseColor("#181825") },
} as unknown as Theme;
const now = 1_000_000;
const lines: Record<string, string> = { dev: "Listening on http://localhost:3000", build: "error: cannot find module 'x'" };
const draw = (processes: readonly ActivityProcess[], width = 80, at = now) =>
  renderProcessActivity(processes, id => lines[id], width, at, theme).map(stripVTControlCharacters);

test("running processes show elapsed time and their latest output line", () => {
  assert.deepEqual(draw([{ id: "dev", name: "dev-server", status: "running", startTime: now - 134_000 }]), [
    "Processes",
    `╰ ${dot} dev-server · 2m 14s · Listening on http://localhost:3000`,
  ]);
});

test("only live processes show; finished, failed, and stopped ones leave at once", () => {
  const processes: ActivityProcess[] = [
    { id: "build", name: "build", status: "exited", startTime: now - 9_000 },
    { id: "dev", name: "dev-server", status: "running", startTime: now - 5_000 },
    { id: "lint", name: "lint", status: "exited", startTime: now - 3_000 },
    { id: "watch", name: "watcher", status: "killed", startTime: now - 3_000 },
    { id: "slow", name: "slow-stop", status: "terminating", startTime: now - 2_000 },
  ];
  assert.deepEqual(draw(processes), [
    "Processes",
    `│ ${dot} dev-server · 5s · Listening on http://localhost:3000`,
    "╰ ◌ slow-stop · stopping · 2s",
  ]);
  assert.deepEqual(draw(processes.filter(({ status }) => status === "exited")), []);
});

test("overflow collapses and narrow widths shed output before the name", () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, name: `job-${i}`, status: "running", startTime: now - i * 1000 }));
  const rows = draw(many);
  assert.equal(rows.length, 5);
  assert.equal(rows.at(-1), "╰ +2 more");
  const narrow = draw([{ id: "dev", name: "dev-server", status: "running", startTime: now - 1000 }], 24);
  assert.deepEqual(narrow, ["Processes", `╰ ${dot} dev-server · 1s`]);
  for (const row of draw([{ id: "dev", name: "a-really-long-process-name", status: "terminating", startTime: now }], 20)) {
    assert.ok(visibleWidth(row) <= 20, row);
  }
});

test("the rail stays within the given height", () => {
  const many = ["a", "b", "c", "d"].map(id => ({ id, name: id, status: "running", startTime: now - 1000 }) as ActivityProcess);
  const rail = (height: number) => renderProcessActivity(many, () => undefined, 80, now, theme, 4, height);
  assert.equal(rail(3).length, 3);
  assert.equal(rail(4).length, 4);
  assert.equal(rail(6).length, 5);
  assert.equal(rail(Number.POSITIVE_INFINITY).length, 5);
  assert.deepEqual(rail(0), []);
});

test("only the fixed-width running dot changes brightness over the pulse", () => {
  const processes = [
    { id: "dev", name: "dev-server", status: "running" },
    { id: "stop", name: "stopping-server", status: "terminating" },
  ];
  const frame = (at: number) => renderProcessActivity(processes, () => undefined, 80, at, theme);
  const peak = frame(now);
  const trough = frame(now + 1250);
  assert.ok(peak[1] && trough[1]);
  assert.match(peak[1], /\x1b\[38;2;166;227;161m/);
  assert.match(trough[1], /\x1b\[38;2;101;134;104m/);
  assert.deepEqual(peak, frame(now + 2500));
  assert.deepEqual(peak.map(stripVTControlCharacters), trough.map(stripVTControlCharacters));
  assert.equal(peak[2], trough[2]);
  assert.equal(visibleWidth(dot), 1);
});

test("the pulse repaints without fetching output and stops when the process leaves", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let renders = 0;
  let outputRequests = 0;
  let onChange: (() => void) | undefined;
  const process = { id: "dev", name: "dev-server", status: "running" };
  let processes: ActivityProcess[] = [process];
  const events = {
    on: () => () => {},
    emit(event: string) {
      if (event === "processes:request:combined_output") outputRequests++;
    },
  } as ExtensionAPI["events"];
  const ctx = {
    ui: {
      setWidget(_key: string, widget?: (tui: { requestRender(): void }, theme: Theme) => unknown) {
        widget?.({ requestRender: () => renders++ }, theme);
      },
    },
  } as unknown as ExtensionContext;
  const stop = mountProcessActivity(
    events,
    ctx,
    {
      list: () => processes,
      find: id => processes.find(process => process.id === id),
      subscribe(listener) {
        onChange = listener;
        return () => {
          onChange = undefined;
        };
      },
    },
    3,
  );
  try {
    const mounted = renders;
    t.mock.timers.tick(50);
    assert.equal(renders, mounted + 1);
    assert.equal(outputRequests, 1);

    processes = [{ ...process, status: "terminating" }];
    onChange?.();
    const stopping = renders;
    t.mock.timers.tick(50);
    assert.equal(renders, stopping);
    t.mock.timers.tick(950);
    assert.equal(renders, stopping + 1);

    processes = [];
    onChange?.();
    const ended = renders;
    t.mock.timers.tick(2500);
    assert.equal(renders, ended);

    processes = [process];
    onChange?.();
  } finally {
    stop();
  }
  const disposed = renders;
  t.mock.timers.tick(2500);
  assert.equal(renders, disposed);
});
