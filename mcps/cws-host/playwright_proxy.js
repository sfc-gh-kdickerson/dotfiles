#!/usr/bin/env node
"use strict";

// Thin Streamable HTTP MCP proxy + optional no-focus CDP proxy in front of
// @playwright/mcp. Strips blocked tools from tools/list, rejects blocked
// tools/call requests, and optionally rewrites CDP commands so headed Chrome
// stays in the background instead of stealing OS focus.
// Pure Node stdlib; owns the upstream @playwright/mcp child process.

const crypto = require("node:crypto");
const http = require("node:http");
const net = require("node:net");
const { spawn } = require("node:child_process");

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function wsAcceptKey(key) {
  return crypto.createHash("sha1").update(String(key).trim() + WS_MAGIC).digest("base64");
}

function encodeWsFrame(opcode, payload, { mask = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || "", "utf8");
  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;
  if (mask) headerLen += 4;

  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    out[1] = (mask ? 0x80 : 0) | len;
  } else if (len < 65536) {
    out[1] = (mask ? 0x80 : 0) | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = (mask ? 0x80 : 0) | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (mask) {
    const maskKey = crypto.randomBytes(4);
    maskKey.copy(out, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      out[offset + i] = data[i] ^ maskKey[i & 3];
    }
  } else {
    data.copy(out, offset);
  }
  return out;
}

class WsFrameParser {
  constructor(onFrame) {
    this._onFrame = onFrame;
    this._chunks = [];
    this._buffered = 0;
    this._fragOpcode = null;
    this._fragChunks = [];
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this._chunks.push(chunk);
    this._buffered += chunk.length;
    this._drain();
  }

  _flatten() {
    if (this._chunks.length === 0) return Buffer.alloc(0);
    if (this._chunks.length === 1) return this._chunks[0];
    const joined = Buffer.concat(this._chunks, this._buffered);
    this._chunks = [joined];
    return joined;
  }

  _consume(n) {
    const buf = this._flatten();
    if (n >= buf.length) {
      this._chunks = [];
      this._buffered = 0;
    } else {
      this._chunks = [buf.subarray(n)];
      this._buffered = buf.length - n;
    }
  }

  _drain() {
    while (this._buffered >= 2) {
      // Only inspect the first 14 bytes to determine total frame size before
      // flattening a potentially multi-megabyte buffer.
      let head;
      if (this._chunks[0].length >= 14 || this._chunks.length === 1) {
        head = this._chunks[0];
      } else {
        head = this._flatten();
      }
      const b0 = head[0];
      const b1 = head[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this._buffered < 4) return;
        if (head.length < 4) head = this._flatten();
        len = head.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this._buffered < 10) return;
        if (head.length < 10) head = this._flatten();
        len = Number(head.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const total = offset + maskLen + len;
      if (this._buffered < total) return;

      const buf = this._flatten();
      let payload;
      if (masked) {
        const maskKey = buf.subarray(offset, offset + 4);
        payload = Buffer.allocUnsafe(len);
        const start = offset + 4;
        for (let i = 0; i < len; i++) {
          payload[i] = buf[start + i] ^ maskKey[i & 3];
        }
      } else {
        payload = Buffer.from(buf.subarray(offset, offset + len));
      }
      this._consume(total);

      if (opcode >= 0x8) {
        this._onFrame(opcode, payload);
        continue;
      }

      if (opcode !== 0x0) {
        if (fin) {
          this._onFrame(opcode, payload);
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
        }
      } else if (this._fragOpcode !== null) {
        this._fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragChunks);
          const op = this._fragOpcode;
          this._fragOpcode = null;
          this._fragChunks = [];
          this._onFrame(op, full);
        }
      }
    }
  }
}

function rewriteCdpDiscoveryBody(body, { upstreamPort, listenHost, listenPort }) {
  const text = body.toString("utf8");
  const pattern = new RegExp(`ws://(127\\.0\\.0\\.1|localhost):${upstreamPort}(?=/|"|$)`, "g");
  return Buffer.from(text.replace(pattern, `ws://${listenHost}:${listenPort}`), "utf8");
}

function transformCdpCommand(msg) {
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
    return { forward: msg };
  }
  if (msg.method === "Page.bringToFront" || msg.method === "Target.activateTarget") {
    const reply = { id: msg.id, result: {} };
    if (msg.sessionId !== undefined) reply.sessionId = msg.sessionId;
    return { reply };
  }
  if (msg.method === "Target.createTarget") {
    const params = { ...(msg.params || {}) };
    if (params.focus === undefined && !params.background) {
      params.focus = false;
    }
    return { forward: { ...msg, params } };
  }
  return { forward: msg };
}

