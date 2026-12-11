import type { Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { record, type AnswerPayload, type Question } from "../questions.ts";
import type { Dashboard } from "./dashboard.ts";

export const configDir = () => join(homedir(), ".config", "pi-slack");
export const socketName = "bridge.sock";
export const maxText = 32_000;
export const maxStreamText = 12_000;
const maxFrame = 384 * 1024;
export type Json = Record<string, unknown>;

export const isOwner = (v: unknown): v is string => typeof v === "string" && /^[UW][A-Z0-9]{5,31}$/.test(v);
export const isDm = (v: unknown): v is string => typeof v === "string" && /^D[A-Z0-9]{5,31}$/.test(v);
export const isTs = (v: unknown): v is string => typeof v === "string" && /^(?:0|[1-9]\d{0,11})\.\d{6}$/.test(v);
export const isSessionId = (v: unknown): v is string => typeof v === "string" && /^[\w-]{8,80}$/.test(v);
export const isQuestionId = (v: unknown): v is string => typeof v === "string" && /^Q[A-F0-9]{24}$/.test(v);
export const isPairCode = (v: unknown): v is string => typeof v === "string" && /^[A-F0-9]{8}$/.test(v);
export const plainText = (text: string, max: number) =>
  Array.from(text.replace(/[\u0000-\u001f\u007f]/g, " ").trim())
    .slice(0, max)
    .join("");
export const readSessionTitle = (value: unknown): string | undefined =>
  typeof value === "string" ? plainText(value.replace(/[\u0080-\u009f]/g, " "), 200).trim() || undefined : undefined;

export const states = ["Idle", "Working", "Waiting for your answer", "Waiting at the terminal"] as const;
export const activities = {
  prepare: "Working on your request",
  inspect: "Inspecting files",
  edit: "Editing files",
  command: "Running a command",
  tool: "Using a tool",
} as const;
export type Activity = keyof typeof activities;
export const isActivity = (value: unknown): value is Activity => typeof value === "string" && Object.hasOwn(activities, value);
export type TrackState = {
  state: (typeof states)[number];
  queued: number;
  remote: boolean;
  contextPercent?: number;
  activity?: Activity;
  dashboard?: Dashboard;
};
// Activity is reported only for turns eligible to share in the bound thread.
export const hasTrackedTurn = ({ remote, activity }: TrackState) => remote || activity !== undefined;
export const describe = (status: TrackState) =>
  `${status.state === "Working" && !hasTrackedTurn(status) ? "Busy in the terminal" : status.state}${status.queued ? ` · ${status.queued} queued` : ""}`;
export const describeContext = ({ contextPercent }: TrackState) => (contextPercent === undefined ? "" : `${contextPercent}% context`);
export type TurnOutcome = "complete" | "stopped" | "interrupted";
export const questionOutcomes = {
  answered: "Answered in Slack",
  declined: "Declined in Slack",
  terminal: "Answered or dismissed in Pi",
  ended: "Closed when the turn ended",
  disconnected: "Closed when Pi disconnected",
} as const;
export type QuestionOutcome = keyof typeof questionOutcomes;

export type Attach = { type: "attach"; ownerId: string; sessionId: string; title: string; pairCode?: string };
export type Request =
  | Attach
  | { type: "rename"; title: string }
  | { type: "send"; text: string }
  | { type: "react"; ts: string; name: string }
  | { type: "status"; value: TrackState }
  | { type: "turnFinished"; outcome: TurnOutcome; answer?: string }
  | { type: "stopDeclined" }
  | { type: "question"; id: string; label: string; questions: readonly Question[] }
  | { type: "closeQuestion"; id: string; outcome: QuestionOutcome }
  | { type: "dropReplies"; replies: string[] };

export type SlackReply = { ts: string; userId: string; text: string };
export type SlackThread = { channelId: string; ts: string; permalink: string };

export type BotEvent =
  | { type: "renamed"; title: string }
  | { type: "reply"; reply: SlackReply }
  | { type: "answer"; id: string; requestId: string; payload: AnswerPayload }
  | { type: "connection"; ready: boolean; reattached?: boolean }
  | { type: "threadMismatch" }
  | { type: "stop"; ts: string };

export type Binding = { thread: SlackThread; title: string; surface: "dm" | "paired"; slackTitleChangedAt?: string };

export const after = (ts: string, cursor: string) => ts.length > cursor.length || (ts.length === cursor.length && ts > cursor);
export const timestamp = (ms: number) => `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, "0")}000`;

export function permalink(channelId: string, ts: string): string {
  return `https://slack.com/archives/${channelId}/p${ts.replace(".", "")}`;
}

export function readThread(value: unknown): SlackThread | undefined {
  const obj = record(value);
  if (!isDm(obj?.channelId) || !isTs(obj?.ts)) return;
  return { channelId: obj.channelId, ts: obj.ts, permalink: permalink(obj.channelId, obj.ts) };
}

export function sendFrame(socket: Socket, value: object): boolean {
  if (socket.destroyed || !socket.writable) return false;
  const bytes = Buffer.from(JSON.stringify(value) + "\n");
  if (bytes.length > maxFrame || socket.writableLength + bytes.length > maxFrame * 2) {
    socket.destroy();
    return false;
  }
  socket.write(bytes);
  return true;
}

export function readFrames(socket: Socket, consume: (frame: Json) => void): void {
  let remaining: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    const data = remaining.length ? Buffer.concat([remaining, chunk]) : chunk;
    let start = 0;
    while (!socket.destroyed) {
      const end = data.indexOf(10, start);
      if ((end === -1 ? data.length : end) - start > maxFrame) return void socket.destroy();
      if (end === -1) break;
      try {
        const frame = record(JSON.parse(data.subarray(start, end).toString("utf8")));
        if (!frame) return void socket.destroy();
        consume(frame);
      } catch {
        return void socket.destroy();
      }
      start = end + 1;
    }
    remaining = Buffer.from(data.subarray(start));
  });
}
