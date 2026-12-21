# Subagent backend drop-ins

Pi can delegate to an external agent without adding it to Pi's own model picker. Install each backend in the user agent directory (`~/.pi/agent/` by default), under `subagent-backends/<id>/`. A workspace cannot install a backend through project settings. The entry point runs trusted JavaScript in Pi, so install only code you'd trust as a Pi extension.

Each drop-in has a `backend.json` and `index.mjs`. For example:

```json
{
  "version": 1,
  "id": "example",
  "models": [{ "alias": "example/fast", "model": "upstream-id", "name": "Example Fast", "enabled": true }]
}
```

Pi reads manifests at session start or `/reload` and loads `index.mjs` only when a selected alias is about to run. An alias must match exactly and have `enabled: true`. That opt-in adds just this alias to the set of allowed subagent models, even when `subagents.allowedModels` limits native models. `subagents.blockedModels` still takes precedence. Failed external launches never fall back to a different model. External runs require a trusted session and a working directory inside the session workspace. Guarded definitions use Pi's native backend.

See [`backends.ts`](backends.ts) for the v1 contract. The entry point exports `createBackend`, which returns an executor with `run`, `steer`, and `close`. Pi closes each executor after its attempt. Pass the current attempt's abort signal through the backend. Close must be idempotent and release resources within a bounded time, including during a stuck request. A successful close must confirm that owned subprocesses have exited. If initialization fails and cleanup cannot be confirmed, reject with an error whose `code` is `PI_SUBAGENT_CLEANUP_FAILED`. Pi keeps that failed allocation's capacity reserved and reports shutdown failure rather than admitting a replacement executor.

For resumable conversations, implement `checkpoint(): Promise<JsonObject>`. It must stop the executor, flush its native session store, and return continuation data without live connections, processes, or callbacks. Pi keeps that data in memory and passes it as `createBackend`'s `resume` option when starting a fresh executor. Use the backend's native restore protocol, not a new prompt containing the transcript. Ignore native history-replay notifications during restore so they are not appended to Pi's transcript again. An executor without checkpoint support can finish normally, but its completed run cannot be resumed.

The backend must not write its own conversation state to disk. A memory-backed native store must be explicitly configured, included in the checkpoint, and removed when the executor closes. Do not include credentials or configuration in the checkpoint. Pi owns transcript persistence.

`steer` can report `delivered` only after acknowledgement or `followup` only if it knows no steering request was submitted. Reject ambiguous delivery; Pi won't replay it. Call `authorizeTool` before any tool work the backend mediates. If a search inspects file contents indirectly, also authorize a `read` with the file path and `projection` scope for each candidate. A backend that delegates tool execution to its own harness and cannot enforce Pi's tool restrictions must call `requireUnrestrictedTools` before starting that harness. Pi checks the launch directory, but this does not sandbox the harness.
