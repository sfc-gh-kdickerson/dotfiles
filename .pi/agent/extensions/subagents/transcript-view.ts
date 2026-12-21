import {
  AssistantMessageComponent,
  getMarkdownTheme,
  ToolExecutionComponent,
  UserMessageComponent,
  type AgentSession,
  type AgentSessionEvent,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Container, type TUI } from "@earendil-works/pi-tui";
import type { QuietTranscript } from "../quiet-transcript/api.ts";
import { userDisplayText } from "../image-chips/transcript.ts";

type Message = AgentSession["messages"][number];

// Shell-integration prompt marks belong to the main transcript; inside an overlay they would add false jump targets.
const PROMPT_MARK = /\x1b\]133;[A-D][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** What a transcript view reads from a child session. */
export type TranscriptSource = {
  messages(): readonly Message[];
  streaming(): Message | undefined;
  running(): boolean;
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;
  toolDefinition(name: string): ToolDefinition | undefined;
  /** Wall-clock start time for a tool that is still executing. */
  toolStartedAt?(id: string): number | undefined;
  readonly cwd: string;
  readonly display: { outputPad: 0 | 1; hideThinking: boolean; codeBlockIndent: string };
};

export const sessionSource = (session: AgentSession): TranscriptSource => {
  const toolStarts = new Map<string, number>();
  session.subscribe(event => {
    if (event.type === "tool_execution_start") toolStarts.set(event.toolCallId, Date.now());
    else if (event.type === "tool_execution_end") toolStarts.delete(event.toolCallId);
  });
  return {
    messages: () => session.messages,
    streaming: () => session.state.streamingMessage,
    running: () => session.isStreaming,
    subscribe: listener => session.subscribe(listener),
    toolDefinition: name => session.getToolDefinition(name),
    toolStartedAt: id => toolStarts.get(id),
    cwd: session.sessionManager.getCwd(),
    get display() {
      const settings = session.settingsManager;
      return {
        outputPad: settings.getOutputPad(),
        hideThinking: settings.getHideThinkingBlock(),
        codeBlockIndent: settings.getCodeBlockIndent(),
      };
    },
  };
};

const VIEW_ACTIONS: Readonly<Record<string, string>> = { collapsed: "collapse", expanded: "expand" };

const failure = (message: AssistantMessage) =>
  message.stopReason === "aborted"
    ? message.errorMessage || "Operation aborted"
    : message.stopReason === "error"
      ? message.errorMessage || "Error"
      : undefined;

/**
 * Renders a child session with Pi's own transcript components: Markdown replies, thinking, and tool calls with their
 * renderers, diffs, and live output. Mirrors how Pi's interactive mode replays a session and then follows its events.
 * With quiet rows, tools draw as they do in the main transcript and Ctrl+O cycles the same views.
 */
export const createTranscriptView = (
  source: TranscriptSource,
  tui: TUI,
  options: { quiet?: QuietTranscript; theme: Theme; elapsedMs?(): number; changed(): void },
) => {
  const { quiet, theme } = options;
  const root = new Container();
  const { outputPad, hideThinking, codeBlockIndent } = source.display;
  const markdown = { ...getMarkdownTheme(), codeBlockIndent };
  const tools = new Map<string, ToolExecutionComponent>();
  const replies: AssistantMessageComponent[] = [];
  let expanded = false;
  let live: AssistantMessageComponent | undefined;

  const tool = (id: string, name: string, args: unknown) => {
    let component = tools.get(id);
    if (!component) {
      const renderers = quiet?.renderersFor(name) ?? source.toolDefinition(name);
      component = new ToolExecutionComponent(name, id, args, { showImages: false, outputPad }, renderers, tui, source.cwd);
      component.setExpanded(expanded);
      root.addChild(component);
      tools.set(id, component);
    }
    return component;
  };
  const reply = (message?: AssistantMessage) => {
    const component = new AssistantMessageComponent(message, hideThinking, markdown, undefined, outputPad);
    (component as { setExpanded?(value: boolean): void }).setExpanded?.(expanded);
    root.addChild(component);
    replies.push(component);
    return component;
  };
  const calls = (message: AssistantMessage) => message.content.flatMap(part => (part.type === "toolCall" ? [part] : []));
  const fail = (text: string, ids: Iterable<string>) => {
    for (const id of ids) tools.get(id)?.updateResult({ content: [{ type: "text", text }], isError: true });
  };
  const user = (message: Message) => {
    const text = message.role === "user" ? userDisplayText(message.content).trim() : "";
    if (text) root.addChild(new UserMessageComponent(text, markdown, outputPad));
  };

  quiet?.restore(source.messages(), { elapsedMs: options.elapsedMs, toolStartedAt: source.toolStartedAt });
  const resolved = new Set<string>();
  for (const message of source.messages()) {
    if (message.role === "user") user(message);
    else if (message.role === "assistant") {
      reply(message);
      for (const call of calls(message)) tool(call.id, call.name, call.arguments).setArgsComplete();
      const error = failure(message);
      if (error)
        fail(
          error,
          calls(message).map(({ id }) => id),
        );
    } else if (message.role === "toolResult") {
      tools.get(message.toolCallId)?.updateResult(message);
      resolved.add(message.toolCallId);
    }
  }
  // Calls without a result are still running; their remaining progress arrives as events.
  for (const [id, component] of tools) if (!resolved.has(id)) component.markExecutionStarted();
  const streaming = source.streaming();
  if (source.running()) quiet?.observe({ type: "agent_start" });
  if (streaming?.role === "assistant") {
    quiet?.observe({ type: "message_start", message: streaming });
    live = reply();
    live.updateContent(streaming, true);
  }

  const unsubscribe = source.subscribe(event => {
    quiet?.observe(event);
    switch (event.type) {
      case "message_start":
        if (event.message.role === "user") user(event.message);
        else if (event.message.role === "assistant") {
          live = reply();
          live.updateContent(event.message, true);
        }
        break;
      case "message_update":
        if (!live || event.message.role !== "assistant") return;
        live.updateContent(event.message, true);
        for (const call of calls(event.message)) {
          if (tools.has(call.id)) tools.get(call.id)?.updateArgs(call.arguments);
          else tool(call.id, call.name, call.arguments);
        }
        break;
      case "message_end": {
        if (!live || event.message.role !== "assistant") return;
        live.updateContent(event.message, false);
        const ids = calls(event.message).map(({ id }) => id);
        const error = failure(event.message);
        if (error) fail(error, ids);
        else for (const id of ids) tools.get(id)?.setArgsComplete();
        live = undefined;
        break;
      }
      case "tool_execution_start":
        if (event.parentToolCallId) return;
        tool(event.toolCallId, event.toolName, event.args).markExecutionStarted();
        break;
      case "tool_execution_update":
        tools.get(event.toolCallId)?.updateResult({ ...event.partialResult, isError: false }, true);
        break;
      case "tool_execution_end":
        tools.get(event.toolCallId)?.updateResult({ ...event.result, isError: event.isError, durationMs: event.durationMs });
        break;
      case "agent_end":
        if (live) root.removeChild(live);
        live = undefined;
        break;
      default:
        return;
    }
    options.changed();
  });

  return {
    render: (width: number) => [...root.render(width), ...(quiet?.liveRows(theme, width) ?? [])].map(line => line.replace(PROMPT_MARK, "")),
    invalidate: () => root.invalidate(),
    get toggleLabel() {
      return quiet ? (VIEW_ACTIONS[quiet.nextViewLabel(expanded)] ?? quiet.nextViewLabel(expanded)) : expanded ? "collapse" : "expand";
    },
    toggle() {
      expanded = quiet ? quiet.cycleView(expanded).expanded : !expanded;
      for (const component of tools.values()) component.setExpanded(expanded);
      for (const component of replies) (component as { setExpanded?(value: boolean): void }).setExpanded?.(expanded);
      root.invalidate();
    },
    dispose: unsubscribe,
  };
};

export type TranscriptView = ReturnType<typeof createTranscriptView>;
