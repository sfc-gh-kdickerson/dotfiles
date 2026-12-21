import { type KeybindingHints, type Theme, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, Container } from "@earendil-works/pi-tui";
import type { ToolPresentation } from "./api.ts";
import { RENDER_DEPENDENCIES } from "../hyper-pi/cache-contract.ts";
import { createCallRenderer } from "./call-renderer.ts";
import { createCallStore, isActive } from "./call-store.ts";
import { type Config, type Level, TOOL_VIEWS, type ToolView } from "./config.ts";

type Message = { role?: string; content?: unknown };
/** The session events that shape a transcript's tool rows. */
export type TranscriptEvent =
  | { type: "agent_start" | "agent_settled" }
  | { type: "message_start" | "message_update" | "message_end"; message: Message }
  | { type: "tool_execution_start"; toolCallId: string; parentToolCallId?: string }
  | { type: "tool_execution_end"; toolCallId: string; parentToolCallId?: string; isError: boolean; durationMs?: number };

const transcriptTypes: ReadonlySet<string> = new Set<TranscriptEvent["type"]>([
  "agent_start",
  "agent_settled",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_end",
]);
/** Session events of other types pass through a transcript untouched. */
const isTranscriptEvent = (event: { readonly type: string }): event is TranscriptEvent => transcriptTypes.has(event.type);

/**
 * Quiet tool rows for one transcript: the call store fed by that transcript's events, and the renderers whose rows
 * read it. Each transcript (the main session, a subagent's) needs its own so calls and segments never mix.
 */
