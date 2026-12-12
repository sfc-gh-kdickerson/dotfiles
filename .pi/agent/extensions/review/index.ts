import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hyperlink } from "@earendil-works/pi-tui";
import { basename } from "node:path";
import { startReviewServer, type ReviewServer } from "./server.ts";
import { createContextView } from "./context.ts";
import { browserDefaults, readReview, type ReviewPage } from "./config.ts";

const activityKey = "pi-dashboard";
type Handoff = { server: ReviewServer; target?: string; timer: ReturnType<typeof setTimeout> };
// Pi reloads extension modules on /new. Park the detached listener under a versioned binding key.
const handoffKey = Symbol.for("pi-dashboard.handoff.v2");
const processState = globalThis as typeof globalThis & { [handoffKey]?: Handoff };

// `review.page` in settings.json picks the page the status link opens; Markdown by default.
const dashboardPage = (pi: ExtensionAPI): ReviewPage => readReview(pi).page;

export default async function (pi: ExtensionAPI) {
  let live: ReviewServer | undefined;
  let opening: Promise<ReviewServer> | undefined;
  let shuttingDown = false;
  const context = createContextView();
  const linkFor = (cwd: string, page: ReviewPage) => {
    const dir = encodeURIComponent(basename(cwd) || cwd);
    const query = page === "code" ? `${dir}&view=code` : page === "markdown" ? `${dir}&md=` : dir;
    return live?.url.replace("/#", `${page === "context" ? "/context" : "/"}?${query}#`);
  };
  let unmountTranscript: (() => void) | undefined;
  pi.on("context_with_system", event => {
    if (live) context.observe(event.messages);
  });
  pi.on("session_tree", () => {
    context.reset();
  });
  pi.on("session_compact", () => {
    context.clearObservation();
  });

  function paint(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    const url = linkFor(ctx.cwd, dashboardPage(pi));
    const latest = live?.delivery?.latest();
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
    current?.detach();
    context.reset();
    paint(ctx);
    if (current) return current;
    const opened = await starting?.catch(() => undefined);
    opened?.detach();
    return opened;
  }
  function binding(ctx: ExtensionContext): Parameters<typeof startReviewServer> {
    const config = readReview(pi, ctx);
    return [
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
  }

  pi.on("session_start", (event, ctx) => {
    const handoff = processState[handoffKey];
    if (event.reason !== "new" || !ctx.hasUI || !handoff) return;
    if (handoff.target !== undefined && handoff.target !== ctx.sessionManager.getSessionFile()) return;
    handoff.server.attach(...binding(ctx));
    delete processState[handoffKey];
    clearTimeout(handoff.timer);
    live = handoff.server;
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
      const starting = (opening ??= startReviewServer(...binding(ctx)));
      try {
        const server = await starting;
        if (opening !== starting) return;
        opening = undefined;
        live = server;
        paint(ctx);
      } catch (e) {
        if (opening !== starting) return;
        opening = undefined;
        ctx.ui.notify(`Could not start dashboard: ${(e as Error).message}`, "error");
      }
    },
  });

  pi.on("message_end", event => {
    live?.delivery?.messageEnded(event.message);
  });
  pi.on("agent_settled", event => {
    live?.delivery?.agentSettled(event.aborted);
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
