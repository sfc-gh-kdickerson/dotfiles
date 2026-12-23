import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fetch as directFetch } from "undici";
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  estimateTokens,
  ModelRuntime,
  ProjectTrustStore,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type AgentToolResult,
  type ExtensionContext,
  type ExtensionFactory,
  type McpExtensionOptions,
} from "@earendil-works/pi-coding-agent";
import { lookupModel } from "../lib/model-lookup.ts";
import { matches, readUserPolicy } from "../manual-skill-tool-policy/config.ts";
import { createBackendSession } from "./backend-session.ts";
import type { Backends } from "./backends.ts";
import { findBlockedModel, type BlockedModel } from "./config.ts";
import { EMPTY_DENIALS, inheritDenials, type Denials } from "./definitions.ts";
import type { ChildContext } from "./context.ts";
import { cleanupFailure } from "./cleanup-error.ts";
import type { Activity } from "./registry.ts";
import type { ChildSession, SpawnRequest } from "./run.ts";
import { sessionSource } from "./transcript-view.ts";
import { loadPiMcpConfig } from "./mcp-config.ts";
import { contentText, previewLines } from "./text.ts";

const sharedPrompt = () => readFileSync(new URL("./prompt.md", import.meta.url), "utf8").trim();
type McpConfig = ReturnType<NonNullable<McpExtensionOptions["loadConfig"]>>;
const canonical = (name: string) => name.replaceAll("-", "_");
export const filterMcpConfig = (config: McpConfig, deny: Denials): McpConfig => {
  const denied = new Set(deny.mcp.map(canonical));
  return { ...config, servers: config.servers.filter(server => !denied.has(canonical(server.name))) };
};

export type Transcripts = "persist" | "memory";

/** The folder for a session's child transcripts: beside its file and named after it, so `/resume` never lists them. */
export const transcriptDir = (sessionFile: string): string => `${sessionFile.replace(/\.jsonl$/u, "")}.subagents`;

const childSessionManager = (cwd: string, transcripts: Transcripts, parentFile: string | undefined, run: { id: string; label: string }) => {
  if (transcripts === "memory" || !parentFile) return SessionManager.inMemory(cwd);
  // The session ID is the run ID, so `/subagents` can tell saved transcripts from runs it still holds.
  const manager = SessionManager.create(cwd, transcriptDir(parentFile), { id: run.id, parentSession: parentFile });
  manager.appendSessionInfo(run.label);
  return manager;
};

const resolveModel = (reference: string | undefined, context: ChildContext) => {
  if (!reference) return context.model;
  const result = lookupModel(context.modelRegistry.getAll(), reference);
  if (result.kind === "found") return result.model;
  throw new Error(result.kind === "ambiguous" ? `Ambiguous model ${reference}; use provider/model` : `Unknown model ${reference}`);
};

const modelActivity = (session: AgentSession): Activity => ({
  status: "Thinking…",
  output: [],
  model: session.model?.name || session.model?.id,
  effort: session.thinkingLevel === "off" ? undefined : session.thinkingLevel,
});

