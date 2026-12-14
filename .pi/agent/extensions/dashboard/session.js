// Pin each page to its first session. A replacement reloads the page rather than
// retrying an old action with new session credentials.
export const requestTimeoutMs = 15_000;
export const pollMs = 3_000;
export const pendingPollMs = 1_000;

export class TimeoutError extends Error {}

// Every request gets a deadline, so a connection that stalls (for example in a port forwarder)
// surfaces as an error instead of a page stuck loading. Read-only requests are retried once.
// `epoch` is the session the page was served under, when the page carries one.
export function createSessionFetch(capability, { timeoutMs = requestTimeoutMs, epoch: initial } = {}) {
  const authorization = { Authorization: `Bearer ${capability}` };
  const deadlineMs = () => (typeof timeoutMs === "function" ? timeoutMs() : timeoutMs);
  let epoch = initial ? Promise.resolve(initial) : undefined,
    reloading = false;
  const timed = async (url, { signal, retry, minTimeoutMs = 0, ...options }) => {
    const limit = Math.max(minTimeoutMs, deadlineMs() ?? requestTimeoutMs);
    const deadline = AbortSignal.timeout(limit);
    try {
      const response = await fetch(url, { ...options, signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
      // Read the body under the same deadline, then hand back a settled response.
      const text = await response.text();
      return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      if (deadline.aborted && !signal?.aborted) throw new TimeoutError(`Pi did not answer within ${Math.round(limit / 1000)}s. Try again.`);
      throw error;
    }
  };
  const retrying = async (url, options) => {
    try {
      return await timed(url, options);
    } catch (error) {
      if (!options.retry || options.signal?.aborted || !(error instanceof TimeoutError || error instanceof TypeError)) throw error;
      return timed(url, options);
    }
  };
  const connect = () =>
    (epoch ??= retrying("/api/session", { headers: authorization, retry: true })
      .then(async response => {
        const value = await response.json();
        if (!response.ok) throw new Error(value.error ?? "Could not connect to Pi.");
        return value.epoch;
      })
      .catch(error => {
        epoch = undefined;
        throw error;
      }));

  return async (path, { headers, retry, ...options } = {}) => {
    const response = await retrying(`/api/${path}`, {
      ...options,
      retry: retry ?? (options.method ?? "GET") === "GET",
      headers: { ...headers, ...authorization, "X-Pi-Session": await connect() },
    });
    if (response.headers.has("X-Pi-Session-Changed") && !reloading) {
      reloading = true;
      location.reload();
    }
    return response;
  };
}
