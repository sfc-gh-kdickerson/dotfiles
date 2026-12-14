import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { flag, group, int, readSettings, section, type Config } from "./settings.ts";

/** `settings.json` → `workDock`. */
export const workDockSettings = section(
  "workDock",
  group({
    maxRows: int(5, "Most roster rows listed at once when expanded (also capped by terminal height)", { min: 1 }),
    processes: group({
      enabled: flag(true, "Publish `pi-processes` background processes to the dock and show their activity rows"),
      maxRows: int(3, "Most process rows in the activity widget", { min: 1 }),
      tailLines: int(500, "Log lines the process inspector shows", { min: 1 }),
    }),
  }),
);

export type WorkDockConfig = Config<typeof workDockSettings>;

export const readWorkDock = (pi: Pick<ExtensionAPI, "getSettings">, ctx?: ExtensionContext): WorkDockConfig =>
  readSettings(pi, workDockSettings, ctx);
