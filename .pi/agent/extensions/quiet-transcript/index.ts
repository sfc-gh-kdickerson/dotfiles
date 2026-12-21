// Quiet tool rows. A segment is the run of tool calls between two pieces of visible content
// (assistant text or inline thinking, a user message, any other transcript entry). While the agent runs,
// consecutive `minimal` calls in a segment share a summary of the calls that have finished. `inline` calls (edit, write)
// show their diff, and the working row shows elapsed time, tokens, and the call in flight.
// Once the agent settles, foldable segments become compact or grouped summaries. Persistent calls
// keep their own blocks and separate the summaries on either side:
//   ▸ 󰏫 src/config.ts +2 -1 · 󰈙 2 󰍉  3 · 󰅖 1 failed · 14.2s
// Ctrl+O toggles Collapsed and Expanded. Expanded shows a header per call and bounded previews.
// Minimal thinking shows on the working row and leaves only a headline in history.
//
// Rows are drawn at frame time from a store fed by the tool rows' own render calls (status, args,
// results) and by message events (transcript order and the text between calls). Rows that another row
// draws for them render nothing, which pi's self shell turns into zero lines.
//
// Settings (`quietTranscript` in settings.json, all optional):
//   collapsedView: "compact" | "grouped" | "auto" (group when the compact summary would be clipped)
//   lead: "icon" | "dot" | "icon+dot" | "bar"
//   levels: { [toolName]: "persistent" | "inline" | "inline-until-done" | "minimal" | "hidden" | "native" }
//   inline stays open until the run settles. inline-until-done keeps running calls and the latest inlineKeep calls
//   open until the run settles. persistent keeps its block; native keeps the tool's renderer.
//   inlineKeep: recent inline-until-done calls kept open during a run (default 5)
//   levels.thinking uses the same modes; inline-until-done folds when the assistant message finishes.
//   levels.bash: "native" also keeps Pi's frame for user shell commands (! and !!).
//   skillReads: label SKILL.md reads as skill calls (display only; uses the read level)
//   skillInvocations: draw /skill:name messages as a quiet skill row (default true)
//   redrawOnSettle: fully redraw the screen when a run settles (default false)
// Ctrl+F (with an empty editor) holds folds: nothing already drawn changes while you read back, and releasing
// them, or sending the next prompt, applies them with one redraw.
//   diffLines, writeLines: preview caps for edit and write blocks

