import type { AgentSessionEvent, ExtensionAPI, Theme, ThemeColor, ToolRenderers } from "@earendil-works/pi-coding-agent";

export { createTranscriptNoticeRenderer, renderTranscriptNotice, type TranscriptNotice } from "./notification-heading.ts";

type Events = ExtensionAPI["events"];
const COLLECT = "quiet-transcript:v1:tool-presentations";

export type ToolBodyCall = {
  readonly args: Readonly<Record<string, unknown>>;
  readonly details: unknown;
  readonly status: "pending" | "running" | "ok" | "fail";
  readonly output: string;
};
/** live: an inline block; expanded: the bounded per-call history view. */
export type ToolBodyView = "live" | "expanded";
export type ToolBodyOptions = { readonly th: Theme; readonly maxRows: number; readonly view: ToolBodyView };

export type NestedStatus = "ok" | "error" | "cancelled" | "pending";
export type NestedCall = {
  readonly name: string;
  readonly status: NestedStatus;
  readonly error?: string;
};

/** A nested call's name for display: MCP tools read `mcp::server::tool` rather than `mcp__server__tool`. */
export const nestedName = (name: string): string => (name.startsWith("mcp__") ? name.replaceAll("__", "::") : name);

/** The glyph and tone for a nested call's status, shared by every view that lists nested calls. */
export const nestedIcon = (th: Theme, status: NestedStatus): string =>
  status === "ok"
    ? th.fg("success", "✓")
    : status === "error"
      ? th.fg("error", "✗")
      : status === "cancelled"
        ? th.fg("muted", "⊘")
        : th.fg("warning", "…");

export type ToolPresentation = {
  readonly label?: string;
  readonly icon?: string;
  readonly color?: ThemeColor;
  /** Actual nested calls, used for collapsed tool and failure tallies. */
  readonly nested?: (details: unknown) => readonly NestedCall[];
  /** Lines drawn under the call's header. Styled, unclipped; respect maxRows in Expanded. */
  readonly body?: (call: ToolBodyCall, options: ToolBodyOptions) => readonly string[] | undefined;
  /** Full text under the call's header in Expanded, wrapped to fit instead of using the preview row budget. */
  readonly expandedBody?: (call: ToolBodyCall) => string | undefined;
  /** Durable one-line receipt appended to collapsed transcript summaries. */
  readonly collapsedReceipt?: (call: ToolBodyCall) => string | undefined;
  /**
   * Open Collapsed rows show only the first `rows` lines of a successful result, then a count of the rest; `text`
   * picks the part worth previewing. Running calls show no result text; failures show in full.
   */
  readonly collapsedOutput?: { readonly rows: number; readonly text?: (output: string) => string };
  readonly summarize?: (args: Readonly<Record<string, unknown>>, cwd: string) => string | undefined;
  /** Changes whenever `body` would draw the same call differently, such as once background formatting settles. */
  readonly revision?: (args: Readonly<Record<string, unknown>>) => unknown;
};

type Collect = (name: string, presentation: ToolPresentation) => void;

/** Declare presentation for an exact tool name during extension setup. */
export const publishToolPresentation = (events: Events, name: string, presentation: ToolPresentation) =>
  events.on(COLLECT, collect => (collect as Collect)(name, presentation));

export const collectToolPresentations = (events: Events): ReadonlyMap<string, ToolPresentation> => {
  const presentations = new Map<string, ToolPresentation>();
  const collect: Collect = (name, presentation) => {
    if (name && !presentations.has(name)) presentations.set(name, presentation);
  };
  events.emit(COLLECT, collect);
  return presentations;
};

export type TranscriptTiming = {
  elapsedMs?(): number;
  toolStartedAt?(id: string): number | undefined;
};

/** Quiet tool rows for a transcript that Pi's interactive mode does not draw, such as a subagent's. */
export type QuietTranscript = {
  /** Quiet renderers for a tool, or undefined when the tool keeps its own renderer. */
  renderersFor(name: string): ToolRenderers | undefined;
  /** Seed rows and their timing from the running transcript. Tool start times use the wall clock. */
  restore(messages: readonly { role?: string; content?: unknown }[], timing?: TranscriptTiming): void;
  /** Feed the transcript's session events; ones that do not shape tool rows are ignored. */
  observe(event: AgentSessionEvent): void;
  /** Status and detail rows for calls still running, which collapsed history omits; empty when none are running. */
  liveRows(theme: Theme, width: number): string[];
  /** Ctrl+O's next view and its tools-expanded state. */
  cycleView(expanded: boolean): { expanded: boolean; label: string };
  /** The view Ctrl+O would switch to. */
  nextViewLabel(expanded: boolean): string;
};

const TRANSCRIPT = "quiet-transcript:v1:transcript";
type Provide = (create: () => QuietTranscript) => void;

/** Offer quiet rows for other transcripts. */
export const provideQuietTranscript = (events: Events, create: () => QuietTranscript) =>
  events.on(TRANSCRIPT, provide => (provide as Provide)(create));

/** Quiet rows for a new transcript, or undefined when quiet-transcript is not loaded. */
export const requestQuietTranscript = (events: Events): QuietTranscript | undefined => {
  let create: (() => QuietTranscript) | undefined;
  const provide: Provide = offered => {
    create ??= offered;
  };
  events.emit(TRANSCRIPT, provide);
  return create?.();
};
