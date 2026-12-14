import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { createReviewDelivery, DeliveryRejected } from "../delivery.ts";

type Assistant = Extract<MessageEndEvent["message"], { role: "assistant" }>;
const text = (value: string) => ({ type: "text" as const, text: value });
const user = (content: Extract<MessageEndEvent["message"], { role: "user" }>["content"]) => ({
  role: "user" as const,
  timestamp: 0,
  content,
});
const assistant = (content: Assistant["content"], stopReason: Assistant["stopReason"] = "stop"): Assistant => ({
  role: "assistant",
  api: "openai-completions",
  provider: "openai",
  model: "test",
  timestamp: 0,
  stopReason,
  content,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});
const submission = (id: string) => ({
  message: { id, kind: "ask" as const, title: "Question", target: "Document" },
  prompt: `Pi review question [${id}]`,
});

function harness() {
  const flags = { idle: true, hasModel: true, throwOnSend: false };
  const sends: string[] = [];
  const deferred = new Set<() => void>();
  const timeouts = new Map<() => void, number>();
  const delivery = createReviewDelivery(
    {
      isIdle: () => flags.idle,
      hasModel: () => flags.hasModel,
      sendPrompt: prompt => {
        if (flags.throwOnSend) throw new Error("Cannot send");
        sends.push(prompt);
      },
    },
    {
      defer: run => {
        deferred.add(run);
        return () => {
          deferred.delete(run);
        };
      },
      after: (ms, run) => {
        timeouts.set(run, ms);
        return () => {
          timeouts.delete(run);
        };
      },
    },
  );
  function flush() {
    for (const run of [...deferred]) {
      deferred.delete(run);
      run();
    }
  }
  const submit = (id: string) => delivery.submit(() => submission(id));
  const busy = () => assert.throws(() => submit("second"), { name: "Error", reason: "busy" });
  return { flags, sends, deferred, timeouts, delivery, flush, submit, busy };
}

test("admits one delivery and defers idle checks until after settled handlers", () => {
  const { flags, sends, deferred, timeouts, delivery, flush, submit, busy } = harness();
  flags.idle = false;
  assert.equal(submit("first").state, "queued");
  busy();
  flush();
  assert.deepEqual(sends, []);
  assert.equal(timeouts.size, 0);

  flags.idle = true;
  delivery.agentSettled(false);
  delivery.agentSettled(false);
  assert.equal(deferred.size, 1);
  flags.idle = false;
  flush();
  assert.deepEqual(sends, []);
  assert.equal(delivery.latest()?.state, "queued");

  flags.idle = true;
  delivery.agentSettled(false);
  flush();
  assert.deepEqual(sends, [submission("first").prompt]);
  assert.deepEqual([...timeouts.values()], [30_000]);
  assert.equal(delivery.latest()?.state, "queued");
  busy();
  delivery.messageEnded(user(sends[0]!));
  assert.equal(delivery.latest()?.state, "running");
  assert.equal(timeouts.size, 0);
  busy();
});

test("matches the user marker and records the latest nonempty stopped reply at settle", () => {
  const { delivery, flush, submit, sends } = harness();
  const outcomes: string[] = [];
  const queued = delivery.submit(() => ({
    ...submission("first"),
    onFinish: state => {
      outcomes.push(state);
    },
  }));
  flush();
  delivery.messageEnded(user("Other prompt [old]"));
  delivery.messageEnded(assistant([text("Unrelated answer")]));
  delivery.agentSettled(false);
  assert.deepEqual(delivery.messages(), [queued]);
  delivery.messageEnded(user([{ type: "image", data: "[old]", mimeType: "image/png" }, text(sends[0]!)]));
  delivery.messageEnded(assistant([text("First reply")]));
  const long = "x".repeat(16_500);
  delivery.messageEnded(assistant([text("  Latest"), { type: "thinking", thinking: "private thinking" }, text(long)]));
  delivery.messageEnded(assistant([text("Not final")], "toolUse"));
  delivery.messageEnded(assistant([text("   ")]));
  assert.deepEqual(delivery.messages(), [{ ...queued, state: "running" }]);
  delivery.agentSettled(false);
  delivery.agentSettled(true);
  assert.deepEqual(delivery.messages(), [{ ...queued, state: "answered", reply: `Latest\n${long}`.slice(0, 16_000) }]);
  assert.deepEqual(outcomes, ["answered"]);
  assert.equal(submit("next").state, "queued");
});

