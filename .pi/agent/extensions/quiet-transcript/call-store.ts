import { foldsHeld } from "./fold-hold.ts";
import { foldsThinkingWith, type Level, thinkingFoldTarget } from "./config.ts";

export type Status = "pending" | "running" | "ok" | "fail";

type CallRecord = {
  readonly id: string;
  name: string;
  args: Readonly<Record<string, unknown>>;
  status: Status;
  cwd: string;
  startedAt?: number;
  durationMs?: number;
  output: string;
  details?: unknown;
};

export type Call = Readonly<CallRecord>;
export const isActive = (call: Call): boolean => call.status === "running" || call.status === "pending";

export type CallView = {
  readonly getCall: (id: string) => Call | undefined;
  /** Whether this call and all calls before it have finished, so history can append in order. */
  readonly canPublish?: (id: string) => boolean;
  readonly getThought: (id: string) => string | undefined;
  // Thinking from a later message that folds back into this call because no reply text came between them.
  readonly getThoughtAfter: (id: string) => string | undefined;
  // Whether the call is among the `count` most recent inline-until-done calls.
  readonly isRecent: (id: string, count: number) => boolean;
  readonly getSegment: (id: string) => { readonly ids: readonly string[]; readonly live: boolean } | undefined;
};

type RenderObservation = {
  readonly args: unknown;
  readonly toolCallId: string;
  readonly cwd: string;
  readonly executionStarted: boolean;
  readonly isPartial: boolean;
  readonly isError: boolean;
  readonly durationMs: number | undefined;
};