function createCdpProxyServer({
  listenHost = "127.0.0.1",
  listenPort,
  upstreamHost = "127.0.0.1",
  upstreamPort,
}) {
  const server = http.createServer((req, res) => {
    const forwardHeaders = {
      ...stripHopByHop(req.headers),
      host: `${upstreamHost}:${upstreamPort}`,
    };
    const upReq = http.request(
      {
        hostname: upstreamHost,
        port: upstreamPort,
        path: req.url,
        method: req.method,
        headers: forwardHeaders,
      },
      (upRes) => {
        const chunks = [];
        upRes.on("data", (c) => chunks.push(c));
        upRes.on("end", () => {
          let body = Buffer.concat(chunks);
          const ct = String(upRes.headers["content-type"] || "").toLowerCase();
          if (ct.includes("application/json") || (req.url || "").startsWith("/json")) {
            body = rewriteCdpDiscoveryBody(body, {
              upstreamPort,
              listenHost,
              listenPort: server.address() ? server.address().port : listenPort,
            });
          }
          const headers = stripHopByHop(upRes.headers);
          headers["content-length"] = String(body.length);
          res.writeHead(upRes.statusCode || 502, headers);
          res.end(body);
        });
      },
    );
    upReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
      }
      res.end(`cdp upstream error: ${err.message}`);
    });
    req.pipe(upReq);
  });

  server.on("upgrade", (req, clientSocket, clientHead) => {
    const clientKey = req.headers["sec-websocket-key"];
    if (!clientKey) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }

    const upKey = crypto.randomBytes(16).toString("base64");
    const upReq = http.request({
      hostname: upstreamHost,
      port: upstreamPort,
      path: req.url,
      method: "GET",
      headers: {
        Host: `${upstreamHost}:${upstreamPort}`,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": upKey,
        "Sec-WebSocket-Version": "13",
      },
    });

    let settled = false;
    const failClient = (status, reason) => {
      if (settled) return;
      settled = true;
      try {
        clientSocket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
      } catch {}
    };

    upReq.on("error", () => failClient(502, "Bad Gateway"));
    upReq.on("response", (upRes) => {
      upRes.resume();
      failClient(upRes.statusCode || 502, upRes.statusMessage || "Bad Gateway");
    });

    upReq.on("upgrade", (upRes, upstreamSocket, upstreamHead) => {
      if (settled) {
        upstreamSocket.destroy();
        return;
      }
      settled = true;
      const expected = wsAcceptKey(upKey);
      if (upRes.headers["sec-websocket-accept"] !== expected) {
        upstreamSocket.destroy();
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        return;
      }

      const accept = wsAcceptKey(clientKey);
      clientSocket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );

      clientSocket.setNoDelay(true);
      upstreamSocket.setNoDelay(true);

      const closeBoth = () => {
        try {
          clientSocket.destroy();
        } catch {}
        try {
          upstreamSocket.destroy();
        } catch {}
      };
      clientSocket.on("error", closeBoth);
      upstreamSocket.on("error", closeBoth);
      clientSocket.on("end", closeBoth);
      upstreamSocket.on("end", closeBoth);
      clientSocket.on("close", closeBoth);
      upstreamSocket.on("close", closeBoth);

      const clientParser = new WsFrameParser((opcode, payload) => {
        if (opcode === 0x8) {
          upstreamSocket.write(encodeWsFrame(0x8, payload, { mask: true }));
          upstreamSocket.end();
          return;
        }
        if (opcode === 0x9) {
          clientSocket.write(encodeWsFrame(0xa, payload, { mask: false }));
          return;
        }
        if (opcode === 0xa) return;

        if (opcode === 0x1) {
          try {
            const parsed = JSON.parse(payload.toString("utf8"));
            const action = transformCdpCommand(parsed);
            if (action.reply !== undefined) {
              clientSocket.write(
                encodeWsFrame(0x1, JSON.stringify(action.reply), { mask: false }),
              );
              return;
            }
            const out = action.forward === parsed ? payload : JSON.stringify(action.forward);
            upstreamSocket.write(encodeWsFrame(0x1, out, { mask: true }));
            return;
          } catch {
            // Fall through and forward raw frame.
          }
        }
        upstreamSocket.write(encodeWsFrame(opcode, payload, { mask: true }));
      });

      const upstreamParser = new WsFrameParser((opcode, payload) => {
        if (opcode === 0x8) {
          clientSocket.write(encodeWsFrame(0x8, payload, { mask: false }));
          clientSocket.end();
          return;
        }
        if (opcode === 0x9) {
          upstreamSocket.write(encodeWsFrame(0xa, payload, { mask: true }));
          return;
        }
        if (opcode === 0xa) return;
        clientSocket.write(encodeWsFrame(opcode, payload, { mask: false }));
      });

      clientSocket.on("data", (chunk) => clientParser.push(chunk));
      upstreamSocket.on("data", (chunk) => upstreamParser.push(chunk));
      if (clientHead && clientHead.length > 0) clientParser.push(clientHead);
      if (upstreamHead && upstreamHead.length > 0) upstreamParser.push(upstreamHead);
    });

    upReq.end();
  });

  return server;
}

