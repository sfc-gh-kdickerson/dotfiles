import { randomUUID } from "node:crypto";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { SubagentSettings } from "./config.ts";
import type { Definition, Denials, Thinking } from "./definitions.ts";
import { watchQuietRuns } from "./quiet.ts";
import { createRunRegistry, isLive, type Activity, type Attempt, type Outcome, type RunInfo } from "./registry.ts";
import { describeQuietRun, describeRunStatus, resultStats, withPartial, type QuietDetails } from "./status.ts";
import { singleLine } from "./text.ts";
import type { TranscriptSource } from "./transcript-view.ts";
import type { TrackedRequest, TrackedRun } from "./tracking.ts";
import type { SupervisorAnswer, SupervisorQuestion } from "./supervisor-notice.ts";

export type ChildSession = {
  prompt(task: string, onActivity: (activity: Activity) => void, signal: AbortSignal): Promise<string>;
  steer(message: string): Promise<void | "delivered" | "followup">;
  activity(): Activity;
  /** The latest non-empty reply text since the current prompt began, kept when the run fails or is stopped. */
  lastReply(): string;
  dispose(): Promise<void>;
  readonly transcript: TranscriptSource;
  /** The child's saved session file; absent when it lives in memory. */
  readonly transcriptFile?: string;
};

export type Launch = {
  task: string;
  label: string;
  cwd: string;
  definition?: string;
  model?: string;
  thinking?: Thinking;
  background?: boolean;
};
export type SpawnRequest<Context> = {
  context: Context;
  run: RunInfo;
  definition: Definition;
  inherited?: Denials;
  model?: string;
  thinking?: Thinking;
  signal: AbortSignal;
  ask(question: string, context?: string, signal?: AbortSignal): Promise<string>;
};
export type CompletionDetails = { model?: string };
export type Notice =
  | { type: "question"; details: SupervisorQuestion }
  | { type: "answered"; details: SupervisorAnswer }
  | { type: "complete"; content: string; details: CompletionDetails }
  | { type: "quiet"; content: string; details: QuietDetails; background: boolean };
export type ToolResponse = { text: string; id?: string; error?: boolean; data?: JsonObject };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const required = (value: string, field: string) => {
  if (!value.trim()) throw new Error(`${field} cannot be empty`);
  return value;
};

