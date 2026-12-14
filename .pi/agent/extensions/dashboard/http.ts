import type { IncomingMessage, ServerResponse } from "node:http";
import { promisify } from "node:util";
import { constants as zlib, gzip } from "node:zlib";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "Expected an object.");
  return value as Record<string, unknown>;
};

const bodyLimit = 1024 * 1024;

export async function readJson(req: IncomingMessage) {
  if (req.headers["content-type"] !== "application/json") throw new HttpError(415, "Expected JSON.");
  const buffers: Buffer[] = [];
  let total = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > bodyLimit) {
      req.resume();
      throw new HttpError(413, "Review payload is too large.");
    }
    buffers.push(bytes);
  }
  try {
    return record(JSON.parse(Buffer.concat(buffers).toString("utf8")));
  } catch {
    throw new HttpError(400, "Invalid JSON.");
  }
}

// Snapshots run to megabytes and port forwarders such as Rex carry them over the network, so compress them.
const gzipFloor = 16 * 1024;
const compress = promisify(gzip);

// Compression runs on the libuv thread pool so a large snapshot doesn't stall other requests.
export async function send(res: ServerResponse, status: number, headers: Record<string, string>, body: Buffer) {
  const accepts = /\bgzip\b/.test(String(res.req?.headers["accept-encoding"] ?? ""));
  if (!accepts || body.length < gzipFloor) {
    res.writeHead(status, headers).end(body);
    return;
  }
  const packed = await compress(body, { level: zlib.Z_BEST_SPEED });
  if (!res.destroyed) res.writeHead(status, { ...headers, "Content-Encoding": "gzip", Vary: "Accept-Encoding" }).end(packed);
}

export function sendJson(res: ServerResponse, status: number, value: unknown) {
  send(res, status, { "Content-Type": "application/json; charset=utf-8" }, Buffer.from(JSON.stringify(value))).catch(() => res.destroy());
}
