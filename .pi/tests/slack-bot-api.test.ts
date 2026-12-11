import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSlackApi,
  isSlackApiError,
  parseSlackSocketUrl,
  SlackApiError,
  startSlackSocket,
  type SlackFetch,
  type SlackSocketEvent,
  type SlackSocketLike,
} from "../agent/work-extensions/slack-track/bot/slack.ts";

const BOT = "xoxb-111-222-botsecret";
const APP = "xapp-1-A111-222-appsecret";
const TICKET = "ticket-secret-123";
const wssUrl = (n: number, host = "wss-primary.slack.com") => `wss://${host}/link/?ticket=${TICKET}-${n}&app_id=A111`;

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), init);
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

type FetchCall = { url: string; init: RequestInit; body: URLSearchParams; auth: string };
function recordingFetch(respond: (call: FetchCall, index: number) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const fetch: SlackFetch = async (url, init) => {
    const headers = new Headers(init.headers);
    const call: FetchCall = {
      url,
      init,
      body: new URLSearchParams(String(init.body ?? "")),
      auth: headers.get("authorization") ?? "",
    };
    calls.push(call);
    return respond(call, calls.length - 1);
  };
  return { fetch, calls };
}

const rejection = async (promise: Promise<unknown>): Promise<SlackApiError> => {
  try {
    await promise;
  } catch (error) {
    assert.ok(isSlackApiError(error), "expected SlackApiError");
    return error;
  }
  throw new assert.AssertionError({ message: "expected rejection" });
};

const noSecrets = (value: unknown) => {
  const text = value instanceof Error ? `${value.name} ${value.message} ${value.stack} ${JSON.stringify(value)}` : String(value);
  for (const secret of [BOT, APP, "botsecret", "appsecret", TICKET]) assert.ok(!text.includes(secret), `leaked ${secret}`);
};

// ---- Web API --------------------------------------------------------------------------------

test("Web API posts form-encoded to the pinned URL with only the bot token in the header", async () => {
  const { fetch, calls } = recordingFetch(() => json({ ok: true, ts: "1.2" }));
  const call = createSlackApi(BOT, { fetch });
  const result = await call("chat.postMessage", {
    channel: "C1",
    text: "hi",
    blocks: [{ type: "section" }],
    thread_ts: undefined,
    unfurl: false,
    n: 3,
  });
  assert.deepEqual(result, { ok: true, ts: "1.2" });
  const [only] = calls;
  assert.ok(only);
  assert.equal(only.url, "https://slack.com/api/chat.postMessage");
  assert.equal(only.init.method, "POST");
  assert.equal(only.init.redirect, "error");
  assert.equal(only.auth, `Bearer ${BOT}`);
  assert.equal(only.body.get("channel"), "C1");
  assert.equal(only.body.get("blocks"), '[{"type":"section"}]');
  assert.equal(only.body.get("unfurl"), "false");
  assert.equal(only.body.get("n"), "3");
  assert.equal(only.body.has("thread_ts"), false);
  assert.ok(!String(only.init.body).includes("secret"));
});

test("Web API refuses app tokens, token params, bad methods, and Socket Mode methods without sending", async () => {
  const { fetch, calls } = recordingFetch(() => json({ ok: true }));
  assert.throws(
    () => createSlackApi(APP, { fetch }),
    (e: unknown) => isSlackApiError(e) && e.code === "invalid_bot_token" && !String(e.message).includes("appsecret"),
  );
  assert.throws(() => createSlackApi("xoxb-bad token\r\nX: y", { fetch }), SlackApiError);
  const call = createSlackApi(BOT, { fetch });
  assert.equal((await rejection(call("apps.connections.open", {}))).code, "forbidden_method");
  assert.equal((await rejection(call("chat.postMessage", { token: "xoxp-other" }))).code, "token_param_forbidden");
  assert.equal((await rejection(call("../../evil", {}))).code, "invalid_method");
  assert.equal((await rejection(call("chat.postMessage", { fn: () => 1 }))).code, "unsupported_param");
  assert.equal(calls.length, 0);
});

