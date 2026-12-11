import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { flag, group, ms, readSettings, section } from "../lib/settings.ts";
import { dateContext } from "./date.ts";
import { registerContextReminder } from "./reminder.ts";
import { rexContext } from "./rex.ts";

/** `settings.json` → `environmentContext`. */
export const settings = section(
  "environmentContext",
  group({
    display: flag(true, "Show date and Rex reminders in the transcript"),
    date: group({ enabled: flag(true, "Inject the local date and timezone") }),
    rex: group({
      enabled: flag(true, "Tell the model whether it runs in a verified Rex pane"),
      timeoutMs: ms(1000, "Timeout for `rex whoami --json`", 1),
    }),
  }),
);

export default function (pi: ExtensionAPI) {
  const config = (ctx?: ExtensionContext) => readSettings(pi, settings, ctx);
  const options = (provider: "date" | "rex") => (ctx: ExtensionContext) => {
    const current = config(ctx);
    return { enabled: current[provider].enabled, display: current.display };
  };
  registerContextReminder(pi, dateContext, options("date"));
  registerContextReminder(
    pi,
    rexContext(pi, () => config().rex.timeoutMs),
    options("rex"),
  );
}