export const createSubagentRuntime = <Context>(options: {
  settings: SubagentSettings;
  definitions: ReadonlyMap<string, Definition>;
  spawn(request: SpawnRequest<Context>): Promise<ChildSession>;
  notify(notice: Notice): void;
  onError(error: unknown): void;
}) => {
  const registry = createRunRegistry<ChildSession>({
    ...options.settings,
    dispose: session => session.dispose(),
    onError: options.onError,
  });
  const attempts = new Map<string, Promise<ToolResponse>>();
  const latest = new WeakMap<ChildSession, Attempt>();
  const queuedFollowups = new Set<string>();
  let rootForeground = 0;
  let closed = false;
  const announce = (notice: Notice) => {
    if (closed) return;
    try {
      options.notify(notice);
    } catch (error) {
      options.onError(error);
    }
  };
  const chain = (run: RunInfo): string => {
    const parent = run.parentId ? registry.get(run.parentId) : undefined;
    const label = `${run.definition} · ${run.label}`;
    return parent ? `${chain(parent)} → ${label}` : label;
  };
  const stopWatching = watchQuietRuns(registry, options.settings.quietAfterSeconds * 1000, (run, root, quietFor) => {
    announce({ type: "quiet", ...describeQuietRun(run, root, chain(run), quietFor), background: root.background });
  });
  const ask = (id: string, text: string, context?: string, signal?: AbortSignal): Promise<string> => {
    if (closed || signal?.aborted) throw new Error("Subagent is stopping");
    if (rootForeground) throw new Error("The root is blocked on a foreground subagent. Use a background run to ask the supervisor.");
    const run = registry.get(id);
    if (run?.state !== "running") throw new Error("Subagent is not running or already has a question");
    required(text, "question");
    const questionId = randomUUID();
    const subagentPath = chain(run);
    return new Promise((resolve, reject) => {
      const cancel = () => {
        registry.reply(questionId);
      };
      const finish = (answer?: string) => {
        signal?.removeEventListener("abort", cancel);
        if (answer === undefined) reject(new Error("Supervisor question cancelled"));
        else {
          resolve(answer);
          announce({ type: "answered", details: { questionId, subagentPath, answer } });
        }
      };
      registry.wait(id, run.attempt, { id: questionId, text, context, finish });
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      if (registry.get(id)?.state === "waiting") {
        announce({ type: "question", details: { questionId, subagentPath, question: text, context } });
      }
    });
  };
  const execute = (
    run: RunInfo & { attempt: Attempt },
    getSession: () => Promise<ChildSession | undefined>,
    task: string,
    signal?: AbortSignal,
  ) => {
    const blockingRoot = !run.background && run.parentId === undefined;
    if (blockingRoot) rootForeground++;
    const stop = () => {
      if (registry.live(run.id, run.attempt)) registry.stop(run.id, run.parentId);
    };
    if (!run.background) {
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) stop();
    }
    const work = (async (): Promise<ToolResponse> => {
      let outcome: Outcome;
      let session: ChildSession | undefined;
      try {
        session = registry.live(run.id, run.attempt) ? await getSession() : undefined;
        if (!session || !registry.live(run.id, run.attempt)) return { text: "Subagent stopped", id: run.id, error: true };
        latest.set(session, run.attempt);
        const result = await session.prompt(
          task,
          activity => registry.update(run.id, run.attempt, activity),
          run.attempt.controller.signal,
        );
        outcome = { state: "done", result };
      } catch (error) {
        outcome = { state: "failed", error: errorText(error) };
      }
      // Read before completing: a failed run's session is closed once it is recorded.
      const partial = outcome.state === "failed" ? session?.lastReply() : undefined;
      const transcriptFile = session?.transcriptFile;
      if (!registry.complete(run.id, run.attempt, outcome))
        return { text: withPartial("Subagent stopped", session?.lastReply()), id: run.id, error: true };
      const body = outcome.state === "done" ? outcome.result : withPartial(outcome.error, partial);
      const stats = resultStats(registry.get(run.id), transcriptFile);
      const text = stats ? `${body}\n\n${stats}` : body;
      if (run.background) {
        const finished = registry.get(run.id);
        const model = finished && "activity" in finished ? finished.activity?.model : undefined;
        announce({
          type: "complete",
          content: `Subagent ${outcome.state}: ${chain(run)}\nRun ID: ${run.id}\n\n${text}`,
          details: { model },
        });
      }
      return { text, id: run.id, error: outcome.state === "failed", data: { id: run.id, label: run.label, result: text } };
    })().finally(() => {
      if (blockingRoot) rootForeground--;
      if (!run.background) signal?.removeEventListener("abort", stop);
      attempts.delete(run.id);
    });
    attempts.set(run.id, work);
    return work;
  };
  const requireResumable = (definition: string) => {
    if (options.definitions.get(definition)?.resumable === false) {
      throw new Error(`Cannot resume ${definition}; start a new authorized run instead`);
    }
  };
  const resume = (id: string, message: string, parentId?: string, signal?: AbortSignal) => {
    requireResumable(registry.own(id, parentId).definition);
    const run = registry.resume(id, parentId);
    const work = execute(run, async () => run.session, message, signal);
    return run.background ? { text: `Resumed ${run.label}\nRun ID: ${id}`, id, data: { id, label: run.label } } : work;
  };
  return {
    registry,
    track({ activity: initial, transcript, ...input }: TrackedRequest): TrackedRun {
      const run = registry.start({ ...input, managed: true, background: false });
      let activity = initial;
      const controlled = async (): Promise<never> => {
        throw new Error("This run is controlled by its owning extension");
      };
      registry.attach(
        run.id,
        run.attempt,
        {
          prompt: controlled,
          steer: controlled,
          activity: () => activity,
          lastReply: () => activity.output.join("\n"),
          transcript,
          dispose: async () => {},
        },
        activity,
      );
      return {
        id: run.id,
        signal: run.attempt.controller.signal,
        update(next) {
          activity = next;
          registry.update(run.id, run.attempt, next);
        },
        finish(outcome) {
          registry.complete(run.id, run.attempt, outcome);
        },
      };
    },
    launch(
      input: Launch,
      owner: { context: Context; parentId?: string; deny?: Denials; approved?: boolean },
      signal?: AbortSignal,
    ): ToolResponse | Promise<ToolResponse> {
      const definitionName = input.definition ?? "delegate";
      const definition = options.definitions.get(definitionName);
      if (!definition) throw new Error(`Unknown subagent ${JSON.stringify(definitionName)}`);
      const task = required(input.task, "task");
      const label = required(input.label, "label").trim();
      if (definition.guarded && (owner.parentId !== undefined || !owner.approved)) {
        throw new Error(`${definitionName} requires manual tool approval`);
      }
      const background = input.background ?? owner.parentId === undefined;
      const run = registry.start({ task, label, definition: definitionName, cwd: input.cwd, parentId: owner.parentId, background });
      const work = execute(
        run,
        async () => {
          const session = await options.spawn({
            context: owner.context,
            run,
            definition,
            inherited: owner.deny,
            model: input.model,
            thinking: input.thinking,
            signal: run.attempt.controller.signal,
            ask: (question, context, toolSignal) => ask(run.id, question, context, toolSignal),
          });
          return registry.attach(run.id, run.attempt, session, session.activity()) ? session : undefined;
        },
        task,
        signal,
      );
      return background
        ? { text: `Started ${definition.name}: ${label}\nRun ID: ${run.id}`, id: run.id, data: { id: run.id, label } }
        : work;
    },
    async message(id: string, message: string, parentId?: string, signal?: AbortSignal): Promise<ToolResponse> {
      required(message, "message");
      const previous = registry.own(id, parentId);
      if (previous.managed) throw new Error("This run is controlled by its owning extension and cannot be steered or resumed");
      if (previous.state === "running") {
        const work = attempts.get(id);
        const result = await previous.session.steer(message);
        if (result !== "followup") return { text: `Steered ${previous.label}`, id, data: { id, label: previous.label } };
        // A backend may request a follow-up only when it knows it did not submit the steer.
        requireResumable(previous.definition);
        signal?.throwIfAborted();
        if (queuedFollowups.has(id)) throw new Error("A follow-up is already queued for this subagent");
        const canResume = () => {
          const current = registry.get(id);
          return (
            !closed &&
            current?.state === "done" &&
            current.session === previous.session &&
            latest.get(current.session) === previous.attempt &&
            !attempts.has(id)
          );
        };
        if (canResume()) return resume(id, message, parentId, signal);
        if (!work || !registry.live(id, previous.attempt)) throw new Error("Subagent is no longer streaming; retry to resume it");
        if (!previous.background) {
          await work;
          signal?.throwIfAborted();
          if (!canResume()) throw new Error("Subagent did not complete; follow-up was not sent");
          return resume(id, message, parentId, signal);
        }
        queuedFollowups.add(id);
        void work
          .then(() => {
            if (canResume()) return resume(id, message, parentId);
          })
          .finally(() => queuedFollowups.delete(id))
          .catch(options.onError);
        return {
          text: `Queued a follow-up for ${previous.label} if the current attempt completes`,
          id,
          data: { id, label: previous.label },
        };
      }
      if (previous.state === "waiting") throw new Error("Subagent is waiting for subagent_reply");
      if (queuedFollowups.has(id)) throw new Error("A follow-up is already queued for this subagent");
      return resume(id, message, parentId, signal);
    },
    status(id: string, includeOutput = false, parentId?: string, includeActions = false): ToolResponse {
      const run = registry.own(id, parentId);
      const actions = includeActions ? ("session" in run ? run.session.transcript.messages() : []) : undefined;
      const text = describeRunStatus(run, registry.now(), includeOutput, actions);
      return { id, text, data: { id, label: run.label, state: run.state, text } };
    },
    list(parentId?: string): ToolResponse {
      const owned = registry.snapshot().filter(run => isLive(run) && run.parentId === parentId);
      const runs = owned.map(({ id, label, state }) => ({ id, label, state }));
      if (!runs.length) return { text: "No live subagent runs", data: { runs } };
      return { text: owned.map(run => `${run.id} · ${singleLine(run.label)} · ${run.state}`).join("\n"), data: { runs } };
    },
    stop(id: string, parentId?: string): ToolResponse {
      const run = registry.own(id, parentId);
      if (!isLive(run) || !registry.stop(id, parentId)) throw new Error("Subagent is not active");
      return { text: `Stopped ${run.label}`, id, data: { id, label: run.label } };
    },
    stopFromSession(id: string): boolean {
      const run = registry.get(id);
      return run !== undefined && isLive(run) && registry.stop(id, run.parentId);
    },
    reply(questionId: string, answer: string): ToolResponse {
      if (!registry.reply(questionId, required(answer, "answer"))) throw new Error("No pending question with that ID");
      return { text: "Supervisor reply delivered" };
    },
    async shutdown() {
      closed = true;
      stopWatching();
      await registry.shutdown();
      await Promise.allSettled(attempts.values());
      await registry.shutdown();
    },
  };
};
export type SubagentRuntime<Context> = ReturnType<typeof createSubagentRuntime<Context>>;
