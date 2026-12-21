// Publishes live `@aliou/pi-processes` background processes to the dock, with an inspector and activity rows.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { publishDockProvider } from "../lib/dock-provider.ts";
import { openInspector } from "../lib/inspector.ts";
import { isLive, requestList, requestStop, statusLabel, stopSignal, type Process } from "../lib/process-events.ts";
import { readWorkDock } from "../lib/work-dock-settings.ts";
import { mountProcessActivity } from "./process-activity.ts";
import { processSource } from "./process-inspector.ts";
import { renderProcessNotification, type ProcessNotification } from "./process-notice.ts";

export default function processDock(pi: ExtensionAPI) {
  // Use the same quiet renderer for current notices and replayed legacy notices.
  for (const type of ["pi-processes:notification", "ad-process:notification"]) {
    pi.registerMessageRenderer<ProcessNotification>(type, renderProcessNotification);
  }
  const config = readWorkDock(pi).processes;
  if (!config.enabled) return;
  let dispose: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    let processes: readonly Process[] = [];
    let received = false;
    const listeners = new Set<() => void>();
    const view = {
      list: () => processes,
      find: (id: string) => processes.find(process => process.id === id),
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    const refresh = () =>
      requestList(pi.events, list => {
        received = true;
        processes = list;
        for (const notify of listeners) notify();
      });
    const offChanged = pi.events.on("processes:changed", refresh);
    refresh();
    const offProvider = publishDockProvider(pi.events, {
      id: "processes",
      singular: "process",
      plural: "processes",
      icon: "\uf0ae",
      color: "bashMode",
      snapshot: () =>
        processes.filter(isLive).map(process => ({
          id: process.id,
          label: process.name,
          status: statusLabel(process.status),
          tone: process.status === "running" ? undefined : "warning",
        })),
      subscribe: view.subscribe,
      async inspect(processId, viewContext) {
        const process = view.find(processId);
        if (process) await openInspector(viewContext, processSource(pi.events, view, process, config.tailLines));
      },
      async kill(processId) {
        const process = view.find(processId);
        if (!process || !isLive(process)) return false;
        const { signal, timeoutMs } = stopSignal(process);
        return requestStop(pi.events, process.id, signal, timeoutMs);
      },
    });
    const retry = setTimeout(() => {
      if (!received) refresh();
    }, 0);
    const offActivity = ctx.mode === "tui" ? mountProcessActivity(pi.events, ctx, view, config.maxRows) : () => {};
    dispose = () => {
      clearTimeout(retry);
      offChanged();
      offProvider();
      offActivity();
      listeners.clear();
    };
  });
  pi.on("session_shutdown", () => {
    dispose?.();
    dispose = undefined;
  });
}
