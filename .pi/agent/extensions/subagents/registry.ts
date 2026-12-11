import { randomUUID } from "node:crypto";
import { singleLine } from "./text.ts";

export type RunId = string;
export type RunInfo = {
  id: RunId;
  parentId?: RunId;
  depth: number;
  background: boolean;
  /** Controlled by its owning extension rather than a steerable child agent. */
  managed?: true;
  definition: string;
  label: string;
  task: string;
  cwd: string;
};

export type Activity = {
  status: string;
  output: readonly string[];
  model?: string;
  effort?: string;
  activeTools?: readonly { name: string; startedAt: number }[];
  lastOutputAt?: number;
  /** Latest evidence of progress, independent of activity events and UI updates. */
  progress?: { at: number; detail: string };
  /** Monotonic deadline of a scheduled retry backoff. */
  retryUntil?: number;
  /** Output tokens generated so far; estimated while the provider has not reported usage. */
  outputTokens?: { count: number; estimated: boolean };
  /** Context use after the latest response; `tokens` and `percent` are null right after a compaction. */
  context?: { tokens: number | null; contextWindow: number; percent: number | null };
  /** Assistant responses so far. */
  turns?: number;
  /** Completed compactions of the child's context. */
  compactions?: number;
  /** Provider retries after transient errors. */
  retries?: number;
};
type RunTiming = { startedAt: number; stateSince: number; lastActivityAt?: number };
export type Question = { id: string; text: string; context?: string; finish: (answer?: string) => void };
export type Attempt = { controller: AbortController };
export type Run<Session> = RunInfo &
  RunTiming &
  (
    | { state: "starting"; attempt: Attempt }
    | { state: "running"; attempt: Attempt; session: Session; activity: Activity }
    | { state: "waiting"; attempt: Attempt; session: Session; activity: Activity; question: Question }
    | { state: "done"; session: Session; activity: Activity; result: string }
    | { state: "failed"; activity?: Activity; error: string }
    | { state: "stopped"; activity?: Activity }
  );
export type LiveRun<Session> = Extract<Run<Session>, { attempt: Attempt }>;
export type Outcome = { state: "done"; result: string } | { state: "failed"; error: string };
export const isLive = <Session>(run: Run<Session>): run is LiveRun<Session> => "attempt" in run;

export const lastProgress = <Session>(run: LiveRun<Session>) => {
  const observed = run.state === "running" ? run.activity.progress : undefined;
  return observed && observed.at >= run.stateSince
    ? observed
    : { at: run.stateSince, detail: run.state === "starting" ? "child session starting" : "run entered the current phase" };
};

const info = ({
  id,
  parentId,
  depth,
  background,
  managed,
  definition,
  label,
  task,
  cwd,
  startedAt,
  stateSince,
  lastActivityAt,
}: RunInfo & RunTiming): RunInfo & RunTiming => ({
  id,
  parentId,
  depth,
  background,
  ...(managed ? { managed } : {}),
  definition,
  label,
  task,
  cwd,
  startedAt,
  stateSince,
  lastActivityAt,
});

