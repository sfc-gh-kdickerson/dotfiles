import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { setComposerWidget } from "../composer-layout/api.ts";
import { CHANGED, publishTodoState, type TodoSnapshot } from "./api.ts";
import { COLLAPSE_KEY_OFF, resolveCollapseKey, todoSettings } from "./config.ts";
import { readSettings } from "../lib/settings.ts";
import { replayFromBranch } from "./state/replay.ts";
import {
  clearActiveRenderSession,
  evictSession,
  getActiveRenderSession,
  getRenderState,
  replaceState,
  setActiveRenderSession,
  sid,
} from "./state/store.ts";
import { registerTodosCommand, registerTodoTool } from "./todo.ts";
import { TodoOverlay } from "./todo-overlay.ts";
import { formatCommandTaskLine, STATUS_GLYPH } from "./view/format.ts";

const isStaleContext = (error: unknown) => /stale after session replacement/.test(String(error));

export default function todo(pi: ExtensionAPI) {
  registerTodoTool(pi);
  registerTodosCommand(pi);
  let foreground: ExtensionContext | undefined;
  let overlay: TodoOverlay | undefined;

  const refresh = () => {
    if (!foreground) return;
    const tasks = getRenderState().tasks.filter(task => task.status !== "deleted");
    if (foreground.mode !== "tui") {
      setComposerWidget(
        pi.events,
        foreground,
        "rpiv-todos",
        tasks.length ? tasks.map(task => formatCommandTaskLine(task, STATUS_GLYPH[task.status])) : undefined,
      );
      return;
    }
    if (!overlay && !tasks.length) return;
    overlay ??= new TodoOverlay(pi);
    overlay.setContext(foreground, pi.events);
    overlay.update();
  };

  pi.events.on(CHANGED, data => {
    if ((data as TodoSnapshot).sessionId === getActiveRenderSession()) refresh();
  });

  const restore = (ctx: ExtensionContext, start = false) => {
    try {
      const id = sid(ctx);
      const state = replayFromBranch(ctx);
      replaceState(id, state);
      if (start && ctx.hasUI) {
        if (getActiveRenderSession() === "") setActiveRenderSession(id);
        if (id === getActiveRenderSession()) foreground = ctx;
      }
      if (id === getActiveRenderSession()) overlay?.resetCompletedDisplayState();
      publishTodoState(pi.events, id, state);
    } catch (error) {
      if (!isStaleContext(error)) throw error;
    }
  };

  pi.on("session_start", (_event, ctx) => {
    readSettings(pi, todoSettings, ctx);
    restore(ctx, true);
  });
  pi.on("session_compact", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("agent_start", (_event, ctx) => {
    try {
      if (sid(ctx) === getActiveRenderSession()) overlay?.hideCompletedTasksFromPreviousTurn();
    } catch (error) {
      if (!isStaleContext(error)) throw error;
    }
  });
  pi.on("session_shutdown", (_event, ctx) => {
    let id = "";
    try {
      id = sid(ctx);
    } catch (error) {
      if (!isStaleContext(error)) throw error;
    }
    evictSession(id);
    if (id !== "" && id !== getActiveRenderSession()) return;
    try {
      overlay?.dispose();
      if (foreground?.mode !== "tui" && foreground?.hasUI) setComposerWidget(pi.events, foreground, "rpiv-todos", undefined);
    } catch (error) {
      if (!isStaleContext(error)) throw error;
    } finally {
      foreground = undefined;
      overlay = undefined;
      clearActiveRenderSession();
    }
  });

  const collapseKey = resolveCollapseKey(pi);
  if (collapseKey !== COLLAPSE_KEY_OFF)
    pi.registerShortcut(collapseKey as KeyId, {
      description: "Collapse or expand the todo overlay",
      handler(ctx) {
        if (ctx.hasUI && sid(ctx) === getActiveRenderSession() && overlay?.isRegistered()) overlay.toggleCollapse();
      },
    });
}
