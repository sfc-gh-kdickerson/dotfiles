import type { Api, AssistantMessageEvent, Model, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { estimateTokens, type AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { Activity } from "../subagents/registry.ts";
import type { TranscriptSource } from "../subagents/transcript-view.ts";
import { contentText, previewLines } from "../subagents/text.ts";

/** A direct judge request, rendered by the same transcript and activity views as a child session. */
export const createJudgeDisplay = ({
  cwd,
  packet,
  model,
  update,
}: {
  cwd: string;
  packet: string;
  model: Model<Api>;
  update(activity: Activity): void;
}) => {
  const messages: ReturnType<TranscriptSource["messages"]>[number][] = [{ role: "user", content: packet, timestamp: Date.now() }];
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  let streaming: Extract<(typeof messages)[number], { role: "assistant" }> | undefined;
  let active = true;
  let completedOutput = 0;
  let pendingRead: ToolCall | undefined;
  let activity: Activity = { status: "reviewing", output: [], model: `${model.provider}/${model.id}` };
  const emit = (event: AgentSessionEvent) => {
    for (const listener of listeners) listener(event);
  };
  const toolStart = (call: ToolCall) => {
    if (!active) return;
    pendingRead = call;
    const at = performance.now();
    activity = { ...activity, activeTools: [{ name: call.name, startedAt: at }], progress: { at, detail: `judge started ${call.name}` } };
    emit({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
    update(activity);
  };
  const toolResult = (result: ToolResultMessage) => {
    if (!active) return;
    pendingRead = undefined;
    messages.push(result);
    activity = { ...activity, activeTools: [], progress: { at: performance.now(), detail: `judge finished ${result.toolName}` } };
    emit({ type: "tool_execution_end", toolCallId: result.toolCallId, toolName: result.toolName, result, isError: result.isError });
    update(activity);
  };
  const transcript: TranscriptSource = {
    messages: () => messages,
    streaming: () => streaming,
    running: () => active,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    toolDefinition: () => undefined,
    cwd,
    display: { outputPad: 0, hideThinking: false, codeBlockIndent: "  " },
  };
  return {
    transcript,
    activity: () => activity,
    toolStart,
    toolResult,
    observe(event: AssistantMessageEvent) {
      if (!active) return;
      const finished = event.type === "done" || event.type === "error";
      const message = event.type === "done" ? event.message : event.type === "error" ? event.error : event.partial;
      if (!streaming) emit({ type: "message_start", message });
      streaming = message;
      if (finished) {
        messages.push(message);
        streaming = undefined;
        emit({ type: "message_end", message });
      } else emit({ type: "message_update", message, assistantMessageEvent: event });
      const text = contentText(message.content);
      const reported = message.usage.output;
      const outputTokens = { count: completedOutput + (reported || estimateTokens(message)), estimated: !reported };
      if (finished) completedOutput += reported;
      activity = {
        ...activity,
        output: text ? previewLines(text) : activity.output,
        outputTokens,
        turns: (activity.turns ?? 0) + (finished ? 1 : 0),
        progress: { at: performance.now(), detail: finished ? "judge completed a response" : "judge streamed a response" },
        ...(text ? { lastOutputAt: performance.now() } : {}),
        ...(finished
          ? {
              context: {
                tokens: message.usage.totalTokens,
                contextWindow: model.contextWindow,
                percent: (message.usage.totalTokens / model.contextWindow) * 100,
              },
            }
          : {}),
      };
      update(activity);
    },
    finish(text: string, isError: boolean) {
      if (!active) return;
      const response = messages.at(-1);
      const call =
        pendingRead ??
        (response?.role === "assistant"
          ? response.content.find(part => part.type === "toolCall" && part.name === "submit_goal_verdict")
          : undefined);
      if (call?.type === "toolCall") {
        if (!pendingRead) toolStart(call);
        toolResult({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text }],
          isError,
          timestamp: Date.now(),
        });
      }
      active = false;
      streaming = undefined;
      activity = { ...activity, status: isError ? "no verdict" : "reviewed", output: previewLines(text) };
      update(activity);
      emit({ type: "agent_end", messages: [...messages], willRetry: false });
    },
  };
};
