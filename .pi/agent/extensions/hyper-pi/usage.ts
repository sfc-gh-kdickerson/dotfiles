import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type Entry = {
  sessionId: string;
  provider: string | undefined;
  modelId: string | undefined;
  contextWindow: number | undefined;
  at: number;
  value: ReturnType<ExtensionContext["getContextUsage"]>;
};

const providerKey = Symbol.for("kaleb.hyper-pi.context-usage.v1");

export function installContextUsageCache(): () => void {
  // Keep just the current session/model tuple for each manager, without retaining managers or contexts.
  let entries = new WeakMap<ExtensionContext["sessionManager"], Entry>();
  const provider = {
    read(ctx: ExtensionContext): ReturnType<ExtensionContext["getContextUsage"]> {
      const manager = ctx.sessionManager;
      const sessionId = manager.getSessionId();
      const modelProvider = ctx.model?.provider;
      const modelId = ctx.model?.id;
      const contextWindow = ctx.model?.contextWindow;
      const now = performance.now();
      const entry = entries.get(manager);
      if (
        entry &&
        entry.sessionId === sessionId &&
        entry.provider === modelProvider &&
        entry.modelId === modelId &&
        entry.contextWindow === contextWindow &&
        now - entry.at < 500
      ) {
        return entry.value;
      }
      const value = ctx.getContextUsage();
      entries.set(manager, { sessionId, provider: modelProvider, modelId, contextWindow, at: now, value });
      return value;
    },
    invalidate(ctx?: ExtensionContext): void {
      if (ctx) entries.delete(ctx.sessionManager);
      else entries = new WeakMap();
    },
  };
  const runtime = globalThis as typeof globalThis & { [providerKey]?: typeof provider };
  runtime[providerKey] = provider;
  return () => {
    provider.invalidate();
    if (runtime[providerKey] === provider) delete runtime[providerKey];
  };
}
