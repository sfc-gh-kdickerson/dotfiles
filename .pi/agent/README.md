# pi agent config

Files in this directory are symlinked into `~/.pi/agent/`. `models.json` lists the Snowflake AI Gateway models pi can select.

Use [`/track`](work-extensions/slack-track/README.md) to talk to a running Pi session from the Slack app, with live status and question buttons.

## models.json context windows

`contextWindow` is the value pi uses to size the conversation. pi compacts before reaching it. It is hand-set and is not read from the gateway.

Three numbers exist for each model. They differ, and only the first one is in `models.json`:

| Source | Meaning |
|---|---|
| `models.json` `contextWindow` | What pi uses for compaction |
| Cortex `MaxTokens` (`snowflake-eng/cortex`, `cortexagent/orchestrator/modelconfig/model_config.go`) | Cortex's context budget per model |
| Voltron `billing.long_context.threshold` (`snowflake-eng/voltron-config`, `configs/prod/models/*.textproto`) | Input size above which the request is billed at the `-long-context` rate. Not a context limit |

Voltron also sets `capacity_max_tokens` and `capacity_max_requests`. These are per-provider throughput quotas, not per-request limits.

### Current values

| Model | `contextWindow` | Cortex `MaxTokens` | Long-context threshold |
|---|---|---|---|
| claude-opus-5-6 | 500,000 | not configured | none |
| claude-sonnet-5-6 | 1,000,000 | not configured | none |
| claude-opus-5-5, claude-opus-5 | 500,000 | 1,000,000 | none |
| claude-sonnet-5-5, claude-sonnet-5 | 1,000,000 | 1,000,000 | none |
| claude-haiku-5-5 | 200,000 | 1,000,000 | 100,000 |
| kimi-k3 | 983,040 | 983,040 | none |
| glm-5.3 | 934,464 | 934,464 | none |
| deepseek-v4-flash | 664,576 | 664,576 | none |
| grok-4.6, grok-4.7 | 434,464 | 434,464 | none |
| openai-gpt-6.1-sol | 400,000 (main session); 272,000 (subagents) | 1,050,000 | 272,000 |
| openai-gpt-6.1-terra | 272,000 | 1,050,000 | 272,000 |
| openai-gpt-6-luna | 272,000 | 1,050,000 | 272,000 |
| openai-gpt-5.4-mini, openai-gpt-5.4-nano | 272,000 | none | none |
| kimi-k3.1-pro | 256,000 | none | none |
| glm-5.4 | 128,000 | none | none |
| auto (gateway router) | 200,000 | n/a | n/a |

### GPT long-context pricing

Voltron bills a request at the `-long-context` rate when its input exceeds 272,000 tokens. For `gpt-6.1-sol` that is 2.00 credits per 1M input tokens instead of 1.00, and 7.50 per 1M output tokens instead of 5.00.

Pi defaults to `snowflake-gpt/openai-gpt-6.1-sol`, whose 400K window can incur that surcharge. For subagents that run Sol, use `snowflake-gpt-sub/openai-gpt-6.1-sol`, which keeps Pi's window at 272K.

Haiku 5.5 switches at 100,000 input tokens. Its `contextWindow` is 200,000, so a conversation past 100k is billed at the higher rate.

### Unverified

- Claude 5.6 windows use the same conservative Pi budgets as 5.5: 500k for Opus and 1M for Sonnet, with 64k output limits. The [Sonnet](https://snowflakecomputing.atlassian.net/browse/SNOW-4786096) and [Opus](https://snowflakecomputing.atlassian.net/browse/SNOW-4786097) launch specs list 1M context and 128k output for both; Cortex has no 5.6 budget entries as of December 22, 2026. Only small requests have been tested.
- The other 1M-class values come from Cortex's `MaxTokens` budget, not from a gateway test. Claude through Bedrock may need extra request settings before it accepts more than 200k.
- The Cortex values for `kimi-k3`, `glm-5.3`, `deepseek-v4-flash` and `grok-4.x` have non-round numbers, which suggests they come from provider limits. The `grok-4.x` entries also differ from Glean's claimed 500k.
- `glm-5.4`, `kimi-k3.1-pro`, `gpt-5.4-mini` and `gpt-5.4-nano` have no Cortex entry, so their values are estimates.

### Testing

Large prompts cost credits and are not part of routine checks. If a model rejects a request, its error message states the actual limit. Lower that model's `contextWindow` to match.

## Pricing reference

Prices are AI Credits per 1M tokens, from the Snowflake Service Consumption Table (Table 6(b), Cortex Inference with Prompt Caching). Source: https://www.snowflake.com/legal-files/CreditConsumptionTable.pdf (effective Dec 3, 2026).

| Model | Input | Output | Cache read |
|---|---|---|---|
| openai-gpt-6.1-sol | 1.00 | 5.00 | 0.05 |
| openai-gpt-6.1-sol-long-context | 2.00 | 7.50 | 0.10 |
| openai-gpt-6.1-terra | 0.50 | 2.50 | 0.025 |
| openai-gpt-6-luna | 0.05 | 0.25 | 0.005 |
| claude-opus-5-5 | 2.00 | 10.00 | 0.10 |
| claude-sonnet-5-5 | 1.00 | 5.00 | 0.05 |
| claude-haiku-5-5 | 0.05 | 0.25 | 0.005 |
| claude-haiku-5-5-long-context | 0.25 | 1.25 | 0.025 |
| kimi-k3 | 1.50 | 7.50 | 0.15 |
| kimi-k3.1-pro | 1.15 | 5.75 | 0.115 |
| glm-5.3 | 0.84 | 2.64 | 0.156 |
| grok-4.6, grok-4.7 | 1.00 | 3.00 | 0.25 |
| deepseek-v4-flash | 0.22 | 0.66 | 0.007 |
| openai-gpt-5.4-mini | 0.375 | 2.25 | 0.038 |
| openai-gpt-5.4-nano | 0.10 | 0.625 | 0.01 |

Not listed in the table: `claude-opus-5-6`, `claude-sonnet-5-6`, `glm-5.4`, `glm-5.3-flash`. Claude 5.6 credit rates are unverified, so their Pi cost fields are unset. The prod Voltron configs have no long-context billing tier for either 5.6 model as of December 22, 2026. Credits are not converted to dollars here.

## Updating

1. Check `configs/prod/models/<model>.textproto` in `snowflake-eng/voltron-config` for `billing.long_context.threshold`.
2. Check `MaxTokens` in `snowflake-eng/cortex` `model_config.go`.
3. Set `contextWindow` in `models.json` to the Cortex value, unless a long-context threshold applies. In that case, keep it at or below the threshold.
4. Leave `maxTokens` (output) as is unless there's a reason to change it.

This file is work-only (Snowflake endpoints). It belongs on the `work` branch, not `main`.
