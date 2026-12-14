import { randomBytes } from "node:crypto";
import type { ContextWithSystemEvent, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { acpThresholds, count, createAcpReader, date, readAcpConfig, record } from "./context-acp.ts";
import { buildTimeline } from "./context-timeline.ts";
import type { ContextRoutes } from "./server.ts";

export { buildTimeline } from "./context-timeline.ts";

type ContextMessage = ContextWithSystemEvent["messages"][number];
const previewCount = 60;
const previewLimit = 2400;

function estimateTokens(message: ContextMessage): number {
  let chars = 0;
  if ("content" in message) {
    if (typeof message.content === "string") chars += message.content.length;
    else if (Array.isArray(message.content))
      for (const block of message.content) {
        if (block.type === "text") chars += block.text.length;
        else if (block.type === "thinking") chars += block.thinking.length;
        else if (block.type === "toolCall") chars += block.name.length + (JSON.stringify(block.arguments)?.length ?? 0);
      }
  }
  if (message.role === "system") {
    for (const value of Object.values(message.sections ?? {})) chars += value?.length ?? 0;
    if (message.toolsAdded) chars += JSON.stringify(message.toolsAdded).length;
  }
  if (message.role === "bashExecution") chars += message.command.length + message.output.length;
  if (message.role === "compactionSummary" || message.role === "branchSummary") chars += message.summary.length;
  return Math.ceil(chars / 4);
}

const messageMetadata = (message: ContextMessage) => ({
  role: message.role,
  ...(message.role === "toolResult" && /^[\w.-]{1,80}$/.test(message.toolName) ? { tool: message.toolName } : {}),
  at: date(message.timestamp),
  tokens: estimateTokens(message),
});
const acpTools = new Set([
  "compress",
  "decompress",
  "search_context",
  "acp_status",
  "acp_cache",
  "acp_rule",
  "acp_delegate",
  "acp_delegate_wait",
  "acp_delegate_cancel",
]);
function keepLargest(list: ReturnType<typeof messageMetadata>[], meta: ReturnType<typeof messageMetadata>, limit: number) {
  if (meta.tokens <= (list[limit - 1]?.tokens ?? 0)) return;
  list.push(meta);
  list.sort((a, b) => b.tokens - a.tokens);
  if (list.length > limit) list.pop();
}
function breakdown(messages: readonly ContextMessage[], observed = false) {
  const groups = new Map<string, { role: string; messages: number; tokens: number }>();
  const largest: ReturnType<typeof messageMetadata>[] = [];
  const candidates: ReturnType<typeof messageMetadata>[] = [];
  const recent = observed ? messages.findLastIndex(message => message.role === "user") : -1;
  for (const [i, message] of messages.entries()) {
    const meta = messageMetadata(message);
    const stats = groups.get(message.role) ?? { role: message.role, messages: 0, tokens: 0 };
    stats.messages++;
    stats.tokens += meta.tokens;
    groups.set(message.role, stats);
    keepLargest(largest, meta, 5);
    if (i < recent && (message.role === "bashExecution" || (message.role === "toolResult" && !acpTools.has(message.toolName))))
      keepLargest(candidates, meta, 3);
  }
  return { groups: [...groups.values()], largest, ...(observed ? { candidates } : {}) };
}

function preview(message: ContextMessage) {
  let text = "";
  let truncated = false;
  const add = (value: string) => {
    if (!value) return;
    const remaining = previewLimit - text.length;
    const separator = text ? "\n" : "";
    if (separator.length + value.length > remaining) truncated = true;
    if (remaining > separator.length) text += separator + value.slice(0, remaining - separator.length);
  };
  if ("content" in message) {
    if (typeof message.content === "string") add(message.content);
    else if (Array.isArray(message.content))
      for (const block of message.content) {
        if (block.type === "text") add(block.text);
        else if (block.type === "image") add("[Image omitted]");
        else if (block.type === "toolCall") add(`[Tool call: ${block.name}]`);
        if (truncated) break;
      }
  }
  if (message.role === "bashExecution") add(message.output);
  if (message.role === "compactionSummary" || message.role === "branchSummary") add(message.summary);
  return { ...messageMetadata(message), text, truncated };
}
function recentPreviews(messages: readonly ContextMessage[]) {
  const occurrences = new Map<string, number>();
  return messages
    .slice(-previewCount)
    .reverse()
    .map(message => {
      const value = preview(message);
      const prefix = `${value.role}:${value.tool ?? ""}:${value.at ?? "?"}`;
      const occurrence = occurrences.get(prefix) ?? 0;
      occurrences.set(prefix, occurrence + 1);
      return { id: `${prefix}:${occurrence}`, ...value };
    });
}

function reserveTokens(settings: unknown, modelKey?: string) {
  const compaction = record(record(settings).compaction);
  if (compaction.enabled === false) return null;
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const override = modelKey && record(record(compaction.modelOverrides)[modelKey]).reserveTokens;
  return valid(override) ? override : valid(compaction.reserveTokens) ? compaction.reserveTokens : 16384;
}

export function createContextView() {
  const grants = new Set<string>();
  let observed:
    { at: number; breakdown: ReturnType<typeof breakdown>; total: number; messages?: ReturnType<typeof recentPreviews> } | undefined;
  return {
    observe(messages: readonly ContextMessage[]) {
      observed = {
        at: Date.now(),
        breakdown: breakdown(messages, true),
        total: messages.length,
        ...(grants.size ? { messages: recentPreviews(messages) } : {}),
      };
    },
    clearObservation() {
      observed = undefined;
    },
    reset() {
      observed = undefined;
      grants.clear();
    },
    routes(ctx: ExtensionContext, getSettings?: () => unknown): ContextRoutes {
      const readAcp = createAcpReader();
      const readSessionAcp = () => readAcp(ctx.sessionManager.getSessionFile?.());
      let previousAcp: ReturnType<typeof readAcp>;
      let acpConfig: ReturnType<typeof readAcpConfig> | undefined;
      let history: ReturnType<typeof buildTimeline> | undefined;
      let reconstructed: ReturnType<typeof breakdown> | undefined;
      let lastEntry: SessionEntry | undefined;
      let previousLength = -1;
      return {
        usage() {
          const entries = ctx.sessionManager.getBranch();
          const sidecar = readSessionAcp();
          if (lastEntry !== entries.at(-1) || previousLength !== entries.length) {
            reconstructed = undefined;
            history = undefined;
            lastEntry = entries.at(-1);
            previousLength = entries.length;
          }
          if (!history || previousAcp !== sidecar) {
            history = buildTimeline(entries, sidecar);
            previousAcp = sidecar;
          }
          const { acp, summary, ...timeline } = history;
          const current = ctx.getContextUsage();
          const model = ctx.model;
          const reserve = getSettings && !acp ? reserveTokens(getSettings(), model && `${model.provider}/${model.id}`) : null;
          return {
            workspace: ctx.cwd,
            model: model ? { name: model.name, provider: model.provider, id: model.id } : null,
            occupancy: current
              ? { tokens: count(current.tokens), window: count(current.contextWindow), percent: count(current.percent), reserve }
              : null,
            breakdown: observed
              ? { source: "observed", at: observed.at, ...observed.breakdown }
              : { source: "reconstructed", ...(reconstructed ??= breakdown(ctx.sessionManager.buildSessionProjection().messages)) },
            timeline,
            summary,
            acp,
            thresholds: acp ? acpThresholds((acpConfig ??= readAcpConfig(ctx.cwd)), model) : null,
          };
        },
        enable() {
          if (grants.size >= 16) grants.delete(grants.values().next().value!);
          const grant = randomBytes(24).toString("hex");
          grants.add(grant);
          return grant;
        },
        disable(grant) {
          grants.delete(grant);
          if (!grants.size && observed) delete observed.messages;
        },
        inspect(grant) {
          if (!grants.has(grant)) return;
          if (observed?.messages) return { source: "observed", at: observed.at, total: observed.total, messages: observed.messages };
          const { messages } = ctx.sessionManager.buildSessionProjection();
          return {
            source: "reconstructed",
            total: messages.length,
            messages: recentPreviews(messages),
            acp: Boolean(readSessionAcp() || history?.acp),
          };
        },
      };
    },
  };
}
