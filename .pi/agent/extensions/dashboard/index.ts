import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hyperlink } from "@earendil-works/pi-tui";
import { basename } from "node:path";
import type { ReviewServer } from "./server.ts";
import type { createContextView } from "./context.ts";
import { browserDefaults, readReview, type ReviewPage } from "./config.ts";

const activityKey = "pi-dashboard";
type OpenDashboard = { server: ReviewServer; context: ReturnType<typeof createContextView> };
type Handoff = { server: ReviewServer; target?: string; timer: ReturnType<typeof setTimeout> };
// Pi reloads extension modules on /new. Park the detached listener under a versioned binding key.
const handoffKey = Symbol.for("pi-dashboard.handoff.v2");
const processState = globalThis as typeof globalThis & { [handoffKey]?: Handoff };

// `dashboard.page` in settings.json picks the page the status link opens; Markdown by default.
const dashboardPage = (pi: ExtensionAPI): ReviewPage => readReview(pi).page;

export default async function (pi: ExtensionAPI) {
  let live: OpenDashboard | undefined;
  let opening: Promise<OpenDashboard> | undefined;
  let shuttingDown = false;
  const linkFor = (cwd: string, page: ReviewPage) => {
    const dir = encodeURIComponent(basename(cwd) || cwd);
    const query = page === "code" ? `${dir}&view=code` : page === "markdown" ? `${dir}&md=` : dir;
    return live?.server.url.replace("/#", `${page === "context" ? "/context" : "/"}?${query}#`);
  };
  let unmountTranscript: (() => void) | undefined;
  pi.on("context_with_system", event => {
    live?.context.observe(event.messages);
  });
  pi.on("session_tree", () => {
    live?.context.reset();
  });
  pi.on("session_compact", () => {
    live?.context.clearObservation();
  });

  function paint(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    const url = linkFor(ctx.cwd, dashboardPage(pi));
    const latest = live?.server.delivery?.latest();
    const label = latest
      ? `${latest.kind === "ask" ? "Question" : "Review"} ${latest.state === "running" || latest.state === "answered" ? "sent" : latest.state}`
      : "Ready";
    if (ctx.mode !== "tui") {
      ctx.ui.setWidget(activityKey, url ? [`Dashboard · ${label}`, url] : undefined);
      return;
    }
    if (!url) {
      ctx.ui.setStatus(activityKey, undefined);
      return;
    }
    const theme = ctx.ui.theme;
    const color = label.endsWith("failed") ? "error" : label === "Ready" || label.endsWith("sent") ? "success" : "warning";
    const dot = theme.fg(color, "●");
    const status = theme.fg("muted", label);
    const link = hyperlink(theme.fg("accent", "Open ↗"), url);
    ctx.ui.setStatus(activityKey, [theme.fg("accent", "dashboard"), `${dot} ${status}`, link].join(theme.fg("dim", " · ")));
  }
  async function release(ctx: ExtensionContext) {
    const current = live;
    const starting = opening;
    live = opening = undefined;
    current?.server.detach();
    current?.context.reset();
    paint(ctx);
    if (current) return current.server;
    const opened = await starting?.catch(() => undefined);
    opened?.server.detach();
    return opened?.server;
  }
  async function binding(ctx: ExtensionContext) {
    const { createContextView } = await import("./context.ts");
    const context = createContextView();
    const config = readReview(pi, ctx);
    const args: Parameters<ReviewServer["attach"]> = [
      ctx.cwd,
      {
        isIdle: () => ctx.isIdle(),
        hasModel: () => Boolean(ctx.model),
        sendPrompt: prompt => pi.sendUserMessage(prompt, { deliverAs: "followUp" }),
        onChange: () => paint(ctx),
      },
      browserDefaults(config),
      context.routes(ctx, () => pi.getSettings()),
      config.visualizationsDirectory,
    ];
    return { context, args };
  }
  async function open(ctx: ExtensionContext): Promise<OpenDashboard> {
    const [{ startReviewServer }, { context, args }] = await Promise.all([import("./server.ts"), binding(ctx)]);
    return { server: await startReviewServer(...args), context };
  }

  pi.on("session_start", async (event, ctx) => {
    const handoff = processState[handoffKey];
    if (event.reason !== "new" || !ctx.hasUI || !handoff) return;
    if (handoff.target !== undefined && handoff.target !== ctx.sessionManager.getSessionFile()) return;
    const { context, args } = await binding(ctx);
    if (shuttingDown || processState[handoffKey] !== handoff) return;
    handoff.server.attach(...args);
    delete processState[handoffKey];
    clearTimeout(handoff.timer);
    live = { server: handoff.server, context };
    paint(ctx);
  });

  pi.registerCommand("dashboard", {
    description: "Start the local Pi dashboard, show its URL, or stop it",
    getArgumentCompletions: prefix =>
      ["url", "stop"].filter(action => action.startsWith(prefix.trimStart())).map(action => ({ value: action, label: action })),
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      const action = args.trim();
      if (action === "stop") {
        await (await release(ctx))?.close();
        return;
      }
      if (action === "url") {
        ctx.ui.notify(linkFor(ctx.cwd, dashboardPage(pi)) ?? `Run /dashboard to start the dashboard.`, "info");
        return;
      }
      if (action) {
        ctx.ui.notify("Usage: /dashboard, /dashboard url, or /dashboard stop", "warning");
        return;
      }
      if (shuttingDown) return;
      if (live) {
        paint(ctx);
        return;
      }
      const starting = (opening ??= open(ctx));
      try {
        const opened = await starting;
        if (opening !== starting) return;
        opening = undefined;
        live = opened;
        paint(ctx);
      } catch (e) {
        if (opening !== starting) return;
        opening = undefined;
        ctx.ui.notify(`Could not start dashboard: ${(e as Error).message}`, "error");
      }
    },
  });

  pi.on("message_end", event => {
    live?.server.delivery?.messageEnded(event.message);
  });
  pi.on("agent_settled", event => {
    live?.server.delivery?.agentSettled(event.aborted);
  });
  pi.on("session_shutdown", async (event, ctx) => {
    shuttingDown = true;
    unmountTranscript?.();
    const server = await release(ctx);
    if (!server) return;
    if (event.reason !== "new") {
      await server.close();
      return;
    }
    const timer = setTimeout(() => {
      if (processState[handoffKey]?.server === server) delete processState[handoffKey];
      void server.close();
    }, 30_000);
    timer.unref();
    processState[handoffKey] = { server, target: event.targetSessionFile, timer };
  });
  // Pi's modules are only resolvable inside Pi, so load the transcript renderer here rather than at import time.
  unmountTranscript = (
    await import("./transcript.ts").catch(error => {
      if ((error as { code?: string }).code === "ERR_MODULE_NOT_FOUND") return undefined;
      throw error;
    })
  )?.mountReviewTranscript(pi);
}
