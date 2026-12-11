import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { record, type Question } from "../questions.ts";
import {
  configDir,
  isOwner,
  isQuestionId,
  isTs,
  readFrames,
  readSessionTitle,
  readThread,
  sendFrame,
  socketName,
  type Attach,
  type BotEvent,
  type Json,
  type QuestionOutcome,
  type Request,
  type SlackThread,
  type TrackState,
  type TurnOutcome,
} from "./protocol.ts";

export interface BotTransport {
  open(ownerId: string, signal: AbortSignal): Promise<SlackThread>;
  rename(title: string, signal: AbortSignal): Promise<void>;
  send(text: string, signal: AbortSignal): Promise<string>;
  react(ts: string, name: string, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
  onEvent(handler: (event: BotEvent) => void): void;
  setStatus(value: TrackState, signal: AbortSignal): Promise<void>;
  /** True if Slack confirmed the answer in the progress message; false means a separate post is safe. */
  finishTurn(outcome: TurnOutcome, signal: AbortSignal, answer?: string): Promise<boolean>;
  stopDeclined(signal: AbortSignal): Promise<void>;
  showQuestion(id: string, label: string, questions: Question[], signal: AbortSignal): Promise<void>;
  closeQuestion(id: string, outcome: QuestionOutcome, signal: AbortSignal): Promise<void>;
  dropReplies(replies: string[], signal: AbortSignal): Promise<void>;
}

type Pending = { resolve: (value: Json) => void; reject: (error: Error) => void };

export function createBotTransport(
  options: Pick<Attach, "sessionId" | "title" | "pairCode">,
  { path = join(configDir(), socketName), retryMs = 1_000, timeoutMs = 30_000 } = {},
): BotTransport {
  let socket: Socket | undefined;
  let listener: ((event: BotEvent) => void) | undefined;
  let buffered: BotEvent[] = [];
  let stopped = false;
  let attached = false;
  let initial: SlackThread | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let next = 0;
  const pending = new Map<number, Pending>();
  const offline = () => new Error("Pi Slack service is disconnected; check that the service is running.");
  const emit = (event: BotEvent) => {
    if (listener) listener(event);
    else if (buffered.length < 32) buffered.push(event);
  };

  function receive(frame: Json) {
    if (typeof frame.seq === "number") {
      const call = pending.get(frame.seq);
      if (frame.ok === true) call?.resolve(record(frame.value) ?? {});
      else call?.reject(new Error(typeof frame.error === "string" ? frame.error : "Pi Slack service rejected the request."));
      return;
    }
    if (frame.type === "connection" && typeof frame.ready === "boolean") {
      emit({ type: "connection", ready: frame.ready });
      return;
    }
    if (!attached) return;
    if (frame.type === "renamed") {
      const title = readSessionTitle(frame.title);
      if (title) emit({ type: "renamed", title });
      return;
    }
    if (frame.type === "stop" && isTs(frame.ts)) emit({ type: "stop", ts: frame.ts });
    const r = record(frame.reply);
    if (frame.type === "reply" && isTs(r?.ts) && isOwner(r?.userId) && typeof r.text === "string") {
      emit({ type: "reply", reply: { ts: r.ts, userId: r.userId, text: r.text } });
    }
    const payload = record(frame.payload);
    if (frame.type === "answer" && isQuestionId(frame.id) && typeof frame.requestId === "string" && payload) {
      if (payload.cancel === true) emit({ type: "answer", id: frame.id, requestId: frame.requestId, payload: { cancel: true } });
      else if (Array.isArray(payload.answers))
        emit({ type: "answer", id: frame.id, requestId: frame.requestId, payload: { answers: payload.answers } });
    }
  }

  function request(current: Socket, value: Request, signal: AbortSignal): Promise<Json> {
    if (signal.aborted) return Promise.reject(offline());
    return new Promise((resolve, reject) => {
      const id = ++next;
      const cleanup = () => {
        pending.delete(id);
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      };
      const abort = () => {
        cleanup();
        reject(offline());
      };
      const timer = setTimeout(() => {
        cleanup();
        if (value.type === "attach") current.destroy();
        reject(new Error("Pi Slack service did not confirm the request."));
      }, timeoutMs);
      timer.unref();
      signal.addEventListener("abort", abort, { once: true });
      pending.set(id, {
        resolve: result => {
          cleanup();
          resolve(result);
        },
        reject: error => {
          cleanup();
          reject(error);
        },
      });
      if (!sendFrame(current, { seq: id, ...value })) abort();
    });
  }

  async function attach(ownerId: string, signal: AbortSignal): Promise<SlackThread> {
    const current = createConnection({ path });
    socket = current;
    current.on("error", () => {});
    // The attach response and the first event can arrive in the same socket read.
    let firstRename: Json | undefined;
    readFrames(current, frame => {
      if (frame.type === "renamed" && !attached) firstRename = frame;
      else receive(frame);
    });
    const onAbort = () => current.destroy();
    signal.addEventListener("abort", onAbort, { once: true });
    current.once("close", () => {
      signal.removeEventListener("abort", onAbort);
      if (socket !== current) return;
      socket = undefined;
      attached = false;
      for (const call of pending.values()) call.reject(offline());
      if (stopped || signal.aborted || !initial) return;
      emit({ type: "connection", ready: false });
      retry = setTimeout(() => void attach(ownerId, signal).catch(() => {}), retryMs);
      retry.unref();
    });
    try {
      const result = await request(
        current,
        { type: "attach", ...options, ownerId, pairCode: initial ? undefined : options.pairCode },
        signal,
      );
      const thread = readThread(result.thread);
      if (!thread || (initial && (thread.channelId !== initial.channelId || thread.ts !== initial.ts))) {
        stopped = true;
        if (initial) emit({ type: "threadMismatch" });
        throw new Error("Pi Slack service could not confirm the expected thread.");
      }
      if (socket !== current || signal.aborted) throw offline();
      const reattached = initial !== undefined;
      initial = thread;
      attached = true;
      emit({ type: "connection", ready: result.ready === true, reattached });
      if (firstRename) receive(firstRename);
      return thread;
    } catch (error) {
      current.destroy();
      throw error;
    }
  }

  const call = (value: Request, signal: AbortSignal) => (socket && attached ? request(socket, value, signal) : Promise.reject(offline()));
  return {
    open: attach,
    async rename(title, signal) {
      await call({ type: "rename", title }, signal);
    },
    async send(text, signal) {
      const { ts } = await call({ type: "send", text }, signal);
      if (!isTs(ts)) throw new Error("Slack did not confirm the post.");
      return ts;
    },
    async react(ts, name, signal) {
      await call({ type: "react", ts, name }, signal);
    },
    async setStatus(value, signal) {
      await call({ type: "status", value }, signal);
    },
    async finishTurn(outcome, signal, answer) {
      const result = await call({ type: "turnFinished", outcome, answer }, signal);
      return result.delivered === true;
    },
    async stopDeclined(signal) {
      await call({ type: "stopDeclined" }, signal);
    },
    async showQuestion(id, label, questions, signal) {
      await call({ type: "question", id, label, questions }, signal);
    },
    async closeQuestion(id, outcome, signal) {
      await call({ type: "closeQuestion", id, outcome }, signal);
    },
    async dropReplies(replies, signal) {
      await call({ type: "dropReplies", replies }, signal);
    },
    onEvent(handler) {
      listener = handler;
      const events = buffered;
      buffered = [];
      for (const event of events) emit(event);
    },
    async close() {
      stopped = true;
      clearTimeout(retry);
      socket?.destroy();
    },
  };
}
