import { getAgentDir, type ExtensionAPI, type ExtensionContext, type UIPromptStartEvent } from "@earendil-works/pi-coding-agent";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createBotTransport, type BotTransport } from "./bot/client.ts";
import {
  after,
  describe,
  isPairCode,
  maxStreamText,
  readSessionTitle,
  timestamp,
  type Activity,
  type BotEvent,
  type QuestionOutcome,
  type SlackReply,
  type SlackThread,
  type TrackState,
} from "./bot/protocol.ts";
import { createDashboard } from "./dashboard.ts";
import { readSlackEnv } from "./local-config.ts";
import { messageParts } from "./markdown.ts";
import {
  parseAnswers,
  QUESTION_ANSWER,
  QUESTION_BLOCKED,
  QUESTION_PROMPT,
  QUESTION_RESULT,
  questionInstructions,
  readPrompt,
  record,
  validateAnswer,
  type AnswerPayload,
  type Question,
} from "./questions.ts";

const statusKey = "slack-track";
const promptType = "slack-track-prompt";
const maxQueue = 12;
const defaultContextMessageTypes = ["date-context", "rex-context", "md-viewer", "session-prs.status.v1"];

type TrackConfig = { ownerUserId: string; contextMessageTypes?: readonly string[] };
type OpenQuestion = { id: string; nativeId: string; questions: Question[] };
type RunningTurn = { phase: "running"; beganAt: string; activity: Activity; answer?: string };
type RemoteTurn = { ts: string } & ({ phase: "submitting"; sentAt: number } | RunningTurn | { phase: "interrupted" });
type TerminalTurn = { phase: "starting"; enteredText: string; expandedText: string } | RunningTurn;
type Connection = { abort: AbortController; transport: BotTransport; ctx: ExtensionContext; sessionId: string };
type Opening = Connection & { pendingRename?: { name: string | undefined } };
type Bridge = Connection & {
  thread: SlackThread;
  owner: string;
  marker: string;
  contextMessageTypes: ReadonlySet<string>;
  outgoing: Promise<void>;
  renameRevision: number;
  slackName?: string;
  queue: SlackReply[];
  turn?: RemoteTurn;
  terminalTurn?: TerminalTurn;
  questions: Map<string, OpenQuestion>;
  nextQuestion: number;
  timer?: ReturnType<typeof setTimeout>;
  botReady: boolean;
  lastStatus?: string;
  contextPercent?: number;
  collectDashboard: ReturnType<typeof createDashboard>;
  dashboard?: TrackState["dashboard"];
};

const sessionTitle = (ctx: ExtensionContext) => {
  const name = readSessionTitle(ctx.sessionManager.getSessionName());
  if (name) return name;
  const project = basename(ctx.cwd) || "Pi session";
  const started = new Date(ctx.sessionManager.getHeader()?.timestamp ?? "");
  return Number.isNaN(started.getTime()) ? project : `${project} · ${started.toISOString().slice(5, 16).replace("T", " ")} UTC`;
};

const contextPercent = (ctx: ExtensionContext) => {
  const percent = ctx.getContextUsage()?.percent;
  if (typeof percent === "number" && Number.isFinite(percent)) return Math.min(100, Math.max(0, Math.round(percent)));
};

function activityFor(tool: string): Activity {
  switch (tool) {
    case "read":
    case "grep":
    case "find":
    case "ls":
      return "inspect";
    case "edit":
    case "write":
      return "edit";
    case "bash":
    case "powershell":
      return "command";
    default:
      return "tool";
  }
}