test("handles no model, send failure, and an unacknowledged launch", () => {
  const { flags, delivery, flush, submit, timeouts } = harness();
  flags.hasModel = false;
  assert.throws(
    () => submit("reject"),
    (error: Error) => error instanceof DeliveryRejected && error.reason === "no-model",
  );
  assert.deepEqual(delivery.messages(), []);
  flags.hasModel = true;
  const noModel = submit("no-model");
  flags.hasModel = false;
  flush();
  assert.deepEqual(delivery.latest(), { ...noModel, state: "failed", reply: "No model is selected in Pi." });
  flags.hasModel = true;
  flags.throwOnSend = true;
  const sendFailure = submit("throw");
  flush();
  assert.equal(timeouts.size, 0);
  assert.deepEqual(delivery.latest(), { ...sendFailure, state: "failed", reply: "Pi could not accept the request. Check the terminal." });
  flags.throwOnSend = false;
  const pending = submit("timeout");
  flush();
  const expire = [...timeouts.keys()][0]!;
  expire();
  assert.equal(timeouts.size, 0);
  assert.deepEqual(delivery.latest(), { ...pending, state: "failed", reply: "Pi did not start the request. Check the terminal." });
  const next = submit("next");
  flush();
  expire();
  delivery.messageEnded(user("[timeout]"));
  assert.deepEqual(delivery.latest(), next);
});

test("reports stopped and textless runs and settles a submission only once", () => {
  const { delivery, flush } = harness();
  const finished: string[] = [];
  for (const aborted of [true, false]) {
    const id = String(aborted);
    const queued = delivery.submit(() => ({
      ...submission(id),
      onFinish: state => {
        finished.push(state);
        return "Refresh to recover.";
      },
    }));
    flush();
    delivery.messageEnded(user(`[${id}]`));
    if (aborted) delivery.messageEnded(assistant([text("Reply before abort")]));
    delivery.agentSettled(aborted);
    delivery.agentSettled(false);
    const reply = aborted ? "The Pi run was stopped." : "Pi finished without a text reply. Check the terminal.";
    assert.deepEqual(delivery.latest(), { ...queued, state: "failed", reply: `${reply} Refresh to recover.` });
  }
  assert.deepEqual(finished, ["failed", "failed"]);
});

test("disposal cancels deferred launch and timeout without finishing held drafts", () => {
  const queued = harness();
  queued.submit("queued");
  queued.delivery.dispose();
  assert.equal(queued.deferred.size, 0);
  queued.delivery.agentSettled(false);
  queued.flush();
  assert.deepEqual(queued.sends, []);

  const launched = harness();
  launched.delivery.submit(() => ({ ...submission("old"), onFinish: () => assert.fail("disposal must not finish a submission") }));
  launched.flush();
  const expire = [...launched.timeouts.keys()][0]!;
  launched.delivery.dispose();
  assert.equal(launched.timeouts.size, 0);
  expire();
  launched.delivery.messageEnded(user("[old]"));
  launched.delivery.agentSettled(false);
  assert.deepEqual(launched.delivery.messages(), []);
  assert.throws(() => launched.submit("new"), /session has ended/);
});

test("keeps the latest 20 messages in send order without evicting on rejection", () => {
  const { delivery, flags, submit, flush } = harness();
  flags.throwOnSend = true;
  for (let i = 0; i < 21; i++) {
    submit(`${i}`);
    flush();
  }
  assert.deepEqual(
    delivery.messages().map(message => message.id),
    Array.from({ length: 20 }, (_, i) => `${i + 1}`),
  );
  flags.hasModel = false;
  assert.throws(() => submit("reject"), /Select a model/);
  assert.equal(delivery.messages()[0]?.id, "1");
});