import {
  AssistantMessageComponent,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings, isKeyRelease, matchesKey, truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import { getComposer } from "../composer/focus.ts";
import { withTui } from "../lib/tui.ts";
import { collectToolPresentations, provideQuietTranscript, type ToolPresentation, type TranscriptTiming } from "./api.ts";
import { foldsHeld, setFoldsHeld } from "./fold-hold.ts";
import { loadConfig, readConfig, toolLevel, TOOL_VIEWS, type ToolView } from "./config.ts";
import { ACP_NUDGE, renderAcpNudge } from "./acp-nudge.ts";
import { mountSkillInvocation } from "./skill-mount.ts";
import { mountInlineThinking, mountUserShell, type ThinkingMount } from "./thinking-mount.ts";
import { createToolRows } from "./tool-rows.ts";
import { compactDelegateNotification } from "./delegate-notification.ts";
import { createWorkingIndicator } from "./working.ts";
import { setComposerWidget } from "../composer-layout/api.ts";

type AssistantMessage = Parameters<AssistantMessageComponent["updateContent"]>[0];

// Pi's loader hands extensions its own pi-tui, whose keybindings include the app actions; the typings see a second
// copy of pi-tui without them.
const appKeybindings = (): KeybindingsManager => getKeybindings() as unknown as KeybindingsManager;

export default function (pi: ExtensionAPI) {
  let config = readConfig(undefined);
  const levelOf = (name: string) => toolLevel(config, name);
  let shutdownThinkingVisible: boolean | undefined;
  // getSettings() deep-clones every setting, and one frame asks per row. Share one read per synchronous pass;
  // the microtask drops it, so a toggle is seen by the next frame.
  let visibleNow: boolean | undefined;
  const thinkingVisible = () => {
    if (shutdownThinkingVisible !== undefined) return shutdownThinkingVisible;
    if (visibleNow === undefined) {
      visibleNow = pi.getSettings().hideThinkingBlock !== true;
      queueMicrotask(() => (visibleNow = undefined));
    }
    return visibleNow;
  };
  let thinkingUI: ThinkingMount | undefined;
  let presentations: ReadonlyMap<string, ToolPresentation> = new Map();
  // One set of rows for the main transcript: on /reload Pi rebuilds the chat before session_start, so rows it builds
  // must keep reading the store that session_start restores.
  const rows = createToolRows({
    config,
    presentations,
    levelOf,
    thinkingVisible,
    inlineThinking: () => !!thinkingUI,
    onRender: () => {
      syncToolsExpanded();
      working.tick();
    },
  });
  const working = createWorkingIndicator({
    drawWorkingRow: (theme, stats, active, width, thinking) => rows.renderer.drawWorkingRow(theme, stats, active, width, thinking),
    // Expanded draws calls in the transcript, so the row keeps only run stats and thinking.
    activeCalls: () => (ui?.getToolsExpanded() ? [] : rows.calls.activeMinimalCalls()),
    completedPreview: () => (ui?.getToolsExpanded() ? undefined : rows.calls.completedPreview()),
    showsThinking: () => levelOf("thinking") === "minimal",
    hasActiveCalls: () => rows.calls.hasActiveCalls(),
    requestRender: () => rows.requestRender(),
  });
  let ui: ExtensionContext["ui"] | undefined;

  let disposeUserShell: (() => void) | undefined;
  let disposeSkills: (() => void) | undefined;
  let tuiHandle: TUI | undefined;
  let offToolViewInput: (() => void) | undefined;
  let runActive = false;
  let offFoldHoldInput: (() => void) | undefined;

  // Agent transcript views keep their own rows; a message's thinking folds and shows by the rows that committed it.
  const viewRows = new Set<WeakRef<typeof rows>>();
  const ownerOf = (message: AssistantMessage): typeof rows | undefined => {
    for (const ref of viewRows) {
      const own = ref.deref();
      if (!own) viewRows.delete(ref);
      else if (own.calls.hasCommitted(message)) return own;
    }
    return undefined;
  };
  const foldsBack = (message: AssistantMessage): boolean => (ownerOf(message) ?? rows).calls.foldsBack(message);
  // An agent view expands its messages itself; the main transcript follows Pi's tools-expanded state.
  const showsThinking = (message: AssistantMessage, expanded: boolean): boolean => {
    const own = ownerOf(message);
    if (own) return expanded;
    return ui ? rows.toolView(ui.getToolsExpanded()) !== "collapsed" : false;
  };

  const restoreBranch = (ctx: ExtensionContext): void => {
    rows.calls.restoreBranch(ctx.sessionManager.getBranch());
    thinkingUI?.refresh();
  };

  // Pi also toggles expansion on its own (app.tools.expand outside the composer). Leaving Expanded that way lands on
  // Collapsed, matching Pi's own collapsed state.
  let expansionUi: ExtensionContext["ui"] | undefined;
  let lastToolsExpanded = false;
  const syncToolsExpanded = (): void => {
    const expanded = expansionUi?.getToolsExpanded() ?? false;
    if (lastToolsExpanded && !expanded) {
      thinkingUI?.refresh();
    }
    lastToolsExpanded = expanded;
  };

  const syncHoldStatus = (): void => {
    ui?.setStatus("fold-hold", foldsHeld() && ui ? ui.theme.fg("warning", "folds held") : undefined);
  };
  const holdFolds = (): void => {
    setFoldsHeld(true);
    syncHoldStatus();
  };
  // Applies what the hold deferred: settled runs collapse, finished thinking folds, one full redraw.
  const releaseFolds = (): void => {
    if (!foldsHeld()) return;
    setFoldsHeld(false);
    rows.releaseHeld();
    for (const ref of viewRows) ref.deref()?.releaseHeld();
    thinkingUI?.refresh();
    // Mid-run, finished thinking folds at settle like any other, and the message in flight keeps streaming.
    if (!runActive) thinkingUI?.fold();
    syncHoldStatus();
    rows.requestRender();
    tuiHandle?.requestRender(true);
  };

  const switchToolView = (ui: ExtensionContext["ui"], requested?: ToolView) => {
    expansionUi = ui;
    const expanded = ui.getToolsExpanded();
    const current = rows.toolView(expanded);
    const next = requested ?? rows.nextView(current);
    if (next === current) return;
    if ((next === "expanded") !== expanded) ui.setToolsExpanded(next === "expanded");
    lastToolsExpanded = next === "expanded";
    thinkingUI?.refresh();
    tuiHandle?.requestRender(true);
  };

  pi.registerToolRenderer((toolName, next) => rows.renderersFor(toolName) ?? next());
  // Other transcripts (an agent's, in its inspector) get their own rows with the same settings.
  provideQuietTranscript(pi.events, () => {
    let timing: TranscriptTiming | undefined;
    const own = createToolRows({
      config,
      presentations,
      levelOf,
      thinkingVisible,
      inlineThinking: () => !!thinkingUI,
      toolStartedAt: id => timing?.toolStartedAt?.(id),
    });
    viewRows.add(new WeakRef(own));
    let runStartedAt = Date.now();
    let outputTokens = 0;
    return {
      renderersFor: own.renderersFor,
      restore(messages, nextTiming) {
        timing = nextTiming;
        own.restore(messages);
        thinkingUI?.refresh();
      },
      observe(event) {
        own.observe(event);
        if (event.type === "agent_start") {
          runStartedAt = Date.now();
          outputTokens = 0;
        }
        if (event.type === "message_end") {
          if (event.message.role === "assistant") outputTokens += event.message.usage.output;
          thinkingUI?.refresh();
        }
      },
      liveRows(theme, width) {
        const active = own.calls.activeMinimalCalls();
        if (!active.length) return [];
        const stats = { elapsedMs: timing?.elapsedMs?.() ?? Date.now() - runStartedAt, tokens: outputTokens, estimated: false };
        return [truncateToWidth(own.renderer.drawWorkingRow(theme, stats, active, width, ""), width, "…")];
      },
      nextViewLabel: expanded => own.nextView(own.toolView(expanded)),
      cycleView(expanded) {
        const next = own.nextView(own.toolView(expanded));
        return { expanded: next === "expanded", label: next };
      },
    };
  });
  pi.registerCommand("tool-view", {
    description: "Switch tool output: collapsed, expanded",
    getArgumentCompletions: prefix => TOOL_VIEWS.filter(view => view.startsWith(prefix)).map(view => ({ value: view, label: view })),
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      const name = args.trim();
      const requested = TOOL_VIEWS.find(view => view === name);
      if (name && !requested) {
        ctx.ui.notify("Usage: /tool-view [collapsed|expanded]", "warning");
        return;
      }
      switchToolView(ctx.ui, requested);
    },
  });
  pi.registerEntryRenderer(ACP_NUDGE, renderAcpNudge);
  pi.registerMarkdownTransformer(markdown => compactDelegateNotification(markdown) ?? markdown, { messageTypes: ["user"] });

  pi.on("session_start", (_event, ctx) => {
    config = loadConfig(pi, ctx);
    presentations = collectToolPresentations(pi.events);
    rows.configure(config, presentations);
    ui = ctx.hasUI ? ctx.ui : undefined;
    working.halt();
    working.bind(ui && { ...ui, setWidget: (key, content) => setComposerWidget(pi.events, ctx, key, content) });
    expansionUi = ui;
    lastToolsExpanded = ui?.getToolsExpanded() ?? false;
    thinkingUI?.dispose();
    const thinkingLevel = levelOf("thinking");
    thinkingUI =
      ctx.mode === "tui" && thinkingLevel !== "native"
        ? mountInlineThinking(
            thinkingLevel,
            levelOf,
            () => ui?.theme,
            showsThinking,
            foldsBack,
            config.previewRows.thinking,
            thinkingVisible,
          )
        : undefined;
    ui?.setHiddenThinkingLabel("");
    disposeUserShell?.();
    disposeUserShell = ctx.mode === "tui" && levelOf("bash") !== "native" ? mountUserShell(() => ui?.theme) : undefined;
    disposeSkills?.();
    disposeSkills = ctx.mode === "tui" && config.skillInvocations ? mountSkillInvocation(() => ui?.theme) : undefined;
    pi.events.emit("transcript:renderers-changed", undefined);
    offToolViewInput?.();
    offToolViewInput = undefined;
    offFoldHoldInput?.();
    offFoldHoldInput = undefined;
    setFoldsHeld(false);
    tuiHandle = undefined;
    if (ctx.mode === "tui" && ui) {
      withTui(ctx, "quiet-transcript-redraw", tui => {
        tuiHandle = tui;
      });
      offToolViewInput = ui.onTerminalInput(data => {
        if (isKeyRelease(data) || !appKeybindings().matches(data, "app.tools.expand") || !tuiHandle || !getComposer(tuiHandle)) return;
        switchToolView(ctx.ui);
        return { consume: true };
      });
      offFoldHoldInput = ui.onTerminalInput(data => {
        if (isKeyRelease(data) || !matchesKey(data, "ctrl+f") || !tuiHandle) return;
        // In a non-empty editor Ctrl+F stays Pi's cursor-right.
        if (getComposer(tuiHandle)?.getText() !== "") return;
        if (foldsHeld()) releaseFolds();
        else holdFolds();
        return { consume: true };
      });
    }
    syncHoldStatus();
    restoreBranch(ctx);
  });
  pi.on("session_shutdown", () => {
    // Pi can still render the old transcript while loading the next runtime.
    shutdownThinkingVisible = thinkingVisible();
    working.stop();
    thinkingUI?.dispose();
    thinkingUI = undefined;
    disposeUserShell?.();
    disposeUserShell = undefined;
    disposeSkills?.();
    disposeSkills = undefined;
    offToolViewInput?.();
    offToolViewInput = undefined;
    offFoldHoldInput?.();
    offFoldHoldInput = undefined;
    setFoldsHeld(false);
    syncHoldStatus();
    tuiHandle = undefined;
    ui = undefined;
  });
  pi.on("session_tree", (_event, ctx) => restoreBranch(ctx));
  pi.on("session_compact", (_event, ctx) => restoreBranch(ctx));

  pi.on("before_agent_start", () => releaseFolds());
  pi.on("agent_start", event => {
    runActive = true;
    working.startRun();
    rows.observe(event);
  });
  pi.on("agent_settled", event => {
    runActive = false;
    rows.observe(event);
    if (!foldsHeld()) thinkingUI?.fold();
    working.settleRun();
    rows.requestRender();
    // The run's rows just collapsed. A differential render leaves the editor where the taller
    // transcript ended, mid-screen; a full redraw puts the transcript end, and the editor, at the bottom,
    // but rewrites the whole transcript, which is slow in long sessions.
    if (config.redrawOnSettle && !foldsHeld()) tuiHandle?.requestRender(true);
  });

  pi.on("message_start", event => {
    rows.observe(event);
    if (event.message.role === "assistant") {
      working.beginMessage();
      working.noteMessage(event.message);
    }
  });
  pi.on("message_update", event => {
    const { message } = event;
    if (message.role !== "assistant") return;
    rows.observe(event);
    // Use a snapshot of this response, not the sum of its stream updates.
    working.noteMessage(message);
  });
  pi.on("message_end", event => {
    const { message } = event;
    if (message.role !== "assistant") return;
    rows.observe(event);
    if (!foldsHeld()) thinkingUI?.refresh();
    working.finishMessage(message);
  });

  pi.on("tool_execution_start", event => {
    if (event.parentToolCallId) return;
    rows.observe(event);
    working.tick();
  });
  pi.on("tool_execution_end", event => {
    if (rows.observe(event)) working.tick();
  });
}
