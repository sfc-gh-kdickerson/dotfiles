// Cursor-style message queue with escalation.
//   Enter while busy          -> message is queued; sent as a new prompt once the run finishes
//   Enter on empty editor     -> 1st press: every queued message becomes a steer
//                                (handed to pi in order at the next turn_end, before the next LLM call)
//                                2nd press: interrupt the run and send all steers now, in order
//                                Idle: send everything queued, in order
//   Up on empty editor        -> queue mode: Up/Down select, Enter escalate, Tab/e edit,
//                                Backspace/Delete/d remove, Esc leave
//   Esc (abort)               -> queued messages stay in the widget; nothing auto-sends
// Keys pass through untouched while anything but the editor has focus (a questionnaire, a selector).
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import { dockQueue } from "../composer-layout/roles.ts";
import { setComposerWidget } from "../composer-layout/api.ts";
import { windowStart } from "../lib/list.ts";
import { inline } from "../lib/text.ts";
import { publishQueuedUserInput } from "./api.ts";
import type { ComposerConfig } from "./config.ts";
import { getComposer } from "./focus.ts";
import { idleComposer } from "./keys.ts";
import { emptyQueue, reduceQueue, selectionIndex, type Item, type QueueEffect, type QueueState } from "./queue-state.ts";

export type Queue = {
  /** Messages waiting in the queue. */
  readonly count: () => number;
};

export function registerQueue(pi: ExtensionAPI, config: () => ComposerConfig["queue"]): Queue {
  let ctx: ExtensionContext | undefined;
  let state: QueueState = emptyQueue();
  let requestRender: (() => void) | undefined;
  let tuiRef: TUI | undefined;
  let offInput: (() => void) | undefined;

  const apply = (action: Parameters<typeof reduceQueue>[1]) => {
    const next = reduceQueue(state, action);
    state = next.state;
    for (const effect of next.effects) run(effect);
    return next.effects;
  };

  const run = (effect: QueueEffect) => {
    if (!ctx) return;
    if (effect.type === "abort") ctx.abort();
    else if (effect.type === "edit") ctx.ui.setEditorText(effect.text);
    else {
      publishQueuedUserInput(pi, effect.text);
      pi.sendUserMessage(effect.text, effect.type === "steer" ? { deliverAs: "steer" } : undefined);
    }
  };

  const render = () => {
    if (!ctx) return;
    const queue: readonly Item[] = state.items;
    if (queue.length === 0) {
      state = { ...state, selectedId: undefined };
      setComposerWidget(pi.events, ctx, "steer-queue", undefined);
      requestRender = undefined;
      tuiRef = undefined;
      return;
    }
    setComposerWidget(pi.events, ctx, "steer-queue", (tui, theme) => {
      requestRender = () => tui.requestRender();
      tuiRef = tui;
      return {
        [dockQueue]: true as const,
        invalidate() {},
        render(width: number): string[] {
          const selected = selectionIndex(state);
          const inMode = selected >= 0;
          const editorEmpty = (ctx?.ui.getEditorText() ?? "").length === 0;
          const { maxVisibleRows, previewColumns } = config();
          const limit = Math.min(queue.length, maxVisibleRows ?? queue.length);
          const start = windowStart(inMode ? selected : queue.length - 1, queue.length, limit, "end");
          const hidden = queue.length - limit;
          const lines = [theme.fg("accent", `↳ ${queue.length} queued`) + (hidden ? theme.fg("dim", ` · ${hidden} more`) : "")];
          queue.slice(start, start + limit).forEach((item, offset) => {
            const i = start + offset;
            const text = truncateToWidth(inline(item.text), previewColumns);
            const tag = item.kind === "steer" ? theme.fg("warning", "steer ") : theme.fg("dim", "queue ");
            const marker = inMode && i === selected ? theme.fg("accent", "▸ ") : "  ";
            const body = inMode && i === selected ? theme.fg("accent", text) : theme.fg("muted", text);
            lines.push(`  ${marker}${tag}${body}`);
          });
          const target = inMode ? queue[selected] : queue[queue.length - 1];
          const action = target?.kind === "steer" ? "interrupt and send now" : "steer";
          if (inMode) {
            lines.push(theme.fg("dim", `  ↑↓ select · <enter> ${action} · <tab> edit · <backspace> remove · <esc> back`));
          } else if (editorEmpty) {
            lines.push(theme.fg("dim", `  <enter> to ${action} · ↑ to manage`));
          }
          return lines.map(line => truncateToWidth(line, width));
        },
      };
    });
  };

  pi.on("session_start", (_e, c) => {
    if (!c.hasUI) return;
    ctx = c;
    apply({ type: "reset" });
    render();

    offInput?.();
    offInput = c.ui.onTerminalInput(data => {
      if (isKeyRelease(data)) return undefined;
      if (tuiRef && !getComposer(tuiRef)) {
        if (selectionIndex(state) >= 0) {
          apply({ type: "leave" });
          render();
        }
        return undefined;
      }
      setTimeout(() => requestRender?.(), 0);
      const busy = !c.isIdle();
      const editor = tuiRef && getComposer(tuiRef);
      const idle = editor ? idleComposer(editor) : c.ui.getEditorText() === "";
      const selected = selectionIndex(state);

      if (selected >= 0) {
        if (matchesKey(data, "up")) apply({ type: "move", delta: -1 });
        else if (matchesKey(data, "down")) apply({ type: "move", delta: 1 });
        else if (matchesKey(data, "escape")) apply({ type: "leave" });
        else if (matchesKey(data, "enter")) apply({ type: "escalate", busy });
        else if (matchesKey(data, "tab") || data === "e") apply({ type: "edit" });
        else if (matchesKey(data, "backspace") || matchesKey(data, "delete") || data === "d") apply({ type: "remove" });
        render();
        return { consume: true };
      }

      if (idle && state.items.length > 0) {
        if (matchesKey(data, "enter")) {
          apply({ type: "escalate-all", busy });
          render();
          return { consume: true };
        }
        if (matchesKey(data, "up")) {
          apply({ type: "enter", index: state.items.length - 1 });
          render();
          return { consume: true };
        }
      }
      return undefined;
    });
  });

  pi.on("input", event => {
    if (event.source === "interactive" && event.streamingBehavior === "steer") {
      apply({ type: "enqueue", text: event.text });
      render();
      return { action: "handled" };
    }
    return { action: "continue" };
  });

  pi.on("turn_end", () => {
    apply({ type: "turn-end" });
    render();
  });

  pi.on("agent_settled", event => {
    apply({ type: "settled", aborted: event.aborted });
    render();
  });

  pi.on("session_shutdown", () => {
    offInput?.();
    offInput = undefined;
  });

  return { count: () => state.items.length };
}
