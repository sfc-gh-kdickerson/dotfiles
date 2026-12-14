import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderProcessNotification, type ProcessNotification } from "../process-notice.ts";

const theme = { fg: (_color: string, text: string) => text } as Theme;
const notice: ProcessNotification = {
  kind: "success",
  processId: "proc_123",
  processName: "\x1b[31mdev server\x1b[0m",
  command: "npm run dev",
  summary: 'Process "dev server" succeeded after 12s.',
  attention: "turn",
  endReason: "exit",
};
const render = (overrides: Partial<ProcessNotification> = {}, expanded = false, width = 80) =>
  renderProcessNotification(
    {
      role: "custom",
      customType: "ad-process:notification",
      display: true,
      timestamp: 0,
      content: notice.summary,
      details: { ...notice, ...overrides },
    },
    { expanded, outputPad: 1, keyText: () => "", keyHint: () => "" },
    theme,
  )?.render(width);

test("process completion uses the subagent heading pattern in both expansion states", () => {
  assert.deepEqual(render(), [" ▸ process · done · dev server · 12s"]);
  assert.deepEqual(render({}, true), [
    " ▾ process · done · dev server · 12s",
    " │ Process ID: proc_123",
    " │ turn · exit",
    " ╰ npm run dev",
  ]);
  const narrow = render({ kind: "crash", processName: "非常に長いプロセス", exitCode: 1 }, false, 25)?.[0] ?? "";
  assert.match(narrow, /▸ process · failed/);
  assert.ok(visibleWidth(narrow) <= 25);
  const expandedFailure = render({ kind: "crash", exitCode: 1, command: "非常に長いコマンド" }, true, 18) ?? [];
  assert.ok(expandedFailure.every(line => visibleWidth(line) <= 18));
  assert.match(expandedFailure[1] ?? "", /^ │ Process ID:/);
  assert.match(expandedFailure.at(-1) ?? "", /^ ╰ /);
  assert.deepEqual(render({ attention: "", endReason: undefined, command: "" }, true)?.slice(1), [" ╰ Process ID: proc_123"]);
});

test("process headings retain failure, stop and watch details", () => {
  assert.deepEqual(render({ kind: "failure", exitCode: 2 }), [" ▸ process · failed · dev server · exit 2"]);
  assert.deepEqual(render({ kind: "killed", signal: { name: "SIGTERM" } }), [" ▸ process · stopped · dev server · SIGTERM"]);
  assert.deepEqual(render({ kind: "log_match", logMatch: { stream: "stdout", mode: "literal", pattern: "ready", line: "App ready" } }), [
    " ▸ process · log match · dev server · stdout: App ready",
  ]);
  assert.deepEqual(render({ kind: "log_match_suppressed", processName: "log watches", summary: "2 notifications suppressed" }), [
    " ▸ process · log matches suppressed · log watches · 2 notifications suppressed",
  ]);
});
