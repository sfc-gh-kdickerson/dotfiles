import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { effectiveSettings } from "../lib/settings.ts";
import { readUserPolicy } from "../manual-skill-tool-policy/config.ts";
import { registerPolicy } from "../manual-skill-tool-policy/policy.ts";
import { publishToolPresentation, requestQuietTranscript } from "../quiet-transcript/api.ts";
import { publishDockProvider } from "../work-dock/api.ts";
import { mountActivity } from "./activity-widget.ts";
import { loadBackends } from "./backends.ts";
import { browseSubagents, inspectSubagent } from "./browser.ts";
import { renderSubagentCompletion } from "./completion-notice.ts";
import { parseSubagentSettings } from "./config.ts";
import { loadDefinitions, type Definition } from "./definitions.ts";
import { QUIET_MESSAGE, renderSubagentQuiet } from "./quiet-notice.ts";
import { isLive } from "./registry.ts";
import { listSaved } from "./saved.ts";
import { createSubagentRuntime, type SubagentRuntime } from "./run.ts";
import { createChild } from "./session.ts";
import {
  ANSWER_ENTRY,
  formatSupervisorQuestion,
  QUESTION_MESSAGE,
  renderSupervisorAnswer,
  renderSupervisorQuestion,
} from "./supervisor-notice.ts";
import { registerSubagentTools } from "./tools.ts";
import { publishSubagentTracking } from "./tracking.ts";

const projectRoot = (cwd: string): string => {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return cwd;
  }
};

export default function subagents(pi: ExtensionAPI) {
  let current: { runtime: SubagentRuntime<ExtensionContext>; dispose(): Promise<void> } | undefined;
  let definitions: ReadonlyMap<string, Definition> = new Map();
  const runtime = () => {
    if (!current) throw new Error("Subagents are not available for this session");
    return current.runtime;
  };
  // Pi restores the session's active tool set before session_start.
  const registerLaunch = registerSubagentTools(pi, {
    runtime,
    definitions: () => definitions,
    canLaunch: true,
    settings: parseSubagentSettings(effectiveSettings(pi)).value,
  });
  pi.registerMessageRenderer(QUESTION_MESSAGE, renderSupervisorQuestion);
  pi.registerMessageRenderer("subagents-complete", renderSubagentCompletion);
  pi.registerMessageRenderer(QUIET_MESSAGE, renderSubagentQuiet);
  pi.registerEntryRenderer(ANSWER_ENTRY, renderSupervisorAnswer);
  publishToolPresentation(pi.events, "subagent", {
    icon: "\u{f06a9}",
    color: "toolTitle",
    summarize: ({ definition, label }) =>
      `${typeof definition === "string" ? definition : "delegate"} · ${typeof label === "string" ? label : ""}`,
  });
  publishToolPresentation(pi.events, "contact_supervisor", {
    label: "contact supervisor",
    summarize: ({ question }) => (typeof question === "string" ? question : ""),
  });
  publishToolPresentation(pi.events, "subagent_reply", { label: "subagent reply", summarize: () => "" });
  const quiet = () => requestQuietTranscript(pi.events);
  pi.registerCommand("subagents", {
    description: "Browse subagent runs and definitions",
    handler: async (_args, ctx) => {
      const { registry } = runtime();
      const retained = new Set(registry.snapshot().map(run => run.id));
      const saved = await listSaved(ctx.sessionManager.getSessionFile(), retained);
      await browseSubagents(ctx, { ...registry, definitions, quiet, saved, piAgentDir: getAgentDir() });
    },
  });
  pi.on("session_start", async (_event, ctx) => {
    await current?.dispose();
    current = undefined;
    const piAgentDir = getAgentDir();
    const report = (error: unknown) => ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
    const { value: settings, problems } = parseSubagentSettings(pi.getSettings());
    for (const problem of problems) report(`settings.json ${problem}`);
    const loaded = loadDefinitions(piAgentDir, ctx.isProjectTrusted() ? projectRoot(ctx.cwd) : undefined);
    definitions = loaded.definitions;
    const backends = loadBackends(piAgentDir);
    for (const error of [...loaded.errors, ...backends.errors]) report(error);
    const launchSettings = { ...settings, backendModels: backends.choices(settings.blockedModels), claimsBackend: backends.claims };
    const instance: SubagentRuntime<ExtensionContext> = createSubagentRuntime({
      settings,
      definitions,
      onError: report,
      notify(notice) {
        switch (notice.type) {
          case "question":
            pi.sendMessage(
              {
                customType: QUESTION_MESSAGE,
                content: formatSupervisorQuestion(notice.details),
                display: true,
                details: notice.details,
              },
              { triggerTurn: true, deliverAs: "steer" },
            );
            break;
          case "answered":
            pi.appendEntry(ANSWER_ENTRY, notice.details);
            break;
          case "complete":
            pi.sendMessage(
              { customType: "subagents-complete", content: notice.content, display: true, details: notice.details },
              { triggerTurn: true, deliverAs: "steer" },
            );
            break;
          case "quiet":
            if (notice.background) {
              pi.sendMessage(
                { customType: QUIET_MESSAGE, content: notice.content, display: true, details: notice.details },
                { triggerTurn: true, deliverAs: "followUp" },
              );
            } else ctx.ui.notify(notice.content, "warning");
            break;
        }
      },
      spawn: request =>
        createChild(
          { ...request, definition: { ...request.definition, model: request.definition.model ?? settings.defaultModel } },
          {
            piAgentDir,
            transcripts: settings.transcripts,
            allowedModels: settings.allowedModels,
            blockedModels: settings.blockedModels,
            backends,
            controls:
              (deny): ExtensionFactory =>
              childPi => {
                registerPolicy(childPi, { read: cwd => readUserPolicy(cwd, piAgentDir), allowManualInput: false });
                registerSubagentTools(childPi, {
                  runtime: () => instance,
                  definitions: () => loaded.definitions,
                  parentId: request.run.id,
                  deny,
                  canLaunch: request.run.depth < settings.maxDepth,
                  settings: launchSettings,
                  ask: request.ask,
                });
              },
          },
        ),
    });
    const stopTracking = publishSubagentTracking(pi.events, instance);
    const source = { ...instance.registry, definitions, quiet };
    const activity = mountActivity(ctx, instance.registry, settings.activityWidget);
    const dock = publishDockProvider(pi.events, {
      id: "subagents",
      singular: "subagent",
      plural: "subagents",
      snapshot: () =>
        instance.registry
          .snapshot()
          .filter(isLive)
          .map(run => ({
            // Lifecycle state and kind only, like process rows; the activity widget shows the live detail.
            id: run.id,
            parentId: run.parentId,
            label: run.label,
            status: run.state,
            secondary: "subagent",
            tone: run.state === "waiting" ? "warning" : undefined,
          })),
      subscribe: instance.registry.subscribe,
      inspect: (id, inspector) => inspectSubagent(inspector, source, id),
      kill(id) {
        instance.stop(id);
      },
    });
    current = {
      runtime: instance,
      async dispose() {
        stopTracking();
        dock();
        activity();
        await instance.shutdown();
      },
    };
    registerLaunch(launchSettings);
  });
  pi.on("session_shutdown", async () => {
    const active = current;
    current = undefined;
    definitions = new Map();
    await active?.dispose();
  });
}
