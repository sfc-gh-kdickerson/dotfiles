import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Activity, Outcome } from "./registry.ts";
import type { TranscriptSource } from "./transcript-view.ts";

const COLLECT = "subagents:v1:tracking";
export type TrackedRequest = {
  label: string;
  definition: string;
  task: string;
  cwd: string;
  activity: Activity;
  transcript: TranscriptSource;
};
export type TrackedRun = {
  id: string;
  signal: AbortSignal;
  update(activity: Activity): void;
  finish(outcome: Outcome): void;
};
export type SubagentTracking = { track(request: TrackedRequest): TrackedRun };
type CollectTracking = { provide(tracking: SubagentTracking): void };

/** One-shot requests share the normal subagent display and stop controls, without starting a child agent loop. */
export const publishSubagentTracking = (events: ExtensionAPI["events"], tracking: SubagentTracking) =>
  events.on(COLLECT, request => (request as CollectTracking).provide(tracking));

export const requestSubagentTracking = (events: ExtensionAPI["events"]): SubagentTracking | undefined => {
  let tracking: SubagentTracking | undefined;
  events.emit(COLLECT, {
    provide: (provider: SubagentTracking) => {
      tracking = provider;
    },
  } satisfies CollectTracking);
  return tracking;
};
