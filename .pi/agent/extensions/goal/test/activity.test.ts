import assert from "node:assert/strict";
import test from "node:test";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { fakePi } from "../../../../tests/fake-pi.ts";
import { COLLECT, type CollectProviders } from "../../work-dock/api.ts";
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

test("only current live subagent rows block reminders, not unrelated providers", () => {
  const pi = fakePi();
  assert.equal(hasRunningWork(pi), false);
  const off = pi.events.on(COLLECT, request =>
    (request as CollectProviders).add({
      id: "subagents",
      singular: "subagent",
      plural: "subagents",
      snapshot: () => [{ id: "r", label: "Worker", status: "waiting" }],
      subscribe: () => () => {},
    }),
  );
  assert.equal(hasRunningWork(pi), true);
  off();
  pi.events.on(COLLECT, request =>
    (request as CollectProviders).add({
      id: "other",
      singular: "item",
      plural: "items",
      snapshot: () => [{ id: "other", label: "Other", status: "running" }],
      subscribe: () => () => {},
    }),
  );
  assert.equal(hasRunningWork(pi), false);
});
