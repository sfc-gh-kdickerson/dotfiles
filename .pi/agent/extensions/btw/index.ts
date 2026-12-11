import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readSettings } from "../lib/settings.ts";
import { inline, multiline } from "../lib/text.ts";
import { showToast } from "../toast/api.ts";
import { btwSettings } from "./config.ts";
import { popup, reopenKey } from "./popup.ts";
import { ask, cancel, createThread, type Thread } from "./thread.ts";

type View = { refresh?(): void; close?(): void };
const overlayMargin = { left: 1, right: 1, bottom: 4 };

export default function registerBtw(pi: ExtensionAPI) {
  let thread: Thread | undefined;
  let visible: View | undefined;

  const notify = (message: string, type: "info" | "error") => showToast(pi.events, { title: "BTW", message, tone: type });

  const open = (ctx: ExtensionContext, prompt = "") => {
    if (ctx.mode !== "tui") return ctx.ui.notify("/btw is available in Pi's terminal UI.", "warning");
    if (prompt && thread) {
      cancel(thread);
      visible?.close?.();
      visible = undefined;
      thread = undefined;
    }
    if (visible) return;
    const current = (thread ??= createThread());
    const view: View = {};
    visible = view;
    const submit = (question: string) => {
      void ask(current, ctx, readSettings(pi, btwSettings, ctx), question, () => {
        if (thread !== current) return;
        if (visible) return visible.refresh?.();
        const state = current.turns.at(-1)?.state;
        if (state?.kind === "done") notify("Answer ready · /btw to reopen", "info");
        if (state?.kind === "error") notify("Answer failed · /btw for details", "error");
      });
    };
    void ctx.ui
      .custom<void>(
        (tui, theme, _keys, done) => {
          view.refresh = () => tui.requestRender();
          view.close = () => {
            if (visible === view) visible = undefined;
            done();
          };
          if (visible !== view) done();
          return popup({
            thread: current,
            theme,
            maxHeight: () => Math.max(1, Math.min(Math.floor(tui.terminal.rows * 0.65), tui.terminal.rows - overlayMargin.bottom)),
            render: view.refresh,
            close: view.close,
            submit,
            interrupt: () => {
              if (cancel(current)) view.refresh?.();
            },
            notify,
          });
        },
        { overlay: true, overlayOptions: { width: 88, row: "75%", margin: overlayMargin } },
      )
      .catch(error => ctx.ui.notify(`Could not open BTW: ${inline(String(error))}`, "error"))
      .finally(() => {
        if (visible === view) visible = undefined;
      });
    if (prompt) submit(prompt);
  };

  const description = "Open the current side thread, or start a new one with /btw <question>";
  pi.registerCommand("btw", { description, handler: async (args, ctx) => open(ctx, multiline(args).trim()) });
  pi.registerShortcut(reopenKey, { description: "Open BTW without changing the main draft", handler: ctx => open(ctx) });
  pi.on("session_shutdown", () => {
    if (thread) cancel(thread);
    thread = undefined;
    visible?.close?.();
    visible = undefined;
  });
}
