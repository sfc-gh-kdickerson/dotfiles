// Replaces Pi's footer with the session row (see layout.ts), routed-model labels (routing.ts), MCP health (mcp.ts), and git state (git.ts).
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onComposerModeReader } from "../composer/api.ts";
import { invalidateContextUsage, readContextUsage } from "../hyper-pi/api.ts";
import { compactCount } from "../lib/format.ts";
import type { GitStatus } from "../lib/git.ts";
import { flag, group, int, ms, readSettings, section, type Config } from "../lib/settings.ts";
import { startTicker } from "../lib/tui.ts";
import { collectFooterSections } from "./api.ts";
import { gitPhrases, type GitPhrase, type GitPhrases, watchGit } from "./git.ts";
import { activityRows, dashboardKey, sessionRow, stashKey } from "./layout.ts";
import { enabledMcpServers, mcpHealth } from "./mcp.ts";
import { noRouting, recordRouted, routedLabel, routedModelId, startPrompt } from "./routing.ts";

/** `settings.json` → `footer`. */
export const settings = section(
  "footer",
  group({
    contextPercent: group({
      enabled: flag(true, "Show context usage as a percentage in the footer"),
      warning: int(70, "Context use at which the percentage turns to the warning color", { min: 0, max: 100 }),
      error: int(90, "Context use at which the percentage turns to the error color", { min: 0, max: 100 }),
    }),
    refreshMs: ms(3000, "Re-render interval for statuses that change without an event", 250),
    mcpGraceMs: ms(15_000, "How long missing MCP servers show as connecting before they show as down"),
    git: flag(true, "Follow the branch with its git state (stack position, ahead/behind, changes)"),
    gitRefreshMs: ms(30_000, "How often the git state rereads the repository; it also rereads when a run settles", 1000),
  }),
);

const window$ = (n: number): string => (n >= 1_000_000 ? compactCount(n, 1) : compactCount(n, 0));

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Caches a read for `ms`, since some reads walk the whole session or tool list. */
const fresh = <T>(ms: number, read: () => T) => {
  let at = -Infinity;
  let value: T;
  const get = (): T => {
    const now = performance.now();
    if (now - at >= ms) {
      value = read();
      at = now;
    }
    return value;
  };
  return Object.assign(get, {
    reset: () => {
      at = -Infinity;
    },
  });
};

const percentColor = ({ contextPercent }: Config<typeof settings>, percent: number | null | undefined): "dim" | "warning" | "error" =>
  percent == null || percent < contextPercent.warning ? "dim" : percent < contextPercent.error ? "warning" : "error";

export default function (pi: ExtensionAPI) {
  let routing = noRouting;
  let rerender = (): void => {};
  // Context usage is cached between frames; these events change it.
  let usageChanged = (): void => {};
  let refreshGit = (): void => {};
  let readVimMode = (): string => "";
  onComposerModeReader(pi, read => {
    readVimMode = read ?? (() => "");
  });

  pi.on("model_select", () => {
    routing = noRouting;
    rerender();
  });
  pi.on("agent_start", () => {
    routing = startPrompt(routing);
  });
  pi.on("provider_stream_event", event => {
    const id = routedModelId(event.data);
    if (id === undefined || id === event.model) return;
    routing = recordRouted(routing, id);
    rerender();
  });

  pi.on("message_end", () => usageChanged());
  pi.on("turn_end", () => usageChanged());
  pi.on("session_compact", () => usageChanged());
  pi.on("session_tree", () => usageChanged());
  pi.on("model_select", () => usageChanged());
  pi.on("agent_settled", () => refreshGit());

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    routing = noRouting;
    if (!ctx.hasUI) return;
    const config = readSettings(pi, settings, ctx);
    const servers = enabledMcpServers(ctx.cwd);
    const startedAt = Date.now();

    ctx.ui.setFooter((tui, theme, footerData) => {
      const sections = ctx.mode === "tui" ? collectFooterSections(pi).map(section => section.mount(ctx, tui, theme)) : [];
      let git: GitStatus | undefined;
      const watch = config.git
        ? watchGit(ctx.cwd, config.gitRefreshMs, next => {
            git = next;
            tui.requestRender();
          })
        : undefined;
      refreshGit = () => watch?.refresh();
      const unsub = footerData.onBranchChange(() => {
        refreshGit();
        tui.requestRender();
      });
      rerender = () => tui.requestRender();
      const dim = (s: string) => theme.fg("dim", s);
      const styled = (phrase: GitPhrase) => phrase.map(g => g.map(p => theme.fg(p.color, p.text)).join(dim(", "))).join(dim(" · "));
      const gitRow = (status: GitStatus | undefined): GitPhrases<string> => {
        if (!status) return { fit: [] };
        const { wide, fit } = gitPhrases(status);
        return { ...(wide ? { wide: styled(wide) } : {}), fit: fit.map(styled) };
      };
      const stopPoll = startTicker(config.refreshMs, () => tui.requestRender());

      const modelLabel = (): string => {
        const model = ctx.model;
        if (!model) return "no model";
        return routedLabel(model.name ?? model.id, routing, id => ctx.modelRegistry.find(model.provider, id)?.name);
      };

      usageChanged = () => invalidateContextUsage(ctx);

      const mcpStatus = fresh(1000, (): string => {
        if (servers.length === 0) return "";
        const health = mcpHealth(servers, pi, Date.now() - startedAt, config.mcpGraceMs);
        switch (health.kind) {
          case "up":
            return "";
          case "connecting":
            return dim(`mcp connecting ${health.live}/${health.total}`);
          case "down":
            return theme.fg("warning", `mcp down: ${health.names.join(", ")}`);
        }
      });

      return {
        dispose() {
          for (const section of sections) section.dispose?.();
          unsub();
          watch?.stop();
          refreshGit = () => {};
          rerender = () => {};
          usageChanged = () => {};
          stopPoll();
        },
        invalidate() {
          for (const section of sections) section.invalidate?.();
        },
        render(width: number): string[] {
          const usage = readContextUsage(ctx);
          const level = pi.getThinkingLevel();
          const win = usage?.contextWindow ?? ctx.model?.contextWindow;
          const pct = config.contextPercent.enabled && usage?.percent != null ? `${usage.percent.toFixed(1)}%` : undefined;

          const head = [modelLabel(), win ? window$(win) : "", level === "off" ? "" : cap(level)].filter(Boolean).join(" ");
          const mode = readVimMode();
          const modeColor = mode === "INSERT" ? "muted" : /^NORMAL\b/.test(mode) ? "mdLink" : "accent";
          const modePrefix = mode ? theme.fg(modeColor, mode) + dim(" · ") : "";
          const left = modePrefix + dim(head) + (pct ? dim(" · ") + theme.fg(percentColor(config, usage?.percent), pct) : "");

          const extensionStatuses = footerData.getExtensionStatuses();
          const otherStatuses = [...extensionStatuses]
            .filter(([key, status]) => key !== stashKey && key !== dashboardKey && status.trim())
            .map(([key, status]) => (key === "usage" ? dim(status) : status));
          const statuses = [mcpStatus(), ...otherStatuses].filter(Boolean).join("  ");

          const branch = footerData.getGitBranch() ?? undefined;
          const row = sessionRow(
            {
              left,
              statuses,
              cwd: ctx.cwd,
              branch: branch && theme.fg(git?.detached ? "warning" : "dim", branch),
              git: gitRow(git),
            },
            width,
            theme,
          );
          return [...activityRows(extensionStatuses, width, theme), row, ...sections.flatMap(section => section.render(width))];
        },
      };
    });
  });
}
