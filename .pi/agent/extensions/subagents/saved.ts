// Child transcripts saved beside the parent session, listed and replayed after their runs are gone.
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { tildePath } from "../lib/layout.ts";
import type { InspectorSnapshot } from "../lib/inspector.ts";
import { transcriptDir } from "./session.ts";
import type { TranscriptSource, TranscriptView } from "./transcript-view.ts";

export type SavedRun = {
  /** The run ID, which is also the child session's ID. */
  readonly id: string;
  readonly label: string;
  readonly file: string;
  readonly cwd: string;
  readonly created: Date;
  readonly modified: Date;
};

/** Saved runs for a parent session, newest first, one per run and skipping `retained` IDs. */
export const listSaved = async (sessionFile: string | undefined, retained: ReadonlySet<string>): Promise<SavedRun[]> => {
  if (!sessionFile) return [];
  const infos = await SessionManager.listAll(transcriptDir(sessionFile)).catch(() => []);
  const newest = new Map<string, SavedRun>();
  for (const info of infos) {
    if (retained.has(info.id)) continue;
    const seen = newest.get(info.id);
    if (seen && seen.modified >= info.modified) continue;
    newest.set(info.id, {
      id: info.id,
      label: info.name ?? info.firstMessage,
      file: info.path,
      cwd: info.cwd,
      created: info.created,
      modified: info.modified,
    });
  }
  return [...newest.values()].sort((a, b) => b.modified.getTime() - a.modified.getTime());
};

/** A finished transcript read from its file. */
export const savedSource = (file: string, piAgentDir: string): TranscriptSource => {
  const manager = SessionManager.open(file);
  const messages = manager.buildSessionContext().messages;
  const settings = SettingsManager.create(manager.getCwd(), piAgentDir, { projectTrusted: false });
  return {
    messages: () => messages,
    streaming: () => undefined,
    running: () => false,
    subscribe: () => () => {},
    toolDefinition: () => undefined,
    cwd: manager.getCwd(),
    display: {
      outputPad: settings.getOutputPad(),
      hideThinking: settings.getHideThinkingBlock(),
      codeBlockIndent: settings.getCodeBlockIndent(),
    },
  };
};

export const readSaved = (run: SavedRun, view: Pick<TranscriptView, "render" | "invalidate" | "dispose">): InspectorSnapshot => ({
  title: `Subagent · ${run.label}`,
  status: "saved",
  live: false,
  output: [],
  view,
  empty: "No subagent output",
  runtime: { startedAt: run.created.getTime(), endedAt: run.modified.getTime() },
  details: [{ text: `Run ID: ${run.id}` }, { text: `Workspace: ${run.cwd}` }, { text: `Transcript: ${tildePath(run.file)}` }],
});
