import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { inline } from "../lib/text.ts";
import { CHANGED, COLLECT, type CollectProviders, type DockProvider, type DockRow } from "./api.ts";
import { getComposer, getFocus, type Composer } from "../composer/focus.ts";
import { moveSelection, windowStart } from "../lib/list.ts";
import { readWorkDock } from "./config.ts";
import { renderProcessNotification, type ProcessNotification } from "./process-notice.ts";
import { registerProcesses } from "./processes.ts";

const SEP = " · ";
const clean = inline;
type Row = { key: string; row: DockRow; provider: DockProvider; depth: number };

export const createDockStore = (onChange: () => void, onError: (error: unknown) => void) => {
  const store = new Map<string, { provider: DockProvider; rows: readonly DockRow[]; off?: () => void }>();
  const safely = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      onError(error);
    }
  };
  return {
    collect(providers: Iterable<DockProvider>) {
      const found = new Map<string, DockProvider>();
      for (const provider of providers) if (!found.has(provider.id)) found.set(provider.id, provider);
      for (const [id, item] of store) {
        if (found.get(id) === item.provider) continue;
        store.delete(id);
        safely(() => item.off?.());
      }
      for (const [id, provider] of found) {
        if (store.has(id)) continue;
        const item: { provider: DockProvider; rows: readonly DockRow[]; off?: () => void } = { provider, rows: [] };
        store.set(id, item);
        const read = () => {
          if (store.get(id) !== item) return;
          try {
            item.rows = [...provider.snapshot()];
          } catch (error) {
            item.rows = [];
            onError(error);
          }
        };
        safely(() => {
          item.off = provider.subscribe(() => {
            read();
            onChange();
          });
        });
        read();
      }
      onChange();
    },
    groups: () => [...store.values()],
    rows(): Row[] {
      return [...store.values()].flatMap(({ rows, provider }) => {
        const indexed = new Map(rows.map(row => [row.id, row]));
        return [...indexed.values()].map(row => {
          const seen = new Set([row.id]);
          let parent = row.parentId;
          while (parent && indexed.has(parent) && !seen.has(parent) && seen.size < 4) {
            seen.add(parent);
            parent = indexed.get(parent)?.parentId;
          }
          return { key: JSON.stringify([provider.id, row.id]), row, provider, depth: seen.size - 1 };
        });
      });
    },
  };
};