export const createToolRows = (options: {
  config: Config;
  presentations: ReadonlyMap<string, ToolPresentation>;
  levelOf(name: string): Level;
  thinkingVisible(): boolean;
  /** Actual execution starts for tools replayed from a live transcript, in wall-clock milliseconds. */
  toolStartedAt?(id: string): number | undefined;
  /** Whether inline thinking is mounted, so live thinking separates segments. */
  inlineThinking(): boolean;
  /** Called whenever a row renders, e.g. to keep a working indicator in sync. */
  onRender?(): void;
}) => {
  const { levelOf, thinkingVisible } = options;
  const calls = createCallStore(levelOf, Date.now, thinkingVisible, options.toolStartedAt);
  let presentations = options.presentations;
  let renderer = createCallRenderer(options.config, calls.view, presentations, Date.now, thinkingVisible);
  let running = false;
  let requestRender: () => void = () => {};
  let keyText: KeybindingHints["keyText"] = () => "";
  const toolView = (expanded: boolean): ToolView => (expanded ? "expanded" : "collapsed");
  const liveThinking = () => options.inlineThinking() && running;

  // Settled rows reuse their frames; live calls still draw on every tick.
  const settled = (id: string): boolean => {
    const call = calls.view.getCall(id);
    if (!call || isActive(call)) return false;
    if (levelOf(call.name) === "persistent") return true;
    const segment = calls.view.getSegment(id);
    return (
      !!segment &&
      !segment.live &&
      !segment.ids.some(i => {
        const c = calls.view.getCall(i);
        return !c || isActive(c);
      })
    );
  };

  type Frame = { key: readonly unknown[]; lines: string[] };
  const sameKey = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);
  const emptyLines: string[] = [];
  const hiddenKey = [emptyLines];

  class Row implements Component {
    theme: Theme | undefined;
    expanded = false;
    pad = 1;
    readonly id: string;
    // One frame per tool view, so switching back to a view reuses what it drew.
    private readonly frames = new Map<ToolView, Frame>();
    private thoughts: { structure: number; ids: readonly string[] | undefined; values: readonly unknown[] } | undefined;
    private settlement: { key: readonly unknown[]; value: boolean } | undefined;

    constructor(id: string) {
      this.id = id;
    }

    private inputs(width: number): readonly unknown[] {
      const call = calls.view.getCall(this.id);
      const level = call && levelOf(call.name);
      const segment = level === "persistent" ? undefined : calls.view.getSegment(this.id);
      const revision = call && presentations.get(call.name)?.revision?.(call.args);
      const structure = calls.structureVersion();
      if (!this.thoughts || this.thoughts.structure !== structure || this.thoughts.ids !== segment?.ids) {
        const values = (segment?.ids ?? [this.id]).flatMap(id => [id, calls.view.getThought(id), calls.view.getThoughtAfter(id)]);
        this.thoughts = {
          structure,
          ids: segment?.ids,
          values: this.thoughts && sameKey(this.thoughts.values, values) ? this.thoughts.values : values,
        };
      }
      // Only this row's calls and folded thoughts affect its history, not unrelated transcript events.
      return [
        this.expanded,
        calls.callVersion(this.id),
        segment?.live,
        !this.expanded && levelOf("thinking") === "minimal" && (level === "minimal" || level === "persistent")
          ? calls.view.canPublish?.(this.id)
          : undefined,
        this.thoughts.values,
        thinkingVisible(),
        renderer,
        this.theme,
        keyText,
        width,
        this.pad,
        revision,
      ];
    }

    private hiddenGroupMember(): boolean {
      const call = calls.view.getCall(this.id);
      const segment = call && levelOf(call.name) !== "persistent" ? calls.view.getSegment(this.id) : undefined;
      return !!segment && !segment.live && segment.ids[0] !== this.id;
    }

    private isSettled(): boolean {
      const call = calls.view.getCall(this.id);
      const key = [calls.structureVersion(), calls.callVersion(this.id), thinkingVisible(), call && levelOf(call.name)];
      if (!this.settlement || !sameKey(this.settlement.key, key)) this.settlement = { key, value: settled(this.id) };
      return this.settlement.value;
    }

    [RENDER_DEPENDENCIES](): readonly unknown[] | undefined {
      if (!this.theme) return undefined;
      if (this.hiddenGroupMember()) return hiddenKey;
      return this.isSettled() ? this.inputs(0) : undefined;
    }

    render(width: number): string[] {
      if (!this.theme) return emptyLines;
      if (this.hiddenGroupMember()) return emptyLines;
      const view = toolView(this.expanded);
      const key = this.inputs(width);
      const frame = this.frames.get(view);
      if (frame && sameKey(frame.key, key)) return frame.lines;
      const lines = renderer.drawCall(this.id, { th: this.theme, width, pad: " ".repeat(this.pad), keyText }, view);
      if (this.isSettled()) this.frames.set(view, { key, lines });
      else this.frames.clear();
      return lines;
    }

    invalidate(): void {
      this.frames.clear();
    }
  }

  const empty = new Container();
  const quiet = (name: string): ToolRenderers => ({
    renderShell: "self",
    renderCall: (_args, theme, context) => {
      calls.observeRender(name, context);
      requestRender = context.invalidate;
      keyText = context.keyText;
      const row = context.lastComponent instanceof Row ? context.lastComponent : new Row(context.toolCallId);
      row.theme = theme;
      row.expanded = context.expanded;
      row.pad = context.outputPad;
      options.onRender?.();
      return row;
    },
    renderResult: (result, _options, _theme, context) => {
      calls.observeRender(name, context, result);
      requestRender = context.invalidate;
      keyText = context.keyText;
      options.onRender?.();
      return empty;
    },
  });

  return {
    calls,
    get renderer() {
      return renderer;
    },
    /** Redraw with new settings; rows Pi already built keep reading this store. */
    configure(config: Config, next: ReadonlyMap<string, ToolPresentation>) {
      presentations = next;
      renderer = createCallRenderer(config, calls.view, presentations, Date.now, thinkingVisible);
    },
    /** Quiet renderers for a tool, or undefined when the tool keeps its own renderer. */
    renderersFor: (name: string): ToolRenderers | undefined => (levelOf(name) === "native" ? undefined : quiet(name)),
    toolView,
    /** The view after `current` in the Ctrl+O cycle. */
    nextView: (current: ToolView): ToolView => TOOL_VIEWS[(TOOL_VIEWS.indexOf(current) + 1) % TOOL_VIEWS.length]!,
    requestRender: () => requestRender(),
    /** After held folds are released: settle a run that ended while they were held. */
    releaseHeld() {
      if (!running) calls.settleRun();
    },
    restore: (messages: readonly Message[]) => calls.restoreBranch(messages.map(message => ({ type: "message", message }))),
    observe(event: { readonly type: string }) {
      if (!isTranscriptEvent(event)) return;
      switch (event.type) {
        case "agent_start":
          running = true;
          calls.startRun();
          break;
        case "agent_settled":
          running = false;
          calls.settleRun();
          break;
        case "message_start":
          calls.startMessage(event.message, liveThinking());
          break;
        case "message_update":
          if (event.message.role === "assistant") calls.updateAssistant(event.message, liveThinking());
          break;
        case "message_end":
          if (event.message.role === "assistant") calls.finishAssistant(event.message, liveThinking());
          break;
        case "tool_execution_start":
          if (!event.parentToolCallId) calls.startExecution(event.toolCallId);
          break;
        case "tool_execution_end":
          if (!event.parentToolCallId) return calls.finishExecution(event.toolCallId, event.isError, event.durationMs);
          break;
      }
      return false;
    },
  };
};
