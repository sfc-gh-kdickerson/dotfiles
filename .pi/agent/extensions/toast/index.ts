import { InteractiveMode, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mixColors, rgbColor, truncateToWidth, visibleWidth, type OverlayOptions } from "@earendil-works/pi-tui";
import { inline as clean } from "../lib/text.ts";
import { flag, group, int, ms, readSettings, section, type Config } from "../lib/settings.ts";
import { toastChannel, type ToastRequest, type ToastTone } from "./api.ts";

/** `settings.json` → `toast`. */
export const toastSettings = section(
  "toast",
  group({
    holdMs: ms(4500, "How long a toast stays before it fades, unless the request sets `durationMs`", 1),
    fadeMs: ms(500, "How long a toast takes to fade out", 0),
    maxVisible: int(4, "Most toasts stacked at once; the oldest closes first", { min: 1 }),
    maxWidth: int(44, "Widest toast, in terminal cells", { min: 16 }),
    bottomMargin: int(6, "Rows between the bottom of the screen and the newest toast", { min: 0 }),
    reloadStatus: flag(true, "Show Pi's `Reloaded …` status notices as toasts instead of transcript lines"),
    hideToolViewStatus: flag(true, "Show Pi's `Tool output: …` and `Thinking blocks: …` notices as toasts instead of transcript lines"),
  }),
);
type ToastConfig = Config<typeof toastSettings>;

const fadeSteps = 5;
const toastHeight = 3;

type Toast = {
  readonly options: OverlayOptions & { margin: { bottom: number; right: number; left: number } };
  readonly key: string | undefined;
  close: () => void;
};

// Route selected built-in transcript notices to toasts. The shared key keeps one patch across reloads.
const toastedStatus = /^Reloaded /u;
const transcriptViewStatus = /^(?:Tool output|Thinking blocks):/u;
type StatusHost = { showStatus(message: string): void };
const statusKey = Symbol.for("kaleb.pi.toast.status");
/** What happens to a status notice: shown in the transcript or sent to the sink. */
type StatusSink = (message: string) => "show" | "toasted";
type PatchedProto = StatusHost & { [statusKey]?: { sink?: StatusSink; original: StatusHost["showStatus"] } };

const routeStatus =
  (config: Pick<ToastConfig, "reloadStatus" | "hideToolViewStatus">, toast: (message: string) => void): StatusSink =>
  message => {
    if (!(config.hideToolViewStatus && transcriptViewStatus.test(message)) && !(config.reloadStatus && toastedStatus.test(message))) {
      return "show";
    }
    toast(message);
    return "toasted";
  };

const patchStatus = (sink: StatusSink): (() => void) => {
  const proto = InteractiveMode.prototype as unknown as PatchedProto;
  if (typeof proto.showStatus !== "function") return () => {};
  const state = (proto[statusKey] ??= (() => {
    const original = proto.showStatus;
    const patched: { original: StatusHost["showStatus"]; sink?: StatusSink } = { original };
    proto.showStatus = function (this: StatusHost, message: string) {
      if ((patched.sink?.(message) ?? "show") === "show") patched.original.call(this, message);
    };
    return patched;
  })());
  state.sink = sink;
  return () => {
    if (state.sink === sink) state.sink = undefined;
  };
};

// The event bus is untyped at runtime, so anything that is not a toast request is dropped here.
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isToastTone = (value: unknown): value is ToastTone =>
  value === "info" || value === "success" || value === "warning" || value === "error";

export const parseRequest = (value: unknown): ToastRequest | undefined => {
  if (typeof value === "string") return value;
  if (!isRecord(value) || typeof value.message !== "string") return undefined;

  const request: { message: string; title?: string; key?: string; tone?: ToastTone; durationMs?: number } = {
    message: value.message,
  };
  if (typeof value.title === "string" && value.title.trim()) request.title = value.title;
  if (typeof value.key === "string") request.key = value.key;
  if (isToastTone(value.tone)) request.tone = value.tone;
  if (typeof value.durationMs === "number" && Number.isFinite(value.durationMs) && value.durationMs > 0) {
    request.durationMs = value.durationMs;
  }
  return request;
};

const statusRequest = (message: string): ToastRequest => ({ title: "Pi", message, key: "pi-status" });

const edgeToken = { info: "borderMuted", success: "success", warning: "warning", error: "error" } as const satisfies Record<
  ToastTone,
  string
>;

