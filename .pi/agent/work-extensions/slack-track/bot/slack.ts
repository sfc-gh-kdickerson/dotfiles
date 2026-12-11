// Native Slack wire client for /track: Web API (bot token) and Socket Mode (app token).
// Dependency-free: Node core fetch + WebSocket. Tokens and Socket Mode URLs (which embed a
// ticket) never appear in errors, logs, or callbacks.

export type SlackCall = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;

export const SLACK_API_BASE = "https://slack.com/api/";

export type SlackFetch = (url: string, init: RequestInit) => Promise<Response>;

export type SlackApiErrorKind =
  | "config" // bad token / method / params; nothing was sent
  | "slack" // Slack answered ok:false
  | "http" // non-JSON or non-2xx without a Slack error code
  | "network"
  | "timeout"
  | "aborted"
  | "protocol"; // 2xx but malformed response

const KIND_AMBIGUOUS: Record<SlackApiErrorKind, boolean> = {
  config: false,
  slack: false,
  http: false,
  network: true,
  timeout: true,
  aborted: true,
  protocol: true,
};

const FATAL_AUTH_CODES: ReadonlySet<string> = new Set([
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
  "invalid_token_type",
  "not_allowed_token_type",
  "missing_scope",
  "no_permission",
  "org_login_required",
  "team_access_not_granted",
  "access_denied",
]);

const SAFE_CODE = /^[a-z0-9_]{1,64}$/;
const METHOD_NAME = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/;
const BOT_TOKEN = /^xoxb-[A-Za-z0-9-]+$/;
const APP_TOKEN = /^xapp-[A-Za-z0-9-]+$/;
const MAX_RETRY_AFTER_MS = 3_600_000;

/** Sanitized Slack failure. `code` is Slack's error string (or a local code); message never carries secrets. */
export class SlackApiError extends Error {
  readonly code: string;
  readonly kind: SlackApiErrorKind;
  readonly method: string;
  /** True when the request may have been processed by Slack despite the failure (never auto-retried). */
  readonly ambiguous: boolean;
  /** True for credential/permission failures that retrying cannot fix. */
  readonly fatal: boolean;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(
    kind: SlackApiErrorKind,
    method: string,
    code: string,
    extra: { status?: number; retryAfterMs?: number; ambiguous?: boolean } = {},
  ) {
    const safeCode = SAFE_CODE.test(code) ? code : "unknown_error";
    const safeMethod = METHOD_NAME.test(method) ? method : "invalid_method";
    super(`Slack ${safeMethod} failed: ${safeCode}`);
    this.name = "SlackApiError";
    this.code = safeCode;
    this.kind = kind;
    this.method = safeMethod;
    this.ambiguous = extra.ambiguous ?? KIND_AMBIGUOUS[kind];
    this.fatal = kind === "config" || (kind === "slack" && FATAL_AUTH_CODES.has(safeCode));
    this.status = extra.status;
    this.retryAfterMs = extra.retryAfterMs;
  }
}

export const isSlackApiError = (value: unknown): value is SlackApiError => value instanceof SlackApiError;

export interface SlackApiOptions {
  /** Test seam; defaults to global fetch. */
  fetch?: SlackFetch;
  /** Per-request deadline covering headers and body. Default 15s. */
  timeoutMs?: number;
  /** Aborts in-flight and future calls. */
  signal?: AbortSignal;
}

const DEFAULT_API_TIMEOUT_MS = 15_000;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function encodeParams(method: string, params: Record<string, unknown>): URLSearchParams {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (key === "token") throw new SlackApiError("config", method, "token_param_forbidden");
    if (value === undefined || value === null) continue;
    switch (typeof value) {
      case "string":
        body.append(key, value);
        break;
      case "number":
      case "boolean":
        body.append(key, String(value));
        break;
      case "object": {
        let json: string | undefined;
        try {
          json = JSON.stringify(value);
        } catch {
          json = undefined;
        }
        if (json === undefined) throw new SlackApiError("config", method, "unserializable_param");
        body.append(key, json);
        break;
      }
      default:
        throw new SlackApiError("config", method, "unsupported_param");
    }
  }
  return body;
}

function parseRetryAfter(header: string | null): number | undefined {
  if (header === null || !/^\d{1,6}$/.test(header.trim())) return undefined;
  return Math.min(Number(header) * 1000, MAX_RETRY_AFTER_MS);
}

