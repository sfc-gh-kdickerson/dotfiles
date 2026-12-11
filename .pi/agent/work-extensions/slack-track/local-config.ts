import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { configDir, isOwner } from "./bot/protocol.ts";

export function readPrivate(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > 1024 * 1024)
      throw new Error("Pi Slack service files must be private regular files owned by this user (chmod 600).");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function readSlackEnv(dir = configDir()) {
  let raw: string;
  try {
    raw = readPrivate(join(dir, ".env"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Error("Create ~/.config/pi-slack/.env with your Pi Slack app settings (chmod 600).");
  }
  const env = parseEnv(raw);
  const ownerId = env.SLACK_OWNER_USER_ID;
  if (!isOwner(ownerId)) throw new Error("Set SLACK_OWNER_USER_ID in ~/.config/pi-slack/.env.");
  return { env, ownerId };
}
