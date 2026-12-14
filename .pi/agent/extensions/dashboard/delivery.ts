import type { MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { textOf } from "../lib/text.ts";

type MessageSummary = { id: string; kind: "ask" | "review"; title: string; target: string };
type Outcome = { state: "answered" | "failed"; reply: string };
type Message = MessageSummary & ({ state: "queued" | "running" } | Outcome);
type Submission = {
  message: MessageSummary;
  prompt: string;
  // Settle any held drafts and optionally add a Refresh hint on failure.
  onFinish?: (state: Outcome["state"]) => string | void;
};
type Flight = { submission: Submission } & (
  { phase: "queued" } | { phase: "launching"; cancelTimeout: () => void } | { phase: "running"; reply?: string }
);
export type DeliveryPort = {
  isIdle: () => boolean;
  hasModel: () => boolean;
  sendPrompt: (prompt: string) => void;
  onChange?: () => void;
};
export type ReviewDelivery = ReturnType<typeof createReviewDelivery>;

const launchTimeoutMs = 30_000;
const historyLimit = 20;
const replyLimit = 16_000;
const timers = {
  defer(run: () => void) {
    const handle = setImmediate(run);
    return () => clearImmediate(handle);
  },
  after(ms: number, run: () => void) {
    const handle = setTimeout(run, ms);
    handle.unref();
    return () => clearTimeout(handle);
  },
};

export class DeliveryRejected extends Error {
  readonly reason: "busy" | "no-model";
  constructor(reason: DeliveryRejected["reason"], message: string) {
    super(message);
    this.reason = reason;
  }
}

const inFlightMessage = (flight: Flight): Message => ({
  ...flight.submission.message,
  state: flight.phase === "running" ? "running" : "queued",
});

export function createReviewDelivery(port: DeliveryPort, schedule = timers) {
  const history: (MessageSummary & Outcome)[] = [];
  let flight: Flight | undefined;
  let cancelPump: (() => void) | undefined;
  let disposed = false;

  function finish(outcome: Outcome) {
    if (!flight) return;
    const { submission } = flight;
    if (flight.phase === "launching") flight.cancelTimeout();
    flight = undefined;
    const hint = submission.onFinish?.(outcome.state);
    const reply = outcome.state === "failed" && hint ? `${outcome.reply} ${hint}` : outcome.reply;
    history.push({ ...submission.message, state: outcome.state, reply });
    port.onChange?.();
  }
  const fail = (reply: string) => finish({ state: "failed", reply });

  function pump() {
    if (flight?.phase !== "queued" || !port.isIdle()) return;
    if (!port.hasModel()) {
      fail("No model is selected in Pi.");
      return;
    }
    const { submission } = flight;
    // Pi may handle or reject input without emitting the correlated user message.
    const launching: Flight = {
      phase: "launching",
      submission,
      cancelTimeout: schedule.after(launchTimeoutMs, () => {
        if (flight === launching) fail("Pi did not start the request. Check the terminal.");
      }),
    };
    flight = launching;
    try {
      port.sendPrompt(submission.prompt);
    } catch {
      if (flight === launching) fail("Pi could not accept the request. Check the terminal.");
    }
  }
  function deferPump() {
    if (flight?.phase !== "queued" || cancelPump) return;
    // Yield to Pi's settled handlers (including the composer queue), then check whether Pi is still idle.
    cancelPump = schedule.defer(() => {
      cancelPump = undefined;
      pump();
    });
  }

  return {
    submit(prepare: () => Submission): Message {
      if (disposed) throw new Error("This Pi session has ended.");
      if (flight) throw new DeliveryRejected("busy", "A review message is already queued or running. Wait for its reply.");
      const submission = prepare();
      if (!port.hasModel()) throw new DeliveryRejected("no-model", "Select a model in Pi before sending a review.");
      if (history.length >= historyLimit) history.shift();
      const queued = (flight = { phase: "queued", submission });
      deferPump();
      port.onChange?.();
      return inFlightMessage(queued);
    },
    messageEnded(message: MessageEndEvent["message"]) {
      if (
        flight?.phase === "launching" &&
        message.role === "user" &&
        textOf(message.content, "\n").includes(`[${flight.submission.message.id}]`)
      ) {
        flight.cancelTimeout();
        flight = { phase: "running", submission: flight.submission };
        port.onChange?.();
      } else if (flight?.phase === "running" && message.role === "assistant" && message.stopReason === "stop") {
        const reply = textOf(message.content, "\n").trim();
        if (reply) flight.reply = reply.slice(0, replyLimit);
      }
    },
    agentSettled(aborted: boolean) {
      if (flight?.phase === "running") {
        if (aborted) fail("The Pi run was stopped.");
        else if (!flight.reply) fail("Pi finished without a text reply. Check the terminal.");
        else finish({ state: "answered", reply: flight.reply });
      }
      deferPump();
    },
    messages: (): Message[] => (flight ? [...history, inFlightMessage(flight)] : [...history]),
    latest: (): Message | undefined => (flight ? inFlightMessage(flight) : history.at(-1)),
    dispose() {
      disposed = true;
      cancelPump?.();
      cancelPump = undefined;
      if (flight?.phase === "launching") flight.cancelTimeout();
      flight = undefined;
      history.length = 0;
    },
  };
}
