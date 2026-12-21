import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// Extensions may load isolated copies of this module, so the provider lives on the global symbol registry.
const providerKey = Symbol.for("kaleb.hyper-pi.context-usage.v1");
const runtime = globalThis as typeof globalThis & {
  [providerKey]?: {
    read(ctx: ExtensionContext): ReturnType<ExtensionContext["getContextUsage"]>;
    invalidate(ctx?: ExtensionContext): void;
  };
};

export function readContextUsage(ctx: ExtensionContext): ReturnType<ExtensionContext["getContextUsage"]> {
  const provider = runtime[providerKey];
  return provider ? provider.read(ctx) : ctx.getContextUsage();
}

export function invalidateContextUsage(ctx?: ExtensionContext): void {
  runtime[providerKey]?.invalidate(ctx);
}

const animationKey = Symbol.for("kaleb.hyper-pi.animation-interval");
const animation = globalThis as typeof globalThis & { [animationKey]?: { interval: number } };

export const decorativeInterval = (): number => animation[animationKey]?.interval ?? 80;

export function installDecorativeInterval(interval: number): () => void {
  const value = { interval };
  animation[animationKey] = value;
  return () => {
    if (animation[animationKey] === value) delete animation[animationKey];
  };
}
