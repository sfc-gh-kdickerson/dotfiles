import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { publishDockProvider } from "../lib/dock-provider.ts";
import { requestSubagentRuns, SUBAGENT_RUN_SOURCE_CHANGED } from "../lib/subagent-runs.ts";

export default function subagentDock(pi: ExtensionAPI) {
  let dispose: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    dispose?.();
    dispose = undefined;
    if (!ctx.hasUI) return;
    let unpublish: (() => void) | undefined;
    const refresh = () => {
      unpublish?.();
      const runs = requestSubagentRuns(pi.events);
      unpublish =
        runs &&
        publishDockProvider(pi.events, {
          id: "subagents",
          singular: "subagent",
          plural: "subagents",
          icon: "\u{f06a9}",
          color: "toolTitle",
          snapshot: () =>
            runs.snapshot().map(({ id, parentId, label, state }) => ({
              id,
              parentId,
              label,
              status: state,
              tone: state === "waiting" ? "warning" : undefined,
            })),
          subscribe: runs.subscribe,
          inspect: runs.inspect,
          kill: runs.stop,
        });
    };
    const offSource = pi.events.on(SUBAGENT_RUN_SOURCE_CHANGED, refresh);
    refresh();
    dispose = () => {
      offSource();
      unpublish?.();
    };
  });
  pi.on("session_shutdown", () => {
    dispose?.();
    dispose = undefined;
  });
}
