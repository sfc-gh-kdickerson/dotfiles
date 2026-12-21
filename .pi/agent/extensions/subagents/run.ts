import { randomUUID } from "node:crypto";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SubagentSettings } from "./config.ts";
import type { Definition, Denials, Thinking } from "./definitions.ts";
import { watchQuietRuns } from "./quiet.ts";
import { isCleanupFailure } from "./cleanup-error.ts";
import { createRunRegistry, isLive, type Activity, type Attempt, type Outcome, type RunInfo } from "./registry.ts";
import { describeQuietRun, describeRunStatus, resultStats, withPartial, type QuietDetails } from "./status.ts";
import { singleLine } from "./text.ts";
import type { TranscriptSource } from "./transcript-view.ts";
import type { TrackedRequest, TrackedRun } from "./tracking.ts";
import type { SupervisorAnswer, SupervisorQuestion } from "./supervisor-notice.ts";

export type ChildState = {
  manager: SessionManager;
  model?: string;
  thinking?: Thinking;
  backend?: JsonObject;
};

export type ChildSession = {
  prompt(task: string, onActivity: (activity: Activity) => void, signal: AbortSignal): Promise<string>;
  steer(message: string): Promise<void | "delivered" | "followup">;
  activity(): Activity;
  /** The latest non-empty reply text since the current prompt began, kept when the run fails or is stopped. */
  lastReply(): string;
  dispose(): Promise<void>;
  /** Data needed to create a fresh executor for this conversation. */
  checkpoint?(): Promise<ChildState>;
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
  resume?: ChildState;
  signal: AbortSignal;
  ask(question: string, context?: string, signal?: AbortSignal): Promise<string>;
};
type SpawnContext<Context> = Pick<SpawnRequest<Context>, "context" | "definition" | "inherited" | "model" | "thinking">;
export type RetainedChild<Context = unknown> = {
  transcript: TranscriptSource;
  resume?: { context: SpawnContext<Context>; state: ChildState };
};
export type CompletionDetails = { model?: string; attempt?: number };
export type Notice =
  | { type: "question"; details: SupervisorQuestion }
  | { type: "answered"; details: SupervisorAnswer }
  | { type: "complete"; content: string; details: CompletionDetails }
  | { type: "quiet"; content: string; details: QuietDetails; background: boolean };
