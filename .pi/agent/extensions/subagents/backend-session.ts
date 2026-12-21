import type { AssistantMessage, StopReason, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { BackendEvent, CreateBackend } from "./backends.ts";
import type { Activity } from "./registry.ts";
import type { ChildSession, ChildState } from "./run.ts";
import { previewLines } from "./text.ts";
import type { TranscriptSource } from "./transcript-view.ts";

export const createBackendSession = async ({
  create,
  options,
  alias,
  name,
  manager,
  settings,
}: {
  create: CreateBackend;
  options: Parameters<CreateBackend>[0];
  alias: string;
  name: string;
  manager: SessionManager;
  settings: SettingsManager;
}): Promise<ChildSession> => {
  let attempt: AbortSignal | undefined;
  let latestAttempt: AbortSignal | undefined;
  let closing: Promise<void> | undefined;
  let checkpointing: Promise<ChildState> | undefined;
  const backend = await create({
    ...options,
    authorizeTool(tool, args, scope) {
      if (!attempt || closing) throw new Error("No active subagent prompt");
      attempt.throwIfAborted();
      options.authorizeTool(tool, args, scope);
    },
  });
  const checkpoint = backend.checkpoint?.bind(backend);
  const transcript = manager
    .buildSessionContext()
    .messages.filter(
      (message): message is AssistantMessage | ToolResultMessage | UserMessage =>
        message.role === "assistant" || message.role === "toolResult" || message.role === "user",
    );
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const toolStarts = new Map<string, number>();
  const emit = (event: AgentSessionEvent) => {
    if (event.type === "tool_execution_start") toolStarts.set(event.toolCallId, Date.now());
    else if (event.type === "tool_execution_end") toolStarts.delete(event.toolCallId);
    for (const listener of listeners) listener(event);
  };
  const append = (message: (typeof transcript)[number]) => {
    manager.appendMessage(message);
    transcript.push(message);
    emit({ type: "message_end", message });
  };
  const appendUser = (content: string) => {
    const message = { role: "user", content, timestamp: Date.now() } as const;
    emit({ type: "message_start", message });
    append(message);
  };
  const initial: Activity = {
    status: "Thinking…",
    output: [],
    model: name,
    effort: options.thinking === "off" ? undefined : options.thinking,
  };
  let current = initial;
  let streaming: AssistantMessage | undefined;
  let reply = "";
  let toolSequence = 0;
  const usedToolIds = new Set(
    transcript.flatMap(message =>
      message.role === "assistant" ? message.content.flatMap(part => (part.type === "toolCall" ? [part.id] : [])) : [],
    ),
  );
  const assistant = (): AssistantMessage => ({
    role: "assistant",
    content: [],
    api: "subagent-backend",
    provider: alias.slice(0, alias.indexOf("/")),
    model: options.model,
    timestamp: Date.now(),
    stopReason: "pending",
    // Pi's transcript format requires usage; unavailable metrics are not shown as run activity.
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const open = () => {
    if (!streaming) {
      streaming = assistant();
      emit({ type: "message_start", message: streaming });
    }
    return streaming;
  };
  const flush = (stopReason: StopReason, errorMessage?: string, outputTokens?: number) => {
    const message = errorMessage ? open() : streaming;
    if (!message) return;
    streaming = undefined;
    append({
      ...message,
      stopReason,
      ...(errorMessage ? { errorMessage } : {}),
      ...(outputTokens !== undefined ? { usage: { ...message.usage, output: outputTokens, totalTokens: outputTokens } } : {}),
    });
  };
  return {
    activity: () => current,
    lastReply: () => reply.trim(),
    transcriptFile: manager.isPersisted() ? manager.getSessionFile() : undefined,
    transcript: {
      messages: () => transcript,
      streaming: () => streaming,
      running: () => attempt !== undefined,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      toolDefinition: () => undefined,
      toolStartedAt: id => toolStarts.get(id),
      cwd: options.cwd,
      display: {
        outputPad: settings.getOutputPad(),
        hideThinking: settings.getHideThinkingBlock(),
        codeBlockIndent: settings.getCodeBlockIndent(),
      },
    },
    async prompt(task, onActivity, signal) {
      if (closing || checkpointing || attempt) throw new Error("Subagent backend is closed or already running");
      signal.throwIfAborted();
      attempt = latestAttempt = signal;
      current = initial;
      reply = "";
      const tools = new Map<string, { id: string; name: string; startedAt: number }>();
      const seen = new Set<string>();
      const update = (status: string, detail: string, text?: string) => {
        const at = performance.now();
        const output = text ? previewLines(text) : [];
        current = {
          ...current,
          status,
          activeTools: [...tools.values()],
          progress: { at, detail },
          ...(output.length ? { output, lastOutputAt: at } : {}),
        };
        onActivity(current);
      };
      const finishTool = (id: string, text: string, isError: boolean) => {
        const tool = tools.get(id);
        if (!tool) return;
        tools.delete(id);
        const content = [{ type: "text" as const, text }];
        const durationMs = performance.now() - tool.startedAt;
        append({ role: "toolResult", toolCallId: tool.id, toolName: tool.name, content, isError, timestamp: Date.now() });
        emit({ type: "tool_execution_end", toolCallId: tool.id, toolName: tool.name, result: { content }, isError, durationMs });
        update([...tools.values()].at(-1)?.name ?? "Thinking…", `${tool.name} finished`, text);
      };
      const onEvent = (event: BackendEvent) => {
        if (attempt !== signal || signal.aborted || closing) return;
        switch (event.type) {
          case "text":
          case "thinking": {
            if (!event.delta) return;
            const message = open();
            const last = message.content.at(-1);
            if (event.type === "text") {
              reply += event.delta;
              if (last?.type === "text") last.text += event.delta;
              else message.content.push({ type: "text", text: event.delta });
            } else if (last?.type === "thinking") last.thinking += event.delta;
            else message.content.push({ type: "thinking", thinking: event.delta });
            emit({
              type: "message_update",
              message,
              assistantMessageEvent: {
                type: event.type === "text" ? "text_delta" : "thinking_delta",
                contentIndex: message.content.length - 1,
                delta: event.delta,
                partial: message,
              },
            });
            update(
              event.type === "text" ? "Responding…" : "Thinking…",
              `streamed ${event.type}`,
              event.type === "text" ? reply : event.delta,
            );
            break;
          }
          case "tool-start": {
            if (seen.has(event.id)) return;
            seen.add(event.id);
            let id: string;
            do id = `backend-tool-${++toolSequence}`;
            while (usedToolIds.has(id));
            usedToolIds.add(id);
            tools.set(event.id, { id, name: event.name, startedAt: performance.now() });
            open().content.push({ type: "toolCall", id, name: event.name, arguments: event.args });
            // The start event opens the live tool row; the assistant segment stores the call for replay.
            emit({ type: "tool_execution_start", toolCallId: id, toolName: event.name, args: event.args });
            flush("toolUse");
            update(event.name, `${event.name} started`);
            break;
          }
          case "tool-end":
            finishTool(event.id, event.text, event.isError);
            break;
          case "usage":
            current = {
              ...current,
              outputTokens: { count: event.outputTokens, estimated: false },
              ...(event.turns !== undefined ? { turns: event.turns } : {}),
            };
            onActivity(current);
            break;
        }
      };
      try {
        emit({ type: "agent_start" });
        appendUser(task);
        const result = await backend.run(task, { signal, onEvent });
        signal.throwIfAborted();
        if (result && !reply.endsWith(result)) {
          if (result.startsWith(reply)) onEvent({ type: "text", delta: result.slice(reply.length) });
          else {
            flush("stop");
            onEvent({ type: "text", delta: result });
          }
        }
        if (result) reply = result;
        for (const id of tools.keys()) finishTool(id, "Tool did not return a result", true);
        flush("stop", undefined, current.outputTokens?.count);
        return result || reply;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        for (const id of tools.keys()) finishTool(id, reason, true);
        flush(signal.aborted ? "aborted" : "error", reason);
        throw error;
      } finally {
        attempt = undefined;
        emit({ type: "agent_end", messages: [...transcript], willRetry: false });
      }
    },
    async steer(text) {
      if (closing || attempt?.aborted) throw new Error("Subagent backend is stopping");
      if (!attempt) return "followup";
      const active = attempt;
      const result = await backend.steer(text);
      if (result === "delivered" && !closing && !active.aborted && latestAttempt === active) {
        flush("stop");
        appendUser(text);
      }
      return result;
    },
    checkpoint: checkpoint
      ? () => {
          if (closing || attempt) throw new Error("Cannot checkpoint an active or closed subagent backend");
          return (checkpointing ??= checkpoint().then(data => ({ manager, model: alias, thinking: options.thinking, backend: data })));
        }
      : undefined,
    dispose() {
      return (closing ??= Promise.resolve().then(async () => {
        try {
          await checkpointing?.catch(() => {});
        } finally {
          await backend.close();
        }
      }));
    },
  };
};
