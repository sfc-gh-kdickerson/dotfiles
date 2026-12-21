import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const SET_WIDGET = "kaleb:composer-widgets:v1:set";
export type WidgetContent = string[] | Parameters<ExtensionContext["ui"]["setWidget"]>[1];
export type WidgetRequest = { key: string; content: WidgetContent; accept(): void };

/** Publish an above-editor widget; use Pi's ordinary widget API when the host is absent or in RPC. */
export function setComposerWidget(events: ExtensionAPI["events"], ctx: ExtensionContext, key: string, content: WidgetContent) {
  let accepted = false;
  if (ctx.mode === "tui") events.emit(SET_WIDGET, { key, content, accept: () => (accepted = true) } satisfies WidgetRequest);
  if (!accepted) {
    if (typeof content === "function") ctx.ui.setWidget(key, content, { placement: "aboveEditor" });
    else ctx.ui.setWidget(key, content, { placement: "aboveEditor" });
  }
}