const mount = (pi: ExtensionAPI, ctx: ExtensionContext, maxRows: number) => {
  let render: (() => void) | undefined;
  let rows: Row[] = [];
  let counts: string[] = [];
  let selected = 0;
  const onError = (error: unknown) => ctx.ui.notify(`Work dock: ${error instanceof Error ? error.message : String(error)}`, "warning");
  const store = createDockStore(() => {
    const key = rows[selected]?.key;
    rows = store.rows();
    const index = key === undefined ? -1 : rows.findIndex(entry => entry.key === key);
    selected = index < 0 ? Math.min(selected, Math.max(0, rows.length - 1)) : index;
    counts = store
      .groups()
      .flatMap(({ provider, rows }) =>
        rows.length > 0 ? [`${rows.length} ${clean(rows.length === 1 ? provider.singular : provider.plural)}`] : [],
      );
    if (ctx.mode === "rpc") ctx.ui.setWidget("work-dock", counts.length ? [counts.join(SEP)] : undefined, { placement: "belowEditor" });
    render?.();
  }, onError);
  const collect = () => {
    const providers: DockProvider[] = [];
    const request: CollectProviders = {
      add: provider => {
        providers.push(provider);
      },
    };
    pi.events.emit(COLLECT, request);
    store.collect(providers);
  };
  let mounted = true;
  let offInput: (() => void) | undefined;
  let closeRoster: (() => void) | undefined;
  if (ctx.mode === "tui")
    ctx.ui.setWidget(
      "work-dock",
      (tui: TUI, theme) => {
        let composer: Composer | undefined;
        let expanded = false;
        let inspecting = false;
        const killing = new Set<string>();
        const kill = async ({ key, row, provider }: Row) => {
          if (killing.has(key)) return;
          killing.add(key);
          const label = clean(row.label) || clean(provider.singular);
          const notify = (message: string, tone: "warning" | "error") => {
            if (mounted) ctx.ui.notify(message, tone);
          };
          try {
            if (!provider.kill || (await provider.kill(row.id, ctx)) === false) notify(`Kill is not available for ${label}.`, "warning");
          } catch (error) {
            notify(`Could not kill ${label}: ${clean(error instanceof Error ? error.message : String(error))}`, "error");
          } finally {
            killing.delete(key);
          }
        };
        const canOpen = () => {
          const current = getComposer(tui);
          return (
            !!current &&
            ctx.ui.getEditorText() === "" &&
            current.getText() === "" &&
            !current.isShowingAutocomplete?.() &&
            (current.getMode?.() ?? "insert") === "insert"
          );
        };
        const close = () => {
          expanded = false;
          if (getFocus(tui) === widget) tui.setFocus(composer ?? null);
          composer = undefined;
          tui.requestRender();
        };
        closeRoster = close;
        render = () => {
          if (!rows.length && expanded && !inspecting) close();
          tui.requestRender();
        };
        const inspect = async (entry: Row) => {
          if (!entry.provider.inspect || inspecting) return;
          inspecting = true;
          const original = composer;
          if (original) tui.setFocus(original);
          try {
            await entry.provider.inspect(entry.row.id, ctx);
          } catch (error) {
            if (mounted) onError(error);
          } finally {
            inspecting = false;
            if (!mounted) return;
            const focus = getFocus(tui);
            if (expanded && rows.length && !tui.hasOverlay() && focus === original) tui.setFocus(widget);
            else close();
            tui.requestRender();
          }
        };
        const widget = {
          capturesViewportInput: true,
          invalidate() {},
          handleInput(data: string) {
            if (isKeyRelease(data)) return;
            if (matchesKey(data, "up")) {
              if (selected === 0) return close();
              selected = moveSelection(selected, -1, rows.length);
            } else if (matchesKey(data, "down")) selected = moveSelection(selected, 1, rows.length);
            else if (matchesKey(data, "enter")) {
              const row = rows[selected];
              if (row) void inspect(row);
            } else if (matchesKey(data, "x")) {
              const row = rows[selected];
              if (expanded && !inspecting && !isKeyRepeat(data) && row) void kill(row);
            } else if (matchesKey(data, "escape")) close();
            else if (matchesKey(data, "ctrl+c") || matchesKey(data, "ctrl+d")) {
              const editor = composer;
              close();
              editor?.handleInput(data);
            }
            tui.requestRender();
          },
          render(width: number): string[] {
            if (!rows.length || width <= 0) return [];
            const divider = theme.fg("dim", SEP);
            if (!expanded) {
              const full = counts.join(divider);
              const summary = visibleWidth(full) <= width ? full : `${rows.length} active`;
              const hint = divider + theme.fg("dim", "↓/← expand");
              return [truncateToWidth(summary + (canOpen() && visibleWidth(summary + hint) <= width ? hint : ""), width)];
            }
            const limit = Math.max(1, Math.min(maxRows, Math.floor(tui.terminal.rows / 4) - 1));
            const start = windowStart(selected, rows.length, limit);
            const lines = rows.slice(start, start + limit).map(({ row, depth }, i) => {
              const status = clean(row.status);
              const secondary = row.secondary ? clean(row.secondary) : "";
              const isSelected = i + start === selected;
              const prefix = (isSelected ? theme.fg("accent", "› ") : "  ") + "  ".repeat(depth);
              const suffix = status ? divider + theme.fg(row.tone ?? "text", status) : "";
              const budget = Math.max(1, width - visibleWidth(prefix + suffix));
              const label = truncateToWidth(clean(row.label), budget);
              const base = prefix + (isSelected ? theme.fg("accent", label) : label) + suffix;
              const detail = secondary ? divider + theme.fg("muted", secondary) : "";
              return truncateToWidth(base + (visibleWidth(base + detail) <= width ? detail : ""), width);
            });
            const inspectHint = rows[selected]?.provider.inspect ? " · Enter inspect" : "";
            const scroll = rows.length > limit ? `${selected + 1}/${rows.length} · ` : "";
            const selectHint = selected === 0 ? "↓ select" : "↑↓ select";
            const backHint = selected === 0 ? "↑/Esc back" : "Esc back";
            const hint = `${scroll}${selectHint}${inspectHint} · x kill · ${backHint}`;
            return [theme.fg("text", "main"), ...lines, theme.fg("dim", hint)].map(line => truncateToWidth(line, width));
          },
        };
        offInput = ctx.ui.onTerminalInput(data => {
          if (isKeyRelease(data)) return;
          if (expanded && !inspecting && getFocus(tui) !== widget) close();
          if (inspecting || expanded || !rows.length || !(matchesKey(data, "down") || matchesKey(data, "left")) || !canOpen()) return;
          composer = getComposer(tui);
          expanded = true;
          tui.setFocus(widget);
          tui.requestRender();
          return { consume: true };
        });
        return widget;
      },
      { placement: "belowEditor" },
    );
  const off = pi.events.on(CHANGED, collect);
  collect();
  return () => {
    mounted = false;
    off();
    offInput?.();
    closeRoster?.();
    render = undefined;
    store.collect([]);
    ctx.ui.setWidget("work-dock", undefined);
  };
};

export default function workDock(pi: ExtensionAPI) {
  const config = readWorkDock(pi);
  // Process notices already in a session keep their quiet heading even with the processes adapter off.
  pi.registerMessageRenderer<ProcessNotification>("ad-process:notification", renderProcessNotification);
  if (config.processes.enabled) registerProcesses(pi, config.processes);
  let dispose: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    if (ctx.hasUI) dispose = mount(pi, ctx, readWorkDock(pi, ctx).maxRows);
  });
  pi.on("session_shutdown", () => {
    dispose?.();
    dispose = undefined;
  });
}
