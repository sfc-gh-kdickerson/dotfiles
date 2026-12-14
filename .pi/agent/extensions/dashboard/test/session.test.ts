import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
// @ts-expect-error The browser module has no type declarations.
import { createSessionFetch, TimeoutError } from "../session.js";

// A server that never answers the first request to each path, then answers normally.
async function stallingServer(t: import("node:test").TestContext) {
  const seen = new Map<string, number>();
  const server = createServer((req, res) => {
    const count = (seen.get(req.url!) ?? 0) + 1;
    seen.set(req.url!, count);
    if (count === 1) return;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.url === "/api/session" ? { epoch: "e1" } : { path: req.url, epoch: req.headers["x-pi-session"] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as import("node:net").AddressInfo;
  const real = globalThis.fetch;
  globalThis.fetch = ((url: string, options?: RequestInit) => real(`http://127.0.0.1:${port}${url}`, options)) as typeof fetch;
  t.after(() => {
    globalThis.fetch = real;
    server.closeAllConnections();
    server.close();
  });
  return seen;
}

test("retries a stalled read once and reports a stalled write as a timeout", async t => {
  const seen = await stallingServer(t);
  const sessionFetch = createSessionFetch("cap", { timeoutMs: 150 });
  const read = await sessionFetch("workspaces");
  assert.deepEqual(await read.json(), { path: "/api/workspaces", epoch: "e1" });
  assert.equal(seen.get("/api/session"), 2);
  assert.equal(seen.get("/api/workspaces"), 2);
  await assert.rejects(
    sessionFetch("send", { method: "POST", body: "{}" }),
    (error: Error) => error instanceof TimeoutError && /did not answer/.test(error.message),
  );
  assert.equal(seen.get("/api/send"), 1);
  const retried = await sessionFetch("snapshot", { method: "POST", body: "{}", retry: true });
  assert.equal((await retried.json()).path, "/api/snapshot");
  const cancelled = new AbortController();
  const pending = sessionFetch("documents", { method: "POST", body: "{}", retry: true, signal: cancelled.signal });
  await new Promise(resolve => setTimeout(resolve, 50));
  cancelled.abort();
  await assert.rejects(pending, (error: Error) => error.name === "AbortError");
  assert.equal(seen.get("/api/documents"), 1);
});

test("uses the epoch the page was served with instead of asking for one", async t => {
  const seen = await stallingServer(t);
  const sessionFetch = createSessionFetch("cap", { timeoutMs: 150, epoch: "page" });
  const read = await sessionFetch("workspaces");
  assert.deepEqual(await read.json(), { path: "/api/workspaces", epoch: "page" });
  assert.equal(seen.get("/api/session"), undefined);
});
