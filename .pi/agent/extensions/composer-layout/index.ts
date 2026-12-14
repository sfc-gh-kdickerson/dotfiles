import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { isDockBlank, layoutDock } from "./dock-spacing.ts";
import { expandFill } from "./header-fill.ts";
import { wrapMethod } from "../lib/patch.ts";
import type { DockWidget } from "./roles.ts";

// Lay out the widgets above the composer, dock the live working line among them, and expand `HEADER_FILL`
// so a short conversation keeps the composer at the bottom of the screen.
type Node = DockWidget & {
  kind?: string;
  children?: Node[];
  mouseLayout?: { width: number; children: { component: Node; height: number }[] };
  render?: (width: number) => readonly string[];
};
const PROBE = "composer-layout";
const WORKING_DOCKED = Symbol.for("kaleb.pi.working-docked");

const findParent = (root: Node, target: Node): { parent: Node; index: number } | undefined => {
  for (const [index, child] of (root.children ?? []).entries()) {
    if (child === target) return { parent: root, index };
    const deeper = findParent(child, target);
    if (deeper) return deeper;
  }
  return undefined;
};

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    // A zero-row widget below the editor locates its siblings without taking focus.
    ctx.ui.setWidget(
      PROBE,
      tui => {
        let disposed = false;
        let restore = () => {};
        const unfill = wrapMethod(
          tui,
          "render",
          "composer-layout.headerFill",
          render =>
            function (this: TUI, width) {
              return expandFill(render.call(this, width), this.terminal.rows);
            },
        );
        const probe = {
          render: () => [],
          invalidate() {},
          dispose() {
            disposed = true;
            unfill();
            restore();
          },
        };
        queueMicrotask(() => {
          if (disposed) return;
          // widgets below editor > editor > widgets above > status, as siblings in one container
          const below = findParent(tui as unknown as Node, probe);
          const row = below && findParent(tui as unknown as Node, below.parent);
          if (!row) return;
          const siblings = row.parent.children ?? [];
          const above = siblings[row.index - 2];
          const status = siblings[row.index - 3];
          if (!above?.render || !status?.render || (status as Record<symbol, unknown>)[WORKING_DOCKED]) return;
          const renderWidgets = above.render;
          const renderStatus = status.render;
          const marked = status as Record<symbol, unknown>;
          const spacer: Node = { render: () => [""] };
          const isWorking = () => status.children?.length === 1 && status.children[0]?.kind === "working";
          marked[WORKING_DOCKED] = true;
          status.render = width => (isWorking() ? [] : renderStatus.call(status, width));
          above.render = width => {
            const children = above.children ?? [];
            if (children.length === 0) return renderWidgets.call(above, width);
            const docked = isWorking();
            const statusRows = renderStatus.call(status, width);
            const parts = children.map(child => child.render?.(width) ?? []);
            const segments = layoutDock(children, parts, docked ? statusRows : [], !docked && isDockBlank(statusRows.at(-1)));
            // Use the same positions for paint and mouse dispatch.
            above.mouseLayout = {
              width,
              children: segments.map(({ source, rows }) => ({
                component: source === "gap" ? spacer : source === "working" ? status : children[source]!,
                height: rows.length,
              })),
            };
            return segments.flatMap(({ rows }) => rows);
          };
          restore = () => {
            above.render = renderWidgets;
            status.render = renderStatus;
            delete marked[WORKING_DOCKED];
          };
        });
        return probe;
      },
      { placement: "belowEditor" },
    );
  });
  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.mode === "tui") ctx.ui.setWidget(PROBE, undefined);
  });
}
