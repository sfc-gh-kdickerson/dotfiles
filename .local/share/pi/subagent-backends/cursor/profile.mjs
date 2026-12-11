import { copyFile, mkdtemp, rm, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const memory = "/dev/shm";
const tmpfsMagic = 0x01021994;

export async function createProfile(cwd, signal) {
  signal.throwIfAborted();
  if (process.platform !== "linux" || (await statfs(memory)).type !== tmpfsMagic) {
    throw new Error("Cursor ACP requires a memory-backed /dev/shm for session data");
  }
  const state = await mkdtemp(join(memory, "pi-cursor-acp-"));
  const close = () => rm(state, { recursive: true, force: true });
  try {
    const config =
      process.env.CURSOR_CONFIG_DIR?.trim() ||
      (process.env.XDG_CONFIG_HOME?.trim() ? join(process.env.XDG_CONFIG_HOME, "cursor") : join(homedir(), ".cursor"));
    await copyFile(join(config, "cli-config.json"), join(state, "cli-config.json")).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    signal.throwIfAborted();
    return {
      executable: "cursor-agent",
      // Some CLI builds parse --yolo as a separate flag but ACP only reads --force.
      args: ["--yolo", "--force", "acp"],
      env: { ...process.env, CURSOR_CONFIG_DIR: state, CURSOR_DATA_DIR: state },
      cwd,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
