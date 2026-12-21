import type { Component } from "@earendil-works/pi-tui";

/** All external and opaque-descendant render state, independent of width; undefined keeps the subtree live. */
export const RENDER_DEPENDENCIES = Symbol.for("kaleb.pi.render-cache.dependencies");
export type RenderDependencies = Component & {
  [RENDER_DEPENDENCIES](): readonly unknown[] | undefined;
};
export const hasRenderDependencies = (component: Component): component is RenderDependencies =>
  typeof (component as Partial<RenderDependencies>)[RENDER_DEPENDENCIES] === "function";