const observeActivity = (session: AgentSession, emit: (activity: Activity) => void, now: () => number) => {
  let current = modelActivity(session);
  const tools = new Map<string, { name: string; startedAt: number }>();
  const partials = new Map<string, { output?: string; progress?: number }>();
  const madeProgress = (detail: string) => {
    current = { ...current, progress: { at: now(), detail }, retryUntil: undefined };
  };
  // Finished assistant messages plus the one streaming now, matching the main working row's count.
  let completed = { count: 0, estimated: false };
  const countOf = (message: Parameters<typeof estimateTokens>[0] & { role: "assistant" }) => {
    const reported = message.usage.output;
    const count = reported || estimateTokens(message);
    return { count, estimated: reported === 0 && count > 0 };
  };
  const withLive = (live: { count: number; estimated: boolean }) => ({
    count: completed.count + live.count,
    estimated: completed.estimated || live.estimated,
  });
  const measure = () => {
    const usage = session.getContextUsage();
    if (usage) current = { ...current, context: usage };
  };
  return session.subscribe((event: AgentSessionEvent) => {
    const update = (status: string, text?: string) => {
      const output = text ? previewLines(text) : [];
      current = {
        ...current,
        status,
        activeTools: [...tools.values()],
        ...(output.length ? { output, lastOutputAt: now() } : {}),
      };
      emit(current);
    };
    if (event.type === "message_update" && event.message.role === "assistant") {
      current = { ...current, outputTokens: withLive(countOf(event.message)) };
      const stream = event.assistantMessageEvent;
      if (stream.type === "text_delta" && stream.delta) madeProgress("model streamed reply text");
      if (stream.type === "thinking_delta" && stream.delta) madeProgress("model streamed reasoning");
      if (stream.type === "toolcall_delta" && stream.delta) madeProgress("model streamed tool arguments");
      if (stream.type === "text_delta") update("responding", contentText(event.message.content));
      else emit(current);
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      const { stopReason, content } = event.message;
      if (
        stopReason !== "error" &&
        stopReason !== "aborted" &&
        content.some(part => part.type === "toolCall" || (part.type === "text" ? part.text.length : part.thinking.length))
      ) {
        madeProgress("model completed a response");
      }
      completed = withLive(countOf(event.message));
      current = { ...current, outputTokens: completed, turns: (current.turns ?? 0) + 1 };
      measure();
      emit(current);
    } else if (event.type === "compaction_start") {
      madeProgress("context compaction started");
      update("compacting context");
    } else if (event.type === "compaction_end") {
      if (event.result && !event.aborted) {
        madeProgress("context compaction completed");
        current = { ...current, compactions: (current.compactions ?? 0) + 1 };
      }
      measure();
      update("Thinking…");
    } else if (event.type === "auto_retry_start" || event.type === "summarization_retry_scheduled") {
      current = { ...current, retryUntil: now() + event.delayMs };
      if (event.type === "auto_retry_start") current = { ...current, retries: (current.retries ?? 0) + 1 };
      emit(current);
    } else if (
      event.type === "auto_retry_end" ||
      event.type === "summarization_retry_attempt_start" ||
      event.type === "summarization_retry_finished"
    ) {
      current = { ...current, retryUntil: undefined };
      emit(current);
    }
    switch (event.type) {
      case "tool_execution_start":
        tools.set(event.toolCallId, { name: event.toolName, startedAt: now() });
        madeProgress(`${event.toolName} started`);
        update(event.toolName);
        break;
      case "tool_execution_update": {
        const partial: AgentToolResult<{ progress?: number }> | undefined = event.partialResult;
        const text = contentText(partial?.content);
        const output = partial?.content?.some(part => part.type === "image") ? JSON.stringify(partial.content) : text.trim();
        const progress = Number.isFinite(partial?.details?.progress) ? partial?.details.progress : undefined;
        const previous = partials.get(event.toolCallId);
        if ((output && output !== previous?.output) || (progress !== undefined && progress !== previous?.progress)) {
          partials.set(event.toolCallId, { output: output || previous?.output, progress: progress ?? previous?.progress });
          madeProgress(`${event.toolName} reported progress`);
        }
        update(event.toolName, text);
        break;
      }
      case "tool_execution_end":
        tools.delete(event.toolCallId);
        partials.delete(event.toolCallId);
        madeProgress(`${event.toolName} finished`);
        update(Array.from(tools.values()).at(-1)?.name ?? "Thinking…", contentText(event.result?.content));
        break;
      case "message_end":
        if (event.message.role === "user" || event.message.role === "toolResult") emit(current);
        break;
    }
  });
};

const wrapSession = (session: AgentSession): ChildSession => {
  let closed = false;
  let closing: Promise<void> | undefined;
  let aborting: Promise<void> | undefined;
  let pending: Promise<void> | undefined;
  const abort = () => (aborting ??= session.abort());
  let start = session.messages.length;
  return {
    activity: () => modelActivity(session),
    transcriptFile: session.sessionManager.isPersisted() ? session.sessionManager.getSessionFile() : undefined,
    lastReply: () =>
      session.messages
        .slice(start)
        .flatMap(message => (message.role === "assistant" ? [contentText(message.content).trim()] : []))
        .findLast(Boolean) ?? "",
    async prompt(task, onActivity, signal) {
      if (closed || pending) throw new Error("Subagent session is closed or already running");
      signal.throwIfAborted();
      let finish!: () => void;
      pending = new Promise<void>(resolve => {
        finish = resolve;
      });
      aborting = undefined;
      const cancel = () => {
        aborting = session.abort();
        void aborting.catch(() => {});
      };
      const unsubscribe = observeActivity(session, onActivity, () => performance.now());
      const unsubscribeStart = session.subscribe(event => {
        if (event.type === "agent_start" && (closed || signal.aborted)) cancel();
      });
      signal.addEventListener("abort", cancel, { once: true });
      start = session.messages.length;
      try {
        signal.throwIfAborted();
        await session.prompt(task, { expandPromptTemplates: false });
        signal.throwIfAborted();
        const last = session.messages.slice(start).findLast(message => message.role === "assistant");
        if (last?.stopReason === "error" || last?.stopReason === "aborted") {
          throw new Error(last.errorMessage ?? `Subagent ${last.stopReason}`);
        }
        return last ? contentText(last.content) : "";
      } finally {
        signal.removeEventListener("abort", cancel);
        unsubscribeStart();
        unsubscribe();
        try {
          await aborting;
        } finally {
          pending = undefined;
          finish();
        }
      }
    },
    async steer(message) {
      if (closed) throw new Error("Subagent session is closed");
      if (!session.isStreaming) throw new Error("Subagent is no longer streaming; retry to resume it");
      await session.steer(message, undefined, { source: "extension" });
    },
    transcript: sessionSource(session),
    async checkpoint() {
      return {
        manager: session.sessionManager,
        model: session.model && `${session.model.provider}/${session.model.id}`,
        thinking: session.thinkingLevel,
      };
    },
    dispose() {
      closed = true;
      return (closing ??= (async () => {
        try {
          await abort();
        } finally {
          try {
            await pending;
          } finally {
            try {
              await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
            } finally {
              session.dispose();
            }
          }
        }
      })());
    },
  };
};

