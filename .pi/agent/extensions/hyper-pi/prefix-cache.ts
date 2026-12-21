import { randomUUID } from "node:crypto";
import type { Component, Container } from "@earendil-works/pi-tui";
import { liveTheme, wrapMethod } from "../lib/patch.ts";
import { hasRenderDependencies, RENDER_DEPENDENCIES } from "./cache-contract.ts";

export type CachePolicy = {
  /** Only audited, presentation-stable native roots belong here. */
  root(component: Component): boolean;
  /** Unknown descendants keep their entire root live. Custom descendants need a dependency contract. */
  native(component: Component): boolean;
  children(component: Component): readonly Component[];
  /** Known leaves cannot acquire native component children; opaque contracted children are covered by their token. */
  leaf?(component: Component): boolean;
  renderer?(component: Component, render: Component["render"]): boolean;
};

type Frame = { width: number; revision: number; generation: number; lines: readonly string[] };
type Node = { component: Component; children: readonly Component[]; render: Component["render"]; dependencies: boolean; leaf: boolean };
type Dependency = {
  component: import("./cache-contract.ts").RenderDependencies;
  read?: unknown;
  value?: readonly unknown[];
  nextRead?: unknown;
  nextValue?: readonly unknown[];
};
const same = (a: readonly unknown[], b: readonly unknown[]) => {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

const wrap = <T extends object, K extends keyof T>(target: T, key: K, owner: string, factory: (next: T[K]) => T[K]): (() => void) =>
  wrapMethod(target, key as never, owner, factory as never);

/** Cache audited historical children without replacing children, flattening siblings, or replacing parent layout. */
export function installPrefixCache(chat: Container, policy: CachePolicy, liveTail = 100) {
  const owner = `hyper-pi:prefix:${randomUUID()}`;
  let generation = 0;
  let theme = liveTheme();
  let disposed = false;
  let serial = 0;
  let previousChildren: readonly Component[] = [];
  type Entry = { dispose(): void };
  const entries = new Map<Component, Entry>();
  const observers = new Map<Component, { listeners: Set<() => void>; dispose(): void }>();
  const prototypes = new Map<object, Map<PropertyKey, unknown>>();
  const rememberPrototypes = (component: Component) => {
    for (
      let proto: object | null = Object.getPrototypeOf(component);
      proto && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto)
    ) {
      if (prototypes.has(proto)) continue;
      prototypes.set(proto, new Map(Reflect.ownKeys(proto).map(name => [name, Object.getOwnPropertyDescriptor(proto, name)?.value])));
    }
  };
  rememberPrototypes(chat);

  const observe = (component: Component, dirty: () => void): (() => void) => {
    let observer = observers.get(component);
    if (!observer) {
      const listeners = new Set<() => void>();
      const removers: Array<() => void> = [];
      const names = new Set<string>();
      for (let proto: object | null = component; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
        for (const name of Object.getOwnPropertyNames(proto)) {
          if (/^(invalidate$|set[A-Z]|update[A-Z]|rebuild$|addChild$|removeChild$|clear(?:$|[A-Z]))/.test(name)) names.add(name);
        }
      }
      for (const name of names) {
        const descriptor = Reflect.getOwnPropertyDescriptor(component, name);
        if (descriptor && !descriptor.configurable && !descriptor.writable) continue;
        const method = Reflect.get(component, name) as unknown;
        if (typeof method !== "function") continue;
        const target = component as unknown as Record<string, (...args: unknown[]) => unknown>;
        removers.push(
          wrap(
            target,
            name,
            `${owner}:dirty`,
            next =>
              function (this: Component, ...args) {
                for (const notify of listeners) notify();
                return next.apply(this, args);
              },
          ),
        );
      }
      observer = { listeners, dispose: () => removers.reverse().forEach(remove => remove()) };
      observers.set(component, observer);
    }
    observer.listeners.add(dirty);
    return () => {
      const current = observers.get(component);
      current?.listeners.delete(dirty);
      if (current && !current.listeners.size) {
        current.dispose();
        observers.delete(component);
      }
    };
  };

  const attach = (component: Component): Entry => {
    const originalRender = component.render;
    let installedRender: Component["render"];
    let revision = 0;
    let frame: Frame | undefined;
    let nodes: Node[] = [];
    let dependencies: Dependency[] = [];
    let watches: Array<() => void> = [];
    let audit = true;
    let rendering = false;
    let empty = false;
    const dirty = () => {
      revision++;
      frame = undefined;
      if (!admitted) audit = true;
    };
    const scan = (): boolean => {
      watches.forEach(remove => remove());
      watches = [];
      nodes = [];
      dependencies = [];
      const visited = new Set<Component>();
      const visit = (node: Component): boolean => {
        if (visited.has(node)) return true;
        visited.add(node);
        rememberPrototypes(node);
        if (!policy.native(node) && !hasRenderDependencies(node)) return false;
        if (policy.renderer && !policy.renderer(node, node === component ? originalRender : node.render)) return false;
        const children = [...policy.children(node)];
        nodes.push({
          component: node,
          children,
          render: node.render,
          dependencies: hasRenderDependencies(node),
          leaf: policy.leaf?.(node) === true,
        });
        if (hasRenderDependencies(node)) dependencies.push({ component: node });
        return children.every(visit);
      };
      const admitted = policy.root(component) && visit(component);
      // Even rejected trees can become eligible after a native update/rebuild.
      watches.push(observe(component, dirty));
      if (admitted) for (const node of nodes) if (node.component !== component) watches.push(observe(node.component, dirty));
      audit = false;
      return admitted;
    };
    let admitted = false;
    const removeRender = wrap(
      component,
      "render",
      `${owner}:${serial++}`,
      next =>
        function (this: Component, width) {
          if (rendering) {
            dirty();
            return next.call(this, width);
          }
          if (component.render !== installedRender) {
            frame = undefined;
            return next.call(this, width);
          }
          // Empty native rows are cheaper to render than to audit; they can become visible on any frame.
          if (empty) {
            const lines = next.call(this, width);
            if (lines.length) {
              empty = false;
              audit = true;
            }
            return lines;
          }
          // A direct child-list edit or a replaced renderer must never leave an old frame eligible.
          if (
            !audit &&
            nodes.some(
              node =>
                (!node.leaf && !same(node.children, policy.children(node.component))) ||
                (node.component !== component && node.render !== node.component.render) ||
                node.dependencies !== hasRenderDependencies(node.component),
            )
          ) {
            dirty();
            audit = true;
          }
          if (audit) admitted = scan();
          if (!admitted || !policy.root(component)) {
            frame = undefined;
            return next.call(this, width);
          }
          let unchanged = true;
          for (const dependency of dependencies) {
            const read = dependency.component[RENDER_DEPENDENCIES];
            const values = typeof read === "function" ? read.call(dependency.component) : undefined;
            if (!values) {
              frame = undefined;
              return next.call(this, width);
            }
            if (read !== dependency.read || !dependency.value || !same(dependency.value, values)) unchanged = false;
            dependency.nextRead = read;
            dependency.nextValue = values;
          }
          if (frame && frame.width === width && frame.revision === revision && frame.generation === generation && unchanged)
            return frame.lines;
          for (const dependency of dependencies) dependency.nextValue = dependency.nextValue?.slice();
          const before = revision;
          rendering = true;
          let lines: readonly string[];
          try {
            lines = next.call(this, width);
          } finally {
            rendering = false;
          }
          if (!lines.length) {
            empty = true;
            watches.forEach(remove => remove());
            watches = [];
            nodes = [];
            dependencies = [];
            audit = true;
            admitted = false;
            frame = undefined;
            return lines;
          }
          if (revision === before) {
            for (const dependency of dependencies) {
              dependency.read = dependency.nextRead;
              dependency.value = dependency.nextValue;
            }
            frame = { width, revision, generation, lines };
          }
          return lines;
        },
    );
    installedRender = component.render;
    return {
      dispose() {
        removeRender();
        watches.forEach(remove => remove());
      },
    };
  };

  const clear = () => {
    generation++;
    previousChildren = [];
  };
  const removeInvalidate = wrap(
    chat,
    "invalidate",
    owner,
    next =>
      function (this: Container) {
        clear();
        return next.call(this);
      },
  );
  const removeRender = wrap(
    chat,
    "render",
    owner,
    next =>
      function (this: Container, width) {
        if (disposed) return next.call(this, width);
        if (
          [...prototypes].some(
            ([proto, methods]) =>
              !same([...methods.keys()], Reflect.ownKeys(proto)) ||
              [...methods].some(([name, value]) => Object.getOwnPropertyDescriptor(proto, name)?.value !== value),
          )
        ) {
          controller.dispose();
          return this.render(width);
        }
        const currentTheme = liveTheme();
        if (currentTheme !== theme) {
          theme = currentTheme;
          clear();
        }
        if (!same(previousChildren, this.children)) {
          const historical = new Set(this.children.slice(0, Math.max(0, this.children.length - liveTail)));
          for (const [child, entry] of entries)
            if (!historical.has(child)) {
              entry.dispose();
              entries.delete(child);
            }
          for (const child of historical) if (!entries.has(child) && policy.root(child)) entries.set(child, attach(child));
          previousChildren = [...this.children];
        }
        // Preserve cross-sibling transforms, mouse hit testing, and the native child-lines cache.
        return next.call(this, width);
      },
  );
  const controller = {
    clear,
    dispose() {
      if (disposed) return;
      disposed = true;
      removeRender();
      removeInvalidate();
      for (const entry of entries.values()) entry.dispose();
      entries.clear();
    },
  };
  return controller;
}