function filterPayload(msg, blocked) {
  if (Array.isArray(msg)) {
    return msg.map((item) => filterPayload(item, blocked));
  }
  if (msg && typeof msg === "object" && msg.result && Array.isArray(msg.result.tools)) {
    return {
      ...msg,
      result: {
        ...msg.result,
        tools: msg.result.tools.filter((tool) => !blocked.has(tool && tool.name)),
      },
    };
  }
  return msg;
}

function filterSseBody(text, blocked) {
  return text
    .split("\n")
    .map((line) => {
      if (!line.startsWith("data:")) return line;
      const payload = line.slice(5).trim();
      if (!payload) return line;
      try {
        const parsed = JSON.parse(payload);
        return "data: " + JSON.stringify(filterPayload(parsed, blocked));
      } catch {
        return line;
      }
    })
    .join("\n");
}

function filterResponseBody(body, contentType, blocked) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("text/event-stream")) {
    return Buffer.from(filterSseBody(body.toString("utf8"), blocked), "utf8");
  }
  try {
    const parsed = JSON.parse(body.toString("utf8"));
    return Buffer.from(JSON.stringify(filterPayload(parsed, blocked)), "utf8");
  } catch {
    return body;
  }
}

function blockedToolResponse(reqId, toolName) {
  return {
    jsonrpc: "2.0",
    id: reqId,
    result: {
      content: [
        {
          type: "text",
          text: `Tool "${toolName}" is blocked on this shared browser.`,
        },
      ],
      isError: true,
    },
  };
}

function wantsSseOnly(acceptHeader) {
  const a = String(acceptHeader || "").toLowerCase();
  return a.includes("text/event-stream") && !a.includes("application/json");
}

function sendJsonRpc(res, payload, acceptHeader) {
  if (wantsSseOnly(acceptHeader)) {
    const body = Buffer.from(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, "utf8");
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "content-length": String(body.length),
    });
    res.end(body);
    return;
  }
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(200, {
    "content-type": "application/json",
    "content-length": String(body.length),
  });
  res.end(body);
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function stripHopByHop(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (!HOP_BY_HOP.has(k.toLowerCase())) {
      out[k] = v;
    }
  }
  return out;
}

function createProxyServer({ upstreamHost = "127.0.0.1", upstreamPort, blockedTools }) {
  const blocked = new Set(blockedTools || []);

  return http.createServer((req, res) => {
    const forwardHeaders = { ...stripHopByHop(req.headers), host: `${upstreamHost}:${upstreamPort}` };

    if (req.method !== "POST") {
      const upReq = http.request(
        {
          hostname: upstreamHost,
          port: upstreamPort,
          path: req.url,
          method: req.method,
          headers: forwardHeaders,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode || 502, stripHopByHop(upRes.headers));
          upRes.pipe(res);
        },
      );
      upReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "text/plain" });
        }
        res.end(`upstream error: ${err.message}`);
      });
      req.pipe(upReq);
      return;
    }

    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks);
      let isToolsList = false;

      try {
        const parsed = JSON.parse(rawBody.toString("utf8") || "{}");
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          if (item && item.method === "tools/list") {
            isToolsList = true;
          }
          if (
            item &&
            item.method === "tools/call" &&
            item.params &&
            blocked.has(item.params.name)
          ) {
            if (!Array.isArray(parsed)) {
              sendJsonRpc(res, blockedToolResponse(item.id, item.params.name), req.headers.accept);
              return;
            }
          }
        }
        if (
          Array.isArray(parsed) &&
          parsed.some(
            (item) =>
              item && item.method === "tools/call" && item.params && blocked.has(item.params.name),
          )
        ) {
          // Reject blocked tool calls in a JSON-RPC batch without forwarding them.
          const first = parsed.find(
            (item) =>
              item && item.method === "tools/call" && item.params && blocked.has(item.params.name),
          );
          sendJsonRpc(res, blockedToolResponse(first.id, first.params.name), req.headers.accept);
          return;
        }
      } catch {
        // Let upstream report malformed JSON.
      }

      delete forwardHeaders["content-length"];
      forwardHeaders["content-length"] = String(rawBody.length);

      const upReq = http.request(
        {
          hostname: upstreamHost,
          port: upstreamPort,
          path: req.url,
          method: req.method,
          headers: forwardHeaders,
        },
        (upRes) => {
          if (!isToolsList) {
            res.writeHead(upRes.statusCode || 502, stripHopByHop(upRes.headers));
            upRes.pipe(res);
            return;
          }
          const upChunks = [];
          upRes.on("data", (c) => upChunks.push(c));
          upRes.on("end", () => {
            const filtered = filterResponseBody(
              Buffer.concat(upChunks),
              upRes.headers["content-type"],
              blocked,
            );
            const headers = stripHopByHop(upRes.headers);
            headers["content-length"] = String(filtered.length);
            res.writeHead(upRes.statusCode || 200, headers);
            res.end(filtered);
          });
        },
      );
      upReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "text/plain" });
        }
        res.end(`upstream error: ${err.message}`);
      });
      upReq.end(rawBody);
    });
  });
}

