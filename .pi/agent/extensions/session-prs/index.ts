import { StringEnum } from "@earendil-works/pi-ai";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parsePr, samePr } from "../lib/gh.ts";
import { setComposerWidget } from "../composer-layout/api.ts";
import { readSessionPrs } from "./config.ts";
import { detectEvent, eventMessage, prLabel, prRow, summarize, type PrEvent, type PrRow } from "./events.ts";
import { readPr, type GhMetadata } from "./github.ts";
import { PR_SNAPSHOT, type PrSnapshot } from "./snapshot.ts";
import { renderPrStatus, type PrStatusDetails } from "./status-notice.ts";
import { CLEARED, exactPrUrl, notifiedKey, replay, STATUS, track, TRACK, untrack, UNTRACK } from "./tracked.ts";
import { approvedButBlocked, ciOutcome, renderPrRow } from "./view.ts";

const widgetKey = "session-prs";

export default function sessionPrs(pi: ExtensionAPI) {
  let config = readSessionPrs(pi);
  let ctx: ExtensionContext | undefined;
  let urls: string[] = [],
    generation = 0;
  const meta = new Map<string, GhMetadata>();
  const nudged = new Set<string>();
  const inFlight = new Map<string, Promise<GhMetadata | undefined>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let requestRender: (() => void) | undefined;

  pi.events.on(PR_SNAPSHOT, request => {
    (request as PrSnapshot).reply(
      urls.map(url => {
        const pr = meta.get(url);
        return {
          url,
          state: pr?.isDraft && pr.state === "OPEN" ? "DRAFT" : pr?.state,
          ci: ciOutcome(pr?.statusCheckRollup),
          review: approvedButBlocked(pr) ? "APPROVED_BLOCKED" : (pr?.reviewDecision ?? undefined),
        };
      }),
    );
  });

  const draw = () => {
    if (!ctx?.hasUI) return;
    if (!urls.length) return setComposerWidget(pi.events, ctx, widgetKey, undefined);
    if (ctx.mode !== "tui") {
      ctx.ui.setWidget(
        widgetKey,
        urls.map(url => renderPrRow(url, meta.get(url))),
      );
      return;
    }
    if (requestRender) return requestRender();
    setComposerWidget(pi.events, ctx, widgetKey, (tui, theme) => {
      requestRender = () => tui.requestRender();
      return {
        render(width) {
          if (width < 1) return [];
          const { maxRows } = config;
          const lines = urls.slice(0, maxRows).map(url => renderPrRow(url, meta.get(url), width, theme));
          if (urls.length > maxRows) lines.push(theme.fg("dim", truncateToWidth(`+${urls.length - maxRows} more`, width, "…")));
          return lines;
        },
        invalidate() {},
        dispose() {
          requestRender = undefined;
        },
      };
    });
  };

  const fetchMeta = (url: string): Promise<GhMetadata | undefined> => {
    const key = `${generation}:${url}`;
    const existing = inFlight.get(key);
    if (existing) return existing;
    const pending = readPr(url, ctx?.cwd ?? process.cwd()).finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, pending);
    return pending;
  };

  const nudge = (url: string, event: PrEvent) => {
    const key = notifiedKey(url, event);
    if (nudged.has(key)) return;
    nudged.add(key);
    pi.sendMessage(
      {
        customType: STATUS,
        content: eventMessage(url, event),
        display: true,
        details: { url, event, title: meta.get(url)?.title } satisfies PrStatusDetails,
      },
      { deliverAs: "nextTurn" },
    );
  };

  const apply = (url: string, data: GhMetadata, notify: boolean) => {
    meta.set(url, data);
    draw();
    const event = notify ? detectEvent(data) : undefined;
    if (event) nudge(url, event);
  };

  /** Fetches current status for a tracked PR. Resolves false when GitHub could not be read. */
  const refresh = async (url: string, notify = true): Promise<boolean> => {
    const current = generation;
    const data = await fetchMeta(url);
    if (!data || current !== generation || !urls.includes(url)) return false;
    apply(url, data, notify);
    return true;
  };

  const refreshAll = (notify = true) => Promise.all(urls.map(url => refresh(url, notify)));

  const addTracked = (url: string) => {
    urls = track(urls, url);
    pi.appendEntry(TRACK, { url });
    draw();
  };

  const removeTracked = (url: string) => {
    urls = untrack(urls, url);
    meta.delete(url);
    pi.appendEntry(UNTRACK, { url });
    draw();
  };

  const reset = () => {
    generation++;
    urls = [];
    meta.clear();
  };

  const restore = () => {
    reset();
    const tracked = replay(ctx?.sessionManager.getBranch() ?? []);
    urls = [...tracked.urls];
    for (const key of tracked.notified) nudged.add(key);
    draw();
  };

  const text = (value: string, details: Record<string, unknown> = {}, prs: PrRow[] = []) => ({
    content: [{ type: "text" as const, text: value }],
    details,
    structuredContent: { prs },
  });
  const resolveTarget = (input: string | undefined) => {
    const url = input && parsePr(input)?.url;
    if (!url) throw new Error("Expected a PR URL (https://host/owner/repo/pull/N) or owner/repo#N");
    return urls.find(x => samePr(x, url)) ?? url;
  };

  pi.registerTool({
    name: "pr",
    label: "PR",
    description: [
      "Track pull requests for this session. Tracked PRs show in a status widget for the user and are polled every minute;",
      "when one is merged or closed, a status message arrives in the transcript.",
      "Actions: track (url) starts tracking an existing PR; untrack (url) stops; refresh (url optional) fetches current state, CI and review status for one tracked PR or all of them.",
      "Call track right after creating or being handed any PR you own or are shepherding, and untrack once it is merged or closed.",
    ].join(" "),
    outputSchema: Type.Object({
      prs: Type.Array(
        Type.Object({
          url: Type.String(),
          label: Type.String(),
          summary: Type.String(),
          state: Type.Optional(Type.String()),
          ci: Type.Optional(StringEnum(["failed", "passed", "pending"] as const)),
          review: Type.Optional(Type.String()),
          title: Type.Optional(Type.String()),
        }),
      ),
    }),
    promptSnippet: "Track PRs created or shepherded in this session (track, untrack, refresh)",
    promptGuidelines: [
      'Use pr with action "track" immediately after creating a pull request (for example after gh pr create) or when the user hands you a PR to shepherd.',
      'Use pr with action "untrack" when a pr status message reports a PR merged or closed, or when you are done with a PR.',
      'Use pr with action "refresh" to read the current state, CI and review status of tracked PRs instead of running gh pr view.',
    ],
    parameters: Type.Object({
      action: StringEnum(["track", "untrack", "refresh"] as const),
      url: Type.Optional(
        Type.String({ description: "PR URL (https://host/owner/repo/pull/N) or owner/repo#N. Required for track and untrack." }),
      ),
    }),
    async execute(_id, params) {
      if (params.action === "refresh") {
        const targets = params.url ? [resolveTarget(params.url)] : urls;
        const target = targets[0];
        if (params.url && target && !urls.includes(target)) throw new Error(`${prLabel(target)} is not tracked`);
        if (!targets.length) return text("No PRs tracked");
        const results = await Promise.all(targets.map(url => refresh(url, false)));
        const lines = targets.map((url, i) =>
          results[i] ? summarize(url, meta.get(url)) : `${summarize(url, meta.get(url))} (could not refresh)`,
        );
        return text(
          lines.join("\n"),
          { urls: targets },
          targets.map(url => prRow(url, meta.get(url))),
        );
      }
      const url = resolveTarget(params.url);
      if (params.action === "untrack") {
        if (!urls.includes(url)) return text(`${prLabel(url)} was not tracked`, { url }, [prRow(url)]);
        removeTracked(url);
        return text(`Stopped tracking ${prLabel(url)}`, { url }, [prRow(url)]);
      }
      const data = await fetchMeta(url);
      if (!data) throw new Error(`Could not read ${prLabel(url)} with gh; check the URL, gh authentication and connectivity`);
      if (!urls.includes(url)) addTracked(url);
      apply(url, data, false);
      const terminal = data.state === "MERGED" || data.state === "CLOSED";
      return text(`Tracking ${summarize(url, data)}${terminal ? "\nAlready finished; call untrack when done with it." : ""}`, { url }, [
        prRow(url, data),
      ]);
    },
  });

  pi.registerMessageRenderer<PrStatusDetails>(STATUS, renderPrStatus);

  pi.registerCommand("prs", {
    description: "[refresh|clear] — Refresh session PRs or dismiss the widget",
    getArgumentCompletions: prefix =>
      [
        { value: "refresh", label: "refresh", description: "Fetch current PR and CI status" },
        { value: "clear", label: "clear", description: "Dismiss tracked PRs on this session branch" },
      ].filter(action => action.value.startsWith(prefix.trimStart())),
    handler: async (args, context) => {
      const action = args.trim();
      if (action && action !== "refresh" && action !== "clear") {
        context.ui.notify("Usage: /prs [refresh|clear]", "warning");
        return;
      }
      if (!urls.length) {
        context.ui.notify("No PRs tracked on this session branch", "info");
        return;
      }
      if (action === "clear") {
        pi.appendEntry(CLEARED);
        reset();
        draw();
        context.ui.notify("Cleared PRs from this session branch", "info");
        return;
      }
      const current = generation;
      const results = await refreshAll();
      if (current !== generation) return;
      const count = results.filter(Boolean).length;
      if (count === results.length) context.ui.notify(`Refreshed ${count} ${count === 1 ? "PR" : "PRs"}`, "info");
      else context.ui.notify(`Refreshed ${count} of ${results.length} PRs · check gh authentication or connectivity`, "warning");
    },
  });

  // Safety net: a successful `gh pr create` that printed a PR URL starts tracking even if the agent forgets.
  pi.on("tool_result", async event => {
    if (!config.autoTrackCreated || event.toolName !== "bash" || event.isError) return;
    const command = (event.input as { command?: unknown } | undefined)?.command;
    if (typeof command !== "string" || !/\bgh\s+pr\s+create\b/.test(command)) return;
    const output = event.content.flatMap(part => (part.type === "text" ? part.text.split("\n") : []));
    const url = output
      .map(line => line.trim())
      .filter(line => exactPrUrl(line))
      .at(-1);
    if (!url || urls.some(x => samePr(x, url))) return;
    addTracked(url);
    void refresh(url, false);
  });

  pi.on("session_start", async (_event, context) => {
    ctx = context;
    config = readSessionPrs(pi, context);
    restore();
    void refreshAll();
    if (context.mode === "tui") {
      timer = setInterval(() => {
        for (const url of urls) {
          const state = meta.get(url)?.state;
          if (state !== "CLOSED" && state !== "MERGED") void refresh(url);
        }
      }, config.pollIntervalMs);
      timer.unref();
    }
  });
  pi.on("session_tree", () => {
    restore();
    void refreshAll();
  });
  pi.on("session_shutdown", async () => {
    clearInterval(timer);
    reset();
    ctx = undefined;
    requestRender = undefined;
  });
}
