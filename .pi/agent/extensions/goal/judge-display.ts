import type { Api, AssistantMessageEvent, Model } from "@earendil-works/pi-ai";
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
  let activity: Activity = { status: "reviewing", output: [], model: `${model.provider}/${model.id}` };
  const emit = (event: AgentSessionEvent) => {
    for (const listener of listeners) listener(event);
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
      activity = {
        ...activity,
        output: text ? previewLines(text) : activity.output,
        outputTokens: { count: reported || estimateTokens(message), estimated: !reported },
        turns: finished ? 1 : 0,
        progress: { at: performance.now(), detail: finished ? "judge completed its response" : "judge streamed a response" },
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
      const response = messages.findLast(message => message.role === "assistant");
      if (response?.role === "assistant")
        for (const call of response.content) {
          if (call.type !== "toolCall") continue;
          const result = { content: [{ type: "text" as const, text }], isError };
          emit({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
          messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name, ...result, timestamp: Date.now() });
          emit({ type: "tool_execution_end", toolCallId: call.id, toolName: call.name, result, isError });
        }
      active = false;
      streaming = undefined;
      activity = { ...activity, status: isError ? "no verdict" : "reviewed", output: previewLines(text) };
      update(activity);
      emit({ type: "agent_end", messages: [...messages], willRetry: false });
    },
  };
};