export const createChild = async (
  request: SpawnRequest<ChildContext>,
  {
    piAgentDir,
    controls,
    transcripts = "persist",
    allowedModels = [],
    blockedModels = [],
    backends,
    mcp: mcpOptions = {},
  }: {
    piAgentDir: string;
    allowedModels?: readonly string[];
    blockedModels?: readonly BlockedModel[];
    backends?: Backends;
    controls: (deny: Denials) => ExtensionFactory;
    transcripts?: Transcripts;
    mcp?: McpExtensionOptions;
  },
): Promise<ChildSession> => {
  const reference = request.resume?.model ?? request.model ?? request.definition.model;
  const external = backends?.select(reference, blockedModels);
  const model = external ? undefined : resolveModel(reference, request.context);
  const qualified = model && `${model.provider}/${model.id}`;
  const blocked = qualified ? findBlockedModel(qualified, blockedModels) : undefined;
  if (blocked) throw new Error(`Model ${qualified} is blocked for subagents. ${blocked.message ?? "Pick another model."}`);
  if (!external && allowedModels.length) {
    if (!qualified)
      throw new Error("No model resolved for this subagent. Set subagents.defaultModel to an allowed model in settings.json.");
    if (!allowedModels.includes(qualified)) throw new Error(`Model ${qualified} is not in subagents.allowedModels in settings.json.`);
  }
  const cwd = realpathSync(request.run.cwd);
  if (!statSync(cwd).isDirectory()) throw new Error(`Not a directory: ${cwd}`);
  const settings = SettingsManager.create(cwd, piAgentDir, { projectTrusted: false });
  const savedTrust = new ProjectTrustStore(piAgentDir).get(cwd);
  const trusted =
    cwd === realpathSync(request.context.cwd)
      ? request.context.isProjectTrusted()
      : (savedTrust ?? settings.getDefaultProjectTrust() === "always");
  settings.setProjectTrusted(trusted);
  const deny = inheritDenials(request.inherited ?? EMPTY_DENIALS, request.definition.deny);
  const allowed = (name: string) => !deny.tools.includes(name);
  if (external) {
    if (request.definition.guarded) throw new Error("Guarded subagents require a native Pi model");
    if (request.context.modelRegistry.getAll().some(model => `${model.provider}/${model.id}` === external.alias))
      throw new Error(`External subagent alias ${external.alias} conflicts with a native model`);
    const fromParent = relative(realpathSync(request.context.cwd), cwd);
    if (!request.context.isProjectTrusted() || isAbsolute(fromParent) || fromParent === ".." || fromParent.startsWith(`..${sep}`))
      throw new Error("External subagents require a trusted session and a cwd inside its workspace");
    const policy = readUserPolicy(cwd, piAgentDir);
    if (!policy.rules) throw new Error(`Manual skill tool policy: ${policy.error}`);
    const normalizePath = (value: unknown) => (typeof value === "string" ? resolve(cwd, value) : value);
    const rules = policy.rules.map(rule => {
      const args = rule.match.args;
      return args && Object.hasOwn(args, "path")
        ? { ...rule, match: { ...rule.match, args: { ...args, path: normalizePath(args.path) } } }
        : rule;
    });
    request.signal.throwIfAborted();
    const create = await external.load();
    request.signal.throwIfAborted();
    return createBackendSession({
      create,
      options: {
        cwd,
        model: external.model,
        thinking: request.resume?.thinking ?? request.thinking ?? request.definition.thinking,
        systemPrompt: [sharedPrompt(), request.definition.prompt].filter(Boolean).join("\n\n"),
        resume: request.resume?.backend,
        signal: request.signal,
        requireUnrestrictedTools() {
          // Pi applies launch rules on the subagent tool itself, before the backend starts.
          if (Object.values(deny).some(names => names.length) || rules.some(rule => rule.match.tool !== "subagent")) {
            throw new Error("This backend cannot enforce the Pi tool restrictions for this run. Choose a native Pi model.");
          }
        },
        authorizeTool(name, args, scope) {
          if (!allowed(name)) throw new Error("Tool denied for this subagent");
          const input = Object.hasOwn(args, "path") ? { ...args, path: normalizePath(args.path) } : args;
          const blocked = rules.some(rule => {
            if (scope !== "projection") return matches(rule, name, input);
            // An indirect read may disclose any line of this file, regardless of line options.
            const constraints = rule.match.args;
            const path = constraints && Object.hasOwn(constraints, "path") ? { path: constraints.path } : undefined;
            return matches({ ...rule, match: { tool: rule.match.tool, args: path } }, name, input);
          });
          if (blocked) throw new Error(`This ${name} call requires manual approval in the root session.`);
        },
      },
      alias: external.alias,
      name: external.name,
      manager:
        request.resume?.manager ?? childSessionManager(cwd, transcripts, request.context.sessionManager.getSessionFile(), request.run),
      settings,
    });
  }
  const guard: ExtensionFactory = pi => {
    pi.on("tool_call", event => {
      if (!allowed(event.toolName)) return { block: true, reason: "Tool denied for this subagent" };
    });
  };
  const mcpConfig: NonNullable<McpExtensionOptions["loadConfig"]> =
    mcpOptions.loadConfig ??
    (await loadPiMcpConfig().then(
      load => (ctx: ExtensionContext) => load({ cwd: ctx.cwd, agentDir: piAgentDir, projectTrusted: ctx.isProjectTrusted() }),
    ));
  request.signal.throwIfAborted();
  const mcp = createMcpExtension({ ...mcpOptions, loadConfig: ctx => filterMcpConfig(mcpConfig(ctx), deny) });
  const resources = new DefaultResourceLoader({
    cwd,
    agentDir: piAgentDir,
    settingsManager: settings,
    noExtensions: true,
    noPromptTemplates: true,
    noThemes: true,
    appendSystemPrompt: [sharedPrompt(), request.definition.prompt].filter(Boolean),
    skillsOverride: base => ({ ...base, skills: base.skills.filter(skill => !deny.skills.includes(skill.name)) }),
    extensionFactories: [
      guard,
      ...(allowed("codemode") ? [createCodemodeExtension()] : []),
      ...(allowed("tool_search") ? [createToolSearchExtension()] : []),
      controls(deny),
      mcp,
    ],
  });
  await resources.reload();
  request.signal.throwIfAborted();
  const error = resources.getExtensions().errors[0];
  if (error) throw new Error(`${error.path}: ${error.error}`);
  const modelRuntime = await ModelRuntime.create({ authPath: join(piAgentDir, "auth.json"), modelsPath: join(piAgentDir, "models.json") });
  // Direct fetch plus SSE keeps child requests independent of the parent's global transport hooks.
  const stream = modelRuntime.streamSimple.bind(modelRuntime);
  modelRuntime.streamSimple = (model, context, options) =>
    stream(model, context, { ...options, fetch: directFetch as unknown as typeof globalThis.fetch, transport: "sse" });
  const { session } = await createAgentSession({
    cwd,
    agentDir: piAgentDir,
    modelRuntime,
    settingsManager: settings,
    resourceLoader: resources,
    sessionManager:
      request.resume?.manager ?? childSessionManager(cwd, transcripts, request.context.sessionManager.getSessionFile(), request.run),
    excludeTools: [...deny.tools],
    model,
    thinkingLevel: request.resume?.thinking ?? request.thinking ?? request.definition.thinking ?? request.context.thinkingLevel,
  });
  const child = wrapSession(session);
  try {
    request.signal.throwIfAborted();
    await session.bindExtensions({});
    request.signal.throwIfAborted();
    return child;
  } catch (error) {
    try {
      await child.dispose();
    } catch (cleanupError) {
      throw cleanupFailure(cleanupError);
    }
    throw error;
  }
};
