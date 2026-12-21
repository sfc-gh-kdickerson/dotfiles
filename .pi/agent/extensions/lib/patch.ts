// Reload-safe method wrapping. Pi's `/reload` re-runs every extension in the same process, so a wrapper must
// replace its own earlier layer rather than stack on it, and wrappers from different extensions must
// compose regardless of load order. Each patched method keeps its original and an ordered set of layers,
// keyed by owner; the installed function is the layers applied to the original in registration order.
import type { Theme } from "@earendil-works/pi-coding-agent";

type Method = (this: unknown, ...args: never[]) => unknown;
type MethodKeys<T> = { [K in keyof T]-?: T[K] extends Method ? K : never }[keyof T];
type Chain = { readonly original: Method; readonly own: boolean; readonly layers: Map<string, (next: Method) => Method> };

const CHAINS = Symbol.for("kaleb.pi.lib.patch");
type Host = { [CHAINS]?: Map<PropertyKey, Chain> } & Record<PropertyKey, unknown>;

const SELF = Symbol("kaleb.pi.lib.patch.self");

// Pi hands extensions its TUI behind a proxy that re-binds methods to whichever renderer is current. Patching
// through it would store those re-binding closures, which call themselves once Pi swaps renderers, so layers
// go on the object the proxy forwards to.
const unwrapped = (target: object): Host => {
  const probe = target as Record<symbol, unknown>;
  probe[SELF] = function (this: unknown) {
    return this;
  };
  const self = (probe[SELF] as () => unknown)();
  const host = (typeof self === "object" && self ? self : target) as Host;
  Reflect.deleteProperty(host, SELF);
  return host;
};

/**
 * Wrap `target[method]` as layer `owner`. Registering the same owner again replaces its layer in place.
 * Returns a disposer that removes the layer, restoring the original once no layers remain.
 */
export function wrapMethod<T extends object, K extends MethodKeys<T>>(
  target: T,
  method: K,
  owner: string,
  wrap: (next: T[K]) => T[K],
): () => void {
  const host = unwrapped(target);
  const chains = Object.hasOwn(host, CHAINS) && host[CHAINS] ? host[CHAINS] : (host[CHAINS] = new Map());
  let chain = chains.get(method);
  if (!chain) {
    const original = host[method as PropertyKey];
    if (typeof original !== "function") throw new TypeError(`${String(method)} is not a method`);
    chain = { original: original as Method, own: Object.hasOwn(host, method), layers: new Map() };
    chains.set(method, chain);
  }
  const install = (c: Chain) => {
    host[method as PropertyKey] = [...c.layers.values()].reduce((next, layer) => layer(next), c.original);
  };
  const layer = wrap as unknown as (next: Method) => Method;
  chain.layers.set(owner, layer);
  install(chain);
  const current = chain;
  return () => {
    if (current.layers.get(owner) !== layer) return;
    current.layers.delete(owner);
    if (current.layers.size) return install(current);
    if (current.own === false) Reflect.deleteProperty(host, method);
    else host[method as PropertyKey] = current.original;
    chains.delete(method);
  };
}

const THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");

/** Pi's current theme, for code that renders outside a theme-passing callback (patched prototypes). */
export const liveTheme = (): Theme | undefined => (globalThis as Record<symbol, Theme | undefined>)[THEME_KEY];
