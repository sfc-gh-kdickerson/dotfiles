import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LiveRun, RunId } from "../subagents/registry.ts";

const COLLECT = "subagents:v1:live-runs";
export const SUBAGENT_RUN_SOURCE_CHANGED = "subagents:v1:run-source-changed";

export type LiveSubagentRun = Pick<LiveRun<unknown>, "id" | "parentId" | "label" | "state">;
export type SubagentRuns = {
  snapshot(): readonly LiveSubagentRun[];
  subscribe(onChange: () => void): () => void;
  inspect(id: RunId, ctx: ExtensionContext): void | Promise<void>;
  stop(id: RunId): boolean;
};
type CollectRuns = { provide(runs: SubagentRuns): void };

export const publishSubagentRuns = (events: ExtensionAPI["events"], runs: SubagentRuns) => {
  const off = events.on(COLLECT, request => (request as CollectRuns).provide(runs));
  events.emit(SUBAGENT_RUN_SOURCE_CHANGED, undefined);
  return () => {
    off();
    events.emit(SUBAGENT_RUN_SOURCE_CHANGED, undefined);
  };
};

export const requestSubagentRuns = (events: ExtensionAPI["events"]): SubagentRuns | undefined => {
  let runs: SubagentRuns | undefined;
  events.emit(COLLECT, {
    provide: source => {
      runs = source;
    },
  } satisfies CollectRuns);
  return runs;
};
