import assert from "node:assert/strict";
import test from "node:test";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { fakePi } from "../../../../tests/fake-pi.ts";
import { publishSubagentRuns, type LiveSubagentRun } from "../../lib/subagent-runs.ts";
import { hasRunningWork, openTodos } from "../activity.ts";

const task = { id: 1, subject: "Verify the fix", status: "pending" };
const entry = (data: unknown): SessionEntry => ({
  type: "custom",
  customType: "rpiv-todo-state",
  data,
  id: "todo",
  parentId: null,
  timestamp: "",
});
const result = (data: JsonValue): SessionEntry => ({
  type: "message",
  id: "result",
  parentId: null,
  timestamp: "",
  message: { role: "toolResult", toolName: "todo", toolCallId: "call", content: [], details: data, isError: false, timestamp: 0 },
});

test("TODO replay uses authoritative snapshots, including calls made through codemode", () => {
  const pending = {
    tasks: [
      task,
      { ...task, id: 2, status: "in_progress" },
      { ...task, id: 3, status: "completed" },
      { ...task, id: 4, status: "deleted" },
    ],
    nextId: 5,
  };
  assert.deepEqual(
    openTodos([entry(pending)]).map(task => task.id),
    [1, 2],
  );
  assert.equal(openTodos([entry(pending), result({ tasks: [], nextId: 5 })]).length, 2);
  assert.deepEqual(openTodos([entry(pending), entry({ tasks: [], nextId: 5 })]), []);
  assert.equal(openTodos([result(pending)]).length, 2);
  assert.equal(openTodos([entry(pending), entry({ tasks: ["truncated"], nextId: 5 })]).length, 2);
});

for (const status of ["running", "terminating", "terminate_timeout", "exited", "failed", "killed"])
  test(`process status ${status} gates reminders only while live`, () => {
    const pi = fakePi();
    pi.events.on("processes:request:list", request =>
      (request as { reply(value: unknown): void }).reply([{ id: "p", name: "Test", status }]),
    );
    assert.equal(hasRunningWork(pi), ["running", "terminating", "terminate_timeout"].includes(status));
  });

test("live subagent runs block reminders without a dock bridge", () => {
  const pi = fakePi();
  assert.equal(hasRunningWork(pi), false);
  let runs: readonly LiveSubagentRun[] = [];
  const off = publishSubagentRuns(pi.events, {
    snapshot: () => runs,
    subscribe: () => () => {},
    inspect() {},
    stop: () => false,
  });
  assert.equal(hasRunningWork(pi), false);
  for (const state of ["starting", "running", "waiting"] as const) {
    runs = [{ id: "r", label: "Worker", state }];
    assert.equal(hasRunningWork(pi), true);
  }
  runs = [];
  assert.equal(hasRunningWork(pi), false);
  runs = [{ id: "r", label: "Worker", state: "running" }];
  off();
  assert.equal(hasRunningWork(pi), false);
});
