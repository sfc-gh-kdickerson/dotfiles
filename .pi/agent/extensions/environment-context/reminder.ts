import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { renderTranscriptNotice, type TranscriptNotice } from "../quiet-transcript/api.ts";

export type Reminder<D> = { readonly content: string; readonly details: D };

/** One kind of environment fact, injected as a custom message whenever it changes. */
export type ContextProvider<D> = {
  readonly customType: string;
  /** Notice kind shown at the start of the transcript row, e.g. `date`. */
  readonly kind: string;
  /** Transcript row for a stored reminder; undefined hides malformed entries. */
  readonly notice: (details: unknown) => Pick<TranscriptNotice, "status" | "tone" | "fields"> | undefined;
  /** Current reminder, or undefined to inject nothing. `hasPrevious` means the model still has a reminder of this type. */
  readonly build: (ctx: ExtensionContext, hasPrevious: boolean) => Reminder<D> | undefined | Promise<Reminder<D> | undefined>;
};

const OPEN = "<environment_context>";
const CLOSE = "</environment_context>";
const wrap = (body: string) => `${OPEN}\n${body}\n${CLOSE}`;
const unwrap = (content: unknown) =>
  (typeof content === "string" ? content : "")
    .replace(OPEN, "")
    .replace(CLOSE, "")
    .split("\n")
    .filter(line => line.trim());

/**
 * Register a provider: inject on `before_agent_start` and again after `session_compact` (which can run between tool
 * turns without another start). Deduplication reads the session projection so reloads, resumes, branches, and compaction agree.
 * The renderer is registered even when disabled so earlier reminders still replay.
 */
export function registerContextReminder<D>(
  pi: ExtensionAPI,
  provider: ContextProvider<D>,
  options: (ctx: ExtensionContext) => { enabled: boolean; display: boolean },
) {
  const { customType } = provider;
  const next = async (ctx: ExtensionContext) => {
    const { enabled, display } = options(ctx);
    if (!enabled) return;
    const previous = ctx.sessionManager
      .buildSessionProjection()
      .messages.findLast(message => message.role === "custom" && message.customType === customType && "content" in message);
    const reminder = await provider.build(ctx, previous !== undefined);
    if (!reminder) return;
    const content = wrap(reminder.content);
    if (previous && "content" in previous && previous.content === content) return;
    return { customType, content, display, details: reminder.details };
  };

  // Collapsed: one notice row. Expanded: the reminder text the model received.
  pi.registerMessageRenderer(customType, ({ content, details }, options, theme) => {
    const notice = provider.notice(details);
    return notice && renderTranscriptNotice(provider.kind, { ...notice, details: unwrap(content) }, options, theme);
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    const message = await next(ctx);
    if (message) return { message };
  });
  pi.on("session_compact", async (_event, ctx) => {
    const message = await next(ctx);
    if (message) pi.sendMessage(message, { triggerTurn: false });
  });
}
