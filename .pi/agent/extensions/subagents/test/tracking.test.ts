import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { fakePi } from "../../../../tests/fake-pi.ts";
import { isLive } from "../registry.ts";
import type { TranscriptSource } from "../transcript-view.ts";
import { renderActivity } from "../activity-widget.ts";
import { parseSubagentSettings } from "../config.ts";
import { createSubagentRuntime } from "../run.ts";
import { publishSubagentTracking, requestSubagentTracking } from "../tracking.ts";

const theme = { fg: (_tone: string, text: string) => text, bold: (text: string) => text } as Theme;

test("one-shot requests share the subagent UI and stop controls without consuming child slots", async t => {
  const pi = fakePi();
  const settings = parseSubagentSettings({ subagents: { maxLiveRuns: 1 } }).value;
  let spawns = 0;
  const runtime = createSubagentRuntime({
    settings,
    definitions: new Map(),
    notify() {},
    onError(error) {
      throw error;
    },
    async spawn() {
      spawns++;
      throw new Error("A tracked request does not spawn a child session");
    },
  });
  t.after(() => runtime.shutdown());
  const unpublish = publishSubagentTracking(pi.events, runtime);
  assert.equal(requestSubagentTracking(pi.events)?.track, runtime.track);
  const transcript: TranscriptSource = {
    messages: () => [],
    streaming: () => undefined,
    running: () => true,
    subscribe: () => () => {},
    toolDefinition: () => undefined,
    cwd: "/tmp",
    display: { outputPad: 0, hideThinking: false, codeBlockIndent: "  " },
  };
  const childInput = { label: "Worker", definition: "delegate", task: "Work", cwd: "/tmp", background: true };
  const child = runtime.registry.start(childInput);
  assert.throws(() => runtime.registry.start(childInput), /All 1 subagent slots are occupied/);
  const tracked = runtime.track({
    label: "Goal judge",
    definition: "goal-judge",
    task: "Review the proposal",
    cwd: "/tmp",
    activity: { status: "reviewing", output: [], model: "provider/judge" },
    transcript,
  });
  assert.equal(spawns, 0);
  assert.ok(runtime.registry.stop(child.id));
  await runtime.registry.complete(child.id, child.attempt, { state: "failed", error: "startup cancelled" });
  const replacement = runtime.registry.start(childInput);
  assert.ok(runtime.registry.stop(replacement.id));
  await runtime.registry.complete(replacement.id, replacement.attempt, { state: "failed", error: "startup cancelled" });
  const live = runtime.registry.get(tracked.id);
  assert.ok(live && "session" in live);
  assert.equal(live.session.transcript, transcript);
  const rows = renderActivity(runtime.registry.snapshot().filter(isLive), settings.activityWidget, 120, 6, 0, theme, performance.now());
  assert.match(rows.join("\n"), /Subagents/);
  assert.match(rows.join("\n"), /goal-judge · provider\/judge · Goal judge/);
  tracked.update({ status: "reviewing", output: ["Checking criterion 2"], model: "provider/judge" });
  assert.match(runtime.status(tracked.id, true).text, /Checking criterion 2/);
  await assert.rejects(runtime.message(tracked.id, "Change the verdict", undefined, undefined), /cannot be steered or resumed/);
  assert.equal(runtime.registry.get(tracked.id)?.state, "running");
  assert.ok(runtime.registry.stop(tracked.id));
  assert.equal(tracked.signal.aborted, true);
  tracked.finish({ state: "done", result: "A late verdict" });
  assert.equal(runtime.registry.get(tracked.id)?.state, "stopped");
  assert.equal(runtime.registry.snapshot().filter(isLive).length, 0);

  const completed = runtime.track({
    label: "Goal judge",
    definition: "goal-judge",
    task: "Review",
    cwd: "/tmp",
    activity: { status: "reviewing", output: [], model: "provider/judge" },
    transcript,
  });
  completed.finish({ state: "done", result: "Pass: all material requirements are supported" });
  assert.match(runtime.status(completed.id, true).text, /done/);
  await runtime.registry.released(completed.id);
  const done = runtime.registry.get(completed.id);
  assert.ok(done?.state === "done" && done.retained);
  assert.equal("session" in done, false);
  assert.deepEqual(done.retained.transcript.messages(), transcript.messages());
  assert.throws(() => runtime.registry.resume(completed.id), /cannot be resumed/);
  await assert.rejects(runtime.message(completed.id, "Review again", undefined, undefined), /cannot be steered or resumed/);
  assert.equal(spawns, 0);
  unpublish();
  assert.equal(requestSubagentTracking(pi.events), undefined);
  await runtime.shutdown();
  assert.throws(
    () =>
      runtime.track({
        label: "Late review",
        definition: "goal-judge",
        task: "Review",
        cwd: "/tmp",
        activity: { status: "reviewing", output: [] },
        transcript,
      }),
    /registry is closed/,
  );
});
