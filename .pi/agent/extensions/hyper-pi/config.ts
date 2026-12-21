import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { effectiveSettings, flag, group, ms, readSettings, section } from "../lib/settings.ts";

export const settings = section(
  "hyperPi",
  group({
    enabled: flag(true, "Enable hyper-pi performance infrastructure"),
    prefixCache: flag(false, "Opt-in historical render cache; validation can cost more than native cached rendering"),
    trimOutput: flag(true, "Remove trailing plain spaces from rendered lines"),
    contextUsage: flag(true, "Share one context-usage snapshot across footer sections for 500ms"),
    animationIntervalMs: ms(80, "Quiet working-indicator animation interval; input and message updates stay immediate", 80),
  }),
);

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function readConfig(pi: Pick<ExtensionAPI, "getSettings">, ctx?: ExtensionContext) {
  const config = readSettings(pi, settings, ctx);
  const raw = effectiveSettings(pi);
  if (!record(raw)) return config;
  const hyper = raw.hyperPi;
  const legacy = raw.trimOutput;
  if ((!record(hyper) || hyper.trimOutput === undefined) && record(legacy) && typeof legacy.enabled === "boolean") {
    return { ...config, trimOutput: legacy.enabled };
  }
  return config;
}
