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

See [`backends.ts`](backends.ts) for the v1 contract. The entry point exports `createBackend`, which returns a retained session with `run`, `steer`, and `close`. Pass the current attempt's abort signal through the backend, including on follow-ups. Close must release resources within a bounded time, including during a stuck request. `steer` can report `delivered` only after acknowledgement or `followup` only if it knows no steering request was submitted. Reject ambiguous delivery; Pi won't replay it. Call `authorizeTool` before any tool work the backend mediates. If a search inspects file contents indirectly, also authorize a `read` with the file path and `projection` scope for each candidate. A backend that delegates tool execution to its own harness and cannot enforce Pi's tool restrictions must call `requireUnrestrictedTools` before starting that harness. Pi checks the launch directory, but this does not sandbox the harness. The backend must not write its own conversation state to disk. Pi owns transcript persistence.
