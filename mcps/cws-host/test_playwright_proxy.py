import json
import os
import shutil
import socket
import subprocess
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import Request, urlopen

PROXY_JS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "playwright_proxy.js")


def _free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _find_node():
    node = shutil.which("node")
    if node:
        return node
    for candidate in (
        os.path.expanduser("~/.nvm/versions/node"),
        os.path.expanduser("~/.config/nvm/versions/node"),
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
    ):
        if os.path.isfile(candidate):
            return candidate
        if os.path.isdir(candidate):
            versions = sorted(os.listdir(candidate), reverse=True)
            for ver in versions:
                p = os.path.join(candidate, ver, "bin", "node")
                if os.path.isfile(p):
                    return p
    return None


class PlaywrightProxyTests(unittest.TestCase):
    def test_filters_tools_list_and_blocks_calls(self):
        node = _find_node()
        if not node:
            self.skipTest("node not installed")

        upstream_calls = []
        upstream_port = _free_port()
        proxy_port = _free_port()

        class FakeUpstream(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or "0")
                msg = json.loads(self.rfile.read(length).decode("utf-8"))
                upstream_calls.append(msg)
                if msg.get("method") == "tools/list":
                    resp = {
                        "jsonrpc": "2.0",
                        "id": msg["id"],
                        "result": {
                            "tools": [
                                {"name": "browser_close"},
                                {"name": "browser_resize"},
                                {"name": "browser_snapshot"},
                                {"name": "browser_tabs"},
                            ]
                        },
                    }
                    body = ("event: message\ndata: %s\n\n" % json.dumps(resp)).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                resp = {
                    "jsonrpc": "2.0",
                    "id": msg["id"],
                    "result": {"content": [{"type": "text", "text": "ok"}]},
                }
                body = json.dumps(resp).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        upstream = ThreadingHTTPServer(("127.0.0.1", upstream_port), FakeUpstream)
        thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        thread.start()

        # Keep child alive for the duration of the test; upstream HTTP is already running.
        proc = subprocess.Popen(
            [
                node,
                PROXY_JS,
                "--port",
                str(proxy_port),
                "--upstream-port",
                str(upstream_port),
                "--blocked",
                "browser_close,browser_resize",
                "--",
                node,
                "-e",
                "setInterval(() => {}, 10000)",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                try:
                    with socket.create_connection(("127.0.0.1", proxy_port), timeout=0.2):
                        break
                except OSError:
                    time.sleep(0.05)

            url = "http://127.0.0.1:%d/mcp" % proxy_port
            headers = {
                "Content-Type": "application/json",
                "Accept": "application/json, text/event-stream",
            }

            # 1. tools/list strips browser_close and browser_resize (including SSE responses).
            req = Request(
                url,
                data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).encode(),
                headers=headers,
                method="POST",
            )
            with urlopen(req, timeout=5) as resp:
                raw = resp.read().decode("utf-8")
            data_line = next(line[6:] for line in raw.splitlines() if line.startswith("data: "))
            names = [t["name"] for t in json.loads(data_line)["result"]["tools"]]
            self.assertEqual(names, ["browser_snapshot", "browser_tabs"])

            # 2. Calling a blocked tool returns isError=True and never hits upstream.
            for tool_name in ("browser_close", "browser_resize"):
                req = Request(
                    url,
                    data=json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": 2,
                            "method": "tools/call",
                            "params": {"name": tool_name, "arguments": {}},
                        }
                    ).encode(),
                    headers=headers,
                    method="POST",
                )
                with urlopen(req, timeout=5) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(payload["result"]["isError"])
                self.assertIn(tool_name, payload["result"]["content"][0]["text"])

            # 3. Calling an allowed tool reaches upstream normally.
            req = Request(
                url,
                data=json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": 3,
                        "method": "tools/call",
                        "params": {"name": "browser_snapshot", "arguments": {}},
                    }
                ).encode(),
                headers=headers,
                method="POST",
            )
            with urlopen(req, timeout=5) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(payload["result"]["content"][0]["text"], "ok")
            called_tools = [
                m.get("params", {}).get("name")
                for m in upstream_calls
                if m.get("method") == "tools/call"
            ]
            self.assertEqual(called_tools, ["browser_snapshot"])
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=3)
            proc.stdout.close()
            proc.stderr.close()
            upstream.shutdown()
            upstream.server_close()

    def test_cdp_proxy_rewrites_discovery_and_suppresses_focus(self):
        node = _find_node()
        if not node:
            self.skipTest("node not installed")

        script = r"""
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const {
  createCdpProxyServer,
  encodeWsFrame,
  WsFrameParser,
} = require(process.argv[1]);

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const acceptKey = (k) => crypto.createHash("sha1").update(k + WS_MAGIC).digest("base64");

(async () => {
  const receivedByChrome = [];

  // Fake Chrome CDP server (HTTP /json/version + WebSocket)
  const chrome = http.createServer((req, res) => {
    const port = chrome.address().port;
    const body = JSON.stringify({
      Browser: "Chrome/test",
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/abc`,
    });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  });
  chrome.on("upgrade", (req, sock, head) => {
    const key = req.headers["sec-websocket-key"];
    sock.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
    );
    const parser = new WsFrameParser((opcode, payload) => {
      if (opcode !== 0x1) return;
      const msg = JSON.parse(payload.toString("utf8"));
      receivedByChrome.push(msg);
      const reply = { id: msg.id, result: { echoedMethod: msg.method, echoedParams: msg.params } };
      if (msg.sessionId) reply.sessionId = msg.sessionId;
      sock.write(encodeWsFrame(0x1, JSON.stringify(reply), { mask: false }));
    });
    sock.on("data", (c) => parser.push(c));
    sock.on("end", () => sock.destroy());
    if (head && head.length) parser.push(head);
  });
  await new Promise((r) => chrome.listen(0, "127.0.0.1", r));
  const chromePort = chrome.address().port;

  const cdpProxy = createCdpProxyServer({
    listenHost: "127.0.0.1",
    listenPort: 0,
    upstreamHost: "127.0.0.1",
    upstreamPort: chromePort,
  });
  await new Promise((r) => cdpProxy.listen(0, "127.0.0.1", r));
  const proxyPort = cdpProxy.address().port;

  // 1. Discovery endpoint rewrites ws://127.0.0.1:chromePort -> ws://127.0.0.1:proxyPort
  const versionResp = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${proxyPort}/json/version`, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    }).on("error", reject);
  });
  assert.equal(
    versionResp.webSocketDebuggerUrl,
    `ws://127.0.0.1:${proxyPort}/devtools/browser/abc`
  );

  // 2. Connect WS client (simulating Playwright) through cdpProxy
  const wsKey = crypto.randomBytes(16).toString("base64");
  const { sock: clientSock, head: clientHead } = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: proxyPort,
      path: "/devtools/browser/abc",
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": wsKey,
        "Sec-WebSocket-Version": "13",
      },
    });
    req.on("upgrade", (res, sock, head) => resolve({ res, sock, head }));
    req.on("error", reject);
    req.end();
  });

  const replies = new Map();
  const waiters = new Map();
  const clientParser = new WsFrameParser((opcode, payload) => {
    if (opcode !== 0x1) return;
    const msg = JSON.parse(payload.toString("utf8"));
    if (waiters.has(msg.id)) {
      const fn = waiters.get(msg.id);
      waiters.delete(msg.id);
      fn(msg);
    } else {
      replies.set(msg.id, msg);
    }
  });
  clientSock.on("data", (c) => clientParser.push(c));
  if (clientHead && clientHead.length) clientParser.push(clientHead);

  const sendCdp = (msg) => {
    const p = new Promise((resolve) => {
      if (replies.has(msg.id)) {
        const r = replies.get(msg.id);
        replies.delete(msg.id);
        resolve(r);
      } else {
        waiters.set(msg.id, resolve);
      }
    });
    clientSock.write(encodeWsFrame(0x1, JSON.stringify(msg), { mask: true }));
    return p;
  };

  // Target.createTarget without focus -> gets focus: false
  const r1 = await sendCdp({ id: 1, method: "Target.createTarget", params: { url: "about:blank" } });
  assert.equal(r1.result.echoedParams.focus, false);
  assert.equal(r1.result.echoedParams.url, "about:blank");

  // Target.createTarget with background: true -> does not set focus
  const r2 = await sendCdp({ id: 2, method: "Target.createTarget", params: { url: "about:blank", background: true } });
  assert.equal(r2.result.echoedParams.focus, undefined);
  assert.equal(r2.result.echoedParams.background, true);

  // Page.bringToFront (with sessionId) -> short-circuited locally, never reaches Chrome
  const r3 = await sendCdp({ id: 3, sessionId: "sess-9", method: "Page.bringToFront", params: {} });
  assert.deepEqual(r3, { id: 3, sessionId: "sess-9", result: {} });

  // Target.activateTarget -> short-circuited locally, never reaches Chrome
  const r4 = await sendCdp({ id: 4, method: "Target.activateTarget", params: { targetId: "t1" } });
  assert.deepEqual(r4, { id: 4, result: {} });

  // Large payload (> 100 KB, exercises 64-bit WS payload length) passes through intact
  const big = "x".repeat(100000);
  const r5 = await sendCdp({ id: 5, method: "Runtime.evaluate", params: { expression: big } });
  assert.equal(r5.result.echoedParams.expression.length, 100000);

  // Confirm Chrome never received bringToFront or activateTarget
  assert.deepEqual(
    receivedByChrome.map((m) => m.method),
    ["Target.createTarget", "Target.createTarget", "Runtime.evaluate"]
  );

  clientSock.destroy();
  http.globalAgent.destroy();
  cdpProxy.closeAllConnections();
  chrome.closeAllConnections();
  cdpProxy.close();
  chrome.close();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
"""
        proc = subprocess.run(
            [node, "-e", script, PROXY_JS],
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr or proc.stdout)


if __name__ == "__main__":
    unittest.main()
