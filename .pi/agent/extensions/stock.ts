import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { group, ms, readSettings, section } from "./lib/settings.ts";
import { setComposerWidget } from "./composer-layout/api.ts";

export const settings = section(
  "stock",
  group({
    refreshMs: ms(60_000, "Stock chart refresh interval"),
    timeoutMs: ms(8_000, "Stock chart request timeout"),
  }),
);

const key = "stock";
const levels = "▁▂▃▄▅▆▇█";
const formatPrice = new Intl.NumberFormat("en", { minimumFractionDigits: 2, maximumFractionDigits: 4 });

type Chart = {
  chart?: {
    result?: Array<{
      meta?: { currency?: string; exchangeTimezoneName?: string; chartPreviousClose?: number };
      timestamp?: number[];
      indicators?: { quote?: Array<{ close?: Array<number | null> }> };
    }>;
  };
};

class FeedError extends Error {}

const loadChart = async (ticker: string, signal: AbortSignal, timeoutMs: number) => {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=1d&interval=5m&includePrePost=false`;
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  if (!response.ok) throw new FeedError(response.status === 404 ? "ticker not found" : `feed error (${response.status})`);
  const data: Chart = await response.json();
  const result = data.chart?.result?.[0];
  const closes = result?.indicators?.quote?.[0]?.close ?? [];
  const points = (result?.timestamp ?? []).flatMap((time, i) => {
    const price = closes[i];
    return typeof price === "number" && Number.isFinite(price) && Number.isFinite(time) ? [{ time, price }] : [];
  });
  const latest = points.at(-1);
  if (!latest) throw new FeedError("no intraday prices");
  const exchangeDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: result?.meta?.exchangeTimezoneName ?? "UTC",
    dateStyle: "short",
  });
  const day = exchangeDate.format(latest.time * 1000);
  const prices = points.filter(({ time }) => exchangeDate.format(time * 1000) === day).map(({ price }) => price);
  const previous = result?.meta?.chartPreviousClose;
  const change = typeof previous === "number" && previous > 0 ? (latest.price / previous - 1) * 100 : undefined;
  const currency = result?.meta?.currency;
  return {
    prices,
    last: latest.price,
    currency: typeof currency === "string" && /^[A-Za-z]{3}$/.test(currency) ? currency : undefined,
    change,
    day,
  };
};

const sparkline = (prices: readonly number[], width: number): string => {
  const count = Math.min(prices.length, width);
  if (count <= 0) return "";
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  return Array.from({ length: count }, (_, i) => {
    const index = count <= 1 ? prices.length - 1 : Math.round((i * (prices.length - 1)) / (count - 1));
    const price = prices[index];
    if (price === undefined) return "";
    const level = max === min ? 3 : Math.round(((price - min) / (max - min)) * (levels.length - 1));
    return levels[level] ?? "";
  }).join("");
};

export default function (pi: ExtensionAPI) {
  let stop: (() => void) | undefined;
  pi.on("session_shutdown", () => stop?.());
  pi.registerCommand("stock", {
    description: "Show an intraday market chart: /stock <ticker> or /stock off",
    getArgumentCompletions: prefix =>
      "off".startsWith(prefix.trimStart().toLowerCase()) ? [{ value: "off", label: "off", description: "Hide the stock chart" }] : null,
    handler: async (args, ctx: ExtensionContext) => {
      if (ctx.mode !== "tui") return;
      const config = readSettings(pi, settings, ctx);
      const ticker = args.trim().toUpperCase();
      if (ticker === "OFF") {
        stop?.();
        return;
      }
      if (!/^[A-Z0-9^][A-Z0-9.^=-]{0,23}$/.test(ticker)) {
        ctx.ui.notify("Use /stock AAPL or /stock off", "info");
        return;
      }

      stop?.();
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let chart: Awaited<ReturnType<typeof loadChart>> | undefined;
      let notice = "loading…";
      stop = () => {
        controller.abort();
        clearTimeout(timer);
        setComposerWidget(pi.events, ctx, key, undefined);
        stop = undefined;
      };

      const draw = () =>
        setComposerWidget(pi.events, ctx, key, (_tui, theme) => ({
          render(width) {
            const fit = (text: string) => truncateToWidth(text, width);
            if (!chart) return [theme.fg("dim", fit(`${ticker} · ${notice}`))];
            const { last, change, currency, day, prices } = chart;
            const delta = change === undefined ? "" : ` · ${change >= 0 ? "+" : ""}${change.toFixed(2)}%`;
            const price = `${formatPrice.format(last)}${currency ? ` ${currency}` : ""}`;
            const status = notice ? " · stale" : "";
            return [
              theme.fg("dim", fit(`${ticker} ${price}${delta}${status} · ${day}`)),
              theme.fg(change === undefined ? "accent" : change < 0 ? "error" : "success", sparkline(prices, width)),
            ];
          },
          invalidate() {},
        }));

      const refresh = async () => {
        try {
          chart = await loadChart(ticker, controller.signal, config.timeoutMs);
          notice = "";
        } catch (error) {
          if (controller.signal.aborted) return;
          notice = error instanceof FeedError ? error.message : "feed unavailable";
        }
        if (controller.signal.aborted) return;
        draw();
        timer = setTimeout(refresh, config.refreshMs);
      };

      draw();
      void refresh();
    },
  });
}
