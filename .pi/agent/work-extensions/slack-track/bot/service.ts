import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { readPrompt, record } from "../questions.ts";
import type { Question } from "../questions.ts";
import {
  activities,
  after,
  describe,
  describeContext,
  hasTrackedTurn,
  isActivity,
  isDm,
  isOwner,
  isPairCode,
  isQuestionId,
  isSessionId,
  isTs,
  maxStreamText,
  maxText,
  plainText,
  questionOutcomes,
  readFrames,
  readSessionTitle,
  readThread,
  sendFrame,
  states,
  timestamp,
  type Attach,
  type Binding,
  type BotEvent,
  type Json,
  type QuestionOutcome,
  type SlackThread,
  type TrackState,
  type TurnOutcome,
} from "./protocol.ts";
import { readDashboard } from "./dashboard.ts";
import { isSlackApiError, type SlackCall } from "./slack.ts";
import { createThinking, SKIP_THINKING_START } from "./thinking.ts";
import { closedQuestionMessage, homeView, linkTitle, questionMessage, questionModal, readQuestionModal, threadCard } from "./ui.ts";

export type Bindings = {
  get(id: string): Binding | undefined;
  put(id: string, binding: Binding): void;
  entries(): Iterable<[string, Binding]>;
};
type PendingQuestion = { questions: Question[]; label: string; ts?: string; outcome?: QuestionOutcome };
type Active = {
  sessionId: string;
  binding: Binding;
  socket: Socket;
  status: TrackState;
  since: string;
  replies: Set<string>;
  questions: Map<string, PendingQuestion>;
  thinking?: ReturnType<typeof createThinking>;
};
type Pair = { thread: SlackThread; expires: number };
const promptHelp =
  "Reply here to talk to Pi. 👀 means queued, ✅ means answered, and ⚠️ means Pi couldn’t answer. Use Stop on the shared turn and the buttons to answer questions. Edits aren’t sent; send a new reply. Use `!status` for status or `/track off` in Pi to disconnect.";
const disconnectedNotice =
  "Pi isn’t connected to this thread. New replies aren’t delivered or replayed. Run `/track` in that Pi session, then resend.";
const slot = (channel: string, ts: string) => `${channel}:${ts}`;
const initialStatus: TrackState = { state: "Idle", queued: 0, remote: false };
const emoji = new Set(["eyes", "white_check_mark", "warning"]);
const decodeSlackText = (text: string) =>
  text
    .replace(/<((?:https?:\/\/|mailto:)[^\s<>|]+)(?:\|([^<>]+))?>/g, (_match, url: string, title?: string) =>
      title && title !== url ? `${title} (${url})` : url,
    )
    .replace(/&(?:lt|gt|amp);/g, entity => (entity === "&lt;" ? "<" : entity === "&gt;" ? ">" : "&"));

