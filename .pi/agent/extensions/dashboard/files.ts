import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

const within = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

export async function readWorkingBytes(root: string, path: string, limit: number) {
  const requested = join(root, path);
  const resolved = await realpath(requested).catch(() => undefined);
  if (!resolved || !within(root, resolved) || resolved !== requested) throw new Error("File is missing or is a symbolic link.");
  const handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Not a regular file.");
    if (stat.size > limit) throw new Error("File exceeds the review size limit.");
    const buffer = Buffer.alloc(stat.size + 1);
    let n = 0;
    while (n < buffer.length) {
      const { bytesRead } = await handle.read(buffer, n, buffer.length - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    if (n !== stat.size) throw new Error("File changed while reading. Refresh to retry.");
    return buffer.subarray(0, n);
  } finally {
    await handle.close();
  }
}

export async function readWorkingFile(root: string, path: string, limit: number) {
  const bytes = await readWorkingBytes(root, path, limit);
  if (bytes.includes(0)) throw new Error("Binary file.");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("File is not UTF-8 text.");
  }
}