function waitForPort(host, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.createConnection({ host, port });
      sock.once("connect", () => {
        sock.destroy();
        resolve();
      });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() >= deadline) {
          reject(new Error(`upstream ${host}:${port} did not become ready in ${timeoutMs}ms`));
          return;
        }
        setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

function parseArgs(argv) {
  let host = "127.0.0.1";
  let port = 18767;
  let upstreamPort = 18768;
  let cdpPort = 0;
  let cdpUpstreamHost = "127.0.0.1";
  let cdpUpstreamPort = 9222;
  let blocked = ["browser_close", "browser_resize"];
  const sep = argv.indexOf("--");
  const own = sep === -1 ? argv : argv.slice(0, sep);
  const childCmd = sep === -1 ? [] : argv.slice(sep + 1);
  for (let i = 0; i < own.length; i++) {
    if (own[i] === "--host") host = own[++i];
    else if (own[i] === "--port") port = Number(own[++i]);
    else if (own[i] === "--upstream-port") upstreamPort = Number(own[++i]);
    else if (own[i] === "--cdp-port") cdpPort = Number(own[++i]);
    else if (own[i] === "--cdp-upstream-host") cdpUpstreamHost = own[++i];
    else if (own[i] === "--cdp-upstream-port") cdpUpstreamPort = Number(own[++i]);
    else if (own[i] === "--blocked") {
      blocked = (own[++i] || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      throw new Error(`unknown arg: ${own[i]}`);
    }
  }
  return {
    host,
    port,
    upstreamPort,
    cdpPort,
    cdpUpstreamHost,
    cdpUpstreamPort,
    blocked,
    childCmd,
  };
}

function listenAsync(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
}

async function main() {
  const {
    host,
    port,
    upstreamPort,
    cdpPort,
    cdpUpstreamHost,
    cdpUpstreamPort,
    blocked,
    childCmd,
  } = parseArgs(process.argv.slice(2));
  if (childCmd.length === 0) {
    console.error(
      "usage: playwright_proxy.js [--port P] [--upstream-port U] [--cdp-port C --cdp-upstream-port R] [--blocked a,b] -- <cmd...>",
    );
    process.exit(2);
  }

  let cdpServer = null;
  if (cdpPort > 0) {
    cdpServer = createCdpProxyServer({
      listenHost: host,
      listenPort: cdpPort,
      upstreamHost: cdpUpstreamHost,
      upstreamPort: cdpUpstreamPort,
    });
    await listenAsync(cdpServer, cdpPort, host);
    console.error(
      `cdp-proxy listening on http://${host}:${cdpPort} -> ${cdpUpstreamHost}:${cdpUpstreamPort} (no-focus)`,
    );
  }

  const child = spawn(childCmd[0], childCmd.slice(1), { stdio: "inherit" });
  let exiting = false;
  let server = null;
  const shutdown = (sig) => {
    if (exiting) return;
    exiting = true;
    try {
      if (server) server.close();
    } catch {}
    try {
      if (cdpServer) cdpServer.close();
    } catch {}
    try {
      child.kill(sig);
    } catch {}
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  child.on("exit", (code, sig) => {
    process.exit(code != null ? code : sig ? 1 : 0);
  });

  await waitForPort("127.0.0.1", upstreamPort, 15000);
  server = createProxyServer({ upstreamPort, blockedTools: blocked });
  server.listen(port, host, () => {
    console.error(
      `playwright-proxy listening on http://${host}:${port}/mcp -> 127.0.0.1:${upstreamPort} (blocked: ${blocked.join(", ")})`,
    );
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  createProxyServer,
  createCdpProxyServer,
  filterPayload,
  filterSseBody,
  filterResponseBody,
  rewriteCdpDiscoveryBody,
  transformCdpCommand,
  encodeWsFrame,
  WsFrameParser,
};