test("Slack ok:false surfaces a sanitized code, is not ambiguous, and is never retried", async () => {
  const { fetch, calls } = recordingFetch(() => json({ ok: false, error: "channel_not_found", detail: BOT }));
  const error = await rejection(createSlackApi(BOT, { fetch })("chat.postMessage", {}));
  assert.equal(error.kind, "slack");
  assert.equal(error.code, "channel_not_found");
  assert.equal(error.method, "chat.postMessage");
  assert.equal(error.ambiguous, false);
  assert.equal(error.fatal, false);
  assert.equal(calls.length, 1);
  noSecrets(error);

  const weird = recordingFetch(() => json({ ok: false, error: `bad ${BOT}` }));
  const sanitized = await rejection(createSlackApi(BOT, { fetch: weird.fetch })("auth.test", {}));
  assert.equal(sanitized.code, "unknown_error");
  noSecrets(sanitized);

  const auth = recordingFetch(() => json({ ok: false, error: "invalid_auth" }));
  assert.equal((await rejection(createSlackApi(BOT, { fetch: auth.fetch })("auth.test", {}))).fatal, true);
});

test("HTTP and transport failures: 429 carries Retry-After, 5xx/network/timeout/protocol are ambiguous, nothing retried", async () => {
  const limited = recordingFetch(() => new Response("{}", { status: 429, headers: { "retry-after": "7" } }));
  const rl = await rejection(createSlackApi(BOT, { fetch: limited.fetch })("chat.postMessage", {}));
  assert.deepEqual([rl.code, rl.retryAfterMs, rl.ambiguous, rl.status], ["ratelimited", 7000, false, 429]);

  const server = recordingFetch(() => new Response(`<html>${BOT}</html>`, { status: 502 }));
  const e502 = await rejection(createSlackApi(BOT, { fetch: server.fetch })("chat.postMessage", {}));
  assert.deepEqual([e502.kind, e502.code, e502.ambiguous], ["http", "http_502", true]);
  noSecrets(e502);

  const bad = recordingFetch(() => new Response("not json", { status: 200 }));
  const protocol = await rejection(createSlackApi(BOT, { fetch: bad.fetch })("chat.postMessage", {}));
  assert.deepEqual([protocol.kind, protocol.ambiguous], ["protocol", true]);

  const down = recordingFetch(() => Promise.reject(new TypeError(`connect failed with Authorization: Bearer ${BOT}`)));
  const net = await rejection(createSlackApi(BOT, { fetch: down.fetch })("chat.postMessage", {}));
  assert.deepEqual([net.kind, net.code, net.ambiguous], ["network", "network_error", true]);
  noSecrets(net);
  assert.equal(down.calls.length, 1);
});

test("Web API timeout aborts the request and reports an ambiguous timeout", async () => {
  let aborted = false;
  const fetch: SlackFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      });
    });
  const error = await rejection(createSlackApi(BOT, { fetch, timeoutMs: 20 })("chat.postMessage", {}));
  assert.deepEqual([error.kind, error.ambiguous], ["timeout", true]);
  assert.equal(aborted, true);
});

test("Web API abort signal: pre-aborted never sends; mid-flight aborts as ambiguous", async () => {
  const pre = new AbortController();
  pre.abort();
  const unused = recordingFetch(() => json({ ok: true }));
  const early = await rejection(createSlackApi(BOT, { fetch: unused.fetch, signal: pre.signal })("chat.postMessage", {}));
  assert.deepEqual([early.kind, early.ambiguous, unused.calls.length], ["aborted", false, 0]);

  const live = new AbortController();
  const fetch: SlackFetch = (_url, init) =>
    new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("x"))));
  const pending = rejection(createSlackApi(BOT, { fetch, signal: live.signal })("chat.postMessage", {}));
  await flush();
  live.abort();
  const mid = await pending;
  assert.deepEqual([mid.kind, mid.ambiguous], ["aborted", true]);
});

// ---- Socket Mode ----------------------------------------------------------------------------

