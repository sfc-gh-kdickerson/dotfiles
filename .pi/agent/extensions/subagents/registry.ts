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
type RunTiming = { startedAt: number; stateSince: number; lastActivityAt?: number; attemptNumber: number };
export type Question = { id: string; text: string; context?: string; finish: (answer?: string) => void };
export type Attempt = { controller: AbortController };
export type Run<Session, Retained = unknown> = RunInfo &
  RunTiming &
  (
    | { state: "starting"; attempt: Attempt; retained?: Retained }
    | { state: "running"; attempt: Attempt; session: Session; activity: Activity }
    | { state: "waiting"; attempt: Attempt; session: Session; activity: Activity; question: Question }
    | { state: "done"; retained?: Retained; activity: Activity; result: string }
    | { state: "failed"; retained?: Retained; activity?: Activity; error: string }
    | { state: "stopped"; retained?: Retained; activity?: Activity }
  );
export type LiveRun<Session, Retained = unknown> = Extract<Run<Session, Retained>, { attempt: Attempt }>;
export type Outcome = { state: "done"; result: string } | { state: "failed"; error: string };
export const isLive = <Session, Retained>(run: Run<Session, Retained>): run is LiveRun<Session, Retained> => "attempt" in run;

export const lastProgress = <Session, Retained>(run: LiveRun<Session, Retained>) => {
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
  attemptNumber,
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
  attemptNumber,
});

