import type { Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { WidgetContent } from "./api.ts";
import { isDockBlank, layoutDock } from "./dock-spacing.ts";
import type { DockWidget } from "./roles.ts";

type Child = Component & DockWidget & { dispose?(): void };

/** Own child construction and disposal independently of the order extensions start or update. */
export function createComposerHost() {
  const entries = new Map<string, { content: Exclude<WidgetContent, undefined>; component?: Child }>();
  let mounted: { tui: TUI; theme: Theme } | undefined;
  const container = new Container();
  const create = (content: Exclude<WidgetContent, undefined>, { tui, theme }: NonNullable<typeof mounted>): Child =>
    (typeof content === "function" ? content(tui, theme) : new Text(content.join("\n"), 0, 0)) as Child;
  const disposeChildren = () => {
    for (const entry of entries.values()) {
      entry.component?.dispose?.();
      entry.component = undefined;
    }
    container.clear();
  };
  const children = () =>
    [...entries].sort(([a], [b]) => a.localeCompare(b)).flatMap(([, entry]) => (entry.component ? [entry.component] : []));

  return {
    set(key: string, content: WidgetContent) {
      entries.get(key)?.component?.dispose?.();
      const component = content !== undefined && mounted ? create(content, mounted) : undefined;
      if (content === undefined) entries.delete(key);
      else entries.set(key, { content, component });
      container.clear();
      mounted?.tui.requestRender();
    },
    mount(tui: TUI, theme: Theme) {
      disposeChildren();
      mounted = { tui, theme };
      for (const entry of entries.values()) entry.component = create(entry.content, mounted);
      return {
        render(width: number) {
          const components = children();
          const delegates = components.map(child => {
            const delegate = new Container();
            delegate.addChild(child);
            return delegate;
          });
          const parts = delegates.map(child => child.render(width));
          const segments = layoutDock(components, parts);
          container.clear();
          for (const { source, rows } of segments) {
            const delegate = source === "gap" ? undefined : delegates[source];
            const original = source === "gap" ? [] : parts[source]!;
            const offset = rows.length && !rows.every(isDockBlank) ? original.findIndex(line => !isDockBlank(line)) : 0;
            container.addChild({
              render: () => rows,
              invalidate() {},
              handleMouse: event => delegate?.handleMouse({ ...event, y: event.y + offset, height: original.length }),
            });
          }
          return container.render(width);
        },
        handleMouse: (event: TuiMouseEvent) => container.handleMouse(event),
        invalidate() {
          container.clear();
          for (const child of children()) child.invalidate();
        },
        dispose() {
          disposeChildren();
          mounted = undefined;
        },
      };
    },
    clear() {
      disposeChildren();
      entries.clear();
      mounted?.tui.requestRender();
    },
  };
}