function userConfig(): TrackConfig {
  const { ownerId } = readSlackEnv();
  const config = record(record(JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8")))?.slackTrack);
  const types = config?.contextMessageTypes;
  const contextMessageTypes = Array.isArray(types) ? types.filter((type): type is string => typeof type === "string") : undefined;
  return { ownerUserId: ownerId, contextMessageTypes };
}

export function registerSlackTrack(
  pi: Pick<ExtensionAPI, "on" | "events" | "registerCommand" | "registerShortcut" | "sendMessage" | "setSessionName">,
  { readConfig = userConfig, botFor = createBotTransport, queueTickMs = 5000, now = Date.now } = {},
) {
  let opening: Opening | undefined;
  let bridge: Bridge | undefined;
  // Pi preserves the image-array identity from input to before_agent_start for a new run.
  // A fresh empty array carries provenance without changing the prompt or adding any attachments.
  const terminalInputs = new WeakMap<object, { bridge: Bridge; text: string }>();
  let runPrepared = false;
  const uiPrompts: Array<Pick<UIPromptStartEvent, "kind" | "title"> & { local: boolean }> = [];
  const awaitingTerminal = () => uiPrompts.some(prompt => prompt.local);
  const runningTurn = (b: Bridge): RunningTurn | undefined =>
    b.turn?.phase === "running" ? b.turn : b.terminalTurn?.phase === "running" ? b.terminalTurn : undefined;
  const trackState = (b: Bridge): TrackState => {
    const running = runningTurn(b);
    const state = awaitingTerminal()
      ? "Waiting at the terminal"
      : b.questions.size
        ? "Waiting for your answer"
        : running || b.turn || !b.ctx.isIdle() || b.ctx.hasPendingMessages()
          ? "Working"
          : "Idle";
    return {
      state,
      queued: b.queue.length,
      remote: b.turn?.phase === "running",
      contextPercent: b.contextPercent,
      activity: running?.activity,
      dashboard: b.dashboard,
    };
  };
  const draw = (b: Bridge) => {
    const value = trackState(b);
    const label = describe(value);
    b.ctx.ui.setStatus(statusKey, b.botReady ? `Slack · on · ${label}` : "Slack · reconnecting");
    const key = JSON.stringify(value);
    if (b.botReady && b.lastStatus !== key) {
      b.lastStatus = key;
      write(
        b,
        async signal => {
          if (b.lastStatus !== key) return;
          try {
            await b.transport.setStatus(value, signal);
          } catch {
            if (b.lastStatus === key) b.lastStatus = undefined;
          }
        },
        false,
      );
    }
  };
  const stop = async (notifyDropped = true) => {
    const tracked = bridge;
    const current = tracked ?? opening;
    if (tracked) clearTimeout(tracked.timer);
    bridge = undefined;
    opening = undefined;
    if (!current) return;
    current.ctx.ui.setStatus(statusKey, undefined);
    if (notifyDropped && tracked?.botReady) {
      const dropped = [...(tracked.turn ? [tracked.turn.ts] : []), ...tracked.queue.map(reply => reply.ts)];
      if (dropped.length) await tracked.transport.dropReplies(dropped, AbortSignal.timeout(750)).catch(() => {});
    }
    current.abort.abort();
    await current.transport.close().catch(() => {});
  };

  // Keep Slack writes ordered without blocking the agent or the event handler.
  const write = (b: Bridge, op: (signal: AbortSignal) => Promise<void>, warn: boolean) => {
    b.outgoing = b.outgoing.then(async () => {
      if (bridge !== b) return;
      try {
        await op(b.abort.signal);
      } catch {
        if (warn && bridge === b) b.ctx.ui.notify("Slack couldn’t confirm delivery. Check the thread; Pi won’t retry the post.", "warning");
      }
    });
  };
  const renameSlack = (b: Bridge) => {
    const revision = ++b.renameRevision;
    const title = sessionTitle(b.ctx);
    const failed = () => b.ctx.ui.notify("Pi renamed the session locally, but Slack couldn’t confirm its title.", "warning");
    if (!b.botReady) return failed();
    write(
      b,
      async signal => {
        if (b.renameRevision !== revision || b.ctx.sessionManager.getSessionId() !== b.sessionId) return;
        try {
          await b.transport.rename(title, signal);
        } catch {
          if (bridge === b && b.renameRevision === revision) failed();
        }
      },
      false,
    );
  };
  const react = (b: Bridge, ts: string, emoji: string) => write(b, signal => b.transport.react(ts, emoji, signal), false);
  const post = (b: Bridge, text: string, onSent?: () => void) =>
    write(
      b,
      async signal => {
        for (const part of messageParts(text)) {
          if (bridge !== b) return;
          await b.transport.send(part, signal);
        }
        if (bridge === b) onSent?.();
      },
      true,
    );

  const submit = (b: Bridge) => {
    if (b.turn?.phase === "submitting" && now() - b.turn.sentAt > 30_000 && b.ctx.isIdle()) {
      const ts = b.turn.ts;
      b.turn = undefined;
      post(b, "Pi couldn’t start that reply. Check the terminal and resend it if needed.", () => react(b, ts, "warning"));
    }
    if (b.turn || uiPrompts.length || !b.ctx.isIdle() || b.ctx.hasPendingMessages()) return;
    const reply = b.queue.shift();
    if (!reply) return;
    b.turn = { ts: reply.ts, sentAt: now(), phase: "submitting" };
    try {
      // A typed custom message gives the run provenance without altering the user's text or expanding slash commands.
      pi.sendMessage(
        { customType: promptType, content: reply.text, display: true, details: { marker: b.marker, ts: reply.ts } },
        { triggerTurn: true },
      );
    } catch {
      b.turn = undefined;
      post(b, "Pi couldn’t start that reply. Check the terminal and resend it if needed.", () => react(b, reply.ts, "warning"));
    }
  };

  const closeQuestion = (b: Bridge, toolCallId: string, outcome: QuestionOutcome) => {
    const q = b.questions.get(toolCallId);
    if (!q) return;
    b.questions.delete(toolCallId);
    write(b, signal => b.transport.closeQuestion(q.nativeId, outcome, signal), false);
    draw(b);
  };
  const clearQuestions = (b: Bridge) => {
    for (const id of b.questions.keys()) closeQuestion(b, id, "ended");
  };
  const deliverAnswer = (b: Bridge, toolCallId: string, requestId: string, payload: AnswerPayload) => {
    let result: Record<string, unknown> | undefined;
    const unsubscribe = pi.events.on(QUESTION_RESULT, data => {
      const verdict = record(data);
      if (verdict?.requestId === requestId && verdict.toolCallId === toolCallId) result = verdict;
    });
    try {
      pi.events.emit(QUESTION_ANSWER, { ...payload, toolCallId, requestId });
    } finally {
      unsubscribe();
    }
    if (result?.ok === true) closeQuestion(b, toolCallId, "cancel" in payload ? "declined" : "answered");
    else if (result?.code === "not_found") closeQuestion(b, toolCallId, "terminal");
    return result;
  };
  const showQuestion = (b: Bridge, entry: OpenQuestion) =>
    write(b, signal => b.transport.showQuestion(entry.nativeId, entry.id, entry.questions, signal), true);

  const accept = (b: Bridge, reply: SlackReply) => {
    if (reply.userId !== b.owner) return;
    const text = reply.text.trim();
    if (!text) return;
    const answer = /^pi:\s*answer(?:\s+(Q\d+))?(?:\s+([\s\S]*))?$/i.exec(text);
    if (answer || /^pi:\s*answer\b/i.test(text)) {
      const id = answer?.[1]?.toUpperCase();
      const question = [...b.questions].find(([, entry]) => entry.id === id);
      if (!question) return post(b, id ? `Question ${id} is no longer open.` : "Include the question ID, e.g. `pi: answer Q1 1`.");
      const [toolCallId, { questions }] = question;
      const payload = parseAnswers(answer?.[2] ?? "", questions);
      if (!payload) return post(b, questionInstructions(question[1].id, questions));
      const result = deliverAnswer(b, toolCallId, reply.ts, payload);
      if (result?.ok === true) return react(b, reply.ts, "white_check_mark");
      return post(
        b,
        result?.code === "not_found"
          ? `Question ${id} is no longer open.`
          : "Pi couldn’t accept that answer. Try again or use the terminal.",
      );
    }
    if (b.questions.size) {
      const open = [...b.questions.values()].map(question => question.id).join(", ");
      return post(
        b,
        `Pi is waiting for an answer to ${open}. Use the buttons or the typed-reply instructions on the question card. Your message wasn’t queued.`,
      );
    }
    if (b.queue.length >= maxQueue) return post(b, "Pi’s reply queue is full. Please resend this once it has caught up.");
    b.queue.push({ ...reply, text });
    react(b, reply.ts, "eyes");
  };

  const onBotEvent = (b: Bridge, event: BotEvent) => {
    if (bridge !== b) return;
    if (event.type === "connection") {
      b.botReady = event.ready;
      if (!event.ready) b.renameRevision++;
      b.lastStatus = undefined;
      if (event.ready && event.reattached) for (const q of b.questions.values()) showQuestion(b, q);
    } else if (event.type === "threadMismatch") {
      b.ctx.ui.notify("Slack tracking stopped: the service could not confirm the original thread.", "warning");
      void stop(false);
      return;
    } else if (event.type === "renamed") {
      if (b.ctx.sessionManager.getSessionId() !== b.sessionId) return;
      b.renameRevision++;
      if (b.ctx.sessionManager.getSessionName() === event.title) return;
      // Pi emits session_info_changed again when the SDK applies this name.
      b.slackName = event.title;
      try {
        pi.setSessionName(event.title);
      } catch {
        b.slackName = undefined;
        b.ctx.ui.notify("Slack renamed the session, but Pi couldn’t save its name.", "warning");
      }
      return;
    } else if (event.type === "reply") {
      if (after(event.reply.ts, b.thread.ts)) accept(b, event.reply);
      submit(b);
    } else if (event.type === "stop") {
      const running = runningTurn(b);
      if (
        running &&
        !b.ctx.isIdle() &&
        !uiPrompts.length &&
        !b.questions.size &&
        !b.ctx.hasPendingMessages() &&
        (!b.turn || after(event.ts, b.turn.ts)) &&
        // Slack and host clocks can disagree; do not let a delayed click stop the next turn.
        after(event.ts, running.beganAt)
      ) {
        b.ctx.abort();
      } else {
        write(b, signal => b.transport.stopDeclined(signal), false);
      }
    } else {
      const entry = [...b.questions].find(([, question]) => question.nativeId === event.id);
      const payload = entry && validateAnswer(event.payload, entry[1].questions);
      if (!entry) post(b, "That Pi question is no longer open.");
      else if (payload) {
        const result = deliverAnswer(b, entry[0], event.requestId, payload);
        if (result?.code === "not_found") post(b, "That Pi question is no longer open.");
        else if (result?.ok !== true) post(b, "Pi couldn’t accept that answer. Try again or use the terminal.");
      }
    }
    draw(b);
  };

  const tickQueue = (b: Bridge) => {
    if (bridge !== b) return;
    b.dashboard = b.collectDashboard();
    submit(b);
    draw(b);
    b.timer = setTimeout(() => tickQueue(b), queueTickMs).unref();
  };

  const track = async (args: string, ctx: ExtensionContext) => {
    if (!ctx.hasUI || ctx.mode !== "tui") return;
    const code = args.trim().toUpperCase();
    if (code === "OFF") return stop();
    const pairCode = isPairCode(code) ? code : undefined;
    if (code && !pairCode) return ctx.ui.notify("Use /track, /track off, or /track PAIR_CODE.", "warning");
    if (bridge || opening) return;
    let connection: Opening | undefined;
    try {
      const config = readConfig();
      const sessionId = ctx.sessionManager.getSessionId();
      const transport = botFor({ sessionId, title: sessionTitle(ctx), pairCode });
      connection = { abort: new AbortController(), transport, ctx, sessionId };
      opening = connection;
      ctx.ui.setStatus(statusKey, "Slack · connecting");
      const thread = await transport.open(config.ownerUserId, connection.abort.signal);
      if (opening !== connection) return;
      opening = undefined;
      const b: Bridge = {
        ...connection,
        thread,
        owner: config.ownerUserId,
        marker: `pi/${randomBytes(8).toString("hex")}`,
        contextMessageTypes: new Set(config.contextMessageTypes ?? defaultContextMessageTypes),
        outgoing: Promise.resolve(),
        renameRevision: 0,
        queue: [],
        questions: new Map(),
        nextQuestion: 1,
        botReady: false,
        contextPercent: contextPercent(ctx),
        collectDashboard: createDashboard(pi.events, ctx),
      };
      bridge = b;
      transport.onEvent(event => onBotEvent(b, event));
      if (
        !b.renameRevision &&
        connection.pendingRename &&
        ctx.sessionManager.getSessionId() === sessionId &&
        ctx.sessionManager.getSessionName() === connection.pendingRename.name
      ) {
        renameSlack(b);
      }
      tickQueue(b);
    } catch (error) {
      if (connection && opening !== connection) return;
      await stop();
      ctx.ui.notify(error instanceof Error ? `Couldn’t open Slack tracking: ${error.message}` : "Couldn’t open Slack tracking.", "error");
    }
  };
  pi.registerCommand("track", {
    description: "Mirror this Pi session in Slack, pair with a code, or disconnect with /track off",
    handler: track,
  });
  pi.registerShortcut("ctrl+t", {
    description: "Toggle Slack tracking",
    handler: ctx => track(bridge || opening ? "off" : "", ctx),
  });

  pi.on("session_info_changed", ({ name }, ctx) => {
    const b = bridge;
    const current = b ?? opening;
    if (!current || ctx.sessionManager.getSessionId() !== current.sessionId || ctx.sessionManager.getSessionName() !== name) return;
    if (!b) {
      if (opening) opening.pendingRename = { name };
      return;
    }
    const fromSlack = b.slackName !== undefined && b.slackName === name;
    b.slackName = undefined;
    if (!fromSlack) renameSlack(b);
  });
  pi.on("session_shutdown", async () => {
    await stop();
    runPrepared = false;
    uiPrompts.length = 0;
  });
  pi.on("session_tree", async () => {
    await stop();
  });
  const refreshFooter = () => {
    if (!bridge) return;
    bridge.contextPercent = contextPercent(bridge.ctx);
    bridge.dashboard = bridge.collectDashboard();
    draw(bridge);
  };
  pi.on("session_compact", refreshFooter);
  pi.on("model_select", refreshFooter);
  pi.on("input", (event, ctx) => {
    if (!ctx.isIdle()) return;
    const b = bridge;
    if (!b || event.source !== "interactive" || ctx.mode !== "tui" || event.streamingBehavior || event.images?.length) return;
    if (!event.text.trim() || /^[!/]/.test(event.text.trimStart())) return;
    const images: NonNullable<typeof event.images> = [];
    terminalInputs.set(images, { bridge: b, text: event.text });
    return { action: "transform", text: event.text, images };
  });
  pi.on("before_agent_start", event => {
    // Idle can still be true during async preflight. Require an unambiguous root until settlement.
    const overlapping = runPrepared;
    runPrepared = true;
    const b = bridge;
    if (!b) return;
    const wasTerminal = b.terminalTurn?.phase === "running";
    b.terminalTurn = undefined;
    if (wasTerminal) {
      clearQuestions(b);
      draw(b);
    }
    if (overlapping || event.messageType !== "user" || !event.images) return;
    const origin = terminalInputs.get(event.images);
    terminalInputs.delete(event.images);
    if (origin?.bridge === b && !event.images.length) {
      b.terminalTurn = { phase: "starting", enteredText: origin.text, expandedText: event.prompt };
    }
  });
  pi.on("agent_start", () => {
    if (bridge) draw(bridge);
  });
  pi.on("message_start", ({ message }) => {
    const b = bridge;
    if (!b) return;
    const terminal = b.terminalTurn;
    const interrupts =
      message.role === "user" ||
      message.role === "bashExecution" ||
      (message.role === "custom" && (message.customType === promptType || !b.contextMessageTypes.has(message.customType)));
    if (terminal?.phase === "starting" && message.role === "user") {
      const parts = message.content;
      if (typeof parts !== "string" && parts.length === 1 && parts[0]?.type === "text" && parts[0].text === terminal.expandedText) {
        b.terminalTurn = { phase: "running", beganAt: timestamp(now()), activity: "prepare" };
        post(b, `**You · Pi terminal**\n\n─────────\n\n${terminal.enteredText}\n\n─────────`);
      } else {
        b.terminalTurn = undefined;
      }
    } else if (terminal && interrupts) {
      b.terminalTurn = undefined;
      if (!b.turn) clearQuestions(b);
    }
    if (
      b.turn?.phase === "submitting" &&
      message.role === "custom" &&
      message.customType === promptType &&
      record(message.details)?.marker === b.marker &&
      record(message.details)?.ts === b.turn.ts
    ) {
      b.turn = { ts: b.turn.ts, phase: "running", beganAt: timestamp(now()), activity: "prepare" };
    } else if (b.turn && interrupts) {
      b.turn = { ts: b.turn.ts, phase: "interrupted" };
      clearQuestions(b);
    }
    const running = runningTurn(b);
    if (running && message.role === "assistant") running.activity = "prepare";
    draw(b);
  });
  pi.on("tool_execution_start", ({ toolName, parentToolCallId }) => {
    const b = bridge;
    if (!b || parentToolCallId) return;
    const running = runningTurn(b);
    if (!running) return;
    running.activity = activityFor(toolName);
    draw(b);
  });
  pi.on("tool_execution_end", ({ toolName, parentToolCallId }) => {
    const b = bridge;
    if (!b || toolName !== "todo" || parentToolCallId) return;
    b.dashboard = b.collectDashboard();
    draw(b);
  });
  pi.on("message_end", ({ message }) => {
    if (!bridge || message.role !== "assistant") return;
    const turn = runningTurn(bridge);
    if (!turn) return;
    turn.answer =
      message.stopReason === "stop" || message.stopReason === "length"
        ? message.content
            .flatMap(part => (part.type === "text" ? [part.text] : []))
            .join("\n\n")
            .trim()
        : undefined;
  });
  pi.on("agent_settled", ({ aborted }) => {
    runPrepared = false;
    const b = bridge;
    if (!b) return;
    b.contextPercent = contextPercent(b.ctx);
    const running = runningTurn(b);
    const remote = b.turn;
    const response = aborted ? undefined : running?.answer;
    b.terminalTurn = undefined;
    b.turn = undefined;
    if (!running && !remote) return draw(b);
    const streamAnswer = response && response.length <= maxStreamText ? response : undefined;
    if (streamAnswer) {
      write(
        b,
        async signal => {
          const delivered = await b.transport.finishTurn("complete", signal, streamAnswer);
          if (!delivered) {
            for (const part of messageParts(streamAnswer)) {
              if (bridge !== b) return;
              await b.transport.send(part, signal);
            }
          }
          if (bridge === b && remote) react(b, remote.ts, "white_check_mark");
        },
        true,
      );
    } else if (running) {
      write(
        b,
        async signal => {
          await b.transport.finishTurn(aborted ? "stopped" : response ? "complete" : "interrupted", signal);
        },
        false,
      );
    }
    clearQuestions(b);
    draw(b);
    if (streamAnswer) return;
    const notice =
      remote?.phase === "interrupted"
        ? "A terminal prompt interrupted this reply. Check Pi for the rest of the conversation."
        : aborted
          ? `Pi stopped this turn.${b.queue.length ? ` ${b.queue.length} queued ${b.queue.length === 1 ? "reply will" : "replies will"} still run.` : ""}`
          : "Pi ended the turn without a final answer. Check the terminal.";
    if (remote) post(b, response || notice, () => react(b, remote.ts, response ? "white_check_mark" : "warning"));
    else if (response || aborted) post(b, response || notice);
  });
  pi.on("ui_prompt_start", ({ kind, title }) => {
    const b = bridge;
    const wasWaiting = awaitingTerminal();
    const local = !(kind === "custom" && b?.questions.size);
    uiPrompts.push({ kind, title, local });
    if (!b) return;
    if (local && !wasWaiting && (b.turn?.phase === "running" || b.terminalTurn?.phase === "running"))
      post(b, "Waiting for input at the terminal. You can’t approve this from Slack.");
    draw(b);
  });
  pi.on("ui_prompt_end", ({ kind, title }) => {
    const index = uiPrompts.findLastIndex(p => p.kind === kind && p.title === title);
    if (index !== -1) uiPrompts.splice(index, 1);
    if (bridge) draw(bridge);
  });
  pi.events.on(QUESTION_PROMPT, data => {
    const b = bridge;
    const event = readPrompt(data);
    if (!b || !event || (b.turn?.phase !== "running" && b.terminalTurn?.phase !== "running")) return;
    const id = `Q${b.nextQuestion++}`;
    const entry = { id, nativeId: `Q${randomBytes(12).toString("hex").toUpperCase()}`, questions: event.questions };
    b.questions.set(event.toolCallId, entry);
    showQuestion(b, entry);
    draw(b);
  });
  pi.events.on(QUESTION_BLOCKED, data => {
    const event = record(data);
    const b = bridge;
    const id = event?.toolCallId;
    if (!b || event?.active !== false || typeof id !== "string") return;
    // Let a synchronous Slack answer verdict set the outcome before handling the widget closing.
    queueMicrotask(() => {
      if (bridge === b) closeQuestion(b, id, "terminal");
    });
  });
}

export default function slackTrack(pi: ExtensionAPI) {
  registerSlackTrack(pi);
}
