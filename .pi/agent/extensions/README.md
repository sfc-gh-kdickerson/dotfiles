# Pi extensions

Local extensions for Pi. Stow links `.pi/agent` to `~/.pi/agent`, so these load from `~/.pi/agent/extensions`. Pi auto-discovers every `name.ts` and every `name/index.ts` in this directory.

- **Reload** with `/reload` after editing, installing dependencies, or changing settings.
- **Disable** an extension by deleting (or moving out) its file or directory. Entries in `settings.json` named below can switch some features off without deleting anything. `settings.json` `packages` also lists `composer/index.ts` and `quiet-transcript.ts` by path; Pi loads each path once. Remove those entries too if you delete the files.
- Cross-extension APIs (Work Dock providers, Quiet Transcript hints, Composer decorators, layout roles, native transcript decorations): [COMPOSITION.md](COMPOSITION.md).
- UI conventions for new extensions: [AGENTS.md](AGENTS.md).
- Settings live in `.pi/agent/settings.json`. "Set here" values below are what that file contains now; "default" is what the code uses when the key is absent.

## Index

| Extension                                   | Area              | What it does                                                             |
| ------------------------------------------- | ----------------- | ------------------------------------------------------------------------ |
| [quiet-transcript](#quiet-transcript)       | Transcript        | Folds tool calls into compact rows; `Ctrl+O` / `/tool-view` cycle views  |
| [codemode-view](#codemode-view)             | Transcript        | Formatted, highlighted codemode scripts under quiet-transcript rows      |
| [code-blocks](#code-blocks)                 | Transcript        | Fenced code block style and table header color                           |
| [image-chips](#image-chips)                 | Transcript        | Pasted image paths become `[Image N]` chips and attachments              |
| [trim-output](#trim-output)                 | Transcript        | Drops invisible trailing spaces from rendered lines                      |
| [toast](#toast)                             | Transcript        | Transient bottom-right notices; `/toast`                                 |
| [composer](#composer)                       | Composer          | Panel, prompt recall, stash, message queue, `jj` escape, `/clear`        |
| [composer-layout](#composer-layout)         | Composer          | Lays out widgets above the composer; docks the working line              |
| [links](#links)                             | Composer          | Underlined URLs; chips for Docs, Slack, Jenkins, and GitHub PR links     |
| [footer](#footer)                           | Footer & status   | Footer: model, context %, statuses, cwd, branch, MCP health              |
| [dashboard](#dashboard)                     | Footer & status   | Boxed startup header                                                     |
| [turn-summary](#turn-summary)               | Footer & status   | Per-turn token, cache, and time summary above the composer               |
| [stock](#stock)                             | Footer & status   | `/stock` intraday chart widget                                           |
| [work-dock](#work-dock)                     | Dock & subagents  | Shared roster of live subagents and processes below the composer         |
| [subagents](#subagents)                     | Dock & subagents  | Delegate to subagents; `/subagents` browser; activity widget              |
| [md-viewer](#md-viewer)                     | Review & files    | `/md` live Markdown widget above the composer                            |
| [review](#review)                           | Review & files    | Local web dashboard: context usage, code and Markdown review             |
| [session-files](#session-files)             | Review & files    | `/changed` opens unstaged Git files                                     |
| [session-prs](#session-prs)                 | Review & files    | `pr` tool, PR status widget, `/prs`                                      |
| [plan-mode](#plan-mode)                     | Review & files    | `/plan` drafts Markdown read-only, then pins an approved revision       |
| [environment-context](#environment-context) | Context injection | Injects the local date and timezone, and whether it runs in a Rex pane   |
| [skills-list](#skills-list)                 | Misc              | `/skills` browser                                                        |
| [shell-guard](#shell-guard)                 | Misc              | Approval prompt for destructive shell commands                           |
| [no-update-nag](#no-update-nag)             | Misc              | Silences startup update checks                                           |

Helper-only directories (no default export, imported by the extensions that own them): `composer-layout/`, `native-transcript/`, `toast/`, and the non-`index.ts` files inside each extension directory. `processes.json` is data, covered under [work-dock](#work-dock).

Two names to keep apart: `dashboard.ts` is the startup header; the `/dashboard` command comes from [review](#review).

## Transcript

### quiet-transcript

`quiet-transcript.ts` + `quiet-transcript/` (helper modules). Replaces Pi's per-call tool boxes with compact rows. A _segment_ is the run of tool calls between two pieces of visible content. While the agent runs, consecutive `minimal` calls share a running summary. After it settles, foldable segments become a compact or grouped summary, for example:

```
▸ 󰏫 src/config.ts +2 -1 · 󰈙 2 󰍉  3 · 󰅖 1 failed · 14.2s
```

Also renders the working row (elapsed time, tokens, call in flight), ACP nudge entries as `▸ acp · nudge · 35% of input budget · T1` notices, and compacts delegate notifications in user messages. The nudge measures against ACP's budget after output headroom; the footer measures against the full model window. Footer status `tools <view>` shows the current view.

- Commands: `/tool-view [collapsed|highlights|expanded]`
- Keys: `Ctrl+O` cycles Collapsed → Highlights → Expanded (only while the composer has focus)
- Keys: `Ctrl+F` with an empty editor holds folds: nothing already drawn changes while you read back, so Pi never clears the scrollback to rewrite it. Press it again, or send the next prompt, to apply the held folds with one redraw. Footer status `folds held` shows while it's on.
- Setup: none. APIs for other extensions are in [COMPOSITION.md](COMPOSITION.md#quiet-transcript-publish-presentation-hints).

**Views**

| View       | Shows                                                                                                                                                                                        |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Collapsed  | Compact or grouped summaries; live and persistent blocks still show                                                                                                                          |
| Highlights | Collapsed, plus thinking and short previews of failed calls and selected successful calls (file changes, user-question answers, subagent calls); successful bash and codemode calls stay folded |
| Expanded   | Every call open, with each thought in full (Pi's tools-expanded state)                                                                                                                       |

Leaving Expanded through Pi's own toggle lands on Collapsed.

**Settings** (`quietTranscript` in `settings.json`, all optional)

| Key                      | Values                                                                                                                                     | Default   | Set here  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | --------- | --------- |
| `collapsedView`          | `compact`, `grouped`, `auto` (group when the compact summary would be clipped)                                                             | `compact` | `auto`    |
| `highlights`             | `{ [tool]: boolean }`: override whether successful calls of that tool preview in Highlights, e.g. `{ "subagent": false, "web_search": true }` | none      | –         |
| `lead`                   | `icon`, `dot`, `icon+dot`, `bar`                                                                                                           | `icon`    | –         |
| `levels`                 | `{ [tool]: level }`, see below                                                                                                             | see below | see below |
| `skillReads`             | `true` labels `SKILL.md` reads as `skill` (display only; uses the `read` level)                                                            | `false`   | `true`    |
| `skillInvocations`       | `true` draws `/skill:name` messages as a `▸ skill: name` row; Ctrl+O or a click opens the skill body on the output rail                    | `true`    | –         |
| `redrawOnSettle`         | `true` fully redraws the screen when a run settles, so the editor lands at the bottom after the run's rows fold; slow in long sessions     | `false`   | `true`    |
| `inlineKeep`             | number of recent `inline-until-done` tool calls to keep open during a run (at least 1)                                                     | `5`       | –         |
| `diffLines`              | preview cap for edit blocks                                                                                                                | `20`      | `8`       |
| `writeLines`             | preview cap for write blocks                                                                                                               | `8`       | –         |
| `previewRows.output`     | output rows for a generic call                                                                                                             | `12`      | –         |
| `previewRows.read`       | output rows for a read                                                                                                                     | `3`       | –         |
| `previewRows.highlights` | output rows in a Highlights preview                                                                                                        | `6`       | –         |
| `previewRows.short`      | output rows for bash and codemode                                                                                                          | `5`       | –         |
| `previewRows.thinking`   | thinking rows while a message is still streaming                                                                                           | `4`       | –         |
| `previewRows.command`    | command rows under a bash header outside Expanded                                                                                          | `2`       | –         |
| `previewRows.body`       | rows a tool presentation may draw under its header outside Expanded                                                                        | `12`      | –         |

Invalid values fall back to the default.

**Tool levels** (`levels.<tool>`; tools not listed are `minimal`)

| Level               | Behavior                                                                                                                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `persistent`        | The call keeps its own block after the run and separates the summaries on either side                                                                                                                |
| `inline`            | Block stays open until the run settles, then folds into the summary                                                                                                                                  |
| `inline-until-done` | Running calls and the `inlineKeep` most recent calls at this level stay open during the run. New calls at this level fold older finished calls into the summary. All calls fold when the run settles |
| `minimal`           | Folded into the shared summary                                                                                                                                                                       |
| `hidden`            | Not shown                                                                                                                                                                                            |
| `native`            | Pi's own renderer for that tool                                                                                                                                                                      |

`levels.thinking` takes the same modes. `inline-until-done` folds thinking when the assistant message finishes; `native` keeps Pi's thinking rendering. Folded thinking that does not fold into a tool row shows as `▸ thinking`, and back-to-back labels share one row. `levels.bash: "native"` also keeps Pi's frame for user shell commands (`!` and `!!`); otherwise those are drawn as quiet rows.

Default levels: `edit`, `write`, `ask_user_question` → `inline`; `thinking` → `inline-until-done`.

Set here: `edit`, `write`, and `ask_user_question` `persistent`; `todo` `hidden`; `thinking`, `web_search`, `bash`, and `codemode` `inline-until-done`.

Bash blocks wrap the command under their header: up to `previewRows.command` rows and the last `previewRows.short` output rows, or in Expanded the whole command and the last `previewRows.output` output rows.

Related Pi settings in use: `hideThinkingBlock: true` (Pi's own thinking block is hidden; `levels.thinking` draws thinking inline instead).

### codemode-view

`codemode-view/index.ts`. Publishes a Quiet Transcript presentation for the `codemode` tool: the script (formatted with prettier once its call is complete, syntax highlighted) and the nested tool calls under the row header. Open blocks in Collapsed show the script and nested calls without result text, except an error: a failed call shows its whole result, and a result that leads with an error (such as a caught `TypeError` returned as text) shows its first line and a count of the rest. Highlights can preview successful scripts; Expanded shows the whole script, every nested call, and the full output.

- Setup: `npm install` in `codemode-view/` (prettier). Without it, scripts are shown unformatted.
- Disable: delete `codemode-view/`; codemode rows revert to header plus output.
- Uses the `levels.codemode` setting from quiet-transcript (set here: `inline-until-done`).
- Settings: `settings.json` → `codemodeView`:

<!-- settings:codemodeView -->

| Key           | Default | Set here | What it does                                                          |
| ------------- | ------- | -------- | --------------------------------------------------------------------- |
| `format`      | `true`  | –        | Format complete scripts with prettier                                 |
| `printWidth`  | `100`   | –        | Line width prettier formats scripts to                                |
| `nestedCalls` | `8`     | –        | Nested tool calls listed under a collapsed script; Expanded lists all |

<!-- /settings -->

### code-blocks

`code-blocks.ts`. Fenced code blocks lose their ``` rows and get the language as a dim italic label; Markdown table header rows take the heading color. Mermaid source that Pi leaves as code (too wide to draw in the pane, or `markdown.mermaid` off) gets syntax colors for diagram types, keywords, arrows, labels, and comments. Patches Pi's Markdown renderer.

- Settings: `settings.json` → `codeBlocks`:

<!-- settings:codeBlocks -->

| Key       | Default  | Set here     | What it does                                                                                                                                                 |
| --------- | -------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enabled` | `true`   | –            | Enable code block and table rendering tweaks                                                                                                                 |
| `style`   | `"rail"` | `"rail"`     | How a block is drawn: `plain` label row then code; `rail` a dim bar down the left edge; `rule` thin lines above and below; `bg` a slightly darker background |
| `wrap`    | `"wrap"` | `"truncate"` | Rows wider than the pane `wrap` inside the block or `truncate` with `…`                                                                                      |
| `label`   | `true`   | –            | Show the language                                                                                                                                            |
| `mermaid` | `true`   | –            | Syntax-color Mermaid source that Pi doesn't draw as a diagram                                                                                                |
| `shade`   | `0.015`  | –            | `bg` style only: how far the background moves from the user message color toward the text color (0 to 1)                                                     |

<!-- /settings -->

### image-chips

`image-chips/index.ts`. Pasting (or inserting) text that is an absolute or `~/` path to a PNG, JPEG, GIF, or WebP file turns it into an `[Image N]` chip in the composer. On send, the files are attached as images (20 MiB total and 10 per prompt by default, magic-byte checked); a failure notifies and restores the text. Backspace/Delete in INSERT mode removes a whole chip. Text starting with `!` or `/command` is left alone. Sent messages show the chips in the inline-code color; Pi's resize notes collapse into `[Image]`. Chips survive `/reload`.

- Transcript previews are drawn only when Pi's `terminal.showImages` is on (set here: `false`, so only chip labels show); `terminal.imageWidthCells` (set here: `60`) sets preview width.
- Settings: `settings.json` → `imageChips`:

<!-- settings:imageChips -->

| Key              | Default | Set here | What it does                                   |
| ---------------- | ------- | -------- | ---------------------------------------------- |
| `maxTotalMiB`    | `20`    | –        | Maximum combined image attachment size in MiB  |
| `maxAttachments` | `10`    | –        | Maximum number of image attachments per prompt |

<!-- /settings -->

- Disable: delete `image-chips/`.

### trim-output

`trim-output.ts`. Removes trailing plain spaces (that show nothing) from every rendered line, to cut terminal output on full redraws. Leaves lines with backgrounds, inverse, underline, strike, or images alone. Patches `tui.render`.

- Settings: `settings.json` → `trimOutput`:

<!-- settings:trimOutput -->

| Key       | Default | Set here | What it does                                     |
| --------- | ------- | -------- | ------------------------------------------------ |
| `enabled` | `true`  | –        | Remove trailing plain spaces from rendered lines |

<!-- /settings -->

### toast

`toast.ts` + `toast/api.ts` (helper: `toastChannel`, `showToast`). Bottom-right bordered overlay notices that fade after `holdMs`, up to `maxVisible` stacked, never entering the transcript. Also redirects Pi's `Reloaded …` status to a toast and drops `Tool output: …` status lines.

- Commands: `/toast [message]` previews one.
- API: `pi.events.emit("toast:show", "text")` or `showToast(pi.events, { message, title?, key?, tone?, durationMs? })`. `tone` is `info`, `success`, `warning`, or `error`; a toast with the same `key` replaces the one on screen. Use real notifications for errors and anything needing action.
- Hidden when the terminal is under 16 columns or 11 rows.
- Settings: `settings.json` → `toast`:

<!-- settings:toast -->

| Key                  | Default | Set here | What it does                                                                 |
| -------------------- | ------- | -------- | ---------------------------------------------------------------------------- |
| `holdMs`             | `4500`  | –        | How long a toast stays before it fades, unless the request sets `durationMs` |
| `fadeMs`             | `500`   | –        | How long a toast takes to fade out                                           |
| `maxVisible`         | `4`     | –        | Most toasts stacked at once; the oldest closes first                         |
| `maxWidth`           | `44`    | –        | Widest toast, in terminal cells                                              |
| `bottomMargin`       | `6`     | –        | Rows between the bottom of the screen and the newest toast                   |
| `reloadStatus`       | `true`  | –        | Show Pi's `Reloaded …` status notices as toasts instead of transcript lines  |
| `hideToolViewStatus` | `true`  | –        | Drop Pi's `Tool output: …` status notices; the footer shows the tool view    |

<!-- /settings -->

## Composer / editor

Several of these attach through the shared decorator host in `composer/api.ts`; see [COMPOSITION.md](COMPOSITION.md#composer-decorate-the-active-editor). Decorator order: composer panel (`dim-composer`) 10, composer recall (`prompt-recall`) 20, links (`composer-links`) 25, image-chips 30.

### composer-layout

`composer-layout.ts` + `composer-layout/` (`roles.ts`, `dock-spacing.ts`, `header-fill.ts`). Lays out widgets above the composer in shared slots (`dockFill`, `dockActivity`, `dockTurnSummary`, `dockQueue`) and moves Pi's live working line into that dock. A `HEADER_FILL` row (the dashboard header ends with one) expands to the screen's spare rows, so a short conversation keeps the composer at the bottom. TUI only. Patches sibling render functions; a zero-row widget under the editor is how it finds them. Used by md-viewer, subagents, work-dock processes, turn-summary, and the composer queue.

- Disable: delete `composer-layout.ts` (widgets then stack in Pi's default order). Delete `composer-layout/` only if you also remove everything that imports `roles.ts`.

### links

`links/` (`index.ts`, `config.ts`, `style.ts` and `transcript.ts` for URL styling, `chips.ts` with one provider per link type, `lookups.ts` for the title cache and lookups, `previews.ts` for Pi registration, tests in `test/`). Underlines `http(s)://` URLs in the composer and in sent user messages in the link color, and renders bare links in sent messages as compact chips. The composer, model input, and click destination keep the original URL.

- **Google Docs, Sheets, and Slides:** the URL updates in place to an icon and file title once the background Drive lookup succeeds. With `driveServer` set, the extension starts that MCP server on demand and stops it after `driveIdleMs` idle; without it, Docs chips show the kind alone. The title cache (`~/.pi/agent/gdoc-chips-cache.json`) also works on resume. A failed lookup retries after 30 s, doubling to 5 min.
- **Slack and Jenkins:** the URL supplies the label, so there is no lookup. Slack links to a channel, DM, message, or thread each get a chip, labelled channel or DM when the conversation ID says which; Jenkins shows the job and build number for build links on `jenkinsHosts`.
- **GitHub PRs:** `owner/repo#42` appears immediately, with the title added if a background `gh` lookup succeeds. Titles are cached in memory. Pasting a link doesn’t track the PR or show live status.
- Uses `composer/api.ts` (decorator `composer-links`) and `native-transcript/insertion.ts`.
- Settings: `settings.json` → `links` (`driveServer` and `jenkinsHosts` set here). `enabled` and `style` take effect on `/reload`:

<!-- settings:links -->

| Key                 | Default | Set here                                                                                                                              | What it does                                                                                                                                       |
| ------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`           | `true`  | –                                                                                                                                     | Style URLs and show link chips                                                                                                                     |
| `style`             | `true`  | –                                                                                                                                     | Underline URLs in the composer and in sent messages in the link color                                                                              |
| `driveServer`       | unset   | `["/opt/sf-cli/dist/sf","mcp","natoma","run","google-drive"]`                                                                         | Command and arguments for a Google Drive MCP server (stdio, `get_file` tool) that supplies Docs titles; Docs chips show without a title when unset |
| `driveStartMs`      | `15000` | –                                                                                                                                     | Timeout for starting the Google Drive MCP server                                                                                                   |
| `driveCallMs`       | `8000`  | –                                                                                                                                     | Timeout for one Drive title lookup                                                                                                                 |
| `driveIdleMs`       | `60000` | –                                                                                                                                     | Idle time before the Drive MCP server stops                                                                                                        |
| `maxPendingPrs`     | `8`     | –                                                                                                                                     | PR title lookups running at once                                                                                                                   |
| `prTimeoutMs`       | `8000`  | –                                                                                                                                     | Timeout for one `gh pr view` title lookup                                                                                                          |
| `titleCells`        | `140`   | –                                                                                                                                     | Widest title shown in a chip, in terminal cells                                                                                                    |
| `jenkinsHosts`      | `[]`    | `["snow-ml-001.jenkinsdev1.us-west-2.aws-dev.app.snowflake.com","prod-001.jenkins.jenkinsprod1.us-west-2.aws-dev.app.snowflake.com"]` | Jenkins controller hostnames whose build links get chips                                                                                           |
| `providers.docs`    | `true`  | –                                                                                                                                     | Google Docs, Sheets, and Slides chips with the file title                                                                                          |
| `providers.slack`   | `true`  | –                                                                                                                                     | Slack channel, DM, message, and thread chips                                                                                                       |
| `providers.jenkins` | `true`  | –                                                                                                                                     | Jenkins build chips                                                                                                                                |
| `providers.prs`     | `true`  | –                                                                                                                                     | GitHub PR chips with the PR title                                                                                                                  |

<!-- /settings -->

### composer

`composer/` (`index.ts`, `config.ts`, one module per feature below, `keys.ts` for key precedence, tests in `test/`). Listed in `settings.json` `packages` so it loads after pi-vim. `api.ts` (`publishComposerDecorator`, mode reader) and `focus.ts` (`getComposer`, `bindFocus`) are the shared decorator host and focus helpers; other extensions import them, and the first publisher installs the host. `footer` reads the Vim mode label through it.

`↑` on an empty, focused composer with no autocomplete open goes to the queue while it holds messages, otherwise to prompt recall.

- **Panel** (`panel.ts`): draws the composer on the user-message background. Text starting with `!` shows a `shell` hint (and colors the prefix); `!!` shows `local shell`.
- **Prompt recall** (`recall.ts` picker, `recall-history.ts` loading): `↑` opens a prompt-history picker with fuzzy search. `↑`/`↓` move, `Tab`/`Shift+Tab` cycle scope (session → repo → all), `Shift+↑/↓` scroll the preview, `Enter` loads the prompt, `Esc` or `Ctrl+C` closes. Reads other sessions' JSONL under Pi's sessions dir; "repo" matches sessions whose cwd is in the same git root (or the same folder). Prompts starting with `!` are skipped.
- **Stash** (`stash.ts`): `Ctrl+Shift+S` parks the draft; with a stash present it swaps, or restores into an empty editor. `/stash pop` restores, `/stash clear` discards. Saved under `~/.pi/agent/drafts/` keyed by session file; the footer shows `stash · <preview>`. Needs a terminal that can send the shortcut.
- **Queue** (`queue.ts`, `queue-state.ts`): messages sent while the agent is busy wait in a queue widget.
  - **Enter** (busy) queues the message, sent once the run finishes.
  - **Enter** on an empty editor: first press turns every queued message into a steer (delivered at the next turn end); second press interrupts the run and sends the steers.
  - **↑** on an empty editor enters queue mode: `↑`/`↓` select, `Enter` escalate that item, `Tab` or `e` edit, `Backspace`/`Delete`/`d` remove, `Esc` leave.
  - **Esc** (abort) leaves the queue in the widget; nothing auto-sends. Keys pass through when anything but the composer has focus.
  - `keybindings.json` unbinds `app.message.followUp` and `app.message.dequeue`; the queue handles queueing instead.
- **Vim escape** (`vim-escape.ts`): in pi-vim INSERT mode, `jj` typed within 250 ms is Esc (to NORMAL); otherwise the held `j` is inserted. Listens to `pi-vim:mode-change`; without pi-vim the mode stays `insert`, so the first key is always held. Pi-vim settings: `piVim.borderSync` (set here: all modes `mode`).
- **`/clear`** (`clear.ts`): waits for idle, then starts a new session (same as `/new`; the old session stays resumable).
- Settings: `settings.json` → `composer` (none set here). `enabled` flags and `stash.shortcut` take effect on `/reload`:

<!-- settings:composer -->

| Key                      | Default          | Set here | What it does                                                                        |
| ------------------------ | ---------------- | -------- | ----------------------------------------------------------------------------------- |
| `panel.enabled`          | `true`           | –        | Draw the composer as a panel on the user-message background                         |
| `panel.shellHints`       | `true`           | –        | Show a `shell` / `local shell` hint and color the `!` / `!!` prefix                 |
| `recall.enabled`         | `true`           | –        | `↑` on an empty composer opens searchable prompt history                            |
| `recall.defaultScope`    | `"repo"`         | –        | Scope the picker opens in                                                           |
| `recall.maxRows`         | `5`              | –        | Most matches listed at once (also capped at a fifth of the terminal height)         |
| `recall.maxPreviewRows`  | `5`              | –        | Most preview rows under the matches (also capped at a fifth of the terminal height) |
| `recall.readConcurrency` | `4`              | –        | Session files read at once while loading history                                    |
| `stash.enabled`          | `true`           | –        | Stash, swap, and restore a prompt draft                                             |
| `stash.shortcut`         | `"ctrl+shift+s"` | –        | Key that stashes, restores, or swaps the draft                                      |
| `stash.previewColumns`   | `96`             | –        | Widest stash preview in the footer, in terminal cells                               |
| `queue.enabled`          | `true`           | –        | Queue messages sent while busy; escalate to steer or interrupt                      |
| `queue.maxVisibleRows`   | unset            | –        | Most queued messages listed at once; all when unset                                 |
| `queue.previewColumns`   | `100`            | –        | Widest queued-message preview, in terminal cells                                    |
| `vimEscape.enabled`      | `true`           | –        | A two-key chord in pi-vim INSERT mode acts as Esc                                   |
| `vimEscape.chord`        | `"jj"`           | –        | Two keys typed in a row (lowercase letters, digits, or unshifted punctuation)       |
| `vimEscape.timeoutMs`    | `250`            | –        | Longest gap between the two keys                                                    |
| `clear.enabled`          | `true`           | –        | `/clear` starts a new session (alias for `/new`)                                    |

<!-- /settings -->

## Footer & status

### footer

`footer/` (`index.ts`, `layout.ts`, `routing.ts`, `mcp.ts`, `git.ts`, tests in `test/`). Replaces Pi's footer:

```
<Vim mode ·> <model> <window> <thinking> · <ctx %>     <statuses>  <cwd> · <branch> · <git>
```

Context % turns yellow, then red, at the `contextPercent` thresholds. When a router model answers with a different model, the head reads `Auto → Opus 5.5 (O3 H2)` (latest routed model, plus per-prompt mix when not uniform). Extension statuses go right of center and yield to the cwd on a narrow row; the cwd shrinks to `…/` tails, then drops. Statuses `prompt-stash` and `pi-dashboard` get their own row(s) above. A `usage` status is dimmed.

- Git state follows the branch as a dim phrase: `2 of 3 in stack · 2 ahead, 1 behind · 3 changed, 1 untracked`. It covers the branch's position in its Graphite stack (only in repos Graphite already tracks, only for stacks of two or more, and only while the whole cwd still fits), commits ahead of and behind the upstream, and changed and untracked paths. A clean, in-sync branch adds nothing. Only states that need action take a colour: `needs restack` and a `detached` branch in the warning colour, `N conflicts` in the error colour. On a narrow row the stack position goes first, then the cwd shrinks, then the phrase drops the upstream counts, then the cwd goes. It rereads every 30 s, when a run settles, and when the branch changes.
- MCP health: reads `mcp.json` (global and `<cwd>/.pi/mcp.json`; servers with `enabled: false` are skipped). Shows `mcp connecting n/m` during the grace period, then `mcp down: <names>` for servers with no registered `mcp__<name>__*` tools. Tool presence is a proxy: a server that drops after registering still counts as up.
- Settings: `settings.json` → `footer`:

<!-- settings:footer -->

| Key                      | Default | Set here | What it does                                                                       |
| ------------------------ | ------- | -------- | ---------------------------------------------------------------------------------- |
| `contextPercent.warning` | `70`    | –        | Context use at which the percentage turns to the warning color                     |
| `contextPercent.error`   | `90`    | –        | Context use at which the percentage turns to the error color                       |
| `refreshMs`              | `3000`  | –        | Re-render interval for statuses that change without an event                       |
| `mcpGraceMs`             | `15000` | –        | How long missing MCP servers show as connecting before they show as down           |
| `git`                    | `true`  | –        | Follow the branch with its git state (stack position, ahead/behind, changes)       |
| `gitRefreshMs`           | `30000` | –        | How often the git state rereads the repository; it also rereads when a run settles |

<!-- /settings -->

### dashboard

`dashboard.ts`. Boxed header in place of Pi's startup banner: version, model and thinking level, directory, git branch with ahead/behind/changed/untracked marks, and loaded context files, skills, and prompts. While the transcript is shorter than the terminal, blank rows push the composer and footer to the bottom. Scrolls away with the first messages; display only. TUI only.

- Settings: `settings.json` → `dashboard`. `enabled: false` restores Pi's header:

<!-- settings:dashboard -->

| Key         | Default | Set here | What it does                                                                  |
| ----------- | ------- | -------- | ----------------------------------------------------------------------------- |
| `enabled`   | `true`  | –        | Replace Pi's startup banner with the boxed header                             |
| `maxWidth`  | `88`    | –        | Widest the header box grows, in terminal cells                                |
| `pinBottom` | `true`  | –        | Keep the composer at the bottom of the screen while the conversation is short |

<!-- /settings -->

- Pair with `quietStartup: true` (set here) to hide Pi's resource listing.

### turn-summary

`turn-summary/` (`index.ts`; `usage.ts` token accounting). After each run, a dim line above the composer: `12K in · 1.2K out · cache 80% · 4.2s · 3m ago`, shortened to fit. Clears when the next run starts; after an abort or on resume it shows only the age of the last user message.

- Settings: `settings.json` → `turnSummary`:

<!-- settings:turnSummary -->

| Key            | Default | Set here | What it does                       |
| -------------- | ------- | -------- | ---------------------------------- |
| `ageRefreshMs` | `60000` | –        | How often the "3m ago" age redraws |

<!-- /settings -->

### stock

`stock.ts`. `/stock AAPL` shows a price line and an intraday sparkline widget above the composer, refreshed every 60 s from Yahoo Finance's chart endpoint (network access required). `/stock off` removes it. TUI only.

- Settings: `settings.json` → `stock`:

<!-- settings:stock -->

| Key         | Default | Set here | What it does                 |
| ----------- | ------- | -------- | ---------------------------- |
| `refreshMs` | `60000` | –        | Stock chart refresh interval |
| `timeoutMs` | `8000`  | –        | Stock chart request timeout  |

<!-- /settings -->

## Dock & subagents

Work Dock has two states: a collapsed one-line count below the composer, and an expanded roster. Providers are published by `subagents` and work-dock's processes adapter; API in [COMPOSITION.md](COMPOSITION.md#work-dock-publish-live-rows).

### work-dock

`work-dock/index.ts` (+ `config.ts`, `api.ts`, `inspector.ts`, processes adapter in `processes.ts`, `process-events.ts`, `process-inspector.ts`, `process-activity.ts`, `process-notice.ts`). Collects rows from published providers and shows counts like `2 subagents · 1 process` below the composer. RPC clients get the collapsed counts only.

- With the composer empty, **↓** or **←** opens the roster. Use **↑**/**↓** to select, **Enter** to inspect, and **x** to stop the selected item. You’ll see a toast if the item doesn’t support stopping. **Esc**, `Ctrl+C`, and `Ctrl+D` close the roster.
- Inspector keys: `Tab` (or `←`/`→`) switches Output / Details, `↑`/`↓`, `PageUp`/`PageDown`, `Ctrl+U`/`Ctrl+D`, `Home`/`End` scroll (scrolling up pauses following; `End` resumes), `Ctrl+O` toggles the provider's view when offered, `Esc` goes back.
- **Processes**: publishes live background processes from the `@aliou/pi-processes` package (in `settings.json` `packages`) to the dock, and draws a one-line-per-process activity widget (last output line) in the composer dock, on the same rail as the subagents widget (`lib/rail.ts`). Talks to pi-processes over `processes:*` events, decoded in `process-events.ts`, and inspects output through the Work Dock inspector. Renders `ad-process:notification` messages as quiet notice headings (also with the adapter off, so old sessions replay). Needs `npm:@aliou/pi-processes` installed.
- `subagents` imports `work-dock/api.ts`; deleting the directory removes its dock rows too.
- Settings: `settings.json` → `workDock` (none set here). `processes.enabled` takes effect on `/reload`:

<!-- settings:workDock -->

| Key                   | Default | Set here | What it does                                                                         |
| --------------------- | ------- | -------- | ------------------------------------------------------------------------------------ |
| `maxRows`             | `5`     | –        | Most roster rows listed at once when expanded (also capped by terminal height)       |
| `processes.enabled`   | `true`  | –        | Publish `pi-processes` background processes to the dock and show their activity rows |
| `processes.maxRows`   | `3`     | –        | Most process rows in the activity widget                                             |
| `processes.tailLines` | `500`   | –        | Log lines the process inspector shows                                                |

<!-- /settings -->

- `processes.json` (next to the extensions) is pi-processes' settings file, edited by that package's `/ps:settings`: here `widget.showStatusWidget: false` and `widget.dockDefaultState: "closed"`. Its location and format are that package's; not verified here.

### subagents

`subagents/index.ts` + modules (`tools.ts`, `run.ts`, `session.ts`, `registry.ts`, `status.ts`, `saved.ts`, `activity-widget.ts`, `browser.ts`, `definitions.ts`, `config.ts`, `completion-notice.ts`, `supervisor-notice.ts`, `transcript-view.ts`, `prompt.md`, tests in `test/`). Delegates work to child subagent sessions and shows them in a live widget above the composer and in the Work Dock.

- Tools registered: `subagent`, `subagent_message`, `subagent_status`, `subagent_stop`, `subagent_reply`, `contact_supervisor`. Children get a subset (`contact_supervisor` for asking the parent; `subagent` only while below `maxDepth`). Children have built-in `bash` but do not load or share `pi-processes`.
- Commands: `/subagents` browses runs and definitions (`←`/`→`/`Tab` switch tab, `↑`/`↓` select, `Enter` opens a run, `Esc` closes). Below the retained runs it lists transcripts saved by this session's earlier runs, which open read-only.
- Definitions: Markdown files with front matter (`name`, `description`, optional `model`, `thinking`, `deny`) in `~/.pi/agent/subagents/` and, in trusted projects, `<repo>/.pi/subagents/`. A built-in `delegate` subagent always exists. Duplicate names within one scope are dropped with a warning.
- Settings: `settings.json` → `subagents`:

<!-- settings:subagents -->

| Key                                  | Default     | Set here                                                                                                                                                                                              | What it does                                                                                                                                     |
| ------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `defaultModel`                       | unset       | `"snowflake-claude/claude-sonnet-5-5"`                                                                                                                                                                | Model for subagents whose request and definition name none (`provider/model` or a unique model ID); the parent's model when unset                |
| `blockedModels`                      | `[]`        | `[{"model":"snowflake-gpt/openai-gpt-6.2-sol","message":"Its 400K window crosses Sol's 272K long-context pricing. Use snowflake-gpt-sub/openai-gpt-6.2-sol instead, even if the parent is on Sol."}]` | Models subagents may not run on; a launch naming one, or inheriting one from the parent, fails with the entry's message                          |
| `maxDepth`                           | `2`         | –                                                                                                                                                                                                     | Deepest nesting of subagents; the main session is depth 0                                                                                        |
| `maxLiveRuns`                        | `4`         | –                                                                                                                                                                                                     | Live runs across the session, including waiting and nested runs                                                                                  |
| `maxRetainedRuns`                    | `20`        | –                                                                                                                                                                                                     | Finished runs kept for inspection and follow-up messages; older ones are dropped                                                                 |
| `transcripts`                        | `"persist"` | –                                                                                                                                                                                                     | Where child sessions live: persisted beside the parent session's file, or in memory only (always in memory when the parent session is not saved) |
| `activityWidget.maxRuns`             | `3`         | –                                                                                                                                                                                                     | Most runs listed in the activity widget                                                                                                          |
| `activityWidget.outputLayout`        | `"off"`     | –                                                                                                                                                                                                     | Where live output from running subagents appears in the widget: stacked previews under each run, one inline line, or off                         |
| `activityWidget.stackedPreviewLines` | `3`         | –                                                                                                                                                                                                     | Preview rows per run in the stacked layout                                                                                                       |
| `activityWidget.contextThreshold`    | `70`        | –                                                                                                                                                                                                     | Context use, in percent, at which a run's row shows it                                                                                           |

<!-- /settings -->

- Transcript: completion (`subagents-complete`) and supervisor question/answer rows are custom messages/entries rendered as quiet notices by `completion-notice.ts` and `supervisor-notice.ts`. Child transcripts are separate and inspected with `/subagents` or the dock.
- Settings are read when a session starts, so after editing `subagents` in `settings.json` (for example `defaultModel`), run `/reload` before launching subagents.
- Child transcripts: with `transcripts: "persist"`, each child session is saved as `<parent session file without .jsonl>.subagents/<timestamp>_<run id>.jsonl`, named after the run's label and pointing back at the parent. `/resume` does not list them. They hold every message with its usage, stop reason, and errors, so a slow or failed run can be examined after it ends. A parent started without a session file keeps its children in memory.
- Activity widget rows: subagent, model, label, output tokens, context use once it reaches `activityWidget.contextThreshold`, elapsed time, and status. Narrow rows drop effort, model, tokens, context, and the subagent name in that order; elapsed time goes last because it is what shows a run is stuck. Waiting runs keep ticking each second.
- Usage: each run tracks turns, context use (`getContextUsage`), compactions, and provider retries. The inspector status line and `subagent_status` show them as `ctx 41% of 256K · compacted 1× · 2 retries`.
- Compaction: children use Pi's built-in auto-compaction. They load no user extensions, so the parent's context-management tools and hooks do not apply to them.
- Results: the parent receives the child's final message followed by one stats line, e.g. `[Claude Sonnet 5.5 · 14 turns · 3m 12s · ctx 41% of 256K · transcript: ~/.pi/agent/sessions/…/x.jsonl]`. A failed or stopped run also returns the latest reply it had written. `subagent_status` with `includeActions` lists the run's latest tool calls, one line each with ✓, ✗, or … for still running.
- A run that shows `Thinking…` for minutes with no new output is waiting on the model. `subagent_status` with `includeOutput` shows its latest output and `includeActions` its latest tool calls; steer it with `subagent_message` or stop it with `subagent_stop`.
- `thinking` has no effect on models whose `models.json` entry sets `compat.supportsReasoningEffort: false`.
- Needs `work-dock/api.ts` and `quiet-transcript/api.ts`. Disable by deleting `subagents/`.
- Migrating from `agents`: close Pi and back up your Pi config and sessions. From the dotfiles root, run `node .pi/scripts/migrate-subagents.mjs --dry-run` to preview, then run it without `--dry-run` to move definitions and transcripts and update settings and saved entries. Add `--project <repo>` for each repo with `.pi/agents/` or project-level settings. If both old and new paths exist, the script reports the conflict without overwriting either.

## Review & files

### md-viewer

`md-viewer/index.ts` + modules. A live Markdown widget above the composer that doesn't take focus. Image mode renders styled Markdown in headless Chrome/Chromium and sends the visible slice over Kitty graphics; falls back to Pi's native Markdown renderer when the browser or graphics protocol is unavailable. Follows saves, and tells the agent the active file path with new prompts. Full usage in [md-viewer/README.md](md-viewer/README.md).

- Commands: `/md` (reopen last file, picker, or close if open), `/md <path>`, `/md pick`, `/md text`, `/md image`, `/md close`, `/md style [classic|pi|cursor|paper]`, `/md zoom <percent>`.
- Keys (composer keeps focus): `Ctrl+U` / `Ctrl+D` half page; `Alt+PageUp/PageDown` page; `Alt+↑/↓` a few lines; bare `PageUp/PageDown` page in regular mode.
- Settings: `settings.json` → `mdViewer`:

<!-- settings:mdViewer -->

| Key               | Default     | Set here | What it does                                              |
| ----------------- | ----------- | -------- | --------------------------------------------------------- |
| `mode`            | `"image"`   | –        | Renderer used when opening a Markdown file                |
| `style`           | `"classic"` | –        | Image style used when rendering Markdown                  |
| `zoomPercent`     | `100`       | –        | Image zoom percentage                                     |
| `maxColumns`      | `104`       | –        | Maximum width of the Markdown preview in terminal columns |
| `watchIntervalMs` | `350`       | –        | Interval for checking whether the Markdown file changed   |

<!-- /settings -->

- Setup: `npm ci` in `md-viewer/` (`highlight.js`, `marked`, `puppeteer-core`; no `node_modules` is installed here at the moment). Env `PI_MD_CHROME` points to a Chromium binary if auto-detection fails.
- Disable: delete `md-viewer/`.

### review

`review/index.ts` + modules (server, web UI, tests). Starts a loopback web dashboard for the current session: context-window usage and composition, and code (unstaged, commit ref, GitHub PR) and Markdown review with draft comments sent back to Pi. Footer status `dashboard · <state> · Open ↗` links to Markdown (`review.page` = `context`, `code` or `markdown` picks the page). Full usage in [review/README.md](review/README.md).

- Commands: `/dashboard` and `/review` start (or show) the server; `url` prints the full URL (keep it private; it grants access); `stop` closes it.
- Settings: `settings.json` → `review`. Diff and text choices made in the browser win over these defaults:

<!-- settings:review -->

| Key                | Default      | Set here | What it does                                                                               |
| ------------------ | ------------ | -------- | ------------------------------------------------------------------------------------------ |
| `page`             | `"markdown"` | –        | Page the status link opens: `context`, `code`, or `markdown`                               |
| `theme`            | `"mocha"`    | –        | Interface theme: `mocha`, `graphite`, `paper`, or `system`                                 |
| `markdownTheme`    | `"cursor"`   | –        | Markdown preview theme: `cursor`, `inherit`, `graphite`, `mocha`, or `paper`               |
| `diffMode`         | `"unified"`  | –        | Diff layout when the browser has no choice saved: `unified` or `split`                     |
| `wrapLines`        | `true`       | –        | Wrap long lines in diffs and Markdown when the browser has no choice saved                 |
| `textSize`         | `"normal"`   | –        | Diff and Markdown text size when the browser has no choice saved                           |
| `pollMs`           | `3000`       | –        | How often a visible review checks the worktree, and how often the page polls Pi while idle |
| `requestTimeoutMs` | `15000`      | –        | Deadline for one dashboard request before it surfaces as an error                          |

<!-- /settings -->

- Setup: Pi 1.6.1+, Node 22.19+, Git; `npm ci --omit=dev --prefix ~/.pi/agent/extensions/review`; `gh` authenticated for PR review.
- Disable: delete `review/`. The `pi-dashboard` footer status goes with it.

### session-files

`/changed` (or Ctrl+V) opens unstaged changes in your editor. When the current directory contains Git checkouts, pick `.` or a direct child checkout, including symlinked worktrees. `.` scopes the review to the current directory, even when the Git root is above it.

The list includes unstaged edits and non-ignored untracked files, but not staged-only changes. Deleted files are reported without opening buffers. Neovim with Snacks.nvim shows a sidebar tree and a `pi changes` quickfix list that jumps to the first unstaged hunk in each file. Use `:PiChanged` or the configured keymap to reopen the tree. Other editors open the files directly. TUI only; the agent must be idle. Pi’s built-in clipboard shortcut is Alt+V.

- Settings: `settings.json` → `changedFiles` (not set here):

<!-- settings:changedFiles -->

| Key           | Default        | Set here | What it does                                             |
| ------------- | -------------- | -------- | -------------------------------------------------------- |
| `enabled`     | `true`         | –        | Register `/changed`                                      |
| `editor`      | `"nvim"`       | –        | Editor when `$PI_CHANGED_EDITOR` and `$EDITOR` are unset |
| `nvimTreeKey` | `"<leader>tc"` | –        | nvim keymap that reopens the changed-files tree          |

<!-- /settings -->

- Disable: set `changedFiles.enabled` to `false` or delete `session-files/`.

### plan-mode

Start with `/plan` or `/plan <what to plan>`. Pi can inspect the repo and ask questions, but it can't edit the project in this mode. It saves drafts under `~/.pi/agent/plans/` and shows submitted revisions in the transcript. Reply normally to ask a question or request changes. Questions leave the revision ready to approve; changes come back as a new revision. With quiet-transcript, plan calls fold into the usual tool summary. Approval starts implementation and pins the exact revision above the editor.

| Command | What it does |
| ------- | ------------ |
| `/plan` | Start planning, or open the action menu when planning or a revision is pinned. |
| `/plan show` | Print the current draft or revision in the transcript. |
| `/plan approve` | Approve the submitted revision and start implementation. |
| `/plan <prompt>` | Start planning with a prompt, or send feedback while planning. |
| `/plan edit` | Open the editor for a submitted draft and return to planning when saved. |
| `/plan check` | Ask Pi to check the work against the approved revision. |
| `/plan revise [feedback]` | Keep the approved revision pinned while drafting the next one. Optionally send feedback in the same command. |
| `/plan open` | Reopen a saved draft without approving it. |
| `/plan stop` | Exit read-only mode. Keep any approved revision pinned. |
| `/plan clear` | Unpin the approved revision without exiting an active planning mode. The Markdown files stay on disk. |

From the dotfiles checkout, run `npm ci --omit=dev --prefix .pi` to install the shell parser. The runtime checks built-in read tools and a narrow shell allowlist; it also checks each nested codemode call. This is a guard against unintended edits, not a sandbox. Tests, builds, subprocess tools, and subagents wait until approval. Only list additional tools you trust to be read-only. Machine-specific names, such as MCP tools, belong in `~/.pi/agent/plan-mode.local.json` as `{"allowTools":["exact_tool_name"]}`.

<!-- settings:planMode -->

| Key          | Default | Set here         | What it does                                                          |
| ------------ | ------- | ---------------- | --------------------------------------------------------------------- |
| `allowTools` | `[]`    | `["web_search"]` | Exact names of additional tools trusted to be read-only in Plan mode. |

<!-- /settings -->

### session-prs

`session-prs/index.ts` + `config.ts`, `github.ts` (gh read and decode), `tracked.ts` (branch replay), `events.ts`, `view.ts`, `status-notice.ts`. Registers a `pr` tool (`track`, `untrack`, `refresh`) that the agent calls with a PR URL or `owner/repo#N`, and shows tracked PRs as quiet rows, e.g. `PR · owner/repo#42 ↗ · open · CI passed · approved · Title`. Open PRs are polled once a minute by default; a merged or closed PR queues a `session-prs.status.v1` message for the next turn, shown as `▸ pr · merged · owner/repo#42 · Title`. A successful bash `gh pr create` is tracked automatically. Details in [session-prs/README.md](session-prs/README.md).

- Commands: `/prs` or `/prs refresh` fetches status; `/prs clear` dismisses the widget on the current branch.
- Setup: `gh` authenticated for the PR's host. Tracking is stored in session entries.
- Settings: `settings.json` → `sessionPrs`:

<!-- settings:sessionPrs -->

| Key                | Default | Set here | What it does                                                        |
| ------------------ | ------- | -------- | ------------------------------------------------------------------- |
| `pollIntervalMs`   | `60000` | –        | How often open tracked PRs are polled                               |
| `maxRows`          | `10`    | –        | Most PRs listed in the widget                                       |
| `autoTrackCreated` | `true`  | –        | A successful `gh pr create` that prints a PR URL starts tracking it |

<!-- /settings -->

- Disable: delete `session-prs/`.

## Context injection

Both add a `<environment_context>` custom message before an agent run (and after compaction) only when its content differs from the last one in the visible history. Each shows as a one-row notice in the same style as agent, process, and PR notices; expanding it shows the injected text. They change what the model sees, not tool behavior.

### environment-context

`environment-context/` (`reminder.ts` plus one provider per fact). Each provider injects a visible custom message on `before_agent_start`, and again after compaction, whenever its content differs from the last one visible in the session.

- Date (`date.ts`): the local date and timezone, and tells the model to run `date` in bash for the time. Shown as a `▸ date · <date> · <tz>` notice.
- Rex (`rex.ts`): whether `$REX_BLOCK` identifies a verified Rex pane, an unverified one, or none. Verification runs `rex whoami --json`. Nothing is injected when there is no `REX_BLOCK` and nothing was injected earlier. Shown as a `▸ rex · pane verified|pane unverified|no pane` notice.
- Settings: `settings.json` → `environmentContext`:

<!-- settings:environmentContext -->

| Key             | Default | Set here | What it does                                          |
| --------------- | ------- | -------- | ----------------------------------------------------- |
| `date.enabled`  | `true`  | –        | Inject the local date and timezone                    |
| `rex.enabled`   | `true`  | –        | Tell the model whether it runs in a verified Rex pane |
| `rex.timeoutMs` | `1000`  | –        | Timeout for `rex whoami --json`                       |

<!-- /settings -->

- Setup: `rex` binary and `REX_BLOCK` env (set by Rex).

## Misc

### skills-list

`skills-list.ts`. `/skills` opens a read-only browser of loaded skills: scope, source, whether it is advertised to the model or explicit-only, and whether `/skill:<name>` is registered. Type to filter; `↑`/`↓` move, `Enter` shows details, `Esc` clears the filter, goes back, or closes. Outside the TUI it prints a plain list. Takes no arguments.

- Settings: `settings.json` → `skillsList`:

<!-- settings:skillsList -->

| Key       | Default | Set here | What it does                          |
| --------- | ------- | -------- | ------------------------------------- |
| `maxRows` | `12`    | –        | Maximum visible skills in the browser |

<!-- /settings -->

### shell-guard

`shell-guard/index.ts` + `policy.ts`. Parses `bash` tool calls, `process` start calls, and user `!`/`!!` shell commands, and asks `Cancel` / `Run once` before: recursive `rm` of broad or sensitive targets (the cwd or an ancestor, `$HOME`, top-level directories, `.git`, `~/Desktop`, `Documents`, `Downloads`, `Library`, `.ssh`, `.pi`, `.config`, and similar, or unresolved variables), `diskutil` erase/partition, `mkfs` or `dd of=` to a disk device, and destructive syntax it can't parse. Looks inside `sudo`/`env`/`command` and `sh -c` strings. With no UI it blocks and says approval is required.

- Setup: `npm install` in `shell-guard/` (`sh-syntax`). Delete `shell-guard/` to disable.
- Settings: `settings.json` → `shellGuard`:

<!-- settings:shellGuard -->

| Key                       | Default | Set here | What it does                                                              |
| ------------------------- | ------- | -------- | ------------------------------------------------------------------------- |
| `additionalProtectedDirs` | `[]`    | –        | Additional directories that recursive removal requires approval to target |

<!-- /settings -->

Paths expand `~` to the home directory; relative paths resolve from the home directory. These add protected targets without changing built-in protection.

### no-update-nag

`no-update-nag.ts`. By default, sets `PI_SKIP_VERSION_CHECK=1` and stubs the package-update check, so no "new version" or "package updates available" notice appears at startup. `pi update` still works. Delete the file to restore the notices.

- Settings: `settings.json` → `startupUpdates`:

<!-- settings:startupUpdates -->

| Key             | Default | Set here | What it does                        |
| --------------- | ------- | -------- | ----------------------------------- |
| `checkVersion`  | `false` | –        | Allow Pi's startup version check    |
| `checkPackages` | `false` | –        | Allow startup package update checks |

<!-- /settings -->

Set either flag to `true` to leave that startup check enabled.

## Installed packages

### billion-context-pi (ACP)

Package in `settings.json` `packages`; provides the `compress` / `decompress` tools and context nudges. It cancels Pi's own compaction (`session_before_compact`), so a failed request has no automatic recovery.

`settings.json` pins `npm:billion-context-pi@0.1.83-pr.692.512` because release 0.1.83 drops the `timestamp` of `custom_message` entries (process notifications, subagent-complete messages) when it rebuilds the context. Pi's `estimateContextTokens` skips the last real usage count when a message has no timestamp, and estimates the rest by characters. The estimate then grows past the real size, `clampMaxTokensToContext` leaves the model a 16-token output budget, and the reply stops with `stopReason: "length"`. Pi then removes that reply, and the footer re-counts the whole raw session (several hundred percent). The session stays unusable because ACP cancels compaction.

The fix is in [ranxianglei/billion-context-pi#692](https://github.com/ranxianglei/billion-context-pi/pull/692) (issue #691), which is not merged yet. The pinned build is that PR's preview. Switch back to `npm:billion-context-pi` once a release includes it.
