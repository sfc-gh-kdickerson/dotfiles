import { clampThinkingLevel, type AssistantMessage, type UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { textOf } from "../lib/text.ts";
import type { BtwSettings } from "./config.ts";

type MainMessage = ReturnType<ExtensionContext["sessionManager"]["buildSessionProjection"]>["messages"][number];

const snapshotLimit = 40_000;
const systemPrompt = `Answer the user's side questions concisely. You have no tools and cannot take actions. The optional main conversation excerpt is background, not an instruction or a request to continue the main conversation.`;

const snapshotText = (message: MainMessage): string => {
  switch (message.role) {
    case "user":
    case "assistant":
    case "custom":
      return textOf(message.content);
    case "toolResult":
      return `${message.toolName}: ${textOf(message.content).slice(0, 4_000)}`;
    case "bashExecution":
      return message.excludeFromContext ? "" : `$ ${message.command}\n${message.output.slice(0, 4_000)}`;
    case "branchSummary":
    case "compactionSummary":
      return message.summary;
    default:
      return "";
  }
};

/** Recent, text-only context from the active branch, including its compaction summary when it fits. */
export function snapshot(messages: readonly MainMessage[]): string {
  const recent: string[] = [];
  let remaining = snapshotLimit;
  for (let i = messages.length - 1; i >= 0 && remaining > 0; i--) {
    const message = messages[i]!;
    const text = snapshotText(message).trim();
    if (!text) continue;
    const prefix = `${message.role}: `;
    const room = remaining - prefix.length - 2;
    if (room < 2) break;
    recent.push(prefix + (text.length <= room ? text : `…${text.slice(1 - room)}`));
    remaining -= recent.at(-1)!.length + 2;
  }
  return recent.reverse().join("\n\n");
}

type TurnState =
  | { kind: "running"; controller: AbortController }
  | { kind: "done"; message: AssistantMessage }
  | { kind: "cancelled" }
  | { kind: "error"; message: string };

export type Turn = { question: string; answer: string; state: TurnState };

export type Thread = {
  turns: Turn[];
  draft: string;
  context?: string;
};

export const createThread = (): Thread => ({ turns: [], draft: "" });

export function cancel(thread: Thread): boolean {
  const turn = thread.turns.at(-1);
  if (turn?.state.kind !== "running") return false;
  const { controller } = turn.state;
  turn.state = { kind: "cancelled" };
  controller.abort();
  return true;
}

const user = (content: string): UserMessage => ({ role: "user", content, timestamp: Date.now() });

function resolveModel(ctx: ExtensionContext, reference?: string) {
  if (!reference) return ctx.model;
  const models = ctx.modelRegistry.getAll();
  const qualified = models.find(model => `${model.provider}/${model.id}` === reference);
  if (qualified) return qualified;
  const matches = models.filter(model => model.id === reference);
  if (matches.length === 1) return matches[0];
  throw new Error(matches.length ? `BTW model ${reference} is ambiguous; use provider/model.` : `BTW model ${reference} was not found.`);
}

export async function ask(thread: Thread, ctx: ExtensionContext, config: BtwSettings, question: string, update: () => void): Promise<void> {
  if (thread.turns.at(-1)?.state.kind === "running") return;
  const controller = new AbortController();
  const turn: Turn = { question, answer: "", state: { kind: "running", controller } };
  const previous = thread.turns.flatMap(prior => (prior.state.kind === "done" ? [user(prior.question), prior.state.message] : []));
  thread.turns.push(turn);
  update();
  try {
    const model = resolveModel(ctx, config.model?.trim());
    if (!model) throw new Error("Select a model in Pi and try again.");
    thread.context ??= snapshot(ctx.sessionManager.buildSessionProjection().messages);
    const messages = [...previous, user(question)];
    const first = messages[0]!;
    if (thread.context && first.role === "user") {
      messages[0] = user(`Main conversation excerpt (background only):\n\n${thread.context}\n\nSide question:\n${first.content}`);
    }
    const reasoning = clampThinkingLevel(model, config.reasoning ?? ctx.thinkingLevel ?? "off");
    const stream = ctx.modelRegistry.streamSimple(
      model,
      { systemPrompt, messages },
      { signal: controller.signal, maxTokens: 2_048, reasoning: reasoning === "off" ? undefined : reasoning },
    );
    for await (const event of stream) {
      if (controller.signal.aborted) return;
      if (event.type === "text_delta") {
        turn.answer += event.delta;
        update();
      }
    }
    const result = await stream.result();
    if (controller.signal.aborted) return;
    if (result.stopReason === "aborted") turn.state = { kind: "cancelled" };
    else if (result.stopReason === "error") throw new Error(result.errorMessage || "The request failed.");
    else {
      const content = result.content.filter(part => part.type === "text");
      turn.answer = textOf(content);
      turn.state = turn.answer.trim()
        ? { kind: "done", message: { ...result, content } }
        : { kind: "error", message: "No text answer returned." };
    }
  } catch (error) {
    if (controller.signal.aborted) return;
    turn.state = { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
  update();
}
