# Working Style

- Inspect the codebase before proposing or making changes
- Make the smallest correct change. Reuse existing code unchanged when it meets the request. Do not revert unrelated worktree changes.
- Do not add unrequested refactors, hardening, new abstractions, or other improvements. If a broader change seems necessary for correctness, explain why and ask for approval during planning or before making it. Otherwise, leave it for a follow-up.
- Use read-only investigation and a written plan when asked to plan
- Verify changes with the narrowest relevant checks before reporting completion
- When explaining architecture, request paths, or multi-step flows, add a small Mermaid diagram. Skip it when a sentence or two covers it
- When talking to people (chat replies, docs, Slack), refer to a PR by its title or a link, never a bare number, e.g. "Route agent model discovery through AI Gateway" or [Route agent model discovery through AI Gateway](https://github.com/snowflake-eng/snowflake/pull/623642)
- Describe only the end state in code, comments, commit messages, PR descriptions, and docs. When we revert or change something we introduced in this session, remove it cleanly: no comments, tests, PR bullets, or commits that mention the earlier version or justify its absence ("no special case needed", "no longer excludes X"). Reviewers never saw it. Squash our own churn on unmerged branches
- Never run `rex kill`. Killing a block or session can take down the pane or session the agent itself is running in, which drops the conversation. To replace a demo or process started with `rex run`, launch a new block (optionally `--focus=false`) and let the user close the old one.

# Code Preferences

- Prefer functional style over OOP
- Types > no types — let the compiler catch mistakes so we don't have to
- Push errors to compile time over runtime when possible
- Design for invariants — make invalid states unrepresentable

# Workflow

- Decide whether to delegate before choosing an agent. Do sequential work in one area and tightly coupled implementation and test changes yourself. Delegate when the work can progress independently and you can name what its result will unblock, or when a specific question benefits from a second perspective. If a quick direct check can answer it, do that instead. When delegating, use `delegate` unless a specialized `definition` fits. Give the agent one bounded assignment with scope, file permissions, and a deliverable in `task`, and keep `label` short.
- Delegate routine multi-step information gathering to lower-cost subagents that can do it as well. Split independent sources across subagents when useful; the parent should not keep a routine search lane that a subagent can handle equally well, faster and cheaper. Reserve parent work for scoping, coordination, synthesis, targeted verification of decisive evidence, and work that genuinely needs its reasoning or context. Optimize total cost and latency while maintaining answer quality; do not duplicate delegated searches.
- Pick the model and thinking level by task:
  - Default for general delegation, research, and information gathering (Slack, Glean, Jira, Confluence, GitHub, web): `snowflake-chat/deepseek-v4-flash` at `high`.
  - Quick read-only scans, fetch-and-summarize, mechanical work: `snowflake-gpt/openai-gpt-6-luna` at `high`.
  - Difficult debugging, architecture, high-stakes review: `snowflake-gpt-sub/openai-gpt-6.1-sol` at `high`.
  - Original creative work where the approach itself is the deliverable, or a consequential judgment Sol couldn’t resolve: `cursor/gemini-4-neon` at `high`.
  - For Claude-specific requests, use `snowflake-claude/claude-sonnet-5-6` or `snowflake-claude/claude-opus-5-6` at `high`.
  - If an override is unavailable, use the configured default.
- Set `thinking` explicitly whenever you set `model`. If a run fails with a 400 on `reasoning.effort` or `thinking`, relaunch the same assignment with a supported thinking level.
- Launch subagents in the background, even when the user is waiting on the result. End the turn or keep working; the completion notification brings you back. Depth-1 subagents may also launch background children; depth-2 subagents cannot delegate. Use `subagent_message` to steer or resume a run and `subagent_stop` to cancel it. Scope the assignment rather than imposing a time limit.
- When you create a PR or are handed one to shepherd, call `pr` with `action: "track"` right away. Call `pr` with `action: "untrack"` once it is merged or closed.
- A background subagent can use `contact_supervisor` when it needs a decision or missing information. Answer it with `subagent_reply`, asking the user first when needed. A foreground subagent should report that blocker in its result.
- Give delegated edits one owner. Name the files the agent owns, and don't edit those files while it owns them. If you take over, stop the run or confirm the handoff before editing.
- Default to one read-only reviewer per question. Give the reviewer a stable diff and a specific question. Add another reviewer only for a distinct question or an unresolved disagreement.
- Stop or narrow a run when its result would no longer affect the next step. Watch for stalls: look for findings in read-only work and file changes in coding work. If there is no meaningful progress for about ten minutes, or `subagent_status` shows a long `Thinking…` gap, stop the run and finish the work directly or reassign it if the result is still needed.
- Before reporting work as done, check the todo list and `git status`: every item is committed or named as still open.
- Before a large change, settle where it lands (which branches, shared or work-only) and keep machine- or employer-specific values in settings from the start.
