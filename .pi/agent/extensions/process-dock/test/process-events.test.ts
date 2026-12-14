import assert from "node:assert/strict";
import { test } from "node:test";
import { defaults } from "../../lib/settings.ts";
import { workDockSettings } from "../../lib/work-dock-settings.ts";
import { decodeOutputChange, decodeProcesses } from "../../lib/process-events.ts";

test("process lists keep well-formed entries and drop bad optional fields", () => {
  assert.equal(decodeProcesses({ id: "x" }), undefined);
  assert.deepEqual(
    decodeProcesses([{ id: "a", name: "dev", status: "running", pid: 7, cwd: 3, exitCode: null }, { id: "b", status: "running" }, null]),
    [
      {
        id: "a",
        name: "dev",
        status: "running",
        pid: 7,
        startTime: undefined,
        endTime: undefined,
        command: undefined,
        cwd: undefined,
        exitCode: null,
      },
    ],
  );
});

test("output changes decode their id and appended lines", () => {
  assert.deepEqual(
    decodeOutputChange({
      id: "a",
      appendedText: [
        { text: "hi", type: "stdout" },
        { text: 1, type: "stdout" },
      ],
    }),
    {
      id: "a",
      appended: [{ text: "hi", type: "stdout" }],
    },
  );
  assert.equal(decodeOutputChange({ appendedText: [] }), undefined);
});

test("work dock defaults match the built-in limits", () => {
  assert.deepEqual(defaults(workDockSettings), { maxRows: 5, processes: { enabled: true, maxRows: 3, tailLines: 500 } });
});
