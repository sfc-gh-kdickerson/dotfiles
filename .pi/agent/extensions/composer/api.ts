import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getComposer, type Composer } from "./focus.ts";

const COLLECT = "kaleb:composer:v1:collect";
const HOST = "kaleb:composer:v1:host";
const MODE = "kaleb:composer:v1:mode-reader";
const QUEUED_USER_INPUT = "kaleb:composer:v1:queued-user-input";
const WIDGET = "composer-decorators";

type Dispose = () => void;
type ModeReader = () => string;
export type ComposerDecorator = {
  readonly id: string;
  readonly order: number;
  attach(editor: Composer, ctx: ExtensionContext): Dispose;
};

const installHost = (pi: ExtensionAPI) => {
  pi.on("resources_discover", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const byId = new Map<string, ComposerDecorator>();
    pi.events.emit(COLLECT, (decorator: ComposerDecorator) => {
      if (!byId.has(decorator.id)) byId.set(decorator.id, decorator);
    });
    const decorators = [...byId.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    ctx.ui.setWidget(
      WIDGET,
      tui => {
        let mounted: Composer | undefined;
        const disposers: Dispose[] = [];
        const dispose = () => {
          mounted = undefined;
          for (const restore of disposers.splice(0).reverse()) {
            try {
              restore();
            } catch (error) {
              ctx.ui.notify(`Could not detach composer decorator: ${String(error)}`, "warning");
            }
          }
          pi.events.emit(MODE, undefined);
        };
        const sync = () => {
          const editor = getComposer(tui);
          if (!editor || editor === mounted) return false;
          if (mounted) dispose();
          mounted = editor;
          for (const { id, attach } of decorators) {
            try {
              disposers.push(attach(editor, ctx));
            } catch (error) {
              ctx.ui.notify(`Could not attach composer decorator ${id}: ${String(error)}`, "warning");
            }
          }
          pi.events.emit(MODE, editor.getModeLabel?.bind(editor));
          return true;
        };
        // Decorate the existing editor rather than invoking Pi Vim's factory again.
        // If a dialog owns focus, bind when the composer is next painted with focus.
        sync();
        return {
          render() {
            if (sync()) tui.requestRender();
            return [];
          },
          invalidate() {},
          dispose,
        };
      },
      { placement: "belowEditor" },
    );
  });
  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.mode === "tui") ctx.ui.setWidget(WIDGET, undefined);
  });
};

/** Register at extension setup. Lower order attaches first; teardown is reversed. */
export const publishComposerDecorator = (pi: ExtensionAPI, decorator: ComposerDecorator): void => {
  pi.events.on(COLLECT, collect => {
    if (typeof collect === "function") collect(decorator);
  });
  // Pi loads extensions independently. Use its shared, synchronous bus to elect one host.
  let hosted = false;
  pi.events.emit(HOST, () => {
    hosted = true;
  });
  if (hosted) return;
  pi.events.on(HOST, acknowledge => {
    if (typeof acknowledge === "function") acknowledge();
  });
  installHost(pi);
};

/** Notify before forwarding queued user text through Pi's extension-input path. */
export const publishQueuedUserInput = (pi: ExtensionAPI, text: string): void => pi.events.emit(QUEUED_USER_INPUT, text);

export const onQueuedUserInput = (pi: ExtensionAPI, listener: (text: string) => void) =>
  pi.events.on(QUEUED_USER_INPUT, text => {
    if (typeof text === "string") listener(text);
  });

export const onComposerModeReader = (pi: ExtensionAPI, listener: (read: ModeReader | undefined) => void) =>
  pi.events.on(MODE, read => listener(typeof read === "function" ? () => String(read() ?? "").trim() : undefined));
