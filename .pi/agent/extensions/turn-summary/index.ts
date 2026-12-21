// After each run, a dim summary row above the composer (tokens, cache, time, age).
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { dockTurnSummary } from "../composer-layout/roles.ts";
import { setComposerWidget } from "../composer-layout/api.ts";
import { age } from "../lib/format.ts";
import { defaults, group, ms, readSettings, section, type Config } from "../lib/settings.ts";
import { startTicker } from "../lib/tui.ts";
import { addUsage, startTurn, summaryVariants, type Turn } from "./usage.ts";

export const settings = section(
  "turnSummary",
  group({
    ageRefreshMs: ms(60_000, 'How often the "3m ago" age redraws', 1000),
  }),
);

type Settings = Config<typeof settings>;

const key = "turn-summary";

function showSummary(events: ExtensionAPI["events"], config: Settings, ctx: ExtensionContext, variants: string[] = []) {
  const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "message" && e.message.role === "user");
  const at = entry?.type === "message" && entry.message.role === "user" ? entry.message.timestamp : undefined;
  if (at === undefined && !variants.length) return setComposerWidget(events, ctx, key, undefined);
  setComposerWidget(events, ctx, key, (tui, theme) => {
    const stop = startTicker(config.ageRefreshMs, () => tui.requestRender());
    return {
      [dockTurnSummary]: true as const,
      render(width) {
        const ago = at === undefined ? "" : age(at, Date.now(), { suffix: "ago" });
        const line = variants.map(v => [v, ago].filter(Boolean).join(" · ")).find(v => v.length <= width) ?? (ago || variants.at(-1) || "");
        return [theme.fg("dim", truncateToWidth(line, width))];
      },
      invalidate() {},
      dispose() {
        stop();
      },
    };
  });
}

export default function (pi: ExtensionAPI) {
  let turn: Turn | undefined;
  let config = defaults(settings);

  const restore = (_event: unknown, ctx: ExtensionContext) => {
    turn = undefined;
    if (ctx.mode === "tui") showSummary(pi.events, config, ctx);
  };
  pi.on("session_start", (event, ctx) => {
    config = readSettings(pi, settings, ctx);
    restore(event, ctx);
  });
  pi.on("session_tree", restore);

  pi.on("agent_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || turn) return;
    turn = startTurn(performance.now());
    setComposerWidget(pi.events, ctx, key, undefined);
  });

  pi.on("message_end", ({ message }) => {
    if (turn && message.role === "assistant") turn = addUsage(turn, message.usage);
  });

  pi.on("agent_settled", ({ aborted }, ctx) => {
    const done = turn;
    turn = undefined;
    if (ctx.mode !== "tui") return;
    showSummary(pi.events, config, ctx, aborted || !done ? [] : summaryVariants(done, performance.now()));
  });
}
