import { isLive, lastProgress, type LiveRun, type Run } from "./registry.ts";

type Source<Session> = {
  now(): number;
  snapshot(): Run<Session>[];
  subscribe(listener: () => void): () => void;
};

/** Notify once per quiet stretch, using a timer even when the session emits nothing. */
export const watchQuietRuns = <Session>(
  source: Source<Session>,
  quietMs: number,
  onQuiet: (run: LiveRun<Session>, root: LiveRun<Session>, quietFor: number) => void,
): (() => void) => {
  if (!quietMs) return () => {};
  const sent = new Map<string, { attempt: LiveRun<Session>["attempt"]; since: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledFor = Infinity;
  const clearTimer = () => {
    clearTimeout(timer);
    timer = undefined;
    scheduledFor = Infinity;
  };
  const check = (fired: boolean) => {
    const now = source.now();
    const runs = new Map(
      source
        .snapshot()
        .filter(isLive)
        .map(run => [run.id, run]),
    );
    // Nested calls are foreground: the parent is waiting on its child, not independently quiet.
    const parents = new Set([...runs.values()].map(run => run.parentId));
    for (const id of sent.keys()) if (!runs.has(id)) sent.delete(id);
    const rootOf = (run: LiveRun<Session>): LiveRun<Session> => {
      const parent = run.parentId === undefined ? undefined : runs.get(run.parentId);
      return parent ? rootOf(parent) : run;
    };
    let next = Infinity;
    const notices: { run: LiveRun<Session>; quietFor: number }[] = [];
    for (const run of runs.values()) {
      if (run.state === "waiting" || parents.has(run.id)) continue;
      const since = lastProgress(run).at;
      const previous = sent.get(run.id);
      if (previous?.attempt === run.attempt && previous.since === since) continue;
      const deadline = Math.max(since + quietMs, run.state === "running" ? (run.activity.retryUntil ?? 0) : 0);
      if (fired && deadline <= now) {
        sent.set(run.id, { attempt: run.attempt, since });
        notices.push({ run, quietFor: now - since });
      } else next = Math.min(next, deadline);
    }
    if (next === Infinity) clearTimer();
    // An earlier wake can recheck the deadline; don’t churn timers on each streamed delta.
    else if (next < scheduledFor) {
      clearTimer();
      scheduledFor = next;
      timer = setTimeout(
        () => {
          clearTimer();
          check(true);
        },
        Math.min(2_147_483_647, Math.max(0, Math.ceil(next - now))),
      );
    }
    for (const { run, quietFor } of notices) onQuiet(run, rootOf(run), quietFor);
  };
  const unsubscribe = source.subscribe(() => check(false));
  check(false);
  return () => {
    unsubscribe();
    clearTimer();
    sent.clear();
  };
};
