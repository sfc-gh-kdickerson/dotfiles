import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { wrapMethod } from "../lib/patch.ts";
import { withTui } from "../lib/tui.ts";
import { installDecorativeInterval, invalidateContextUsage } from "./api.ts";
import { readConfig } from "./config.ts";
import { installNativeCache } from "./native-cache.ts";
import { createTrimmer } from "./trim.ts";
import { installContextUsageCache } from "./usage.ts";

export { settings } from "./config.ts";
const runtimeKey = Symbol.for("kaleb.hyper-pi.dispose");
const legacyKey = Symbol.for("kaleb.trim-output.patch");
const runtime = globalThis as typeof globalThis & { [runtimeKey]?: () => void; [legacyKey]?: () => void };

export default function hyperPi(pi: ExtensionAPI) {
  runtime[runtimeKey]?.();
  runtime[legacyKey]?.();
  delete runtime[legacyKey];
  let dispose = () => {};
  let cache: ReturnType<typeof installNativeCache> | undefined;
  const start = (ctx?: Parameters<typeof readConfig>[1]) => {
    dispose();
    cache = undefined;
    const config = readConfig(pi, ctx);
    if (!config.enabled) return;
    const removers: Array<() => void> = [installDecorativeInterval(config.animationIntervalMs)];
    if (config.contextUsage) removers.push(installContextUsageCache());
    if (config.prefixCache) {
      cache = installNativeCache();
      const native = cache;
      removers.push(
        native.dispose,
        pi.events.on("transcript:renderers-changed", () => native.refresh()),
      );
      if (ctx) native.mount(ctx);
    }
    if (ctx && config.trimOutput)
      withTui(ctx, "hyper-pi-trim", tui => {
        const trim = createTrimmer();
        removers.push(
          wrapMethod(
            tui,
            "render",
            "hyper-pi:trim",
            next =>
              function (this: TUI, width) {
                return trim(next.call(this, width));
              },
          ),
        );
      });
    const stop = () => {
      removers
        .splice(0)
        .reverse()
        .forEach(remove => remove());
    };
    dispose = stop;
  };
  const stop = () => {
    dispose();
    cache = undefined;
  };
  runtime[runtimeKey] = stop;
  start();
  pi.on("session_start", (_event, ctx) => start(ctx));
  pi.on("session_shutdown", () => stop());
  const usageChanged = () => invalidateContextUsage();
  const projectionChanged = () => {
    usageChanged();
    cache?.clear();
  };
  pi.on("message_end", usageChanged);
  pi.on("turn_end", usageChanged);
  pi.on("session_compact_failed", usageChanged);
  pi.on("after_provider_response", usageChanged);
  pi.on("agent_settled", usageChanged);
  pi.on("model_select", projectionChanged);
  pi.on("session_compact", projectionChanged);
  pi.on("session_tree", projectionChanged);
  pi.on("tool_execution_end", event => {
    if (event.toolName === "compress" && !event.isError) invalidateContextUsage();
  });
}
