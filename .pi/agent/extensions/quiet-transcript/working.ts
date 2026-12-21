import { estimateTokens, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { dockWorking } from "../composer-layout/roles.ts";
import { startTicker } from "../lib/tui.ts";
import { decorativeInterval } from "../hyper-pi/api.ts";
import type { Call } from "./call-store.ts";

type UsageMessage = Parameters<typeof estimateTokens>[0] & { role: "assistant" };

type RunStats = { readonly elapsedMs: number; readonly tokens: number; readonly estimated: boolean };

type WorkingSource = {
  readonly drawWorkingRow: (theme: Theme, stats: RunStats, active: readonly Call[], width: number, thinking: string) => string;
  readonly activeCalls: () => readonly Call[];
  readonly completedPreview: () => Call | undefined;
  readonly showsThinking: () => boolean;
  readonly hasActiveCalls: () => boolean;
  readonly requestRender: () => void;
};

type WorkingUi = Pick<ExtensionContext["ui"], "theme" | "setWidget" | "setWorkingVisible">;
const WIDGET = "quiet-transcript-live";

// Elapsed time, output tokens, and the latest activity on one row above the composer.
export const createWorkingIndicator = (source: WorkingSource) => {
  let ui: WorkingUi | undefined;
  let workingText: string | undefined;
  let thinking = "";
  let stopTicker: (() => void) | undefined;
  let agentRunning = false;
  let runStartedAt = 0;
  let completedOutput = 0;
  let completedOutputEstimated = false;
  let liveOutput = 0;
  let liveOutputEstimated = false;

  // Estimating walks the whole response, so a stream without reported usage re-estimates at most every 100ms.
  let estimatedAt = Number.NEGATIVE_INFINITY;
  const setLiveOutput = (message: UsageMessage): void => {
    const reported = message.usage.output;
    if (reported) {
      liveOutput = reported;
      liveOutputEstimated = false;
      return;
    }
    const now = performance.now();
    if (now - estimatedAt < 100) return;
    estimatedAt = now;
    liveOutput = estimateTokens(message);
    liveOutputEstimated = liveOutput > 0;
  };

  const sync = (): void => {
    if (!ui) return;
    const active = source.activeCalls();
    const completed = active.length ? undefined : source.completedPreview();
    const preview = completed ? [completed] : active;
    const stats = {
      elapsedMs: Date.now() - runStartedAt,
      tokens: completedOutput + liveOutput,
      estimated: completedOutputEstimated || liveOutputEstimated,
    };
    const render = (theme: Theme, width: number): string[] => {
      const thought = source.showsThinking() ? thinking : "";
      return [truncateToWidth(source.drawWorkingRow(theme, stats, preview, width, thought), width, "…")];
    };
    const next = agentRunning ? render(ui.theme, process.stdout.columns || 80).join("\n") : undefined;
    if (next === workingText) return;
    workingText = next;
    ui.setWidget(
      WIDGET,
      agentRunning
        ? (_tui, theme) => ({
            [dockWorking]: true as const,
            render: width => render(theme, width),
            invalidate() {},
          })
        : undefined,
      { placement: "aboveEditor" },
    );
  };

  const stopTimer = (): void => {
    stopTicker?.();
    stopTicker = undefined;
  };
  const startTimer = (): void => {
    stopTicker ??= startTicker(decorativeInterval(), () => {
      if (!agentRunning) return stopTimer();
      sync();
      if (source.hasActiveCalls()) source.requestRender();
    });
  };

  return {
    bind(next: WorkingUi | undefined) {
      ui = next;
      workingText = undefined;
      ui?.setWorkingVisible(false);
    },
    /** A frame rendered while a run is active; starts the elapsed-time tick. */
    tick() {
      if (agentRunning) startTimer();
      sync();
    },
    startRun() {
      if (!agentRunning) {
        runStartedAt = Date.now();
        thinking = "";
        completedOutput = 0;
        completedOutputEstimated = false;
        liveOutput = 0;
        liveOutputEstimated = false;
      }
      agentRunning = true;
      startTimer();
      sync();
    },
    settleRun() {
      agentRunning = false;
      stopTimer();
      sync();
    },
    /** Stop the tick without touching the working message, as when a session starts over. */
    halt() {
      agentRunning = false;
      thinking = "";
      stopTimer();
      sync();
    },
    beginMessage() {
      thinking = "";
      estimatedAt = Number.NEGATIVE_INFINITY;
    },
    noteMessage(message: UsageMessage) {
      thinking = message.content.some(b => (b.type === "text" && b.text.trim()) || b.type === "toolCall")
        ? ""
        : message.content
            .filter(b => b.type === "thinking")
            .map(b => b.thinking)
            .join("\n\n");
      setLiveOutput(message);
      sync();
    },
    finishMessage(message: UsageMessage) {
      if (agentRunning) {
        const hasUsage = message.usage.output > 0 || message.usage.totalTokens > 0;
        const output = hasUsage ? message.usage.output : estimateTokens(message);
        completedOutput += output;
        completedOutputEstimated ||= !hasUsage && output > 0;
      }
      liveOutput = 0;
      liveOutputEstimated = false;
      thinking = "";
      sync();
    },
    stop() {
      agentRunning = false;
      stopTimer();
      workingText = undefined;
      ui?.setWidget(WIDGET, undefined);
      ui?.setWorkingVisible(true);
      ui = undefined;
    },
  };
};