export function createService({
  ownerId,
  botId,
  teamId,
  appId,
  bindings,
  slack,
  warn = () => {},
  now = Date.now,
  cardIntervalMs = 1_500,
}: {
  ownerId: string;
  botId: string;
  teamId: string;
  appId: string;
  bindings: Bindings;
  slack: SlackCall;
  warn?: (label: string) => void;
  now?: () => number;
  cardIntervalMs?: number;
}) {
  const active = new Map<string, Active>();
  const routes = new Map<string, Active>();
  const opening = new Set<string>();
  const pairs = new Map<string, Pair>();
  const seen = new Map<string, number>();
  type NativeStatus = "active" | "processing" | "suspended" | "closed";
  type StatusWrite = { status: NativeStatus; resetStop: boolean };
  const writingStatus = new Map<string, { next?: StatusWrite }>();
  const nativeWrites = new Map<string, Promise<unknown>>();
  const finishingThinking = new Map<string, Promise<void>>();
  type CardState = { status: string; context?: string };
  type CardWrite = CardState & { title: string };
  const writingCards = new Map<string, { next?: CardWrite }>();
  let ready = false;
  let homeDirty = false;
  let publishing = false;
  let homeKnown = false;
  const jobs = new Set<Promise<void>>();
  const run = (label: string, job: Promise<unknown>) => {
    const settled = job
      .then(
        () => {},
        () => warn(label),
      )
      .finally(() => jobs.delete(settled));
    jobs.add(settled);
  };
  const post = (thread: SlackThread, text: string, extra: Json = {}) =>
    slack("chat.postMessage", {
      channel: thread.channelId,
      thread_ts: thread.ts,
      text,
      unfurl_links: false,
      unfurl_media: false,
      ...extra,
    });
  const scopedUpdate = (thread: SlackThread, ts: string, message: Json) =>
    slack("chat.update", { channel: thread.channelId, ts, ...message });
  const cardState = (a?: Active): CardState =>
    !a
      ? { status: "Disconnected" }
      : ready
        ? { status: describe(a.status), context: describeContext(a.status) }
        : { status: "Reconnecting" };
  const statusText = (a: Active) => {
    const { status, context } = cardState(a);
    const activity = a.status.state === "Working" && a.status.activity;
    return [status, context, activity ? activities[activity] : undefined].filter(Boolean).join(" · ");
  };
  const updateCard = ({ binding }: Pick<Active, "binding">, value: CardState) => {
    if (binding.surface !== "dm") return;
    const { thread, title } = binding;
    const key = slot(thread.channelId, thread.ts);
    const next = { ...value, title };
    const existing = writingCards.get(key);
    if (existing) {
      existing.next = next;
      return;
    }
    const update: { next?: CardWrite } = { next };
    writingCards.set(key, update);
    run(
      "update thread card",
      (async () => {
        let last: CardWrite | undefined;
        try {
          while (update.next) {
            await delay(cardIntervalMs);
            const next = update.next;
            update.next = undefined;
            if (last?.title === next.title && last.status === next.status && last.context === next.context) continue;
            try {
              await scopedUpdate(thread, thread.ts, threadCard(next.title, next.status, next.context));
              last = next;
            } catch (error) {
              warn(isSlackApiError(error) ? `thread card (${error.code})` : "update thread card");
            }
          }
        } finally {
          writingCards.delete(key);
        }
      })(),
    );
  };
  const nativeState = (a?: Active): NativeStatus => {
    if (!a) return "closed";
    const { state } = a.status;
    if (!hasTrackedTurn(a.status) || state === "Idle") return "active";
    return state === "Working" ? "processing" : "suspended";
  };
  // Slack start/stopStream also changes the Agent Session status. Keep all writes to that status ordered.
  const writeNative = (key: string, call: () => ReturnType<SlackCall>): ReturnType<SlackCall> => {
    const afterPrevious = nativeWrites.get(key) ?? Promise.resolve();
    const write = afterPrevious.then(call, call);
    nativeWrites.set(key, write);
    const cleanup = () => {
      if (nativeWrites.get(key) === write) nativeWrites.delete(key);
    };
    void write.then(cleanup, cleanup);
    return write;
  };
  const finishThinking = (a: Active, outcome: TurnOutcome, answer?: string) => {
    const thinking = a.thinking;
    a.thinking = undefined;
    if (!thinking) return;
    const { channelId, ts } = a.binding.thread;
    const key = slot(channelId, ts);
    const finish = thinking.finish(outcome, answer);
    const finished = Promise.allSettled([finishingThinking.get(key), finish]).then(() => {
      if (finishingThinking.get(key) === finished) finishingThinking.delete(key);
    });
    finishingThinking.set(key, finished);
    run("finish Thinking Steps", finish);
    return finish;
  };
  const updateThinking = (a: Active) => {
    const { state, activity } = a.status;
    if (!hasTrackedTurn(a.status) || state === "Idle") return finishThinking(a, "interrupted");
    if (!a.thinking) {
      if (!activity) return;
      const thread = a.binding.thread;
      const key = slot(thread.channelId, thread.ts);
      const previous = finishingThinking.get(key);
      const thinking: ReturnType<typeof createThinking> = createThinking({
        thread,
        ownerId,
        teamId,
        warn,
        callTimeoutMs: 0,
        async slack(method, params) {
          if (method === "chat.appendStream") return slack(method, params);
          if (method === "chat.startStream") await previous?.catch(() => {});
          return writeNative(key, () => {
            const current = routes.get(key);
            const status = nativeState(current);
            if (method === "chat.stopStream") return slack(method, { ...params, session_status: status });
            if (current !== a || a.thinking !== thinking || status !== "processing") return Promise.resolve(SKIP_THINKING_START);
            return slack(method, params);
          });
        },
      });
      a.thinking = thinking;
    }
    a.thinking.update(state === "Working" ? activities[activity ?? "prepare"] : state, {
      allowStart: state === "Working",
      plan: a.status.dashboard?.plan,
    });
  };
  const statusOnThread = (a: Active, change?: "close" | "declineStop") => {
    const { binding } = a;
    const status = nativeState(change === "close" ? undefined : a);
    const { channelId: channel_id, ts: thread_ts } = binding.thread;
    const key = slot(channel_id, thread_ts);
    const writing = writingStatus.get(key);
    const next: StatusWrite = { status, resetStop: change === "declineStop" || writing?.next?.resetStop === true };
    if (writing) {
      writing.next = next;
      return;
    }
    const update: { next?: StatusWrite } = { next };
    writingStatus.set(key, update);
    const setStatus = async (status: NativeStatus) => {
      try {
        await writeNative(key, () =>
          slack("agents.sessions.setStatus", { channel_id, thread_ts, status, title: a.binding.title, initiator_user_id: ownerId }),
        );
      } catch (error) {
        warn(isSlackApiError(error) ? `native agent status (${error.code})` : "native agent status");
      }
    };
    run(
      "update agent session",
      (async () => {
        try {
          while (update.next) {
            const { status, resetStop } = update.next;
            update.next = undefined;
            if (resetStop && status === "processing") {
              await setStatus("active");
              if (update.next) continue;
            }
            await setStatus(status);
          }
        } finally {
          writingStatus.delete(key);
        }
      })(),
    );
  };
  const stopDeclined = (a: Active) => {
    statusOnThread(a, "declineStop");
    const thinking = a.thinking;
    if (thinking) {
      const { channelId, ts } = a.binding.thread;
      run(
        "resume Thinking Steps",
        thinking.wasStoppedBySlack().then(stopped => {
          if (!stopped || a.thinking !== thinking || routes.get(slot(channelId, ts)) !== a) return;
          finishThinking(a, "stopped");
          updateThinking(a);
        }),
      );
    }
    run("decline Stop", post(a.binding.thread, "Pi can’t stop that reply from Slack. It may have moved on or need input at the terminal."));
  };
  const publishHome = () => {
    homeDirty = true;
    if (!homeKnown || publishing) return;
    publishing = true;
    run(
      "publish App Home",
      (async () => {
        try {
          while (homeDirty) {
            homeDirty = false;
            const sessions = Array.from(bindings.entries())
              .reverse()
              .map(([id, b]) => {
                const session = active.get(id);
                return {
                  title: b.title,
                  permalink: b.thread.permalink,
                  ...cardState(session),
                  dashboard: ready ? session?.status.dashboard : undefined,
                };
              });
            await slack("views.publish", { user_id: ownerId, view: homeView(sessions) });
          }
        } finally {
          publishing = false;
        }
      })(),
    );
  };
  const emit = (a: Active, event: BotEvent) => sendFrame(a.socket, event);
  const saveTitle = (id: string, before: Binding, title: string, slackTitleChangedAt = before.slackTitleChangedAt) => {
    const binding = { ...before, title, slackTitleChangedAt };
    bindings.put(id, binding);
    const current = active.get(id);
    if (current) current.binding = binding;
    if (before.title !== title) {
      updateCard({ binding }, cardState(current));
      publishHome();
    }
    return current;
  };
  const renameOnThread = (a: Active, title: string) => {
    const { thread, slackTitleChangedAt } = a.binding;
    const { channelId: channel_id, ts: thread_ts } = thread;
    const key = slot(channel_id, thread_ts);
    return writeNative(key, async () => {
      if (!ready || routes.get(key) !== a || a.socket.destroyed) throw new Error("Slack is not connected to this Pi session.");
      if (a.binding.slackTitleChangedAt !== slackTitleChangedAt) return {};
      await slack("agents.sessions.rename", { channel_id, thread_ts, title });
      const latest = bindings.get(a.sessionId);
      // A Slack user rename received during the request owns the cached title and Pi name.
      if (
        latest?.thread.channelId === channel_id &&
        latest.thread.ts === thread_ts &&
        latest.slackTitleChangedAt === slackTitleChangedAt &&
        latest.title !== title
      ) {
        saveTitle(a.sessionId, latest, title);
      }
      return {};
    });
  };
  const archiveQuestion = (thread: SlackThread, ts: string, q: PendingQuestion) =>
    scopedUpdate(thread, ts, { ...closedQuestionMessage(q.questions, q.label, questionOutcomes[q.outcome ?? "ended"]), mrkdwn: false });
  const closeQuestion = async (a: Active, id: string, outcome: QuestionOutcome) => {
    const q = a.questions.get(id);
    if (!q) return;
    a.questions.delete(id);
    q.outcome = outcome;
    if (q.ts) await archiveQuestion(a.binding.thread, q.ts, q);
  };

  async function open(info: Attach, isClosed: () => boolean): Promise<Binding> {
    const { sessionId, pairCode } = info;
    if (!ready) throw new Error("Slack is not connected yet. Try /track again once Socket Mode is ready.");
    if (opening.has(sessionId) || active.has(sessionId)) throw new Error("This Pi session already has a live Slack connection.");
    opening.add(sessionId);
    try {
      const saved = bindings.get(sessionId);
      if (saved) {
        if (pairCode) throw new Error("This Pi session already has a Slack thread. Use /track without a pairing code.");
        if (routes.has(slot(saved.thread.channelId, saved.thread.ts)))
          throw new Error("This Slack thread already has a live Pi connection.");
        return saved;
      }
      const title = readSessionTitle(info.title) || "Pi session";
      let binding: Binding;
      if (pairCode) {
        const p = pairs.get(pairCode);
        if (!p || p.expires < now()) throw new Error("Pairing code expired or is invalid. Send !pair in the app’s Messages tab.");
        if (isClosed()) throw new Error("Pi disconnected.");
        pairs.delete(pairCode);
        binding = { surface: "paired", thread: p.thread, title };
      } else {
        if (isClosed()) throw new Error("Pi disconnected.");
        const result = await slack("chat.postMessage", {
          channel: ownerId,
          ...threadCard(title, "Idle"),
          unfurl_links: false,
          unfurl_media: false,
        });
        const thread = readThread({ channelId: result.channel, ts: result.ts });
        if (!thread) throw new Error("Slack did not confirm the new DM thread.");
        binding = { surface: "dm", thread, title };
      }
      bindings.put(sessionId, binding);
      return binding;
    } catch (error) {
      if (isSlackApiError(error) && error.method === "chat.postMessage" && error.code === "messages_tab_disabled") {
        throw new Error(
          "Enable the Messages Tab in the Slack app’s App Home settings, allow users to send messages there, then retry /track.",
        );
      }
      throw error;
    } finally {
      opening.delete(sessionId);
    }
  }

  function accept(socket: Socket) {
    let a: Active | undefined;
    let attaching = false;
    let closed = false;
    let pending = 0;
    socket.on("error", () => {});
    socket.once("close", () => {
      closed = true;
      if (!a) return;
      const current = a;
      const { thread } = current.binding;
      active.delete(current.sessionId);
      routes.delete(slot(thread.channelId, thread.ts));
      for (const id of current.questions.keys()) run("close question", closeQuestion(current, id, "disconnected"));
      finishThinking(current, "interrupted");
      updateCard(current, cardState());
      statusOnThread(current, "close");
      publishHome();
    });
    async function request(frame: Json): Promise<Json> {
      if (frame.type === "attach") {
        if (
          a ||
          attaching ||
          frame.ownerId !== ownerId ||
          !isOwner(frame.ownerId) ||
          !isSessionId(frame.sessionId) ||
          typeof frame.title !== "string" ||
          (frame.pairCode !== undefined && !isPairCode(frame.pairCode))
        )
          throw new Error("Invalid Pi connection.");
        attaching = true;
        const id = frame.sessionId;
        try {
          const binding = await open(
            { type: "attach", sessionId: id, ownerId, title: frame.title, pairCode: frame.pairCode },
            () => closed || socket.destroyed,
          );
          if (closed || socket.destroyed) throw new Error("Pi disconnected.");
          const key = slot(binding.thread.channelId, binding.thread.ts);
          if (routes.has(key)) throw new Error("This Slack thread already has a live Pi connection.");
          a = { sessionId: id, binding, socket, status: initialStatus, since: timestamp(now()), replies: new Set(), questions: new Map() };
          active.set(id, a);
          routes.set(key, a);
          updateCard(a, cardState(a));
          statusOnThread(a);
          if (binding.surface === "paired" && frame.pairCode)
            run(
              "pairing confirmation",
              post(
                binding.thread,
                `Connected to ${linkTitle(binding.title, binding.thread.permalink)}. Reply in this thread to talk to Pi.`,
              ),
            );
          publishHome();
          return { thread: binding.thread, ready };
        } finally {
          attaching = false;
        }
      }
      if (!a) throw new Error("Pi has not attached to a Slack thread.");
      const current = a;
      const { thread } = current.binding;
      switch (frame.type) {
        case "rename": {
          const title = readSessionTitle(frame.title);
          if (!title) throw new Error("Invalid Pi session title.");
          return renameOnThread(current, title);
        }
        case "send": {
          if (typeof frame.text !== "string" || frame.text.length > maxText || !frame.text.trim()) throw new Error("Invalid Pi reply.");
          const escaped = frame.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
          const result = await post(thread, frame.text, {
            mrkdwn: false,
            ...(escaped.length <= 12_000 ? { blocks: [{ type: "markdown", text: escaped }] } : {}),
          });
          if (!isTs(result.ts) || result.channel !== thread.channelId) throw new Error("Slack did not confirm the post.");
          return { ts: result.ts };
        }
        case "react": {
          if (!isTs(frame.ts) || !current.replies.has(frame.ts) || typeof frame.name !== "string" || !emoji.has(frame.name))
            throw new Error("Invalid reaction.");
          await slack("reactions.add", { channel: thread.channelId, timestamp: frame.ts, name: frame.name });
          return {};
        }
        case "dropReplies": {
          if (!Array.isArray(frame.replies) || frame.replies.length > 13 || !frame.replies.every(isTs))
            throw new Error("Invalid dropped replies.");
          const dropped = [...new Set<string>(frame.replies)].filter(ts => current.replies.has(ts));
          for (const ts of dropped) {
            const target = { channel: thread.channelId, timestamp: ts };
            run(
              "mark undelivered reply",
              slack("reactions.add", { ...target, name: "warning" }).catch(error => {
                if (!isSlackApiError(error) || error.code !== "already_reacted") throw error;
              }),
            );
            run(
              "clear queued reaction",
              slack("reactions.remove", { ...target, name: "eyes" }).catch(error => {
                if (!isSlackApiError(error) || error.code !== "no_reaction") throw error;
              }),
            );
          }
          const count = dropped.length;
          if (count)
            run(
              "disconnect notice",
              post(
                thread,
                `Pi disconnected before sending ${count} pending ${count === 1 ? "answer" : "answers"}. Check Pi before reconnecting with \`/track\` and resending.`,
              ),
            );
          return {};
        }
        case "status": {
          const value = record(frame.value);
          const state = states.find(x => x === value?.state);
          if (
            !state ||
            typeof value?.remote !== "boolean" ||
            typeof value.queued !== "number" ||
            !Number.isInteger(value.queued) ||
            value.queued < 0 ||
            value.queued > 12 ||
            (value.contextPercent !== undefined &&
              (typeof value.contextPercent !== "number" ||
                !Number.isInteger(value.contextPercent) ||
                value.contextPercent < 0 ||
                value.contextPercent > 100)) ||
            (value.activity !== undefined && (state === "Idle" || !isActivity(value.activity)))
          )
            throw new Error("Invalid Pi status.");
          const previous = current.status;
          const next: TrackState = {
            state,
            queued: value.queued,
            remote: value.remote,
            contextPercent: value.contextPercent,
            activity: value.activity,
            dashboard: readDashboard(value.dashboard),
          };
          current.status = next;
          const trackingTurn = hasTrackedTurn(next);
          const change = previous.state !== state || hasTrackedTurn(previous) !== trackingTurn;
          const cardChanged = change || previous.queued !== next.queued || previous.contextPercent !== next.contextPercent;
          const planChanged = JSON.stringify(previous.dashboard?.plan) !== JSON.stringify(next.dashboard?.plan);
          if (change) statusOnThread(current);
          if (change || planChanged || previous.activity !== next.activity || (trackingTurn && state !== "Idle" && !current.thinking))
            updateThinking(current);
          if (cardChanged) updateCard(current, cardState(current));
          if (cardChanged || JSON.stringify(previous.dashboard) !== JSON.stringify(next.dashboard)) publishHome();
          return {};
        }
        case "turnFinished": {
          const { outcome, answer } = frame;
          if (outcome !== "complete" && outcome !== "stopped" && outcome !== "interrupted") throw new Error("Invalid Pi turn outcome.");
          if (
            answer !== undefined &&
            (outcome !== "complete" || typeof answer !== "string" || answer.length > maxStreamText || !answer.trim())
          )
            throw new Error("Invalid Pi final answer.");
          const finish = finishThinking(current, outcome, answer);
          if (answer === undefined || !finish) return { delivered: false };
          const result = await finish;
          if (result === "unknown") throw new Error("Slack did not confirm the final answer.");
          return { delivered: result === "delivered" };
        }
        case "stopDeclined":
          stopDeclined(current);
          return {};
        case "question": {
          if (
            !isQuestionId(frame.id) ||
            typeof frame.label !== "string" ||
            !/^Q[1-9]\d{0,7}$/.test(frame.label) ||
            current.questions.has(frame.id) ||
            current.questions.size >= 8
          )
            throw new Error("Invalid Pi question.");
          const q = readPrompt({ toolCallId: frame.id, questions: frame.questions });
          if (!q || q.questions.length > 4 || q.questions.some(item => item.options.length > 4)) throw new Error("Invalid Pi question.");
          const question: PendingQuestion = { questions: q.questions, label: frame.label };
          const id = frame.id;
          current.questions.set(id, question);
          try {
            const card = questionMessage(id, q.questions, frame.label);
            const result = await post(thread, card.text, { blocks: card.blocks, mrkdwn: false });
            if (!isTs(result.ts) || result.channel !== thread.channelId) throw new Error("Slack did not confirm the question.");
            question.ts = result.ts;
            if (current.questions.get(id) !== question) await archiveQuestion(thread, result.ts, question);
          } catch (error) {
            current.questions.delete(id);
            throw error;
          }
          return {};
        }
        case "closeQuestion": {
          const outcome = Object.keys(questionOutcomes).find(key => key === (frame.outcome ?? "ended")) as QuestionOutcome | undefined;
          if (!isQuestionId(frame.id) || !outcome) throw new Error("Invalid question closure.");
          await closeQuestion(current, frame.id, outcome);
          return {};
        }
        default:
          throw new Error("Unknown Pi request.");
      }
    }
    readFrames(socket, frame => {
      const seq = frame.seq;
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0 || pending >= 32) return void socket.destroy();
      pending++;
      run(
        "local Slack request",
        request(frame)
          .then(
            value => sendFrame(socket, { seq, ok: true, value }),
            error =>
              sendFrame(socket, {
                seq,
                ok: false,
                error: error instanceof Error ? plainText(error.message, 240) : "Slack request failed.",
              }),
          )
          .finally(() => pending--),
      );
    });
  }

  function remember(id: string) {
    const time = now();
    for (const [key, expires] of seen) {
      if (expires >= time && seen.size < 4096) break;
      seen.delete(key);
    }
    if (seen.has(id)) return false;
    seen.set(id, time + 15 * 60_000);
    return true;
  }

  const unboundHelp = (thread: SlackThread) => {
    const links = Array.from(routes.values())
      .filter(a => a.binding.thread.channelId === thread.channelId)
      .slice(0, 5)
      .map(({ binding }) => linkTitle(binding.title, binding.thread.permalink));
    return links.length
      ? `This thread isn’t connected to Pi. Reply in a connected thread: ${links.join(", ")}. To connect another terminal, send \`!pair\` as a new message.`
      : "This thread isn’t connected to Pi. Run `/track` in your Pi terminal or send `!pair` as a new message in the app’s Messages tab.";
  };
  const notice = (thread: SlackThread, reason: string, text: string) => {
    if (remember(`notice:${reason}:${slot(thread.channelId, thread.ts)}`)) run("delivery notice", post(thread, text));
  };

  function event(payload: Json) {
    const e = record(payload.event);
    if (!e || typeof payload.event_id !== "string" || !remember(payload.event_id)) return;
    if (e.type === "app_home_opened" && e.user === ownerId && e.tab === "home") {
      homeKnown = true;
      publishHome();
      return;
    }
    if (e.user !== ownerId || e.user === botId || !isDm(e.channel)) return;
    if (e.type === "agent_session_title_changed") {
      if (e.bot_id || !isTs(e.thread_ts) || !isTs(e.event_ts) || !after(e.event_ts, e.thread_ts)) return;
      const title = readSessionTitle(e.title);
      if (!title) return;
      const a = routes.get(slot(e.channel, e.thread_ts));
      const [id, binding] = a
        ? ([a.sessionId, a.binding] as const)
        : (Array.from(bindings.entries()).find(([, b]) => b.thread.channelId === e.channel && b.thread.ts === e.thread_ts) ?? []);
      if (!id || !binding || (binding.slackTitleChangedAt && !after(e.event_ts, binding.slackTitleChangedAt))) return;
      try {
        const current = saveTitle(id, binding, title, e.event_ts);
        if (current) emit(current, { type: "renamed", title });
      } catch {
        warn("save Slack session title");
      }
      return;
    }
    if (e.type === "agent_session_stopped") {
      if (!isTs(e.thread_ts) || !isTs(e.event_ts)) return;
      const a = routes.get(slot(e.channel, e.thread_ts));
      if (!a) return;
      if (Array.isArray(e.streaming_message_ts)) a.thinking?.noteSlackStop(e.streaming_message_ts.filter(isTs));
      if (
        !hasTrackedTurn(a.status) ||
        a.status.state !== "Working" ||
        !after(e.event_ts, a.since) ||
        !emit(a, { type: "stop", ts: e.event_ts })
      )
        stopDeclined(a);
      return;
    }
    if (e.type !== "message" || e.subtype || e.bot_id || !isTs(e.ts) || typeof e.text !== "string") return;
    if (e.thread_ts === undefined) {
      const command = e.text.trim().toLowerCase();
      const thread = readThread({ channelId: e.channel, ts: e.ts });
      if (!thread) return;
      if (command !== "!pair") {
        run("pairing help", post(thread, unboundHelp(thread)));
        return;
      }
      for (const [key, pair] of pairs) if (pair.expires <= now()) pairs.delete(key);
      if (pairs.size >= 20) return;
      let code: string;
      do {
        code = randomBytes(4).toString("hex").toUpperCase();
      } while (pairs.has(code));
      pairs.set(code, { thread, expires: now() + 10 * 60_000 });
      run(
        "thread pairing",
        post(thread, `In the Pi terminal you want to connect, run \`/track ${code}\`. This code expires in 10 minutes.`),
      );
      return;
    }
    if (!isTs(e.thread_ts) || !after(e.ts, e.thread_ts)) return;
    const thread = readThread({ channelId: e.channel, ts: e.thread_ts });
    if (!thread) return;
    const a = routes.get(slot(thread.channelId, thread.ts));
    if (!a) {
      const saved = Array.from(bindings.entries(), ([, binding]) => binding.thread).filter(bound => bound.channelId === thread.channelId);
      if (saved.some(bound => bound.ts === thread.ts)) notice(thread, "disconnected", disconnectedNotice);
      else if (saved.length || Array.from(pairs.values()).some(p => p.thread.channelId === thread.channelId && p.thread.ts === thread.ts))
        notice(thread, "unbound", unboundHelp(thread));
      return;
    }
    if (a.replies.has(e.ts)) return;
    if (!after(e.ts, a.since)) {
      if (after(e.ts, timestamp(Math.max(0, now() - 60_000))))
        notice(thread, "late", "This reply arrived from before Pi’s current connection. If it hasn’t been picked up, please resend it.");
      return;
    }
    a.replies.add(e.ts);
    if (a.replies.size > 256) {
      const oldest = a.replies.values().next().value;
      if (oldest) a.replies.delete(oldest);
    }
    const command = e.text.trim().toLowerCase();
    if (command === "!status" || command === "!help") {
      run("thread command", post(a.binding.thread, command === "!status" ? statusText(a) : promptHelp));
      return;
    }
    if (e.text.length > maxText) {
      run("reply length notice", post(a.binding.thread, "That message is too long for Pi. Split it into shorter replies."));
      return;
    }
    if (!emit(a, { type: "reply", reply: { ts: e.ts, userId: ownerId, text: decodeSlackText(e.text) } }))
      notice(thread, "disconnected", disconnectedNotice);
  }

  function interactive(payload: Json): Json | undefined {
    if (record(payload.user)?.id !== ownerId) return;
    if (payload.type === "block_actions") {
      const container = record(payload.container);
      const message = record(payload.message);
      const channel = container?.channel_id;
      const ts = container?.message_ts;
      const root = message?.thread_ts ?? ts;
      if (!isDm(channel) || !isTs(ts) || !isTs(root) || container?.type !== "message" || message?.ts !== ts) return;
      const a = routes.get(slot(channel, root));
      if (!a || !Array.isArray(payload.actions) || payload.actions.length !== 1) return;
      const action = record(payload.actions[0]);
      const name = action?.action_id;
      if (typeof name !== "string") return;
      if (name === "pi.thread.status" || name === "pi.thread.help") {
        if (a.binding.surface === "dm" && ts === root)
          run("thread action", post(a.binding.thread, name.endsWith("help") ? promptHelp : statusText(a)));
        return;
      }
      const id = action?.value;
      if (!isQuestionId(id)) return;
      const q = a.questions.get(id);
      if (!q || q.ts !== ts) return;
      if (name === "pi.question.open" && typeof payload.trigger_id === "string") {
        run("open question modal", slack("views.open", { trigger_id: payload.trigger_id, view: questionModal(id, q.questions) }));
      } else if (name === "pi.question.cancel") {
        emit(a, { type: "answer", id, requestId: randomBytes(12).toString("hex"), payload: { cancel: true } });
      } else {
        const option = /^pi\.question\.choose\.([0-3])$/.exec(name);
        if (!option || q.questions.length !== 1 || q.questions[0]?.multiSelect || !q.questions[0]?.options[Number(option[1])]) return;
        emit(a, {
          type: "answer",
          id,
          requestId: randomBytes(12).toString("hex"),
          payload: { answers: [{ questionIndex: 0, optionIndexes: [Number(option[1])] }] },
        });
      }
    }
    if (payload.type !== "view_submission") return;
    const view = record(payload.view);
    if (view?.callback_id !== "pi.question.submit" || !isQuestionId(view.private_metadata)) return;
    const id = view.private_metadata;
    for (const a of active.values()) {
      const q = a.questions.get(id);
      if (!q) continue;
      const result = readQuestionModal(record(view.state)?.values, q.questions);
      if ("errors" in result) return { response_action: "errors", errors: result.errors };
      if (emit(a, { type: "answer", id, requestId: randomBytes(12).toString("hex"), payload: result })) return;
    }
    return {
      response_action: "update",
      view: {
        type: "modal",
        title: { type: "plain_text", text: "Pi question" },
        blocks: [{ type: "section", text: { type: "plain_text", text: "This question is no longer connected. Check the Pi terminal." } }],
      },
    };
  }

  return {
    accept,
    async drain() {
      while (jobs.size) await Promise.allSettled(jobs);
    },
    refreshWorking() {
      if (!ready) return;
      for (const a of active.values()) if (hasTrackedTurn(a.status) && a.status.state === "Working") statusOnThread(a);
    },
    onState(connected: boolean) {
      if (ready === connected) return;
      ready = connected;
      for (const a of active.values()) {
        emit(a, { type: "connection", ready });
        updateCard(a, cardState(a));
        if (ready) {
          a.since = timestamp(now());
          statusOnThread(a);
        }
      }
      publishHome();
    },
    onEnvelope(envelope: Json): Json | undefined {
      const payload = record(envelope.payload);
      if (!ready || !payload || payload.api_app_id !== appId) return;
      if (envelope.type === "events_api" && payload.team_id === teamId) event(payload);
      if (envelope.type === "interactive" && record(payload.team)?.id === teamId) return interactive(payload);
    },
  };
}