export const createRunRegistry = <Session>({
  maxDepth,
  maxLiveRuns,
  maxRetainedRuns = 20,
  dispose,
  onError,
  now = () => performance.now(),
}: {
  maxDepth: number;
  maxLiveRuns: number;
  maxRetainedRuns?: number;
  dispose: (session: Session) => Promise<void>;
  onError: (error: unknown) => void;
  now?: () => number;
}) => {
  const runs = new Map<RunId, Run<Session>>();
  const listeners = new Set<() => void>();
  const closings = new Set<Promise<void>>();
  const finished = new Set<RunId>();
  let closed = false;
  const emit = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        onError(error);
      }
    }
  };
  const close = (session: Session) => {
    const closing = Promise.resolve()
      .then(() => dispose(session))
      .catch(onError);
    closings.add(closing);
    void closing.then(() => closings.delete(closing));
  };
  const requireSlot = () => {
    if (closed) throw new Error("The subagent registry is closed");
    const occupied = Array.from(runs.values()).filter(run => isLive(run) && !run.managed);
    if (occupied.length >= maxLiveRuns) {
      const held = occupied.map(run => `${run.id} · ${singleLine(run.label)} · ${run.state}`);
      throw new Error(`All ${maxLiveRuns} subagent slots are occupied:\n${held.join("\n")}`);
    }
  };
  const live = (id: string, attempt: Attempt): LiveRun<Session> | undefined => {
    const run = runs.get(id);
    return run && isLive(run) && run.attempt === attempt ? run : undefined;
  };
  const requireOwned = (id: string, parentId?: RunId) => {
    const run = runs.get(id);
    if (!run || run.parentId !== parentId) throw new Error(`No child subagent run with id ${id}`);
    return run;
  };
  const rememberFinished = (id: string) => {
    if (closed) return;
    finished.add(id);
    if (finished.size <= maxRetainedRuns) return;
    const oldest = finished.values().next().value;
    if (oldest === undefined) return;
    const previous = runs.get(oldest);
    if (previous?.state === "done") close(previous.session);
    runs.delete(oldest);
    finished.delete(oldest);
  };
  const stopTree = (id: string) => {
    const run = runs.get(id);
    if (!run || !isLive(run)) return false;
    const activity = "activity" in run ? run.activity : undefined;
    runs.set(id, { ...info(run), state: "stopped", stateSince: now(), activity });
    for (const child of runs.values()) if (child.parentId === id) stopTree(child.id);
    if (run.state === "waiting") run.question.finish();
    run.attempt.controller.abort();
    if ("session" in run) close(run.session);
    rememberFinished(id);
    return true;
  };
  return {
    now,
    snapshot: () => [...runs.values()],
    get: (id: string) => runs.get(id),
    live,
    own: requireOwned,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start(input: Omit<RunInfo, "id" | "depth">) {
      if (closed) throw new Error("The subagent registry is closed");
      if (!input.managed) requireSlot();
      const parent = input.parentId !== undefined ? runs.get(input.parentId) : undefined;
      if (input.parentId !== undefined && (!parent || parent.state !== "running")) {
        throw new Error("Only a running subagent can start a child");
      }
      const depth = (parent?.depth ?? 0) + 1;
      if (depth > maxDepth) throw new Error(`Maximum subagent depth is ${maxDepth}`);
      if (parent && input.background) throw new Error("Nested subagents must run in the foreground");
      const startedAt = now();
      const run = {
        ...input,
        id: randomUUID(),
        depth,
        startedAt,
        stateSince: startedAt,
        state: "starting" as const,
        attempt: { controller: new AbortController() },
      };
      runs.set(run.id, run);
      emit();
      return run;
    },
    attach(id: string, attempt: Attempt, session: Session, activity: Activity) {
      const run = live(id, attempt);
      if (run?.state !== "starting") {
        close(session);
        return false;
      }
      runs.set(id, { ...run, state: "running", stateSince: now(), session, activity });
      emit();
      return true;
    },
    update(id: string, attempt: Attempt, activity: Activity) {
      const run = live(id, attempt);
      if (!run || run.state === "starting") return;
      runs.set(id, { ...run, activity, lastActivityAt: now() });
      emit();
    },
    wait(id: string, attempt: Attempt, question: Question) {
      const run = live(id, attempt);
      if (run?.state !== "running") throw new Error("Subagent is not running or already has a question");
      const stateSince = now();
      runs.set(id, { ...run, state: "waiting", stateSince, lastActivityAt: stateSince, question });
      emit();
    },
    reply(questionId: string, answer?: string) {
      for (const run of runs.values()) {
        if (run.state !== "waiting" || run.question.id !== questionId) continue;
        const { question, ...rest } = run;
        const stateSince = now();
        runs.set(run.id, { ...rest, state: "running", stateSince, lastActivityAt: stateSince });
        question.finish(answer);
        emit();
        return true;
      }
      return false;
    },
    complete(id: string, attempt: Attempt, outcome: Outcome) {
      const run = live(id, attempt);
      if (!run) return false;
      for (const child of runs.values()) if (child.parentId === id) stopTree(child.id);
      if (run.state === "waiting") run.question.finish();
      const stateSince = now();
      if (outcome.state === "done" && "session" in run) {
        runs.set(id, { ...info(run), ...outcome, stateSince, session: run.session, activity: run.activity });
      } else {
        const error = outcome.state === "failed" ? outcome.error : "Subagent session was not initialized";
        const activity = "activity" in run ? run.activity : undefined;
        runs.set(id, { ...info(run), state: "failed", stateSince, error, activity });
        if ("session" in run) close(run.session);
      }
      rememberFinished(id);
      emit();
      return true;
    },
    resume(id: string, parentId?: RunId) {
      const previous = requireOwned(id, parentId);
      if (previous.managed) throw new Error("This run is controlled by its owning extension and cannot be resumed");
      if (previous.state !== "done") throw new Error("Only a completed run can be resumed");
      requireSlot();
      const { result: _result, ...rest } = previous;
      const startedAt = now();
      const { model, effort } = rest.activity;
      const run = {
        ...rest,
        state: "running" as const,
        startedAt,
        stateSince: startedAt,
        lastActivityAt: undefined,
        activity: { model, effort, status: "Thinking…", output: [] },
        attempt: { controller: new AbortController() },
      };
      finished.delete(id);
      runs.set(id, run);
      emit();
      return run;
    },
    stop(id: string, parentId?: RunId) {
      requireOwned(id, parentId);
      const stopped = stopTree(id);
      if (stopped) emit();
      return stopped;
    },
    async shutdown() {
      if (!closed) {
        closed = true;
        for (const [id, run] of runs) {
          if (isLive(run)) stopTree(id);
          else if (run.state === "done") close(run.session);
        }
        runs.clear();
        finished.clear();
        emit();
        listeners.clear();
      }
      await Promise.all(closings);
    },
  };
};
