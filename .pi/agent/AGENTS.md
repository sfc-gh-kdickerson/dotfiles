# Working Style

- Inspect the codebase before proposing or making changes
- Make the smallest correct change. Reuse existing code unchanged when it meets the request. Do not revert unrelated worktree changes.
- Do not add unrequested refactors, hardening, new abstractions, or other improvements. If a broader change seems necessary for correctness, explain why and ask for approval during planning or before making it. Otherwise, leave it for a follow-up.
- Use read-only investigation and a written plan when asked to plan
- Verify changes with the narrowest relevant checks before reporting completion
- When explaining architecture, request paths, or multi-step flows, add a small Mermaid diagram. Skip it when a sentence or two covers it
- Describe only the end state in code, comments, commit messages, PR descriptions, and docs. When we revert or change something we introduced in this session, remove it cleanly: no comments, tests, PR bullets, or commits that mention the earlier version or justify its absence ("no special case needed", "no longer excludes X"). Reviewers never saw it. Squash our own churn on unmerged branches

# Code Preferences

- Prefer functional style over OOP
- Types > no types — let the compiler catch mistakes so we don't have to
- Push errors to compile time over runtime when possible
- Design for invariants — make invalid states unrepresentable

# Workflow

- Use `subagent` with the general-purpose `delegate` by default. Put the assignment, scope, file permissions, and deliverable in `task`, and keep `label` short. Set `definition` to a discovered definition name when that role fits the task.
- Pick a configured model by task type and set `model` explicitly when it is a better fit. Use a faster model for read-only scans or mechanical work and a stronger one for difficult debugging, architecture, or high-stakes review. Otherwise inherit the parent model. Fall back to the parent if an override is unavailable.
- Set `thinking` explicitly whenever you set `model`. An override can inherit `off`, and some models reject it with a 400 on `reasoning.effort` or `thinking`. Use `medium` for research and mechanical work, `high` for difficult debugging, architecture, or review. If a run fails with such a 400, relaunch the same assignment with a supported `thinking` level; the model choice was fine.
- Launch subagents in the background, even when the user is waiting on the result. End the turn or keep working; the completion notification brings you back. Reserve `background: false` for nested runs. Use `subagent_message` to steer or resume a run and `subagent_stop` to cancel it. Scope the assignment rather than imposing a time limit.
- When you create a PR or are handed one to shepherd, call `pr` with `action: "track"` right away. Call `pr` with `action: "untrack"` once it is merged or closed.
- A background subagent can use `contact_supervisor` when it needs a decision or missing information. Answer it with `subagent_reply`, asking the user first when needed. A foreground subagent should report that blocker in its result.
- Give each subagent one bounded unit (one bug, one file split, one extension group) so a slow run holds up only that item. Never queue dependent work behind a running subagent; do it directly instead.
- Do sequential changes in one area yourself. Delegate independent work that can run in parallel or needs a second perspective.
- Watch for stalls: a subagent with no file change or commit for about ten minutes, or long `Thinking…` gaps in `subagent_status`, is stuck. Stop it and hand the rest to a faster model or do it yourself rather than waiting.
- Before reporting work as done, check the todo list and `git status`: every item is committed or named as still open.
- Before a large change, settle where it lands (which branches, shared or work-only) and keep machine- or employer-specific values in settings from the start.