export const createRunRegistry = <Session, Retained = unknown>({
  maxDepth,
  maxLiveRuns,
  maxRetainedRuns = 20,
  dispose,
  retain,
  onError,
  now = () => performance.now(),
}: {
  maxDepth: number;
  maxLiveRuns: number;
  maxRetainedRuns?: number;
  dispose: (session: Session) => Promise<void>;
  retain?: (session: Session, state: "done" | "failed" | "stopped") => Promise<Retained>;
  onError: (error: unknown) => void;
  now?: () => number;
}) => {
  const runs = new Map<RunId, Run<Session, Retained>>();
  const listeners = new Set<() => void>();
  const closings = new Map<Promise<void>, RunInfo | undefined>();
  const failedReleases = new Map<Session, { owner?: RunInfo; error: unknown }>();
  const failedStartups = new Map<Attempt, { owner: RunInfo; error: unknown }>();
  const failures = () => [...failedReleases.values(), ...failedStartups.values()];
  const startings = new Map<Attempt, RunInfo>();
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
  const close = (session: Session, owner?: RunInfo, record?: Extract<Run<Session, Retained>, { state: "done" | "failed" | "stopped" }>) => {
    const release = async () => {
      try {
        await dispose(session);
      } catch (error) {
        failedReleases.set(session, { owner, error });
        throw error;
      }
    };
    const save = async () => {
      const retained = record && retain ? await retain(session, record.state) : undefined;
      if (retained !== undefined && record && runs.get(record.id) === record) {
        runs.set(record.id, { ...record, retained });
        emit();
      }
    };
    const closing = Promise.resolve()
      .then(async () => {
        if (record?.state === "stopped") {
          try {
            await release();
          } finally {
            await save();
          }
        } else {
          try {
            await save();
          } finally {
            await release();
          }
        }
      })
      .catch(onError);
    closings.set(closing, owner);
    void closing.then(
      () => closings.delete(closing),
      () => closings.delete(closing),
    );
    return closing;
  };
  const requireSlot = () => {
    if (closed) throw new Error("The subagent registry is closed");
    const occupied = Array.from(runs.values()).filter(run => isLive(run) && !run.managed);
    const pending = [...startings].filter(([attempt, run]) => !live(run.id, attempt));
    const releasing = [...closings.values()].filter(run => !run?.managed);
    const failed = failures().filter(({ owner }) => !owner?.managed);
    if (occupied.length + pending.length + releasing.length + failed.length >= maxLiveRuns) {
      const held = [
        ...occupied.map(run => `${run.id} · ${singleLine(run.label)} · ${run.state}`),
        ...pending.map(([, run]) => `${run.id} · ${singleLine(run.label)} · stopping startup`),
        ...releasing.map(run => (run ? `${run.id} · ${singleLine(run.label)} · releasing resources` : "releasing child resources")),
        ...failed.map(({ owner }) => `${owner?.id ?? "child"} · resource cleanup failed`),
      ];
      throw new Error(`All ${maxLiveRuns} subagent slots are occupied:\n${held.join("\n")}`);
    }
  };
  const live = (id: string, attempt: Attempt): LiveRun<Session, Retained> | undefined => {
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
    runs.delete(oldest);
    finished.delete(oldest);
  };
  const stopTree = (id: string) => {
    const run = runs.get(id);
    if (!run || !isLive(run)) return false;
    const activity = "activity" in run ? run.activity : undefined;
    const stopped = { ...info(run), state: "stopped" as const, stateSince: now(), activity };
    runs.set(id, stopped);
    for (const child of runs.values()) if (child.parentId === id) stopTree(child.id);
    if (run.state === "waiting") run.question.finish();
    run.attempt.controller.abort();
    if ("session" in run) close(run.session, run, stopped);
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
      const startedAt = now();
      const run = {
        ...input,
        id: randomUUID(),
        depth,
        startedAt,
        stateSince: startedAt,
        attemptNumber: 1,
        state: "starting" as const,
        attempt: { controller: new AbortController() },
      };
      if (!run.managed) startings.set(run.attempt, run);
      runs.set(run.id, run);
      emit();
      return run;
    },
    attach(id: string, attempt: Attempt, session: Session, activity: Activity) {
      startings.delete(attempt);
      const run = live(id, attempt);
      if (run?.state !== "starting") {
        close(session, runs.get(id));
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
    quarantineStartup(attempt: Attempt, error: unknown) {
      const owner = startings.get(attempt);
      if (!owner) return;
      failedStartups.set(attempt, { owner, error });
      startings.delete(attempt);
    },
    async complete(id: string, attempt: Attempt, outcome: Outcome) {
      startings.delete(attempt);
      const run = live(id, attempt);
      if (!run) return false;
      for (const child of runs.values()) if (child.parentId === id) stopTree(child.id);
      if (run.state === "waiting") run.question.finish();
      const stateSince = now();
      const completed =
        outcome.state === "done" && "session" in run
          ? { ...info(run), ...outcome, stateSince, activity: run.activity }
          : {
              ...info(run),
              state: "failed" as const,
              stateSince,
              error: outcome.state === "failed" ? outcome.error : "Subagent session was not initialized",
              activity: "activity" in run ? run.activity : undefined,
            };
      runs.set(id, completed);
      const closing = "session" in run ? close(run.session, run, completed) : undefined;
      rememberFinished(id);
      emit();
      await closing;
      const failure = "session" in run ? failedReleases.get(run.session) : undefined;
      if (failure) throw failure.error;
      return true;
    },
    resume(id: string, parentId?: RunId) {
      const previous = requireOwned(id, parentId);
      const parent = parentId ? runs.get(parentId) : undefined;
      if (parentId !== undefined && (!parent || !isLive(parent))) {
        throw new Error("Only an active subagent can resume a child");
      }
      if (previous.managed) throw new Error("This run is controlled by its owning extension and cannot be resumed");
      if (previous.state !== "done") throw new Error("Only a completed run can be resumed");
      if ([...closings.values()].some(run => run?.id === id)) throw new Error("Subagent resources are still being released");
      const failure = failures().find(({ owner }) => owner?.id === id);
      if (failure) throw failure.error;
      requireSlot();
      const startedAt = now();
      const run = {
        ...info(previous),
        state: "starting" as const,
        retained: previous.retained,
        startedAt,
        stateSince: startedAt,
        lastActivityAt: undefined,
        attemptNumber: previous.attemptNumber + 1,
        attempt: { controller: new AbortController() },
      };
      startings.set(run.attempt, run);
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
    async released(id: string) {
      await Promise.all([...closings].filter(([, run]) => run?.id === id).map(([closing]) => closing));
      const failure = failures().find(({ owner }) => owner?.id === id);
      if (failure) throw failure.error;
    },
    async shutdown() {
      if (!closed) {
        closed = true;
        for (const [id, run] of runs) {
          if (isLive(run)) stopTree(id);
        }
        runs.clear();
        finished.clear();
        emit();
        listeners.clear();
      }
      await Promise.all(closings.keys());
      if (failures().length) {
        throw new AggregateError(
          failures().map(({ error }) => error),
          "Could not release all subagent executors",
        );
      }
    },
  };
};
