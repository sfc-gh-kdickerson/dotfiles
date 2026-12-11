---
name: update-aig-models
description: >-
  Check whether new models are available through Snowflake's Cortex AI Gateway,
  investigate launch-day rollout and account allowlisting, and update Pi's model
  configuration when requested. Use for "does AIG expose model X", "check for new
  models", "add the new Claude/GPT models", or "update gateway models".
---

# Update AI Gateway models

Separate three questions: has the vendor released it, can this account call it
through AI Gateway, and is it configured in Pi? A release announcement or a local
model entry does not prove gateway availability.

Default to read-only discovery and small live probes. Edit configuration only
when the user asks to add or update models. Keep checks scoped to the requested
models rather than running a full model sweep.

```mermaid
flowchart LR
  S[Find model IDs and rollout sources] --> P[Probe target gateway with working control]
  P --> R[Report account-specific availability]
  R --> U[If requested and working: update Pi]
```

## Start with the actual client configuration

- Read `~/.pi/agent/models.json` for provider names, base URLs, API dialects,
  headers and the credential helper. Do not assume another account or region has
  the same access. Resolve symlinks before editing.
- In this dotfiles setup, the file lives at
  `/home/repo/dotfiles/.pi/agent/models.json`. The configured credential command is
  `~/.local/bin/sf-ai-token`, which caches `sf ai claude token`.
- Obtain credentials in-process. Never print tokens, dump authentication files,
  put tokens in command-line arguments, or include them in saved evidence.
- Read `/home/repo/dotfiles/.pi/agent/README.md` before changing model limits or
  pricing. Read the installed Pi `docs/models.md` for the current model schema.

Current provider shapes (re-read the file; these can change):

| Provider | API dialect | Inference path appended to configured base URL |
| --- | --- | --- |
| `snowflake-claude` | Anthropic Messages | `/v1/messages` |
| `snowflake-gpt`, `snowflake-gpt-sub` | OpenAI Responses | `/responses` (base already ends in `/v1`) |
| `snowflake-chat` | OpenAI Chat Completions | `/chat/completions` (base already ends in `/v1`) |

## Find new models and rollout evidence

Load the `snowflake` skill for internal search. Search exact model names and IDs
in Glean, then read the relevant primary messages or tickets. Useful searches:

- `"Sonnet 5.6"`, `"claude-sonnet-5-6"`, or the requested model's equivalents.
- Model name plus `Cortex`, `AI Gateway`, `allowlist`, `private preview`, or `launch`.
- Slack channels such as `#feat-cortex-llm`, `#es-ai-devprod-community` and
  `#snowflake-kargo` for availability reports, matching errors and rollout replies.
- Jira model-launch epics for serving scope and account restrictions. Ticket
  status alone does not prove whether an endpoint is serving traffic.

Vendor release notes establish vendor release, not Snowflake enablement. Public
Snowflake docs can establish supported surfaces and regional restrictions, but
may lag a launch-day rollout. Glean synthesis is a lead, not proof: verify claims
about exact IDs, dates and availability against its linked sources. Do not treat
an internal preview codename as a supported public model ID without confirmation.

For source/config evidence, load `sourcegraph` if the repos are not checked out:

| Source | What to check |
| --- | --- |
| `snowflake-eng/voltron-config`, `configs/prod/models/*.textproto` | Model serving configuration, billing and `billing.long_context.threshold` |
| `snowflake-eng/cortex`, `cortexagent/orchestrator/modelconfig/model_config.go` | Cortex model IDs and `MaxTokens` context budgets |
| AI Gateway launch/allowlist threads and tickets | Account eligibility and rollout progress |

A merged config change is not proof of deployment. Use `aigateway` for gateway
routing questions and `aigateway-release` if the question becomes whether a
particular change has reached a cluster. Do not change backend allowlists as part
of a client-model update.

## Verify live availability

1. Run `date -u` and record the target account/endpoint and UTC check time.
2. Reuse the configured base URL, authorization and application headers. For
   Anthropic Messages, also send `anthropic-version: 2023-06-01` and JSON content
   type. Use the corresponding request format for other API dialects.
3. Send a tiny request such as "Reply with OK." to each candidate model. For
   Claude, a sufficient payload is:

   ```json
   {"model":"<candidate-id>","max_tokens":16,"messages":[{"role":"user","content":"Reply with OK."}]}
   ```

   Use a small appropriate output budget for other models. If a reasoning model
   needs more, distinguish a token-budget error from an availability failure.
   Do not send large prompts to test context windows without permission.
4. Send the same request to one known-working model on the same provider route
   with the same credentials. This positive control prevents mistaking broken
   authentication or an incorrect path for a missing new model.