const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? content
        .filter((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")
        .map(b => b.text)
        .join("\n")
    : "";

type MessageLike = { role?: string; content?: unknown; timestamp?: number };
type BranchEntry = { type: string; message?: MessageLike };
type Block = { type?: string; text?: string; thinking?: string; id?: string; name?: string };
type Item = { readonly t: "break" } | { readonly t: "thought" } | { readonly t: "call"; readonly id: string; readonly name: string };
type Segment = { readonly ids: readonly string[]; readonly index: number };

const BREAK: Item = { t: "break" };
const LIVE_THINKING_BREAK: Item = { t: "break" };
// A minimal thought separates segments only while thinking is visible, so its headline can lead the next row.
const THOUGHT: Item = { t: "thought" };

// Renderer observations hydrate call records; messages establish their position in the transcript.
export const createCallStore = (
  levelOf: (name: string) => Level,
  now = Date.now,
  thinkingVisible = () => true,
  toolStartedAt?: (id: string) => number | undefined,
) => {
  const calls = new Map<string, CallRecord>();
  const thoughts = new Map<string, string>();
  const thoughtsAfter = new Map<string, string>();
  const published = new Set<string>();
  // Messages are matched by timestamp because branch entries and transcript components hold different copies.
  const committedMessages = new Set<number>();
  const foldedBack = new Set<number>();
  let committed: Item[] = [];
  let streaming: Item[] = [];
  let segmentOf = new Map<string, Segment>();
  let segmentCount = 0;
  let signature: string | undefined;
  let builtVisible: boolean | undefined;
  // Segments at or after this index belong to the run in progress and are not folded yet.
  let liveFrom = Number.POSITIVE_INFINITY;
  let lastCompletedMinimalCall: Call | undefined;
  // Bumped when the transcript's structure changes (segments, thoughts, run boundaries): every row may draw differently.
  let structure = 0;
  // Bumped per call when it changes, and per member of its segment, since a run's summary reads all of its calls.
  const callTouched = new Map<string, number>();
  let touches = 0;
  const touch = (id: string): void => {
    for (const member of segmentOf.get(id)?.ids ?? [id]) callTouched.set(member, ++touches);
  };

  // Pi re-renders every call when the tool view changes; only a real change touches the call.
  const observeRender = (name: string, ctx: RenderObservation, result?: { content: unknown; details: unknown }): void => {
    let call = calls.get(ctx.toolCallId);
    if (!call) {
      call = { id: ctx.toolCallId, name, args: {}, status: "pending", cwd: ctx.cwd, output: "" };
      calls.set(call.id, call);
      touch(call.id);
    }
    const before = [call.name, call.args, call.output, call.details, call.status, call.durationMs, call.startedAt];
    call.name = name;
    if (ctx.args && typeof ctx.args === "object") call.args = ctx.args as Record<string, unknown>;
    if (result) {
      call.output = textOf(result.content);
      call.details = result.details;
    }
    if (result !== undefined && !ctx.isPartial) {
      call.status = ctx.isError ? "fail" : "ok";
      call.durationMs = ctx.durationMs ?? call.durationMs;
    } else if (ctx.executionStarted) {
      if (isActive(call)) call.status = "running";
      call.startedAt ??= toolStartedAt?.(call.id) ?? now();
    }
    const after = [call.name, call.args, call.output, call.details, call.status, call.durationMs, call.startedAt];
    if (after.some((v, i) => v !== before[i])) touch(call.id);
  };

  const clearPreviewOnAssistantOutput = (message: MessageLike): void => {
    if (!lastCompletedMinimalCall || !Array.isArray(message.content)) return;
    const showThinking = levelOf("thinking") !== "hidden" && thinkingVisible();
    if (
      (message.content as Block[]).some(
        b => (b.type === "text" && b.text?.trim()) || (showThinking && b.type === "thinking" && b.thinking?.trim()),
      )
    ) {
      lastCompletedMinimalCall = undefined;
    }
  };

  const thinkingText = (blocks: readonly Block[]): string =>
    blocks.flatMap(b => (b.type === "thinking" && b.thinking?.trim() ? [b.thinking.trim()] : [])).join("\n\n");

  const foldsThinking = (): boolean => {
    const level = levelOf("thinking");
    return level !== "hidden" && level !== "native" && level !== "persistent";
  };

  // The grouped call the transcript ends on, if no break or standalone row follows it.
  const trailingCall = (): string | undefined => {
    for (let i = committed.length - 1; i >= 0; i--) {
      const item = committed[i]!;
      if (item.t !== "call") return undefined;
      const level = levelOf(item.name);
      if (level === "hidden") continue;
      return level === "native" || level === "persistent" || !foldsThinkingWith(levelOf, item.name) ? undefined : item.id;
    }
    return undefined;
  };

  // Where an assistant message's thinking folds: into its first tool call when no reply text precedes that call,
  // otherwise back into the grouped call right before the message.
  const foldTargetOf = (message: MessageLike): { readonly id: string; readonly after: boolean } | undefined => {
    if (!foldsThinking() || message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
    const blocks = message.content as Block[];
    if (!thinkingText(blocks)) return undefined;
    const first = thinkingFoldTarget(blocks);
    if (first) return first.id && foldsThinkingWith(levelOf, first.name) ? { id: first.id, after: false } : undefined;
    if (levelOf("thinking") === "minimal") return undefined;
    const previous = trailingCall();
    return previous ? { id: previous, after: true } : undefined;
  };

  // Must run before the message's own items are committed.
  const noteThought = (message: MessageLike): void => {
    const target = foldTargetOf(message);
    if (!target) return;
    const text = thinkingText(message.content as Block[]);
    if (!target.after) {
      thoughts.set(target.id, text);
      return;
    }
    const earlier = thoughtsAfter.get(target.id);
    thoughtsAfter.set(target.id, earlier ? `${earlier}\n\n${text}` : text);
    if (message.timestamp !== undefined) foldedBack.add(message.timestamp);
  };

  const commitMessage = (message: MessageLike, items: readonly Item[]): void => {
    noteThought(message);
    committed.push(...items);
    if (message.role === "assistant" && message.timestamp !== undefined) committedMessages.add(message.timestamp);
  };

  const itemsOfMessage = (message: MessageLike, liveThinking = false): Item[] => {
    if (message.role === "toolResult") return [];
    if (message.role !== "assistant") return [BREAK];
    if (!Array.isArray(message.content)) return [];
    const level = levelOf("thinking");
    const thoughtBoundary =
      level === "persistent"
        ? BREAK
        : level === "minimal"
          ? THOUGHT
          : liveThinking && (level === "inline" || level === "inline-until-done")
            ? LIVE_THINKING_BREAK
            : undefined;
    const out: Item[] = [];
    for (const b of message.content as Block[]) {
      if (b.type === "text" && b.text?.trim()) out.push(BREAK);
      else if (thoughtBoundary && b.type === "thinking" && b.thinking?.trim()) out.push(thoughtBoundary);
      else if (b.type === "toolCall" && b.id && b.name) out.push({ t: "call", id: b.id, name: b.name });
    }
    return out;
  };

  const splits = (item: Item): boolean => item.t === "break" || (item.t === "thought" && thinkingVisible());

  // Whether the segments changed.
  const rebuild = (): boolean => {
    const items = [...committed, ...streaming];
    const visible = thinkingVisible();
    const sig = `${visible}:` + items.map(i => (i.t === "call" ? i.id : i.t === "thought" ? "~" : "|")).join(",");
    if (sig === signature) return false;
    signature = sig;
    builtVisible = visible;
    segmentOf = new Map();
    segmentCount = 0;
    let segment: { ids: string[]; index: number; drawn: boolean } | undefined;
    for (const item of items) {
      // Thoughts ride on their calls; they never break a run of calls into separate rows.
      if (item.t === "thought") continue;
      const level = item.t === "call" ? levelOf(item.name) : undefined;
      if (item.t !== "call" || level === "native" || level === "persistent") {
        segment = undefined;
        continue;
      }
      segment ??= { ids: [], index: segmentCount++, drawn: false };
      segment.ids.push(item.id);
      segment.drawn ||= level !== "hidden";
      segmentOf.set(item.id, segment);
    }
    return true;
  };

  const inLiveSegment = (id: string): boolean => {
    const segment = segmentOf.get(id);
    return !segment || segment.index >= liveFrom;
  };

  const view: CallView = {
    getCall: id => calls.get(id),
    canPublish(id) {
      if (published.has(id)) return true;
      const items = [...committed, ...streaming];
      let found = false;
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i]!;
        if (splits(item)) {
          if (found) {
            published.add(id);
            return true;
          }
          continue;
        }
        if (item.t !== "call") continue;
        found ||= item.id === id;
        if (!found || levelOf(item.name) === "hidden" || levelOf(item.name) === "native") continue;
        const call = calls.get(item.id);
        if (!call || isActive(call)) return false;
      }
      if (found) published.add(id);
      return found;
    },
    getThought: id => thoughts.get(id),
    getThoughtAfter: id => thoughtsAfter.get(id),
    isRecent(id, count) {
      if (foldsHeld()) return true;
      let seen = 0;
      for (const items of [streaming, committed]) {
        for (let i = items.length - 1; i >= 0; i--) {
          const item = items[i]!;
          if (item.t !== "call" || levelOf(item.name) !== "inline-until-done") continue;
          if (item.id === id) return seen < count;
          if (++seen >= count) return false;
        }
      }
      return false;
    },
    getSegment(id) {
      // Pi's thinking toggle regroups history at the next draw.
      if (thinkingVisible() !== builtVisible) rebuild();
      const segment = segmentOf.get(id);
      return segment && { ids: segment.ids, live: segment.index >= liveFrom };
    },
  };

  return {
    view,
    observeRender,
    structureVersion: (): number => structure,
    callVersion: (id: string): number => callTouched.get(id) ?? 0,
    hasCommitted: (message: MessageLike): boolean => message.timestamp !== undefined && committedMessages.has(message.timestamp),
    // Whether this assistant message's thinking draws inside the tool row above it instead of in the message.
    foldsBack(message: MessageLike): boolean {
      if (message.timestamp === undefined) return false;
      if (committedMessages.has(message.timestamp)) return foldedBack.has(message.timestamp);
      return foldTargetOf(message)?.after ?? false;
    },
    hasActiveCalls: () => [...calls.values()].some(isActive),
    activeMinimalCalls: (): readonly Call[] =>
      [...calls.values()].filter(c => isActive(c) && levelOf(c.name) === "minimal" && inLiveSegment(c.id)),
    // The dock keeps the last result through the gap before the next output.
    completedPreview: (): Call | undefined => lastCompletedMinimalCall,
    startExecution(id: string) {
      lastCompletedMinimalCall = undefined;
      const call = calls.get(id);
      if (call) call.startedAt ??= toolStartedAt?.(id) ?? now();
      touch(id);
    },
    finishExecution(id: string, isError: boolean, durationMs: number | undefined): boolean {
      const call = calls.get(id);
      if (!call) return false;
      touch(id);
      call.status = isError ? "fail" : "ok";
      if (durationMs !== undefined) call.durationMs = durationMs;
      if (levelOf(call.name) === "minimal") lastCompletedMinimalCall = call;
      return true;
    },
    restoreBranch(entries: readonly BranchEntry[]) {
      lastCompletedMinimalCall = undefined;
      structure++;
      thoughts.clear();
      thoughtsAfter.clear();
      published.clear();
      committedMessages.clear();
      foldedBack.clear();
      committed = [];
      for (const entry of entries) {
        if (entry.type === "message" && entry.message) commitMessage(entry.message, itemsOfMessage(entry.message));
        else if (entry.type === "custom_message" || entry.type === "compaction" || entry.type === "branch_summary") committed.push(BREAK);
      }
      streaming = [];
      signature = undefined;
      liveFrom = Number.POSITIVE_INFINITY;
      rebuild();
    },
    startRun() {
      lastCompletedMinimalCall = undefined;
      structure++;
      rebuild();
      liveFrom = segmentCount;
    },
    settleRun() {
      lastCompletedMinimalCall = undefined;
      structure++;
      // Held folds keep the run's segments open; releasing them settles the run again.
      if (!foldsHeld()) liveFrom = Number.POSITIVE_INFINITY;
      for (const call of calls.values()) if (isActive(call)) call.status = "fail";
      committed = committed.filter(item => item !== LIVE_THINKING_BREAK);
      streaming = [];
      rebuild();
    },
    startMessage(message: MessageLike, liveThinking: boolean) {
      if (message.role === "assistant") {
        clearPreviewOnAssistantOutput(message);
        streaming = itemsOfMessage(message, liveThinking);
      } else committed.push(...itemsOfMessage(message));
      structure++;
      rebuild();
    },
    updateAssistant(message: MessageLike, liveThinking: boolean) {
      clearPreviewOnAssistantOutput(message);
      const previous = streaming;
      streaming = itemsOfMessage(message, liveThinking);
      // Text growth within a block does not change segment boundaries.
      if (
        builtVisible === thinkingVisible() &&
        previous.length === streaming.length &&
        streaming.every((item, i) => {
          const before = previous[i];
          return item === before || (item.t === "call" && before?.t === "call" && item.id === before.id && item.name === before.name);
        })
      )
        return;
      if (rebuild()) structure++;
    },
    finishAssistant(message: MessageLike, liveThinking: boolean) {
      clearPreviewOnAssistantOutput(message);
      commitMessage(message, itemsOfMessage(message, liveThinking && levelOf("thinking") === "inline"));
      streaming = [];
      structure++;
      rebuild();
    },
  };
};
