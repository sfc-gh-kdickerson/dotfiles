import type { ExtensionContext, KeybindingsManager, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  isKeyRelease,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type TUI,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { elapsed } from "./format.ts";
import { inline, multiline } from "./text.ts";
import { startTicker } from "./tui.ts";

const appKeybindings = (): KeybindingsManager => getKeybindings() as unknown as KeybindingsManager;

export type InspectorBlock = { label?: string; text: string; tone?: ThemeColor; separate?: boolean };
/** Live output that renders itself, such as a session transcript, shown above the snapshot's output blocks. */
export type InspectorView = {
  render(width: number): string[];
  invalidate?(): void;
  /** What the tools-expand key switches the view to, shown in the hint, e.g. "expand". */
  readonly toggleLabel?: string;
  toggle?(): void;
};
export type InspectorSnapshot = {
  title: string;
  status: string;
  tone?: ThemeColor;
  live: boolean;
  output: readonly InspectorBlock[];
  view?: InspectorView;
  /** When the work started and, once finished, ended. The header shows the elapsed time and ticks while live. */
  runtime?: { startedAt: number; endedAt?: number };
  details: readonly InspectorBlock[];
  empty: string;
};
export type InspectorSource = {
  read(tui: TUI): InspectorSnapshot;
  subscribe(refresh: () => void): () => void;
  /** The clock `runtime` timestamps were recorded with. Defaults to `Date.now`. */
  now?(): number;
};

const clean = (text: string) => multiline(text);
const singleLine = inline;
export const formatElapsed = elapsed;
const fit = (text: string, width: number) => truncateToWidth(text, width, "…");
const blockRows = (blocks: readonly InspectorBlock[], width: number, theme: Theme): string[] =>
  blocks.flatMap(({ label, text, tone, separate }, index) => [
    ...(separate && index > 0 ? [""] : []),
    ...(label ? [fit(theme.fg("accent", singleLine(label)), width)] : []),
    ...clean(text)
      .split("\n")
      .flatMap(line => wrapTextWithAnsi(line, width))
      .map(line => theme.fg(tone ?? "text", line)),
  ]);

export const inspectorOverlay = { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%" } } as const;

export const createInspector = ({
  read,
  height,
  theme,
  render,
  back,
  now = Date.now,
}: {
  read(): InspectorSnapshot;
  now?(): number;
  height(): number;
  theme: Theme;
  render(): void;
  back(): void;
}) => {
  let tab: "output" | "details" = "output";
  let snapshot: InspectorSnapshot | undefined;
  let dirty = true;
  let paused: { blocks: readonly InspectorBlock[]; viewRows: readonly string[] } | undefined;
  let viewRows: readonly string[] = [];
  let outputTop = 0;
  let detailsTop = 0;
  let limit = 1;
  let total = 0;
  let tabRow = 0;
  let tabColumn = 0;
  let detailsColumn = 0;
  let cache: { blocks: readonly InspectorBlock[]; width: number; rows: string[] } | undefined;

  const changeTab = (value: typeof tab) => {
    tab = value;
    render();
  };
  const scroll = (delta: number) => {
    const top = tab === "output" ? outputTop : detailsTop;
    const next = Math.max(0, Math.min(total - limit, top + delta));
    if (tab === "details") detailsTop = next;
    else if (next !== top || delta === -Infinity || (delta > 0 && paused)) {
      if (delta === Infinity) paused = undefined;
      else if (!paused && snapshot) paused = { blocks: snapshot.output, viewRows };
      outputTop = next;
    }
    render();
  };

  return {
    refresh() {
      dirty = true;
      render();
    },
    /** Redraws only while the elapsed time is still counting. */
    tick() {
      if (snapshot?.live && snapshot.runtime && snapshot.runtime.endedAt === undefined) render();
    },
    invalidate() {
      cache = undefined;
      snapshot?.view?.invalidate?.();
    },
    handleInput(data: string) {
      if (isKeyRelease(data)) return;
      if (matchesKey(data, "escape")) back();
      else if (matchesKey(data, "tab")) changeTab(tab === "output" ? "details" : "output");
      else if (matchesKey(data, "left")) changeTab("output");
      else if (matchesKey(data, "right")) changeTab("details");
      else if (matchesKey(data, "up")) scroll(-1);
      else if (matchesKey(data, "down")) scroll(1);
      else if (matchesKey(data, "pageUp")) scroll(-Math.max(1, limit - 1));
      else if (matchesKey(data, "pageDown")) scroll(Math.max(1, limit - 1));
      else if (matchesKey(data, "ctrl+u")) scroll(-Math.max(1, Math.floor(limit / 2)));
      else if (matchesKey(data, "ctrl+d")) scroll(Math.max(1, Math.floor(limit / 2)));
      else if (matchesKey(data, "home")) scroll(-Infinity);
      else if (matchesKey(data, "end")) scroll(Infinity);
      else if (appKeybindings().matches(data, "app.tools.expand") && tab === "output" && snapshot?.view?.toggle) {
        snapshot.view.toggle();
        render();
      }
    },
    handleMouse(event: TuiMouseEvent) {
      if (event.type === "wheel" && event.wheelDelta) {
        scroll(event.wheelDelta);
        return { handled: true };
      }
      if (event.type === "click" && event.button === "left" && event.y === tabRow) {
        if (event.x >= detailsColumn && event.x < detailsColumn + 9) changeTab("details");
        else if (event.x >= tabColumn && event.x < detailsColumn - 2) changeTab("output");
        else return;
        return { handled: true };
      }
    },
    render(width: number) {
      if (width < 1) return [];
      if (dirty || !snapshot) {
        snapshot = read();
        dirty = false;
      }
      const { title, status, tone, live, output, view, details, empty, runtime } = snapshot;
      const rows = Math.max(1, height());
      const framed = width >= 14 && rows >= 9;
      const bodyWidth = framed ? width - 4 : width;
      const dim = (text: string) => theme.fg("dim", text);
      const border = (text: string) => theme.fg("borderMuted", text);
      const label = theme.fg("accent", singleLine(title));
      const elapsed = runtime ? formatElapsed((runtime.endedAt ?? now()) - runtime.startedAt) : "";
      const badge = fit(
        theme.fg(tone ?? "muted", singleLine(status)) + (elapsed ? dim(` · ${elapsed}`) : ""),
        Math.floor(bodyWidth * 0.45),
      );
      const statusSuffix = visibleWidth(badge) > 0 && bodyWidth >= 12 ? dim(" · ") + badge : "";
      const heading = fit(label, bodyWidth - visibleWidth(statusSuffix)) + statusSuffix;
      const outputTab = tab === "output" ? theme.fg("accent", "[Output]") : dim(" Output ");
      const detailsTab = tab === "details" ? theme.fg("accent", "[Details]") : dim(" Details ");
      tabRow = framed ? 2 : 1;
      tabColumn = framed ? 2 : 0;
      detailsColumn = tabColumn + visibleWidth(outputTab) + 2;
      const controls = tab === "output" ? "Esc back · Tab details" : "Esc back · Tab output";
      const shortHint = controls + (tab === "output" ? " · End latest" : " · ↑↓ scroll");
      const toggle =
        tab === "output" && view?.toggle && view.toggleLabel
          ? ` · ${appKeybindings().getKeys("app.tools.expand").join("/")} ${view.toggleLabel}`
          : "";
      const fullHint =
        controls + " · ↑↓/PgUp/PgDn/^U/^D scroll" + (tab === "output" ? " · Home first · End latest" : " · Home/End") + toggle;
      const hint = dim(
        [fullHint, shortHint + toggle, shortHint, controls, "Esc back"].find(item => visibleWidth(item) <= bodyWidth) ?? "Esc",
      );
      const blocks = tab === "output" ? (paused?.blocks ?? output) : details;
      if (cache?.blocks !== blocks || cache.width !== bodyWidth) {
        cache = { blocks, width: bodyWidth, rows: blockRows(blocks, bodyWidth, theme) };
      }
      if (tab === "output" && view && !paused) viewRows = view.render(bodyWidth);
      const shownViewRows = tab === "output" ? (paused?.viewRows ?? viewRows) : [];
      const lines = shownViewRows.length ? [...shownViewRows, ...(cache.rows.length ? ["", ...cache.rows] : [])] : cache.rows;
      limit = Math.max(1, rows - (framed ? 7 : 3));
      total = lines.length;
      const max = Math.max(0, total - limit);
      if (tab === "output") outputTop = paused ? Math.min(outputTop, max) : max;
      else detailsTop = Math.min(detailsTop, max);
      const top = tab === "output" ? outputTop : detailsTop;
      const position = total > limit ? `${top + 1}–${Math.min(total, top + limit)} / ${total}` : "";
      const mode = tab === "output" ? (paused ? "Paused" : live ? "Following" : "Latest") : "";
      let nav = outputTab + "  " + detailsTab;
      for (const field of [mode, position]) {
        if (field && visibleWidth(nav) + visibleWidth(` · ${field}`) <= bodyWidth) nav += dim(` · ${field}`);
      }
      const body = lines.length ? lines.slice(top, top + limit) : [theme.fg("muted", tab === "output" ? singleLine(empty) : "No details")];
      const contents = [...body, ...Array<string>(Math.max(0, limit - body.length)).fill("")];
      if (!framed) return [heading, nav, ...contents, hint].slice(0, rows).map(line => fit(line, width));
      const edge = (left: string, right: string) => border(left + "─".repeat(width - 2) + right);
      const row = (line: string) => {
        const text = fit(line, bodyWidth);
        return border("│") + " " + text + " ".repeat(bodyWidth - visibleWidth(text) + 1) + border("│");
      };
      return [edge("╭", "╮"), row(heading), row(nav), edge("├", "┤"), ...contents.map(row), edge("├", "┤"), row(hint), edge("╰", "╯")];
    },
  };
};

export const bindInspector = (tui: TUI, theme: Theme, source: Pick<InspectorSource, "read" | "now">, back: () => void) => {
  const inspector = createInspector({
    read: () => source.read(tui),
    ...(source.now ? { now: source.now } : {}),
    theme,
    height: () => tui.terminal.rows,
    render: () => tui.requestRender(),
    back,
  });
  return { inspector, stop: startTicker(1000, inspector.tick) };
};

export const openInspector = async (ctx: ExtensionContext, source: InspectorSource) => {
  let off: (() => void) | undefined;
  let stopTicker: (() => void) | undefined;
  try {
    await ctx.ui.custom<void>((tui, theme, _keys, done) => {
      const { inspector, stop } = bindInspector(tui, theme, source, () => done(undefined));
      stopTicker = stop;
      off = source.subscribe(inspector.refresh);
      return inspector;
    }, inspectorOverlay);
  } finally {
    off?.();
    stopTicker?.();
  }
};