5. Record requested ID, HTTP status, returned model ID and minimal response or
   error. Keep request IDs when useful for follow-up. Never save auth headers.

| Result | Interpretation |
| --- | --- |
| 200 with valid model output | That model works for this account, endpoint and request shape at this time. Not proof of all features, regions or context limits. |
| 403, code `003001`, `Model not authorized for this endpoint` | The candidate is not usable here. With a working control, investigate model ID, route eligibility and account/model allowlisting. The error alone does not prove the model is globally unavailable or identify the exact gate. |
| Both candidate and control fail | Investigate shared auth, endpoint or service issues before concluding anything about the new model. |
| 400 | Inspect request validation and model capability requirements. Do not label it unavailable without reading the error. |
| 429 or 5xx | Capacity, rate limit or service failure may obscure availability. Report the result without claiming lack of support. |

Do not rely on OpenAI-style model enumeration being implemented. On 2026-12-21,
`GET /api/v2/aigateways/SNOWFLAKE/v1/models` on Snowhouse returned HTTP 404 with
`Not a supported AI Gateway path`. That says nothing about inference support.
Use a tiny inference probe instead of repeatedly trying guessed listing paths.

## Update Pi when requested

Only add models verified to work, unless the user explicitly wants a pending
entry. Preserve existing models, defaults and unrelated worktree changes.

For model-version updates, also check active Pi instructions and configuration
for references to the affected models: `~/.pi/agent/AGENTS.md`, subagent
definitions, model allowlists, per-model thinking settings and related docs.
Inspect these read-only, then propose the related updates and get the user's
permission before applying them, unless that scope is already explicitly
authorized. Permission to add a model alone does not authorize changing
instructions, defaults or subagent model choices. Leave historical examples alone.

- Add the exact ID under the correct provider in `models.json`. Verify supported
  inputs, reasoning behavior, output limit and any compatibility settings. A
  sibling entry is a starting point, not evidence that every capability matches.
- Follow the local README's context-budget guidance. Cortex `MaxTokens` is a
  context budget; Pi `maxTokens` is an output limit. Voltron
  `billing.long_context.threshold` is a pricing boundary, and
  `capacity_max_tokens` is a throughput quota. Do not substitute any of these for
  a tested gateway request limit. Avoid an unintended long-context surcharge.
- Use Snowflake's Service Consumption Table for AI Credit costs. Vendor dollar
  prices are not Pi's Snowflake credit rates. Leave unverified costs unset and
  disclose that they are unknown.
- Inspect `~/.pi/agent/settings.json` for `enabledModels`, per-model thinking
  settings and `subagents.allowedModels`. Update only what the user requested;
  adding a selectable model does not automatically mean changing the default or
  enabling it for subagents. Refresh generated settings docs if those settings
  change, using the repo's existing docs command.
- Validate JSON, check for duplicate IDs within each provider, review the scoped
  diff, and test the affected model through Pi if available. A minimal REST probe
  does not verify Pi's streaming/tool-calling compatibility.
- These endpoints and model settings are work-only dotfiles content. Follow
  `dotfiles-branches`; never put them on public `main`. Do not commit or push
  unless requested. Reload Pi with `/reload` after edits.

## Dated example: Claude 5.6 launch day

At approximately **2026-12-21 20:59 UTC**, small live Messages requests against
`https://snowhouse.snowflakecomputing.com/api/v2/aigateways/SNOWFLAKE` produced:

| Requested model | Result |
| --- | --- |
| `claude-sonnet-5-6` | 403 / `003001` / `Model not authorized for this endpoint` |
| `claude-opus-5-6` | Same 403 |
| `claude-sonnet-5-5` (control) | 200, returned model `claude-sonnet-5-5`, output `OK.` |

The [Opus launch tracker](https://snowflakecomputing.atlassian.net/browse/SNOW-4786097)
described an account-allowlisted private preview. The
[Sonnet launch tracker](https://snowflakecomputing.atlassian.net/browse/SNOW-4786096)
is a companion source. A [Kargo thread](https://snowflake.enterprise.slack.com/archives/C02V3GZ2HC2/p1797884317308199)
reported the same 403, and the Cortex PM replied, "We're working on it! Will be
available today." That was a rollout target, not a successful availability check.

Use this as an example of vendor release preceding account enablement. Re-probe
for current status; do not carry the launch-day 403 forward as a permanent fact.

## Report back

Give the check time, endpoint/account scope, exact model IDs and results, linked
rollout evidence, and any configuration changes or remaining blockers. Say
"not available for this account/endpoint" rather than "Snowflake doesn't support
it" when the evidence is only a scoped 403. Keep announced, planned and live
availability distinct.
