import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { SET_WIDGET, type WidgetRequest } from "./api.ts";
import { createComposerHost } from "./host.ts";
import { expandFill } from "./header-fill.ts";
import { wrapMethod } from "../lib/patch.ts";
import { readSettings } from "../lib/settings.ts";
import { settings as startupSettings } from "../startup.ts";

const WIDGET = "composer-layout";

export default function (pi: ExtensionAPI) {
  const host = createComposerHost();
  pi.events.on(SET_WIDGET, data => {
    const request = data as WidgetRequest;
    host.set(request.key, request.content);
    request.accept();
  });
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const { pinBottom } = readSettings(pi, startupSettings, ctx);
    ctx.ui.setWidget(WIDGET, (tui, theme) => {
      if (!pinBottom) return host.mount(tui, theme);
      // Screen-bottom pinning needs the complete frame, independently of child widget ordering.
      const unfill = wrapMethod(
        tui,
        "render",
        "composer-layout.headerFill",
        render =>
          function (this: TUI, width) {
            return expandFill(render.call(this, width), this.terminal.rows);
          },
      );
      const component = host.mount(tui, theme);
      return {
        ...component,
        dispose() {
          component.dispose();
          unfill();
        },
      };
    });
  });
  pi.on("session_shutdown", (_event, ctx) => {
    host.clear();
    if (ctx.mode === "tui") ctx.ui.setWidget(WIDGET, undefined);
  });
}
