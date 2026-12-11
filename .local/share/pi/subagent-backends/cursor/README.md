# Cursor subagent backend for Pi

`cursor/gemini-4-neon` runs Gemini 4 Neon through `cursor-agent --yolo --force acp`. It uses the saved Cursor CLI login, not an SDK or an API key. Put `cursor-agent` on Pi's PATH and run `cursor-agent login` if `cursor-agent status` reports that you're logged out. The backend uses Linux's memory-backed `/dev/shm` for Cursor's session state.

## Install

With Pi's [drop-in backend support](../../../../../.pi/agent/extensions/subagents/BACKENDS.md) installed, run this from the dotfiles checkout root. Copy the files into a Pi user agent directory outside the checkout. If you start Pi with `--agent-dir`, set `dst` under that directory instead.

```sh
src="$PWD/.local/share/pi/subagent-backends/cursor"
dst="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/subagent-backends/cursor"
mkdir -p "$dst"
cp "$src"/backend.json "$src"/index.mjs "$src"/acp.mjs "$src"/profile.mjs "$dst/"
```

Restart Pi after installing or updating the backend. In a trusted scratch directory, try: “Use the `cursor/gemini-4-neon` subagent to create `demo.txt` with the line `PI_NEON_OK` and run `wc -l demo.txt`.” The manifest enables only Neon. Omit `thinking` for the default `high`; explicit overrides must be advertised for Neon over ACP. The adapter verifies the model and Agent mode before sending a prompt.

## What it supports

Cursor runs in the Pi subagent's working directory with its native read, edit, shell, and other tools. It has the same host access as the CLI run from your terminal. Cursor's own permissions still apply, and Pi doesn't grant any extra ACP permission requests. If the run has Pi tool restrictions that Cursor can't enforce, Pi rejects the launch.

Pi owns the run ID, status, cancellation, and transcript. Cursor streams text, reasoning, and tool activity into Pi. Messages sent during a run queue a follow-up in the same ACP session. The backend doesn't expose Pi-only tools such as `contact_supervisor`. Definition guidance goes into the first user prompt because ACP doesn't expose a system prompt override.

Cursor's session data and a copy of its CLI settings stay in a temporary profile that Pi removes when it closes the backend. Task text and tool context still go to Cursor's service.

## Verify offline

From this directory, run `node --test backend.test.mjs`. The fixture checks ACP setup, model and mode selection, working directory, tool events, follow-ups, cancellation, and connection failure without credentials or network access.