export default function (pi: ExtensionAPI) {
  let config = readSettings(pi, toastSettings);
  let activeTui: ExtensionContext | undefined;
  let unpatch: (() => void) | undefined;
  // Oldest first; the newest toast sits at the bottom and earlier ones stack above it.
  const toasts: Toast[] = [];

  const layout = () => {
    toasts.forEach((toast, i) => {
      toast.options.margin.bottom = config.bottomMargin + (toasts.length - 1 - i) * toastHeight;
    });
  };

  const dismissAll = () => {
    for (const toast of [...toasts]) toast.close();
  };

  const show = (ctx: ExtensionContext, request: ToastRequest): void => {
    if (ctx.mode !== "tui") return;
    const {
      message,
      title: rawTitle,
      key,
      tone = "info",
      durationMs = config.holdMs,
    } = typeof request === "string" ? { message: request } : request;
    const text = clean(message);
    const title = rawTitle === undefined ? "" : clean(rawTitle);
    if (!text) return;

    // Same key: the old toast closes now, so the replacement takes its place at the bottom.
    if (key !== undefined) toasts.find(toast => toast.key === key)?.close();
    while (toasts.length >= config.maxVisible) toasts[0]?.close();

    // The title sits in the top border as "╭─ Title ─…╮", which needs room for "╭─ " and " ─╮" around it.
    const contentWidth = Math.max(visibleWidth(text), title ? visibleWidth(title) + 2 : 0);
    const width = Math.min(config.maxWidth, contentWidth + 4);

    // The TUI keeps this object by reference and resolves it on every render, so
    // updating margin.bottom restacks the toast without recreating its overlay.
    const options: Toast["options"] = {
      anchor: "bottom-right",
      margin: { bottom: config.bottomMargin, right: 0, left: 1 },
      width,
      maxHeight: toastHeight,
      nonCapturing: true,
      visible: (width, height) => {
        const index = toasts.findIndex(toast => toast.options === options);
        const above = index < 0 ? 0 : toasts.length - 1 - index;
        return width >= 16 && height >= 11 + above * toastHeight;
      },
    };
    const unlist = () => {
      const index = toasts.indexOf(toast);
      if (index >= 0) toasts.splice(index, 1);
      layout();
    };
    // A toast closed before its overlay mounts is skipped when the factory runs.
    const toast: Toast = { options, key, close: unlist };
    toasts.push(toast);
    layout();

    let requestRender: (() => void) | undefined;
    void ctx.ui
      .custom<void>(
        (tui, theme, _keys, done) => {
          let step = 0;
          let closed = false;
          let timer: ReturnType<typeof setTimeout>;
          requestRender = () => tui.requestRender();
          const close = () => {
            if (closed) return;
            closed = true;
            clearTimeout(timer);
            unlist();
            done();
            tui.requestRender();
          };
          toast.close = close;
          if (!toasts.includes(toast)) {
            close();
            return { render: () => [], invalidate() {} };
          }

          const fadeStepMs = config.fadeMs / fadeSteps;
          const fade = () => {
            if (++step === fadeSteps || fadeStepMs === 0) return close();
            tui.requestRender();
            timer = setTimeout(fade, fadeStepMs);
          };
          timer = setTimeout(fade, durationMs);
          // Restack the older toasts above this one.
          tui.requestRender();

          return {
            render(width) {
              if (width < 5) return [];
              const innerWidth = width - 4;
              const label = truncateToWidth(text, innerWidth);
              // Leave the cell background at the terminal default so terminal opacity still applies.
              const channel = theme.appearance === "light" ? 255 : 0;
              const fadeTarget = rgbColor(channel, channel, channel);
              const fade = step / fadeSteps;
              const fg = mixColors(theme.colors.text, fadeTarget, fade);
              const edge = mixColors(theme.colors[edgeToken[tone]], fadeTarget, fade);
              const frame = (line: string) => theme.style(line, { fg: edge });
              const titleFg = mixColors(theme.colors.accent, fadeTarget, fade);
              const titleText = title ? truncateToWidth(title, width - 5) : "";
              const top = titleText
                ? frame("╭─ ") + theme.style(titleText, { fg: titleFg }) + frame(` ${"─".repeat(width - visibleWidth(titleText) - 5)}╮`)
                : frame(`╭${"─".repeat(width - 2)}╮`);
              const padding = " ".repeat(innerWidth - visibleWidth(label));
              return [top, frame("│") + theme.style(` ${label}${padding} `, { fg }) + frame("│"), frame(`╰${"─".repeat(width - 2)}╯`)];
            },
            invalidate() {},
            dispose: close,
          };
        },
        { overlay: true, overlayOptions: options },
      )
      .catch(() => {
        // Ephemeral notices can be dropped if an overlay is unavailable.
        unlist();
        requestRender?.();
      });
  };

  pi.on("session_start", (_event, ctx) => {
    dismissAll();
    unpatch?.();
    config = readSettings(pi, toastSettings, ctx);
    activeTui = ctx.mode === "tui" ? ctx : undefined;
    unpatch = activeTui ? patchStatus(routeStatus(config, message => activeTui && show(activeTui, statusRequest(message)))) : undefined;
  });
  pi.on("session_shutdown", () => {
    activeTui = undefined;
    unpatch?.();
    unpatch = undefined;
    dismissAll();
  });
  pi.events.on(toastChannel, value => {
    const request = parseRequest(value);
    if (activeTui && request !== undefined) show(activeTui, request);
  });
  pi.registerCommand("toast", {
    description: "Preview a transient notification: /toast [message]",
    handler: async args => pi.events.emit(toastChannel, args.trim() || "Toast preview"),
  });
}
