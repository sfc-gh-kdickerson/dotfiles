import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { readPrivate, readSlackEnv } from "../local-config.ts";
import { record } from "../questions.ts";
import { configDir, isOwner, isSessionId, isTs, readSessionTitle, readThread, socketName, type Binding } from "./protocol.ts";
import { createService, type Bindings } from "./service.ts";
import { createSlackApi, startSlackSocket } from "./slack.ts";

function loadBindings(path: string): Bindings {
  let raw: string | undefined;
  try {
    raw = readPrivate(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const all = new Map<string, Binding>();
  if (raw !== undefined) {
    const saved = record(JSON.parse(raw));
    if (!saved) throw new Error("Invalid Pi Slack state file.");
    for (const [id, rawBinding] of Object.entries(saved)) {
      const b = record(rawBinding);
      const thread = readThread(b?.thread);
      if (!isSessionId(id) || !thread || typeof b?.title !== "string" || (b.surface !== "dm" && b.surface !== "paired"))
        throw new Error("Invalid Pi Slack thread binding.");
      all.set(id, {
        title: readSessionTitle(b.title) || "Pi session",
        surface: b.surface,
        thread,
        ...(isTs(b.slackTitleChangedAt) && { slackTitleChangedAt: b.slackTitleChangedAt }),
      });
    }
  }
  return {
    get: id => all.get(id),
    entries: () => all.entries(),
    put(id, binding) {
      const entries = [...all, [id, binding] as const];
      // Keep live/old bindings even when the Home tab only shows recent sessions.
      const tmp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600, flag: "wx" });
      try {
        renameSync(tmp, path);
      } finally {
        try {
          unlinkSync(tmp);
        } catch {
          /* renamed */
        }
      }
      all.set(id, binding);
    },
  };
}

async function main() {
  const dir = configDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw new Error("~/.config/pi-slack must be a private directory owned by this user (chmod 700).");
  const { env, ownerId } = readSlackEnv(dir);
  const appId = env.SLACK_APP_ID;
  if (
    !env.SLACK_BOT_TOKEN ||
    !env.SLACK_APP_TOKEN ||
    !/^xapp-[A-Za-z0-9-]+$/.test(env.SLACK_APP_TOKEN) ||
    !appId ||
    !/^A[A-Z0-9]{5,31}$/.test(appId)
  )
    throw new Error("Set SLACK_APP_ID and both Slack tokens in ~/.config/pi-slack/.env.");
  const slack = createSlackApi(env.SLACK_BOT_TOKEN);
  const auth = await slack("auth.test", {});
  const botId = auth.user_id;
  const teamId = auth.team_id;
  if (
    !isOwner(botId) ||
    botId === ownerId ||
    typeof auth.bot_id !== "string" ||
    typeof teamId !== "string" ||
    !/^T[A-Z0-9]{5,31}$/.test(teamId)
  )
    throw new Error("Slack auth.test must identify a workspace-installed bot (not a user or org-wide token).");
  const bindings = loadBindings(join(dir, `threads-${appId}-${teamId}-${botId}-${ownerId}.json`));
  const service = createService({
    ownerId,
    botId,
    teamId,
    appId,
    bindings,
    slack,
    warn: label => console.error(`Pi Slack: ${label} failed.`),
  });
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    service.accept(socket);
  });
  process.umask(0o077);
  const path = join(dir, socketName);
  await new Promise<void>((resolve, reject) => {
    const failure = (error: NodeJS.ErrnoException) =>
      reject(
        error.code === "EADDRINUSE"
          ? new Error("Pi Slack socket already exists. If the service is not running, remove ~/.config/pi-slack/bridge.sock and restart.")
          : error,
      );
    server.once("error", failure);
    server.listen(path, () => {
      server.removeListener("error", failure);
      resolve();
    });
  });
  chmodSync(path, 0o600);
  const socketMode = startSlackSocket(env.SLACK_APP_TOKEN, {
    expectedAppId: appId,
    onEnvelope: service.onEnvelope,
    onState(ready) {
      service.onState(ready);
      console.error(ready ? "Pi Slack: connected." : "Pi Slack: reconnecting.");
    },
    onError(error) {
      console.error(error.message);
      if (error.fatal) stop(1);
    },
  });
  // Slack expires a processing session after one hour unless it is refreshed.
  const refresh = setInterval(service.refreshWorking, 45 * 60_000);
  refresh.unref();
  console.error("Pi Slack: listening on the local socket.");
  let stopping = false;
  function stop(code = 0) {
    if (stopping) return;
    stopping = true;
    clearInterval(refresh);
    socketMode.close();
    const deadline = setTimeout(() => process.exit(code), 3_000);
    deadline.unref();
    const disconnected = Promise.all(
      Array.from(
        sockets,
        socket =>
          new Promise<void>(resolve => {
            socket.once("close", resolve);
            socket.destroy();
          }),
      ),
    );
    server.close(
      () =>
        void disconnected
          .then(() => service.drain())
          .finally(() => {
            clearTimeout(deadline);
            process.exit(code);
          }),
    );
  }
  process.once("SIGINT", () => stop());
  process.once("SIGTERM", () => stop());
}

void main().catch(error => {
  console.error(error instanceof Error && !(error instanceof SyntaxError) ? error.message : "Pi Slack: invalid configuration or state.");
  process.exit(1);
});