export type ToolResponse = { text: string; id?: string; error?: boolean; data?: JsonObject };
type AttemptInbox = {
  messages: string[];
  children: Set<Promise<ToolResponse> | symbol>;
  prompting: boolean;
  wake?: () => void;
};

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
  const contexts = new WeakMap<ChildSession, SpawnContext<Context>>();
  const prompts = new WeakMap<ChildSession, Promise<string>>();
  const registry = createRunRegistry<ChildSession, RetainedChild<Context>>({
    ...options.settings,
    dispose: session => session.dispose(),
    async retain(session, state) {
      if (state === "stopped") await prompts.get(session)?.catch(() => {});
      const source = session.transcript;
      const messages = [...source.messages()];
      const cwd = source.cwd;
      const display = { ...source.display };
      const transcript: TranscriptSource = {
        messages: () => messages,
        streaming: () => undefined,
        running: () => false,
        subscribe: () => () => {},
        toolDefinition: () => undefined,
        cwd,
        display,
      };
      const context = contexts.get(session);
      if (state !== "done" || !context || !session.checkpoint) return { transcript };
      try {
        return { transcript, resume: { context, state: await session.checkpoint() } };
      } catch (error) {
        options.onError(error);
        return { transcript };
      }
    },
    onError: options.onError,
  });
  const attempts = new Map<Attempt, Promise<ToolResponse>>();
  const inboxes = new Map<Attempt, AttemptInbox>();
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
  const spawn = async (run: RunInfo & { attempt: Attempt }, context: SpawnContext<Context>, resume?: ChildState) => {
    const session = await options.spawn({
      ...context,
      run,
      resume,
      signal: run.attempt.controller.signal,
      ask: (question, detail, toolSignal) => ask(run.id, question, detail, toolSignal),
    });
    contexts.set(session, context);
    return registry.attach(run.id, run.attempt, session, session.activity()) ? session : undefined;
  };
  const execute = (
    run: RunInfo & { attempt: Attempt; attemptNumber: number },
    getSession: () => Promise<ChildSession | undefined>,
    task: string,
    signal?: AbortSignal,
  ) => {
    const blockingRoot = !run.background && run.parentId === undefined;
    const inbox: AttemptInbox = { messages: [], children: new Set(), prompting: false };
    inboxes.set(run.attempt, inbox);
    const owner = run.parentId ? registry.get(run.parentId) : undefined;
    const parent = owner && isLive(owner) ? owner : undefined;
    const parentInbox = run.background && parent ? inboxes.get(parent.attempt) : undefined;
    const wake = () => inbox.wake?.();
    run.attempt.controller.signal.addEventListener("abort", wake, { once: true });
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
        if (!session || !registry.live(run.id, run.attempt)) {
          await registry.complete(run.id, run.attempt, { state: "failed", error: "Subagent stopped" });
          await registry.released(run.id);
          return { text: "Subagent stopped", id: run.id, error: true };
        }
        let next = task;
        while (true) {
          inbox.prompting = true;
          const prompt = session.prompt(next, activity => registry.update(run.id, run.attempt, activity), run.attempt.controller.signal);
          prompts.set(session, prompt);
          outcome = { state: "done", result: await prompt };
          inbox.prompting = false;
          while (registry.live(run.id, run.attempt) && !inbox.messages.length && inbox.children.size) {
            await new Promise<void>(resolve => {
              inbox.wake = resolve;
            });
            inbox.wake = undefined;
          }
          if (!registry.live(run.id, run.attempt) || !inbox.messages.length) break;
          next = inbox.messages.splice(0).join("\n\n");
        }
      } catch (error) {
        if (isCleanupFailure(error)) registry.quarantineStartup(run.attempt, error);
        outcome = { state: "failed", error: errorText(error) };
      }
      // Read before completing: a failed run's session is closed once it is recorded.
      const partial = outcome.state === "failed" ? session?.lastReply() : undefined;
      const transcriptFile = session?.transcriptFile;
      if (!(await registry.complete(run.id, run.attempt, outcome))) {
        await registry.released(run.id);
        return { text: withPartial("Subagent stopped", session?.lastReply()), id: run.id, error: true };
      }
      const body = outcome.state === "done" ? outcome.result : withPartial(outcome.error, partial);
      const stats = resultStats(registry.get(run.id), transcriptFile);
      const text = stats ? `${body}\n\n${stats}` : body;
      if (run.background) {
        const finished = registry.get(run.id);
        const model = finished && "activity" in finished ? finished.activity?.model : undefined;
        const content = `Subagent ${outcome.state}: ${chain(run)}\nRun ID: ${run.id}\n\n${text}`;
        if (parentInbox) {
          if (parent && registry.live(parent.id, parent.attempt)) {
            parentInbox.messages.push(content);
            parentInbox.wake?.();
          }
        } else announce({ type: "complete", content, details: { model, attempt: run.attemptNumber } });
      }
      return { text, id: run.id, error: outcome.state === "failed", data: { id: run.id, label: run.label, result: text } };
    })().finally(() => {
      if (blockingRoot) rootForeground--;
      if (!run.background) signal?.removeEventListener("abort", stop);
      attempts.delete(run.attempt);
      inboxes.delete(run.attempt);
      run.attempt.controller.signal.removeEventListener("abort", wake);
      parentInbox?.children.delete(work);
      parentInbox?.wake?.();
    });
    parentInbox?.children.add(work);
    attempts.set(run.attempt, work);
    if (run.background) void work.catch(options.onError);
    return work;
  };
  const requireResumable = (definition: string) => {
    if (options.definitions.get(definition)?.resumable === false) {
      throw new Error(`Cannot resume ${definition}; start a new authorized run instead`);
    }
  };
  const resume = async (id: string, message: string, parentId?: string, signal?: AbortSignal, currentContext?: Context) => {
    if (registry.own(id, parentId).state !== "done") throw new Error("Only a completed run can be resumed");
    const owner = parentId ? registry.get(parentId) : undefined;
    const parent = owner && isLive(owner) ? owner : undefined;
    await registry.released(id);
    signal?.throwIfAborted();
    if (parentId !== undefined && (!parent || !registry.live(parent.id, parent.attempt))) {
      throw new Error("Subagent owner is no longer running");
    }
    const previous = registry.own(id, parentId);
    requireResumable(previous.definition);
    if (previous.state !== "done") throw new Error("Only a completed run can be resumed");
    const saved = "retained" in previous ? previous.retained?.resume : undefined;
    if (!saved) throw new Error("This run has no resumable conversation checkpoint");
    const run = registry.resume(id, parentId);
    const context = currentContext === undefined ? saved.context : { ...saved.context, context: currentContext };
    const work = execute(run, () => spawn(run, context, saved.state), message, signal);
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
          void registry.complete(run.id, run.attempt, outcome).catch(options.onError);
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
      const background = input.background ?? true;
      const run = registry.start({ task, label, definition: definitionName, cwd: input.cwd, parentId: owner.parentId, background });
      const work = execute(
        run,
        () =>
          spawn(run, {
            context: owner.context,
            definition,
            inherited: owner.deny,
            model: input.model,
            thinking: input.thinking,
          }),
        task,
        signal,
      );
      return background
        ? { text: `Started ${definition.name}: ${label}\nRun ID: ${run.id}`, id: run.id, data: { id: run.id, label } }
        : work;
    },
    async message(id: string, message: string, parentId?: string, signal?: AbortSignal, currentContext?: Context): Promise<ToolResponse> {
      required(message, "message");
      const previous = registry.own(id, parentId);
      if (previous.managed) throw new Error("This run is controlled by its owning extension and cannot be steered or resumed");
      if (previous.state === "running") {
        const work = attempts.get(previous.attempt);
        const inbox = inboxes.get(previous.attempt);
        if (inbox && !inbox.prompting) {
          inbox.messages.push(message);
          inbox.wake?.();
          return { text: `Steered ${previous.label}`, id, data: { id, label: previous.label } };
        }
        const result = await previous.session.steer(message);
        if (result !== "followup") return { text: `Steered ${previous.label}`, id, data: { id, label: previous.label } };
        // A backend may request a follow-up only when it knows it did not submit the steer.
        requireResumable(previous.definition);
        signal?.throwIfAborted();
        if (queuedFollowups.has(id)) throw new Error("A follow-up is already queued for this subagent");
        const owner = parentId ? registry.get(parentId) : undefined;
        const parent = owner && isLive(owner) ? owner : undefined;
        const parentInbox = parent ? inboxes.get(parent.attempt) : undefined;
        const canResume = () => {
          const current = registry.get(id);
          return (
            !closed &&
            (parentId === undefined || (parent && registry.live(parent.id, parent.attempt))) &&
            current?.state === "done" &&
            current.attemptNumber === previous.attemptNumber &&
            !attempts.has(previous.attempt)
          );
        };
        if (canResume()) return resume(id, message, parentId, signal, currentContext);
        if (!work || !registry.live(id, previous.attempt)) throw new Error("Subagent is no longer streaming; retry to resume it");
        if (!previous.background) {
          await work;
          signal?.throwIfAborted();
          if (!canResume()) throw new Error("Subagent did not complete; follow-up was not sent");
          return resume(id, message, parentId, signal, currentContext);
        }
        queuedFollowups.add(id);
        const handoff = Symbol("queued follow-up");
        parentInbox?.children.add(handoff);
        void work
          .then(() => {
            if (canResume()) return resume(id, message, parentId, undefined, currentContext);
          })
          .finally(() => {
            queuedFollowups.delete(id);
            parentInbox?.children.delete(handoff);
            parentInbox?.wake?.();
          })
          .catch(options.onError);
        return {
          text: `Queued a follow-up for ${previous.label} if the current attempt completes`,
          id,
          data: { id, label: previous.label },
        };
      }
      if (previous.state === "waiting") throw new Error("Subagent is waiting for subagent_reply");
      if (queuedFollowups.has(id)) throw new Error("A follow-up is already queued for this subagent");
      return resume(id, message, parentId, signal, currentContext);
    },
    status(id: string, includeOutput = false, parentId?: string, includeActions = false): ToolResponse {
      const run = registry.own(id, parentId);
      const transcript = "session" in run ? run.session.transcript : "retained" in run ? run.retained?.transcript : undefined;
      const actions = includeActions ? transcript?.messages() : undefined;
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
      await Promise.allSettled([registry.shutdown(), ...attempts.values()]);
      await registry.shutdown();
    },
  };
};
export type SubagentRuntime<Context> = ReturnType<typeof createSubagentRuntime<Context>>;
