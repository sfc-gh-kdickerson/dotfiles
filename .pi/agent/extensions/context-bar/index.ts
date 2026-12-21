import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { publishFooterSection } from "../footer/api.ts";
import { invalidateContextUsage, readContextUsage } from "../hyper-pi/api.ts";
import { compactCount } from "../lib/format.ts";

type Tier = 1 | 2 | 3;
type FoldStatus = { folds: number; foldTiers: Tier[] };

export function projectStatus(status: unknown, sessionId: string): FoldStatus | undefined {
  if (!status || typeof status !== "object" || !("ok" in status) || status.ok !== true) return;
  if (!("conversationId" in status) || status.conversationId !== sessionId || ("fallback" in status && status.fallback === true)) return;
  if (!("blocks" in status) || !Array.isArray(status.blocks)) return;
  const foldTiers: Tier[] = [];
  const seen = new Set<string>();
  for (const block of status.blocks as unknown[]) {
    if (!block || typeof block !== "object" || !("id" in block) || typeof block.id !== "string" || !block.id || seen.has(block.id)) return;
    if (!("active" in block) || typeof block.active !== "boolean" || !("tier" in block)) return;
    const { tier } = block;
    if (tier !== 1 && tier !== 2 && tier !== 3) return;
    seen.add(block.id);
    if (block.active) foldTiers.push(tier);
  }
  return { folds: foldTiers.length, foldTiers };
}

export async function readFoldStatus(proxyBase: string | undefined, sessionId: string): Promise<FoldStatus | undefined> {
  if (proxyBase === undefined) return undefined;
  try {
    const url = new URL(`${proxyBase.replace(/\/+$/, "")}/__bili/plugin/status`);
    url.searchParams.set("conversationId", sessionId);
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return response.ok ? projectStatus(await response.json(), sessionId) : undefined;
  } catch {
    // Missing, unavailable, and unsupported state are unknown, not zero folds.
  }
  return undefined;
}

export function usedCells(width: number, tokens: number | null | undefined, contextWindow: number | undefined): number {
  if (tokens == null || tokens <= 0 || !contextWindow || contextWindow <= 0) return 0;
  return Math.min(width, Math.max(1, Math.round((tokens / contextWindow) * width)));
}

export default function (pi: ExtensionAPI): void {
  let refresh = async (_ctx: ExtensionContext): Promise<void> => {};
  let usageChanged = (): void => {};

  publishFooterSection(pi, {
    id: "context-bar",
    order: 100,
    mount(ctx, tui, theme) {
      let foldStatus: FoldStatus | undefined;
      usageChanged = () => invalidateContextUsage(ctx);
      let request = 0;
      const update = async (current: ExtensionContext) => {
        usageChanged();
        const version = ++request;
        const state = await readFoldStatus(process.env.BILLION_CONTEXT_PROXY, current.sessionManager.getSessionId());
        if (version !== request) return;
        foldStatus = state;
        tui.requestRender();
      };
      refresh = update;
      void refresh(ctx);

      const dim = (text: string) => theme.fg("dim", text);
      return {
        render(width) {
          if (width < 1) return [];
          const usage = readContextUsage(ctx);
          const foldLabel = foldStatus ? `${foldStatus.folds} ${foldStatus.folds === 1 ? "fold" : "folds"}` : "folds ?";
          const tiers = ([1, 2, 3] as const)
            .map(tier => ({ tier, count: foldStatus?.foldTiers.filter(value => value === tier).length ?? 0 }))
            .filter(({ count }) => count > 0)
            .map(({ tier, count }) => `T${tier}:${count}`)
            .join(" ");
          const usageLabel = usage?.tokens == null ? "" : `${compactCount(usage.tokens)} / ${compactCount(usage.contextWindow)} · `;
          const summary = dim(` · ${usageLabel}${foldLabel}`);
          const detail = summary + (tiers ? dim(` · ${tiers}`) : "");
          const suffix =
            width - visibleWidth(detail) >= 12 ? detail : width - visibleWidth(summary) >= 12 ? summary : dim(` · ${foldLabel}`);
          const barWidth = width - visibleWidth(suffix) - 4;
          if (barWidth < 1) return [truncateToWidth(dim(`ctx · ${foldLabel}`), width)];
          const filled = usedCells(barWidth, usage?.tokens, usage?.contextWindow);
          const bar = theme.fg("success", "─".repeat(filled));
          return [dim("ctx ") + bar + theme.fg("borderMuted", "·".repeat(barWidth - filled)) + suffix];
        },
        dispose() {
          request++;
          refresh = async () => {};
          usageChanged = () => {};
        },
      };
    },
  });
  pi.on("tool_execution_end", (event, ctx) => {
    if (!event.isError && event.toolName === "compress") return refresh(ctx);
  });
  pi.on("message_end", () => usageChanged());
  pi.on("turn_end", () => usageChanged());
  pi.on("model_select", () => usageChanged());
  pi.on("session_compact_failed", () => usageChanged());
  pi.on("after_provider_response", (_event, ctx) => refresh(ctx));
  pi.on("agent_settled", (_event, ctx) => refresh(ctx));
  pi.on("session_tree", (_event, ctx) => refresh(ctx));
  pi.on("session_compact", (_event, ctx) => refresh(ctx));
}
