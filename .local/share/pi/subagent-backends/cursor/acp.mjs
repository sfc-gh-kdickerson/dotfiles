import { spawn } from "node:child_process";
import { constants } from "node:os";

const maxFrame = 4 * 1024 * 1024;
const cancelGrace = 750;
const setupTimeout = 15_000;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function connect({ executable, args = [], env, cwd, onUpdate, onRequest }) {
  const child = spawn(executable, args, { env, cwd, stdio: ["pipe", "pipe", "ignore"] });
  let nextId = 0;
  let buffer = Buffer.alloc(0);
  let failure;
  let closing;
  let reaped = false;
  const pending = new Map();
  const exited = new Promise(resolve =>
    child.once("close", () => {
      reaped = true;
      resolve();
    }),
  );

  function fail(reason) {
    if (failure) return;
    failure = reason;
    for (const settle of pending.values()) settle(reason);
  }

  function send(message) {
    if (failure) throw failure;
    try {
      const frame = JSON.stringify({ jsonrpc: "2.0", ...message });
      if (Buffer.byteLength(frame) > maxFrame) throw new Error("Cursor ACP request exceeds the frame limit");
      child.stdin.write(`${frame}\n`);
    } catch (error) {
      fail(error);
      throw error;
    }
  }

  function receive(frame) {
    const message = JSON.parse(frame);
    if (!record(message) || message.jsonrpc !== "2.0") throw new Error("Invalid Cursor ACP frame");
    if (typeof message.method === "string") {
      if (message.id === undefined) {
        if (message.method === "session/update") onUpdate(message.params);
        return;
      }
      Promise.resolve()
        .then(() => onRequest(message.method, message.params))
        .then(
          result => send({ id: message.id, result }),
          () => send({ id: message.id, error: { code: -32601, message: "This client operation is not available" } }),
        )
        .catch(error => fail(error));
      return;
    }
    const settle = pending.get(message.id);
    if (!settle) return;
    if (record(message.error)) {
      const code = Number.isInteger(message.error.code) ? ` (${message.error.code})` : "";
      settle(new Error(`Cursor ACP rejected ${settle.method}${code}${message.error.code === -32000 ? "; check cursor-agent status" : ""}`));
    } else if (Object.hasOwn(message, "result")) settle(undefined, message.result);
    else throw new Error("Cursor ACP response is missing a result");
  }

  child.once("error", error => fail(new Error(`Could not start Cursor ACP (${error.code ?? "unknown error"})`)));
  child.stdin.on("error", () => fail(new Error("Cursor ACP closed its input")));
  child.stdout.on("error", () => fail(new Error("Cursor ACP output failed")));
  child.once("exit", (code, signal) => fail(new Error(`Cursor ACP exited (${code ?? signal ?? "unknown status"})`)));
  child.stdout.on("data", data => {
    if (failure) return;
    try {
      buffer = Buffer.concat([buffer, data]);
      for (let delimiter; (delimiter = buffer.indexOf(10)) >= 0;) {
        if (delimiter > maxFrame) throw new Error("Cursor ACP response exceeds the frame limit");
        const frame = buffer.subarray(0, delimiter);
        buffer = buffer.subarray(delimiter + 1);
        if (frame.length) receive(frame.toString("utf8"));
      }
      if (buffer.length > maxFrame) throw new Error("Cursor ACP response exceeds the frame limit");
    } catch (error) {
      fail(new Error("Invalid response from Cursor ACP", { cause: error }));
    }
  });

  return {
    request(method, params, { signal, timeout = setupTimeout, onAbort } = {}) {
      return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const id = ++nextId;
        const abort = () => {
          try {
            onAbort?.();
          } catch {}
          settle(signal.reason);
        };
        const settle = (error, result) => {
          pending.delete(id);
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          if (error !== undefined) reject(error);
          else resolve(result);
        };
        settle.method = method;
        const timer = timeout && setTimeout(() => settle(new Error(`Cursor ACP timed out on ${method}`)), timeout);
        pending.set(id, settle);
        signal?.addEventListener("abort", abort, { once: true });
        try {
          send({ id, method, params });
        } catch (error) {
          settle(error);
        }
      });
    },
    notify(method, params) {
      send({ method, params });
    },
    close() {
      return (closing ??= (async () => {
        if (reaped) return;
        fail(new Error("Cursor ACP session closed"));
        child.stdin.end();
        const kill = setTimeout(() => child.kill(constants.signals.SIGKILL), cancelGrace);
        const terminate = setTimeout(() => child.kill(constants.signals.SIGTERM), cancelGrace / 2);
        let deadline;
        try {
          await Promise.race([
            exited,
            new Promise(resolve => {
              deadline = setTimeout(resolve, cancelGrace * 2);
            }),
          ]);
        } finally {
          clearTimeout(terminate);
          clearTimeout(kill);
          clearTimeout(deadline);
          child.stdin.destroy();
          child.stdout.destroy();
          if (!reaped) child.unref();
        }
      })());
    },
  };
}