async function slackPost(
  token: string,
  method: string,
  params: Record<string, unknown>,
  options: SlackApiOptions,
): Promise<Record<string, unknown>> {
  if (!METHOD_NAME.test(method)) throw new SlackApiError("config", method, "invalid_method");
  const body = encodeParams(method, params);
  const outer = options.signal;
  if (outer?.aborted) throw new SlackApiError("aborted", method, "aborted", { ambiguous: false });

  const controller = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => controller.abort();
  outer?.addEventListener("abort", onOuterAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS);

  try {
    let response: Response;
    let text: string;
    try {
      response = await (options.fetch ?? fetch)(`${SLACK_API_BASE}${method}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
        },
        body,
        redirect: "error",
        signal: controller.signal,
      });
      text = await response.text();
    } catch {
      if (timedOut) throw new SlackApiError("timeout", method, "timeout");
      if (outer?.aborted) throw new SlackApiError("aborted", method, "aborted");
      throw new SlackApiError("network", method, "network_error");
    }

    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = record(JSON.parse(text));
    } catch {
      parsed = undefined;
    }
    const status = response.status;

    if (status === 429) {
      throw new SlackApiError("slack", method, "ratelimited", { status, retryAfterMs, ambiguous: false });
    }
    if (parsed !== undefined && parsed.ok === false) {
      const code = typeof parsed.error === "string" ? parsed.error : "unknown_error";
      throw new SlackApiError("slack", method, code, { status, retryAfterMs });
    }
    if (status < 200 || status >= 300) {
      throw new SlackApiError("http", method, `http_${status}`, { status, ambiguous: status >= 500 });
    }
    if (parsed === undefined || parsed.ok !== true) {
      throw new SlackApiError("protocol", method, "invalid_response", { status });
    }
    return parsed;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuterAbort);
  }
}

/**
 * Web API caller bound to one bot token. Never retries: a failed write may have been applied,
 * so callers decide (see `SlackApiError.ambiguous`).
 */
export function createSlackApi(botToken: string, opts: SlackApiOptions = {}): SlackCall {
  if (!BOT_TOKEN.test(botToken)) throw new SlackApiError("config", "auth.test", "invalid_bot_token");
  return (method, params) => {
    if (method.startsWith("apps.connections.")) {
      return Promise.reject(new SlackApiError("config", method, "forbidden_method"));
    }
    return slackPost(botToken, method, params, opts);
  };
}

// ---------------------------------------------------------------------------------------------
// Socket Mode
// ---------------------------------------------------------------------------------------------

const SOCKET_HOST = /^wss(?:-[a-z0-9-]+)?\.slack\.com$/;

/** Returns the URL when it is an official Slack Socket Mode endpoint (wss, no credentials, port 443). */
export function parseSlackSocketUrl(raw: unknown): URL | undefined {
  if (typeof raw !== "string" || raw.length > 4096) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "wss:" || url.username !== "" || url.password !== "") return undefined;
  if (url.port !== "" && url.port !== "443") return undefined;
  return SOCKET_HOST.test(url.hostname) ? url : undefined;
}

export interface SlackSocketEvent {
  readonly data?: unknown;
}

/** Subset of the WebSocket API the client relies on. */
export interface SlackSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: SlackSocketEvent) => void): void;
}

const WS_OPEN = 1;
const MAX_FRAME_CHARS = 4 * 1024 * 1024;
const RECOGNIZED_ENVELOPES: ReadonlySet<string> = new Set(["events_api", "interactive", "slash_commands"]);

export interface SlackSocketOptions {
  /** App ID expected in Slack's hello message. */
  expectedAppId?: string;
  /** Fast synchronous dispatcher. Return value (if a plain object) becomes the ack `payload`. */
  onEnvelope: (envelope: Record<string, unknown>) => Record<string, unknown> | void;
  /** Fired only on change: true after `hello`, false when the live connection is lost or closed. */
  onState?: (ready: boolean) => void;
  /** Sanitized connection-level failures. `fatal` errors stop reconnecting. */
  onError?: (error: SlackApiError) => void;
  signal?: AbortSignal;
  /** Test seams. */
  fetch?: SlackFetch;
  createWebSocket?: (url: string) => SlackSocketLike;
  schedule?: (callback: () => void, delayMs: number) => () => void;
  random?: () => number;
  apiTimeoutMs?: number;
  helloTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

interface Connection {
  dead: boolean;
  ready: boolean;
  ws: SlackSocketLike | undefined;
  openAbort: AbortController;
  cancelHelloTimer: (() => void) | undefined;
}

const defaultSchedule = (callback: () => void, delayMs: number) => {
  const handle = setTimeout(callback, delayMs);
  return () => clearTimeout(handle);
};

const defaultCreateWebSocket = (url: string): SlackSocketLike => new WebSocket(url) as unknown as SlackSocketLike;

const attempt = <T>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value !== null && (typeof value === "object" || typeof value === "function") && typeof (value as { then?: unknown }).then === "function";

function plainObject(value: unknown): Record<string, unknown> | undefined {
  const obj = record(value);
  if (obj === undefined || isThenable(obj)) return undefined;
  const proto = Object.getPrototypeOf(obj);
  return proto === Object.prototype || proto === null ? obj : undefined;
}

/**
 * Maintains one Socket Mode connection with reconnects. Every attempt fetches a fresh
 * `apps.connections.open` URL (they are single-use). Slack `warning`/`refresh_requested`
 * disconnects open a replacement before the old socket is dropped.
 */
export function startSlackSocket(appToken: string, options: SlackSocketOptions): { close(): void } {
  if (!APP_TOKEN.test(appToken)) throw new SlackApiError("config", "apps.connections.open", "invalid_app_token");

  const schedule = options.schedule ?? defaultSchedule;
  const random = options.random ?? Math.random;
  const createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
  const helloTimeoutMs = options.helloTimeoutMs ?? 15_000;
  const baseMs = options.reconnectBaseMs ?? 1_000;
  const maxMs = options.reconnectMaxMs ?? 60_000;

  let closed = false;
  let announcedReady = false;
  let current: Connection | undefined;
  let pending: Connection | undefined;
  let cancelReconnect: (() => void) | undefined;
  let failures = 0;
  let retryFloorMs = 0;

  const setReady = (ready: boolean) => {
    if (announcedReady === ready) return;
    announcedReady = ready;
    attempt(() => options.onState?.(ready));
  };

  const kill = (conn: Connection) => {
    conn.dead = true;
    conn.ready = false;
    conn.openAbort.abort();
    conn.cancelHelloTimer?.();
    conn.cancelHelloTimer = undefined;
    const ws = conn.ws;
    conn.ws = undefined;
    if (ws !== undefined) attempt(() => ws.close(1000));
  };

  const reconnectDelay = (): number => {
    const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(failures, 20));
    failures += 1;
    const jittered = ceiling / 2 + random() * (ceiling / 2);
    return Math.max(retryFloorMs, Math.round(jittered));
  };

  const scheduleReconnect = () => {
    if (closed || cancelReconnect !== undefined || pending !== undefined) return;
    cancelReconnect = schedule(() => {
      cancelReconnect = undefined;
      connect();
    }, reconnectDelay());
  };

  const shutdown = () => {
    closed = true;
    cancelReconnect?.();
    cancelReconnect = undefined;
    for (const conn of [current, pending]) if (conn !== undefined) kill(conn);
    current = undefined;
    pending = undefined;
    setReady(false);
  };

  const attemptFailed = (conn: Connection, error?: SlackApiError) => {
    if (conn.dead) return;
    kill(conn);
    if (pending === conn) pending = undefined;
    if (error !== undefined) {
      if (error.retryAfterMs !== undefined) retryFloorMs = Math.max(retryFloorMs, error.retryAfterMs);
      attempt(() => options.onError?.(error));
      if (error.fatal) {
        shutdown();
        return;
      }
    }
    // A healthy live socket schedules its own reconnect when it closes.
    if (current === undefined) scheduleReconnect();
  };

  const promote = (conn: Connection) => {
    const previous = current;
    pending = undefined;
    current = conn;
    conn.ready = true;
    conn.cancelHelloTimer?.();
    conn.cancelHelloTimer = undefined;
    failures = 0;
    retryFloorMs = 0;
    if (previous !== undefined) kill(previous);
    setReady(true);
  };

  const connectionLost = (conn: Connection) => {
    if (conn.dead) return;
    if (conn === pending) {
      attemptFailed(conn);
      return;
    }
    kill(conn);
    if (conn !== current) return;
    current = undefined;
    setReady(false);
    scheduleReconnect();
  };

  const ack = (conn: Connection, envelopeId: string, payload: Record<string, unknown> | undefined) => {
    const ws = conn.ws;
    if (ws === undefined || ws.readyState !== WS_OPEN) return;
    const frame =
      (payload !== undefined ? attempt(() => JSON.stringify({ envelope_id: envelopeId, payload })) : undefined) ??
      JSON.stringify({ envelope_id: envelopeId });
    attempt(() => ws.send(frame));
  };

  const handleEnvelope = (conn: Connection, envelope: Record<string, unknown>) => {
    const envelopeId = envelope.envelope_id;
    if (typeof envelopeId !== "string" || envelopeId.length === 0 || envelopeId.length > 256) return;
    let payload: Record<string, unknown> | undefined;
    try {
      const result: unknown = options.onEnvelope(envelope);
      if (isThenable(result)) {
        // Handlers must be synchronous; never leave a rejection unhandled or delay the ack.
        attempt(() => result.then(undefined, () => undefined));
      } else {
        payload = plainObject(result);
      }
    } catch {
      payload = undefined;
    }
    ack(conn, envelopeId, payload);
  };

  const handleDisconnect = (conn: Connection, reason: unknown) => {
    if (conn !== current) return;
    if (reason === "warning" || reason === "refresh_requested") {
      // Planned rotation: bring up the replacement now; Slack closes the old socket itself.
      if (pending === undefined && cancelReconnect === undefined) connect();
      return;
    }
    kill(conn);
    current = undefined;
    setReady(false);
    scheduleReconnect();
  };

  const handleMessage = (conn: Connection, data: unknown) => {
    if (conn.dead || typeof data !== "string" || data.length > MAX_FRAME_CHARS) return;
    let message: Record<string, unknown> | undefined;
    try {
      message = record(JSON.parse(data));
    } catch {
      return;
    }
    if (message === undefined) return;
    const type = message.type;
    if (type === "hello") {
      if (conn === pending) {
        if (options.expectedAppId && record(message.connection_info)?.app_id !== options.expectedAppId) {
          attemptFailed(conn, new SlackApiError("config", "apps.connections.open", "app_id_mismatch"));
        } else promote(conn);
      }
    } else if (type === "disconnect") {
      handleDisconnect(conn, message.reason);
    } else if (typeof type === "string" && RECOGNIZED_ENVELOPES.has(type) && conn.ready) {
      handleEnvelope(conn, message);
    }
  };

  const openSocket = (conn: Connection, url: string) => {
    if (conn.dead) return;
    const ws = attempt(() => createWebSocket(url));
    if (ws === undefined) {
      attemptFailed(conn, new SlackApiError("network", "apps.connections.open", "websocket_create_failed"));
      return;
    }
    conn.ws = ws;
    conn.cancelHelloTimer = schedule(() => {
      attemptFailed(conn, new SlackApiError("timeout", "apps.connections.open", "hello_timeout"));
    }, helloTimeoutMs);
    ws.addEventListener("message", event => handleMessage(conn, event.data));
    ws.addEventListener("close", () => connectionLost(conn));
    ws.addEventListener("error", () => connectionLost(conn));
  };

  function connect() {
    if (closed || pending !== undefined) return;
    const conn: Connection = {
      dead: false,
      ready: false,
      ws: undefined,
      openAbort: new AbortController(),
      cancelHelloTimer: undefined,
    };
    pending = conn;
    slackPost(
      appToken,
      "apps.connections.open",
      {},
      {
        fetch: options.fetch,
        timeoutMs: options.apiTimeoutMs,
        signal: conn.openAbort.signal,
      },
    ).then(
      result => {
        if (conn.dead) return;
        const url = parseSlackSocketUrl(result.url);
        if (url === undefined) {
          attemptFailed(conn, new SlackApiError("protocol", "apps.connections.open", "invalid_socket_url"));
          return;
        }
        openSocket(conn, url.toString());
      },
      (error: unknown) => {
        if (conn.dead) return;
        attemptFailed(conn, isSlackApiError(error) ? error : new SlackApiError("network", "apps.connections.open", "network_error"));
      },
    );
  }

  const onAbort = () => shutdown();
  if (options.signal?.aborted) {
    closed = true;
  } else {
    options.signal?.addEventListener("abort", onAbort, { once: true });
    connect();
  }

  return {
    close() {
      options.signal?.removeEventListener("abort", onAbort);
      shutdown();
    },
  };
}