class FakeSocket implements SlackSocketLike {
  readyState = 1;
  readonly sent: Record<string, unknown>[] = [];
  closeCode: number | undefined;
  private readonly listeners: Record<string, ((event: SlackSocketEvent) => void)[]> = {};
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code?: number) {
    this.closeCode = code;
    this.readyState = 3;
  }
  addEventListener(type: string, listener: (event: SlackSocketEvent) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  private emit(type: string, event: SlackSocketEvent = {}) {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }
  receive(message: unknown) {
    this.emit("message", { data: typeof message === "string" ? message : JSON.stringify(message) });
  }
  hello() {
    this.receive({ type: "hello", num_connections: 1 });
  }
  serverClose() {
    this.readyState = 3;
    this.emit("close");
  }
  fail() {
    this.emit("error");
  }
}

function harness(
  overrides: Partial<Parameters<typeof startSlackSocket>[1]> = {},
  respond?: (call: FetchCall, index: number) => Response | Promise<Response>,
) {
  const sockets: FakeSocket[] = [];
  const states: boolean[] = [];
  const errors: SlackApiError[] = [];
  const envelopes: Record<string, unknown>[] = [];
  const timers: { delay: number; run: () => void; cancelled: boolean; fired: boolean }[] = [];
  const api = recordingFetch(respond ?? ((_call, index) => json({ ok: true, url: wssUrl(index) })));
  const socket = startSlackSocket(APP, {
    onEnvelope: envelope => {
      envelopes.push(envelope);
    },
    onState: ready => states.push(ready),
    onError: error => errors.push(error),
    fetch: api.fetch,
    createWebSocket: url => {
      const ws = new FakeSocket(url);
      sockets.push(ws);
      return ws;
    },
    schedule: (run, delay) => {
      const timer = { delay, run, cancelled: false, fired: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    random: () => 0,
    ...overrides,
  });
  const live = () => timers.filter(timer => !timer.cancelled && !timer.fired);
  const fire = (timer: { run: () => void; fired: boolean }) => {
    timer.fired = true;
    timer.run();
  };
  return { socket, sockets, states, errors, envelopes, timers, live, fire, api };
}

test("Socket Mode separates credentials: app token only opens the connection, bot token is rejected", async () => {
  assert.throws(
    () => startSlackSocket(BOT, { onEnvelope: () => {} }),
    (e: unknown) => isSlackApiError(e) && e.code === "invalid_app_token",
  );
  const h = harness();
  await flush();
  const [open] = h.api.calls;
  assert.ok(open);
  assert.equal(open.url, "https://slack.com/api/apps.connections.open");
  assert.equal(open.auth, `Bearer ${APP}`);
  assert.equal(open.body.has("token"), false);
  assert.equal(h.sockets.length, 1);
  assert.ok(!h.sockets[0]?.url.includes(APP));
  h.socket.close();
});

test("ready only after hello; acks recognized envelopes with and without payload, even if the handler throws or is async", async () => {
  const seen: string[] = [];
  const h = harness({
    onEnvelope: envelope => {
      const id = String(envelope.envelope_id);
      seen.push(id);
      if (id === "boom") throw new Error(`oops ${APP}`);
      if (id === "async") return Promise.reject(new Error("late")) as never;
      if (id === "modal") return { response_action: "errors", errors: { b: "bad" } };
      if (id === "cyc") {
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        return cyclic;
      }
    },
  });
  await flush();
  const ws = h.sockets[0];
  assert.ok(ws);
  assert.deepEqual(h.states, []);
  ws.receive({ type: "events_api", envelope_id: "early", payload: {} });
  assert.deepEqual(ws.sent, []);
  assert.deepEqual(seen, []);
  ws.hello();
  assert.deepEqual(h.states, [true]);

  ws.receive({ type: "events_api", envelope_id: "plain" });
  ws.receive({ type: "interactive", envelope_id: "modal" });
  ws.receive({ type: "slash_commands", envelope_id: "boom" });
  ws.receive({ type: "events_api", envelope_id: "async" });
  ws.receive({ type: "events_api", envelope_id: "cyc" });
  ws.receive({ type: "mystery", envelope_id: "unknown" });
  ws.receive({ type: "events_api" });
  ws.receive("not json");
  ws.receive([1]);
  assert.deepEqual(ws.sent, [
    { envelope_id: "plain" },
    { envelope_id: "modal", payload: { response_action: "errors", errors: { b: "bad" } } },
    { envelope_id: "boom" },
    { envelope_id: "async" },
    { envelope_id: "cyc" },
  ]);
  assert.deepEqual(seen, ["plain", "modal", "boom", "async", "cyc"]);
  await flush(); // no unhandled rejection from the async handler
  h.socket.close();
});

test("Socket Mode checks that Slack's hello belongs to the configured app", async () => {
  const expected = "A12345678";
  const wrong = harness({ expectedAppId: expected });
  await flush();
  wrong.sockets[0]?.receive({ type: "hello", connection_info: { app_id: "AOTHER000" } });
  assert.deepEqual(wrong.states, []);
  assert.equal(wrong.errors[0]?.code, "app_id_mismatch");
  assert.equal(wrong.errors[0]?.fatal, true);
  assert.equal(wrong.live().length, 0);
  const right = harness({ expectedAppId: expected });
  await flush();
  right.sockets[0]?.receive({ type: "hello", connection_info: { app_id: expected } });
  assert.deepEqual(right.states, [true]);
  right.socket.close();
});

test("a throwing onState/onError callback cannot break the connection", async () => {
  const h = harness({
    onState: () => {
      throw new Error("x");
    },
  });
  await flush();
  h.sockets[0]?.hello();
  h.sockets[0]?.receive({ type: "events_api", envelope_id: "e" });
  assert.deepEqual(h.sockets[0]?.sent, [{ envelope_id: "e" }]);
  h.socket.close();
});

test("Socket Mode URL validation accepts official hosts only", () => {
  for (const host of ["wss.slack.com", "wss-primary.slack.com", "wss-backup.slack.com"]) {
    assert.ok(parseSlackSocketUrl(`wss://${host}/link/?ticket=t`), host);
  }
  for (const bad of [
    "ws://wss-primary.slack.com/link",
    "https://wss-primary.slack.com/link",
    "wss://slack.com/link",
    "wss://wss-primary.slack.com.evil.example/link",
    "wss://evil.example/wss-primary.slack.com",
    "wss://wss-primary.slack.com@evil.example/link",
    "wss://user:pw@wss-primary.slack.com/link",
    "wss://wss-primary.slack.com:8443/link",
    "wss://notwss.slack.com/link",
    "wss://wss-primary.xslack.com/link",
    "wss://wss-primary.slack-gov.com/link",
    "wss://wss-primary.slack-msgs.com/link",
    "",
    42,
    undefined,
  ]) {
    assert.equal(parseSlackSocketUrl(bad), undefined, String(bad));
  }
});

test("a non-Slack socket URL is rejected without leaking it and retried with backoff", async () => {
  const evil = `wss://evil.example/link/?ticket=${TICKET}`;
  const h = harness({}, () => json({ ok: true, url: evil }));
  await flush();
  assert.equal(h.sockets.length, 0);
  assert.equal(h.errors[0]?.code, "invalid_socket_url");
  noSecrets(h.errors[0]);
  assert.equal(h.live().length, 1);
  h.socket.close();
});

test("reconnect after close fetches a fresh URL with exponential jittered backoff; hello resets it", async () => {
  const h = harness({ random: () => 0.5, reconnectBaseMs: 1000, reconnectMaxMs: 8000, helloTimeoutMs: 100 });
  await flush();
  h.sockets[0]?.hello();
  assert.deepEqual(h.states, [true]);

  h.sockets[0]?.serverClose();
  assert.deepEqual(h.states, [true, false]);
  assert.deepEqual(
    h.live().map(t => t.delay),
    [750],
  ); // 1000/2 + 0.5 * 1000/2
  const first = h.live()[0];
  assert.ok(first);
  h.fire(first);
  await flush();
  assert.equal(h.api.calls.length, 2);
  assert.notEqual(h.sockets[1]?.url, h.sockets[0]?.url); // never reuses a stale URL

  h.sockets[1]?.fail(); // dies before hello
  assert.deepEqual(
    h
      .live()
      .map(t => t.delay)
      .slice(-1),
    [1500],
  );
  assert.deepEqual(h.states, [true, false]);
  const second = h.live().find(t => t.delay === 1500);
  assert.ok(second);
  h.fire(second);
  await flush();
  h.sockets[2]?.serverClose();
  assert.deepEqual(
    h
      .live()
      .map(t => t.delay)
      .slice(-1),
    [3000],
  );

  // delay is capped
  for (let i = 0; i < 6; i++) {
    const timer = h.live().at(-1);
    assert.ok(timer);
    h.fire(timer);
    await flush();
    h.sockets.at(-1)?.serverClose();
  }
  assert.equal(Math.max(...h.timers.map(t => t.delay)), 6000); // ceiling capped at 8000: 4000 + 0.5 * 4000
  assert.ok(h.timers.every(t => t.delay <= 8000));

  // a successful hello resets the backoff
  const timer = h.live().at(-1);
  assert.ok(timer);
  h.fire(timer);
  await flush();
  h.sockets.at(-1)?.hello();
  h.sockets.at(-1)?.serverClose();
  assert.equal(h.live().at(-1)?.delay, 750);
  h.socket.close();
});

test("equal jitter spans [ceiling/2, ceiling]", async () => {
  for (const [random, expected] of [
    [0, 500],
    [0.999, 1000],
  ] as const) {
    const h = harness({ random: () => random, reconnectBaseMs: 1000 });
    await flush();
    h.sockets[0]?.hello();
    h.sockets[0]?.serverClose();
    assert.equal(h.live()[0]?.delay, expected);
    h.socket.close();
  }
});

test("failed apps.connections.open retries with backoff; ratelimited honors Retry-After; fatal auth stops", async () => {
  const h = harness({ random: () => 0 }, (_call, index) =>
    index === 0
      ? new Response("{}", { status: 429, headers: { "retry-after": "30" } })
      : index === 1
        ? Promise.reject(new TypeError(`dns ${APP}`))
        : json({ ok: false, error: "invalid_auth" }),
  );
  await flush();
  assert.equal(h.errors[0]?.code, "ratelimited");
  assert.equal(h.live()[0]?.delay, 30_000);
  h.fire(h.live()[0]!);
  await flush();
  assert.equal(h.errors[1]?.kind, "network");
  noSecrets(h.errors[1]);
  h.fire(h.live()[0]!);
  await flush();
  assert.equal(h.errors[2]?.code, "invalid_auth");
  assert.equal(h.errors[2]?.fatal, true);
  assert.equal(h.live().length, 0, "fatal auth errors stop reconnecting");
  assert.equal(h.api.calls.length, 3);
  assert.equal(h.sockets.length, 0);
  h.socket.close();
});

test("a socket that never says hello is abandoned and retried", async () => {
  const h = harness({ helloTimeoutMs: 5000 });
  await flush();
  const hello = h.live().find(t => t.delay === 5000);
  assert.ok(hello);
  h.fire(hello);
  assert.equal(h.sockets[0]?.closeCode, 1000);
  assert.equal(h.errors[0]?.code, "hello_timeout");
  assert.equal(h.live().length, 1); // reconnect backoff timer
  // late events from the abandoned socket are ignored
  h.sockets[0]?.hello();
  assert.deepEqual(h.states, []);
  h.socket.close();
});

test("Slack warning/refresh_requested opens a replacement first and only then drops the old socket", async () => {
  const h = harness();
  await flush();
  const old = h.sockets[0]!;
  old.hello();
  old.receive({ type: "disconnect", reason: "warning" });
  await flush();
  assert.equal(h.api.calls.length, 2);
  assert.equal(h.sockets.length, 2);
  assert.deepEqual(h.states, [true]); // still ready on the old socket
  old.receive({ type: "events_api", envelope_id: "still-served" });
  assert.deepEqual(old.sent, [{ envelope_id: "still-served" }]);

  old.receive({ type: "disconnect", reason: "refresh_requested" }); // no second open while one is pending
  await flush();
  assert.equal(h.api.calls.length, 2);

  const next = h.sockets[1]!;
  next.receive({ type: "events_api", envelope_id: "premature" });
  assert.deepEqual(next.sent, []);
  next.hello();
  assert.equal(old.closeCode, 1000);
  assert.deepEqual(h.states, [true]); // never flapped
  old.serverClose(); // stale close is ignored
  assert.equal(h.live().length, 0);
  next.receive({ type: "events_api", envelope_id: "new" });
  assert.deepEqual(next.sent, [{ envelope_id: "new" }]);
  h.socket.close();
});

test("old socket closing before the replacement is ready keeps the pending attempt instead of double-connecting", async () => {
  let release: (() => void) | undefined;
  const h = harness({}, (_call, index) =>
    index === 1
      ? new Promise<Response>(resolve => {
          release = () => resolve(json({ ok: true, url: wssUrl(1) }));
        })
      : json({ ok: true, url: wssUrl(index) }),
  );
  await flush();
  h.sockets[0]?.hello();
  h.sockets[0]?.receive({ type: "disconnect", reason: "refresh_requested" });
  h.sockets[0]?.serverClose();
  assert.deepEqual(h.states, [true, false]);
  assert.equal(h.live().length, 0);
  release?.();
  await flush();
  h.sockets[1]?.hello();
  assert.deepEqual(h.states, [true, false, true]);
  assert.equal(h.api.calls.length, 2);
  h.socket.close();
});

test("other disconnect reasons drop the socket and reconnect with backoff", async () => {
  const h = harness();
  await flush();
  h.sockets[0]?.hello();
  h.sockets[0]?.receive({ type: "disconnect", reason: "too_many_websockets" });
  assert.equal(h.sockets[0]?.closeCode, 1000);
  assert.deepEqual(h.states, [true, false]);
  assert.equal(h.live().length, 1);
  h.socket.close();
});

test("close() is idempotent, cancels timers, closes sockets, and silences every later event", async () => {
  const h = harness();
  await flush();
  const ws = h.sockets[0]!;
  ws.hello();
  h.socket.close();
  h.socket.close();
  assert.equal(ws.closeCode, 1000);
  assert.deepEqual(h.states, [true, false]);
  ws.receive({ type: "events_api", envelope_id: "late" });
  ws.serverClose();
  ws.fail();
  assert.deepEqual(ws.sent, []);
  assert.deepEqual(h.envelopes, []);
  assert.equal(h.live().length, 0);
  assert.equal(h.api.calls.length, 1);
  assert.deepEqual(h.states, [true, false]);
});

test("close() during backoff cancels the reconnect timer; during open aborts the request and never creates a socket", async () => {
  const backoff = harness();
  await flush();
  backoff.sockets[0]?.hello();
  backoff.sockets[0]?.serverClose();
  assert.equal(backoff.live().length, 1);
  backoff.socket.close();
  assert.equal(backoff.live().length, 0);

  let signal: AbortSignal | null | undefined;
  let resolve: ((response: Response) => void) | undefined;
  const open = harness({}, call => {
    signal = call.init.signal;
    return new Promise<Response>(r => {
      resolve = r;
    });
  });
  await flush();
  open.socket.close();
  assert.equal(signal?.aborted, true);
  resolve?.(json({ ok: true, url: wssUrl(9) }));
  await flush();
  assert.equal(open.sockets.length, 0);
  assert.deepEqual(open.states, []);
  assert.equal(open.errors.length, 0);
});

test("abort signal shuts the socket down like close(); pre-aborted signal never connects", async () => {
  const controller = new AbortController();
  const h = harness({ signal: controller.signal });
  await flush();
  h.sockets[0]?.hello();
  controller.abort();
  assert.equal(h.sockets[0]?.closeCode, 1000);
  assert.deepEqual(h.states, [true, false]);

  const pre = new AbortController();
  pre.abort();
  const never = harness({ signal: pre.signal });
  await flush();
  assert.equal(never.api.calls.length, 0);
  assert.equal(never.sockets.length, 0);
});

test("default WebSocket creation failures are sanitized and retried", async () => {
  const h = harness({
    createWebSocket: () => {
      throw new Error(`cannot open wss://wss-primary.slack.com/?ticket=${TICKET}`);
    },
  });
  await flush();
  assert.equal(h.errors[0]?.code, "websocket_create_failed");
  noSecrets(h.errors[0]);
  assert.equal(h.live().length, 1);
  h.socket.close();
});
