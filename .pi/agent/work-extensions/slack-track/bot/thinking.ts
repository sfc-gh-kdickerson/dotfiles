import { isDm, isTs, maxStreamText, plainText, type SlackThread, type TurnOutcome } from "./protocol.ts";
import { isSlackApiError, type SlackCall } from "./slack.ts";

type FinishReason = TurnOutcome | "continued";
type Delivery = "delivered" | "fallback" | "unknown";
type StreamMethod = "chat.startStream" | "chat.appendStream" | "chat.stopStream";
type PlanStep = { id: number; title: string; state: "pending" | "in_progress" | "completed" };
type Progress = { title: string; todos: Map<string, Task> };
type Task = ReturnType<typeof task>;

type ThinkingOptions = {
  thread: SlackThread;
  ownerId: string;
  teamId: string;
  slack: SlackCall;
  warn?: (label: string) => void;
  startDelayMs?: number;
  minUpdateMs?: number;
  callTimeoutMs?: number;
  now?: () => number;
  schedule?: (callback: () => void, delayMs: number, keepAlive: boolean) => () => void;
};

const defaultSchedule: NonNullable<ThinkingOptions["schedule"]> = (callback, delayMs, keepAlive) => {
  const timer = setTimeout(callback, delayMs);
  if (!keepAlive) timer.unref();
  return () => clearTimeout(timer);
};

const MAX_STREAM_AGE_MS = 10 * 60_000; // Slack limits total stream duration, not idle time.
const SERIALIZED_CLOSE_HEADROOM_MS = 60_000;

/** A guarded start was skipped before it reached Slack; there is nothing to retry or close. */
export const SKIP_THINKING_START: Readonly<Record<string, unknown>> = Object.freeze({ skipped: true });

const planTitle = { type: "plan_update", title: "Thinking steps" } as const;
const maxTodoTasks = 49; // Slack allows 50 unique task IDs, including the phase label.
const uncertainSlackErrors = new Set(["fatal_error", "internal_error", "unknown_error"]);

const task = (title: string, status: "pending" | "in_progress" | "complete" | "error", id = "pi-turn") => ({
  type: "task_update" as const,
  id,
  title,
  status,
});

function todoTasks(plan: readonly PlanStep[] = []) {
  const todos = new Map<string, Task>();
  for (const step of plan) {
    const title = plainText(step.title, 150);
    if (!title || !Number.isSafeInteger(step.id)) continue;
    const id = `pi-todo-${step.id}`;
    todos.set(id, task(title, step.state === "completed" ? "complete" : step.state, id));
  }
  return todos.size >= 2 ? todos : new Map<string, Task>();
}

function todoUpdates(todos: Map<string, Task>, published?: Map<string, Task>, cancelled = false): Task[] {
  let slots = maxTodoTasks - (published?.size ?? 0);
  const updates: Task[] = [];
  for (const [id, next] of todos) {
    const previous = published?.get(id);
    if (!previous && slots-- <= 0) continue;
    const status = cancelled && next.status !== "complete" ? "error" : next.status;
    if (previous?.title !== next.title || previous.status !== status) updates.push({ ...next, status });
  }
  // Slack doesn't expose task removal. Do not leave dropped steps looking active.
  for (const [id, previous] of published ?? []) {
    if (!todos.has(id) && (previous.status === "pending" || previous.status === "in_progress"))
      updates.push({ ...previous, status: "error" });
  }
  return updates;
}

/** Publishes progress and, at successful settlement, can deliver the final answer. */
export function createThinking({
  thread,
  ownerId,
  teamId,
  slack,
  warn,
  startDelayMs = 1_500,
  minUpdateMs = 1_000,
  callTimeoutMs = 16_000, // The production Slack client has its own 15s abort deadline.
  now = () => performance.now(),
  schedule = defaultSchedule,
}: ThinkingOptions) {
  const { channelId: channel, ts: thread_ts } = thread;
  let latest: Progress | undefined;
  let allowStart = true;
  let stream: (Progress & { ts: string }) | undefined;
  let writeAfter: number | undefined;
  let cancelPublish: (() => void) | undefined;
  let cancelLifetime: (() => void) | undefined;
  let inFlight: Promise<void> | undefined;
  let finished: Promise<Delivery> | undefined;
  let verifyingStop: Promise<void> | undefined;
  let stoppedBySlack = false;
  let muted = false;

  async function request(method: StreamMethod, params: Record<string, unknown>) {
    let cancelDeadline: (() => void) | undefined;
    let ambiguous = true;
    try {
      const send = Promise.resolve().then(() => slack(method, params));
      // With a bounded serialized caller, the deadline belongs to the actual wire request.
      const response = await (callTimeoutMs === 0
        ? send
        : Promise.race([
            send,
            new Promise<undefined>(resolve => {
              // A caller awaiting finish must be able to reach this deadline.
              cancelDeadline = schedule(() => resolve(undefined), callTimeoutMs, true);
            }),
          ]));
      if (method === "chat.startStream" && response === SKIP_THINKING_START) return { response };
      if (response && response.ok !== false && (method !== "chat.startStream" || isTs(response.ts))) return { response };
      if (response?.ok === false && typeof response.error === "string") ambiguous = uncertainSlackErrors.has(response.error);
    } catch (error) {
      // Slack writes may have succeeded even when the response failed. Never retry here.
      ambiguous = !isSlackApiError(error) || error.ambiguous || uncertainSlackErrors.has(error.code);
    } finally {
      cancelDeadline?.();
    }
    if (!stoppedBySlack) {
      try {
        warn?.(`Slack Thinking Steps: ${method}`);
      } catch {
        // Diagnostics must not affect the turn.
      }
    }
    return { ambiguous };
  }

  function hasChanges(progress: Progress) {
    return progress.title !== stream?.title || todoUpdates(progress.todos, stream?.todos).length > 0;
  }

  async function publish({ title, todos }: Progress) {
    const changed = todoUpdates(todos, stream?.todos);
    const chunks = title === stream?.title ? changed : [task(title, "in_progress"), ...changed];
    if (stream) {
      const { response } = await request("chat.appendStream", { channel, ts: stream.ts, chunks });
      if (response) {
        stream.title = title;
        for (const step of changed) stream.todos.set(step.id, step);
      } else muted = true;
      return;
    }
    const issuedAt = now();
    const { response } = await request("chat.startStream", {
      channel,
      thread_ts,
      // Slack only requires recipient fields outside a DM.
      ...(isDm(channel) ? {} : { recipient_user_id: ownerId, recipient_team_id: teamId }),
      task_display_mode: "plan",
      chunks: [planTitle, ...chunks],
    });
    if (response === SKIP_THINKING_START) return;
    if (!isTs(response?.ts)) {
      muted = true;
      return;
    }
    stream = { ts: response.ts, title, todos: new Map(changed.map(step => [step.id, step])) };
    if (!finished) {
      // Leave time for an in-flight append and stop before Slack finalizes the stream.
      const headroom = callTimeoutMs === 0 ? SERIALIZED_CLOSE_HEADROOM_MS : 2 * callTimeoutMs;
      const closeAfter = issuedAt + MAX_STREAM_AGE_MS - headroom;
      cancelLifetime = schedule(() => void finish("continued"), Math.max(0, closeAfter - now()), true);
    }
  }

  function schedulePublish() {
    if (finished || muted || inFlight || cancelPublish || (!allowStart && !stream) || !latest || !hasChanges(latest)) return;
    writeAfter ??= now() + startDelayMs;
    cancelPublish = schedule(
      () => {
        cancelPublish = undefined;
        if (finished || !latest || !hasChanges(latest)) return;
        inFlight = publish(latest).finally(() => {
          inFlight = undefined;
          writeAfter = now() + minUpdateMs;
          schedulePublish();
        });
      },
      Math.max(0, writeAfter - now()),
      false,
    );
  }

  function finish(outcome: FinishReason, answer?: string): Promise<Delivery> {
    if (finished) return finished;
    cancelPublish?.();
    cancelPublish = undefined;
    cancelLifetime?.();
    cancelLifetime = undefined;
    // Fold pending progress updates and the settled answer into the same stop call.
    finished = Promise.resolve(inFlight).then(async () => {
      if (verifyingStop) await verifyingStop;
      if (!stream || stoppedBySlack) return "fallback";
      const phase = latest?.title ?? stream.title;
      const title =
        outcome === "continued"
          ? "Work continues · see live status"
          : outcome === "stopped"
            ? `${phase} · Stopped`
            : outcome === "interrupted"
              ? `${phase} · Interrupted`
              : phase;
      const cancelled = outcome === "stopped" || outcome === "interrupted";
      const text = outcome === "complete" && answer?.trim().replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const markdown = text && text.length <= maxStreamText ? [{ type: "markdown_text", text }] : [];
      const { response, ambiguous } = await request("chat.stopStream", {
        channel,
        ts: stream.ts,
        chunks: [
          task(title, cancelled ? "error" : "complete"),
          ...todoUpdates(latest?.todos ?? stream.todos, stream.todos, cancelled),
          ...markdown,
        ],
      });
      if (!markdown.length) return "fallback";
      if (response?.ok === true) return "delivered";
      return ambiguous === false ? "fallback" : "unknown";
    });
    return finished;
  }

  return {
    update(label: string, { allowStart: mayStart = true, plan }: { allowStart?: boolean; plan?: readonly PlanStep[] } = {}): void {
      if (finished) return;
      latest = { title: label, todos: todoTasks(plan) };
      allowStart = mayStart;
      if (!allowStart && !stream) {
        cancelPublish?.();
        cancelPublish = undefined;
      }
      schedulePublish();
    },
    finish(outcome: TurnOutcome, answer?: string): Promise<Delivery> {
      return finish(outcome, answer);
    },
    noteSlackStop(timestamps: readonly string[]): void {
      if (!timestamps.length) return;
      const match = () => {
        if (!stream || !timestamps.includes(stream.ts)) return;
        stoppedBySlack = true;
        void finish("stopped");
      };
      // Slack can deliver the event before the response containing the stream timestamp.
      if (stream) match();
      else if (inFlight) verifyingStop = Promise.all([verifyingStop, inFlight.then(match)]).then(() => {});
    },
    async wasStoppedBySlack(): Promise<boolean> {
      await verifyingStop;
      return stoppedBySlack;
    },
    /** Waits for an issued write, not the next debounce timer. */
    idle(): Promise<void | Delivery> {
      return finished ?? inFlight ?? Promise.resolve();
    },
  };
}
