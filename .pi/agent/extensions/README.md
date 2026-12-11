# Pi extensions

Local extensions for Pi. Stow links `.pi/agent` to `~/.pi/agent`, so these load from `~/.pi/agent/extensions`. Pi auto-discovers every `name.ts` and every `name/index.ts` in this directory.

- **Install dependencies** for all extensions with `npm run setup` in `~/dotfiles/.pi`. Extension packages are npm workspaces with a shared `.pi/package-lock.json`.
- **Reload** with `/reload` after editing, installing dependencies, or changing settings.
- **Disable** an extension by deleting (or moving out) its file or directory. Entries in `settings.json` named below can switch some features off without deleting anything. `settings.json` `packages` also lists `composer/index.ts` and `quiet-transcript/index.ts` by path; Pi loads each path once. Remove those entries too if you delete the files.
- Cross-extension APIs (Work Dock providers, Quiet Transcript hints, Composer decorators, layout roles, native transcript decorations): [COMPOSITION.md](COMPOSITION.md).
- UI conventions for new extensions: [AGENTS.md](AGENTS.md).
- Settings live in `.pi/agent/settings.json`. "Set here" values below are what that file contains now; "default" is what the code uses when the key is absent.

## Index

| Extension                                   | Area              | What it does                                                             |
| ------------------------------------------- | ----------------- | ------------------------------------------------------------------------ |
| [quiet-transcript](#quiet-transcript)       | Transcript        | Folds tool calls into compact rows; `Ctrl+O` / `/tool-view` toggle views |
| [codemode-view](#codemode-view)             | Transcript        | Formatted, highlighted codemode scripts under quiet-transcript rows      |
| [code-blocks](#code-blocks)                 | Transcript        | Fenced code block style and table header color                           |
| [image-chips](#image-chips)                 | Transcript        | Pasted image paths become `[Image N]` chips and attachments              |
| [hyper-pi](#hyper-pi)                       | Performance       | Historical render caching, output trimming, and shared usage snapshots   |
| [toast](#toast)                             | Transcript        | Transient bottom-right notices; `/toast`                                 |
| [composer](#composer)                       | Composer          | Panel, prompt recall, stash, message queue, `jj` escape, `/clear`        |
| [composer-layout](#composer-layout)         | Composer          | Composes owned widgets above the editor in role order                    |
| [btw](#btw)                                 | Composer          | `/btw` side questions in a streaming popup                                 |
| [links](#links)                             | Composer          | Underlined URLs; chips for Docs, Slack, Jenkins, and GitHub PR links     |
| [footer](#footer)                           | Footer & status   | Footer: model, context %, statuses, cwd, branch, MCP health              |
| [startup](#startup)                         | Footer & status   | Boxed startup header                                                     |
| [turn-summary](#turn-summary)               | Footer & status   | Per-turn token, cache, and time summary above the composer               |
| [stock](#stock)                             | Footer & status   | `/stock` intraday chart widget                                           |
| [work-dock](#work-dock)                     | Dock & subagents  | Shared roster of live background work below the composer                |
| [process-dock](#process-dock)               | Dock & subagents  | Bridges `pi-processes` to the roster, activity widget, and transcript    |
| [subagent-dock](#subagent-dock)             | Dock & subagents  | Adds live subagent rows and controls to the Work Dock roster            |
| [subagents](#subagents)                     | Dock & subagents  | Delegate to subagents; `/subagents` browser; activity widget             |
| [todo](#todo)                               | Review & files    | Task tracking, `/todos`, and a composed task widget                        |
| [goal](#goal)                               | Review & files    | Opt-in goals, idle reminders, and optional judge verification              |
| [dashboard](#dashboard)                     | Review & files    | Local web dashboard: context, review, HTML previews                       |
| [session-files](#session-files)             | Review & files    | `/changed` opens the current worktree in Neovim Diffview                 |
| [session-prs](#session-prs)                 | Review & files    | `pr` tool, PR status widget, `/prs`                                      |
| [environment-context](#environment-context) | Context injection | Injects the local date and timezone, and whether it runs in a Rex pane   |
| [skills-list](#skills-list)                 | Misc              | `/skills` browser                                                        |
| [no-update-nag](#no-update-nag)             | Misc              | Silences startup update checks                                           |

Helper modules such as `native-transcript/insertion.ts` and the non-`index.ts` files inside extension directories are imported by extensions, not loaded on their own. `processes.json` is data, covered under [process-dock](#process-dock).

[`startup.ts`](#startup) draws the terminal header. The [`dashboard/` extension](#dashboard) provides the `/dashboard` command and browser UI.

## Transcript

### quiet-transcript

`quiet-transcript/index.ts`. Replaces Pi's per-call tool boxes with compact rows. With `minimal` thinking and tool levels, completed calls enter the transcript in order. Consecutive calls share one segment row. Reply text and persistent blocks separate segments. Thoughts never do: a run of calls stays one row, led by the latest thought’s headline:

```
▸ 󰧑 Checking the eviction path · 󰈙 read 2 · 󰌞 codemode → bash, read 2
```

Codemode lists nested tools inline when they fit. In grouped summaries, if the parent row is too narrow, each distinct nested tool gets an indented row with its call count. MCP names keep the `mcp::server::tool` form.

Minimal calls and thinking stream in a transient pane above the composer: elapsed time, tokens, the call in flight, and up to four detail rows. The pane disappears at settle without forcing a scrollback redraw. Completed segment rows stay put as the next segment starts. Collapsed summaries retain failure counts, not output details. To use this layout, set `levels.thinking` and the desired tools to `minimal`, and leave `redrawOnSettle` off. `inline` and `inline-until-done` still fold their open blocks.

Also renders ACP nudge entries as `▸ acp · nudge · 35% of input budget · T1` notices, and compacts delegate notifications in user messages. The nudge measures against ACP's budget after output headroom; the footer measures against the full model window.

- Commands: `/tool-view [collapsed|expanded]`. View changes show a toast.
- Keys: `Ctrl+O` toggles Collapsed ↔ Expanded (only while the composer has focus)
- Keys: `Ctrl+F` with an empty editor holds folds: nothing already drawn changes while you read back, so Pi never clears the scrollback to rewrite it. Press it again, or send the next prompt, to apply the held folds with one redraw. Footer status `folds held` shows while it's on.
- Setup: none. APIs for other extensions are in [COMPOSITION.md](COMPOSITION.md#quiet-transcript-publish-presentation-hints).

**Views**

| View      | Shows                                                                                                                                              |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Collapsed | Headline-led compact or grouped summaries, persistent blocks, and a one-line working row for minimal calls                                                    |
| Expanded  | A header per call, thinking headlines, bounded scripts and diffs, question receipts, and short failure tails; hidden and native levels still apply |

In minimal mode, Bash and `web_search` show the command or query. The working row appends the last output line while the call runs and keeps it until the next tool, visible thinking, reply, or end of the run. Expanded shows Bash’s last output row and up to `previewRows.command` command rows. Web search shows the first three result rows. Failures show the last three output rows. Reads and generic tools show headers only on success. Presentation bodies use `previewRows.body`; codemode lists every nested call beneath its bounded script.

Leaving Expanded through Pi's own toggle lands on Collapsed.

**Settings** (`quietTranscript` in `settings.json`, all optional)

| Key                    | Values                                                                                                                                       | Default   | Set here  |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------- | --------- |
| `collapsedView`        | `compact`, `grouped`, `auto` (group when the compact summary would be clipped)                                                               | `compact` | `auto`    |
| `lead`                 | `icon`, `dot`, `icon+dot`, `bar`                                                                                                             | `icon`    | –         |
| `levels`               | `{ [tool]: level }`, see below                                                                                                               | see below | see below |
| `skillReads`           | `true` labels `SKILL.md` reads as `skill` (display only; uses the `read` level)                                                              | `false`   | `true`    |
| `skillInvocations`     | `true` draws `/skill:name` messages as a `▸ skill: name` row; Ctrl+O or a click opens the skill body on the output rail                      | `true`    | –         |
| `redrawOnSettle`       | `true` fully redraws the screen when a run settles, so the editor lands at the bottom after the run's rows fold; slow in long sessions       | `false`   | –         |
| `inlineKeep`           | number of recent `inline-until-done` tool calls to keep open during a run (at least 1)                                                       | `5`       | –         |
| `diffLines`            | preview cap for edit blocks                                                                                                                  | `20`      | `8`       |
| `writeLines`           | preview cap for write blocks                                                                                                                 | `8`       | –         |
| `previewRows.output`   | output rows for a generic call                                                                                                               | `12`      | –         |
| `previewRows.read`     | output rows for a read                                                                                                                       | `3`       | –         |
| `previewRows.short`    | output rows for bash and codemode                                                                                                            | `5`       | –         |
| `previewRows.thinking` | thinking rows while a message is still streaming                                                                                             | `4`       | –         |
| `previewRows.command`  | command rows under a bash header                                                                                                             | `2`       | –         |
| `previewRows.body`     | rows a tool presentation may draw under its header                                                                                           | `12`      | –         |

Invalid values fall back to the default.

**Tool levels** (`levels.<tool>`; tools not listed are `minimal`)

| Level               | Behavior                                                                                                                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `persistent`        | The call keeps its own block after the run and separates the summaries on either side                                                                                                                |
| `inline`            | Block stays open until the run settles, then folds into the summary                                                                                                                                  |
| `inline-until-done` | Running calls and the `inlineKeep` most recent calls at this level stay open during the run. New calls at this level fold older finished calls into the summary. All calls fold when the run settles |
| `minimal`           | Live detail in the composer pane; completed calls join the shared summary                                                                                                                            |
| `hidden`            | Not shown                                                                                                                                                                                            |
| `native`            | Pi's own renderer for that tool                                                                                                                                                                      |

`levels.thinking` takes the same modes. `minimal` streams in the pane and keeps only a headline in history: the first bold line, or the first sentence. A thought followed by reply text keeps its own headline above the reply. `inline-until-done` folds thinking when the assistant message finishes; `native` keeps Pi's thinking rendering. Other folded thinking that does not fold into a tool row shows as `▸ thinking`, and back-to-back labels share one row. `levels.bash: "native"` also keeps Pi's frame for user shell commands (`!` and `!!`); otherwise those are drawn as quiet rows.

Default levels: `edit`, `write`, `ask_user_question` → `inline`; `thinking` → `inline-until-done`.

Set here: `edit`, `write`, and `ask_user_question` `persistent`; `todo` `hidden`; `thinking`, `web_search`, `bash`, and `codemode` `minimal`.

Inline bash blocks wrap the command under their header: up to `previewRows.command` rows and the last `previewRows.short` output rows.

Thinking visibility is independent of Collapsed/Expanded. Pi’s thinking-visibility toggle (`app.thinking.toggle`) and `hideThinkingBlock` setting also control the quiet display: hidden means no live thought, historical headline, thinking icon/count, or folded label. Showing thinking restores its configured `levels.thinking` presentation without opening folded blocks. The toggle shows a toast and changes display only, not reasoning effort or stored content.

### codemode-view

`codemode-view/index.ts`. Publishes a Quiet Transcript presentation for `codemode`. Collapsed summaries name the nested tools actually called, with counts for repeats. Nested failures contribute a failure count even when the script succeeds. The minimal working row highlights the script preview as it streams. Expanded shows a syntax-highlighted script capped at `expandedScriptRows` (four by default), every nested call with its arguments and status, and a short error tail when the script fails. Complete scripts are formatted with prettier.

With an inline level, open Collapsed blocks show the script and nested calls. Successful result text stays hidden unless it leads with an error, such as a caught `TypeError`; that shows its first line and a count of the rest.

- Setup: `npm run setup` in `.pi` (prettier). Without it, scripts are shown unformatted.
- Disable: delete `codemode-view/`; codemode rows revert to header plus output.
- Uses the `levels.codemode` setting from quiet-transcript (set here: `minimal`).
- Settings: `settings.json` → `codemodeView`:

<!-- settings:codemodeView -->

| Key                  | Default | Set here | What it does                                                     |
| -------------------- | ------- | -------- | ---------------------------------------------------------------- |
| `format`             | `true`  | –        | Format complete scripts with prettier                            |
| `printWidth`         | `100`   | –        | Line width prettier formats scripts to                           |
| `nestedCalls`        | `8`     | –        | Nested tool calls listed under a live script; Expanded lists all |
| `expandedScriptRows` | `4`     | –        | Script rows shown in Expanded, including the omission row        |

<!-- /settings -->

### code-blocks

`code-blocks/index.ts`. Fenced code blocks lose their ``` rows and get the language as a dim italic label; Markdown table header rows take the heading color. Mermaid source that Pi leaves as code (too wide to draw in the pane, or `markdown.mermaid` off) gets syntax colors for diagram types, keywords, arrows, labels, and comments. Patches Pi's Markdown renderer.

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

### hyper-pi

`hyper-pi/index.ts` owns output trimming, shared context-usage snapshots, and the quiet working indicator’s decorative cadence. Native historical rendering is the default. The opt-in `prefixCache` retains every transcript child and all scrollback, reusing audited historical frames outside the last 100 children; its validation can cost more than the native cached render it replaces. Unknown components, active tools, images, and custom renderers without explicit dependency contracts remain live. It preserves the parent renderer and mouse layout, and invalidates on native mutations, display dependencies, width, and theme changes. Quiet renderer mounts trigger a fresh audit; other prototype changes fail open until the next session mount. See [measurements and limitations](hyper-pi/PERFORMANCE.md).

Output trimming preserves visible backgrounds, inverse, underline, strike, hyperlinks, and image protocols. The footer and context bar share one 500ms usage snapshot; session/model changes and usage events invalidate it. Quiet working-indicator animation uses the configured interval, while input, streaming messages, and tool results update immediately. No installed Pi or Bili files are changed.

- Settings: `settings.json` → `hyperPi`. An existing `trimOutput.enabled` preference is honored when `hyperPi.trimOutput` is unset.
- Disable: set `hyperPi.enabled` to `false` and `/reload`; feature extensions continue using native usage reads and the 80ms animation interval.

<!-- settings:hyperPi -->

| Key                   | Default | Set here | What it does                                                                          |
| --------------------- | ------- | -------- | ------------------------------------------------------------------------------------- |
| `enabled`             | `true`  | –        | Enable hyper-pi performance infrastructure                                            |
| `prefixCache`         | `false` | –        | Opt-in historical render cache; validation can cost more than native cached rendering |
| `trimOutput`          | `true`  | –        | Remove trailing plain spaces from rendered lines                                      |
| `contextUsage`        | `true`  | –        | Share one context-usage snapshot across footer sections for 500ms                     |
| `animationIntervalMs` | `80`    | –        | Quiet working-indicator animation interval; input and message updates stay immediate  |

<!-- /settings -->

### toast

`toast/index.ts` + `toast/api.ts` (helper: `toastChannel`, `showToast`). Bottom-right bordered overlay notices that fade after `holdMs`, up to `maxVisible` stacked, never entering the transcript. Also redirects Pi's `Reloaded …`, `Tool output: …`, and `Thinking blocks: …` status notices to toasts.

- Commands: `/toast [message]` previews one.
- API: `pi.events.emit("toast:show", "text")` or `showToast(pi.events, { message, title?, key?, tone?, durationMs? })`. `tone` is `info`, `success`, `warning`, or `error`; a toast with the same `key` replaces the one on screen. Use real notifications for errors and anything needing action.
- Hidden when the terminal is under 16 columns or 11 rows.
- Settings: `settings.json` → `toast`:

<!-- settings:toast -->

| Key                  | Default | Set here | What it does                                                                                      |
| -------------------- | ------- | -------- | ------------------------------------------------------------------------------------------------- |
| `holdMs`             | `4500`  | –        | How long a toast stays before it fades, unless the request sets `durationMs`                      |
| `fadeMs`             | `500`   | –        | How long a toast takes to fade out                                                                |
| `maxVisible`         | `4`     | –        | Most toasts stacked at once; the oldest closes first                                              |
| `maxWidth`           | `44`    | –        | Widest toast, in terminal cells                                                                   |
| `bottomMargin`       | `6`     | –        | Rows between the bottom of the screen and the newest toast                                        |
| `reloadStatus`       | `true`  | –        | Show Pi's `Reloaded …` status notices as toasts instead of transcript lines                       |
| `hideToolViewStatus` | `true`  | –        | Show Pi's `Tool output: …` and `Thinking blocks: …` notices as toasts instead of transcript lines |

<!-- /settings -->

## Composer / editor

Several of these attach through the shared decorator host in `composer/api.ts`; see [COMPOSITION.md](COMPOSITION.md#composer-decorate-the-active-editor). Decorator order: composer panel (`dim-composer`) 10, composer recall (`prompt-recall`) 20, links (`composer-links`) 25, image-chips 30.

### btw

`btw/` handles side questions in a streaming popup. `/btw <question>` starts a fresh thread with a bounded text snapshot of the current main conversation. `/btw` reopens the current thread (or opens an empty one); `Alt+/` does the same without touching the main draft. Follow-ups use the original snapshot. The side thread lives in memory and does not add messages to the main conversation or run tools.

`Ctrl+C` returns to the main composer without stopping the answer. `Esc` stops only the side response and leaves the popup open. `PgUp` / `PgDn` scroll, and `Alt+C` copies the latest completed answer.

<!-- settings:btw -->

| Key         | Default | Set here                             | What it does                                                                                               |
| ----------- | ------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `model`     | unset   | `"snowflake-chat/deepseek-v4-flash"` | Side-thread model (`provider/model` or a unique model ID); inherits the active model when unset            |
| `reasoning` | unset   | –                                    | Side-thread reasoning effort; inherits the active effort when unset and is adjusted for the selected model |

<!-- /settings -->

### composer-layout

`composer-layout/` owns one above-editor Pi widget. Extensions publish children through `setComposerWidget` in `api.ts`; `host.ts` renders them in role order: goal, ordinary reference widgets, background activity, turn summary, Quiet Transcript's working row, then queued input. Same-role children sort by key. Child factories keep their rendering, mouse handling, and disposal; the host handles ordering and gaps through public TUI containers. The local TODO widget occupies the reference slot. Work Dock remains below the editor. Third-party widgets stay separate in Pi's default insertion order.

Optional bottom pinning (`startup.pinBottom: true`) expands the startup header's `HEADER_FILL` row to the screen's spare rows. It is off by default; the full-frame render wrapper is installed only when enabled, independently of widget composition. See [the publisher contract](COMPOSITION.md#composer-layout-publish-an-above-editor-widget).

- Disable: remove only `composer-layout/index.ts`; publishers fall back to Pi's ordinary widget API. Other extensions still import its helpers.

### links

`links/` (`index.ts`, `config.ts`, `style.ts` and `transcript.ts` for URL styling, `chips.ts` with one provider per link type, `lookups.ts` for the title cache and lookups, `previews.ts` for Pi registration, tests in `test/`). Underlines `http(s)://` URLs in the composer and in sent user messages in the link color, and renders bare links in sent messages as compact chips. The composer, model input, and click destination keep the original URL.

- **Google Docs, Sheets, and Slides:** the URL updates in place to an icon and file title once the background Drive lookup succeeds. With `driveServer` set, the extension starts that MCP server on demand and stops it after `driveIdleMs` idle; without it, Docs chips show the kind alone. The title cache (`~/.pi/agent/gdoc-chips-cache.json`) also works on resume. A failed lookup retries after 30 s, doubling to 5 min.
- **Slack and Jenkins:** the URL supplies the label, so there is no lookup. Slack links to a channel, DM, message, or thread each get a chip, labelled channel or DM when the conversation ID says which; Jenkins shows the job and build number for build links on `jenkinsHosts`.
- **GitHub PRs:** `owner/repo#42` appears immediately, with the title added if a background `gh` lookup succeeds. Titles are cached in memory. Pasting a link doesn’t track the PR or show live status.
- Uses `composer/api.ts` (decorator `composer-links`) and `native-transcript/insertion.ts`.
- Settings: `settings.json` → `links` (none set here). `enabled` and `style` take effect on `/reload`:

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
| `contextPercent.enabled` | `true`  | `false`  | Show context usage as a percentage in the footer                                   |
| `contextPercent.warning` | `70`    | –        | Context use at which the percentage turns to the warning color                     |
| `contextPercent.error`   | `90`    | –        | Context use at which the percentage turns to the error color                       |
| `refreshMs`              | `3000`  | –        | Re-render interval for statuses that change without an event                       |
| `mcpGraceMs`             | `15000` | –        | How long missing MCP servers show as connecting before they show as down           |
| `git`                    | `true`  | –        | Follow the branch with its git state (stack position, ahead/behind, changes)       |
| `gitRefreshMs`           | `30000` | –        | How often the git state rereads the repository; it also rereads when a run settles |

<!-- /settings -->

### startup

`startup.ts`. Boxed header in place of Pi's startup banner: version, model and thinking level, directory, git branch with ahead/behind/changed/untracked marks, and loaded context files, skills, and prompts. With `startup.pinBottom: true`, blank rows push the composer and footer to the bottom while the transcript is shorter than the terminal. Bottom pinning is off by default. Scrolls away with the first messages; display only. TUI only.

- Settings: `settings.json` → `startup`. `enabled: false` restores Pi's header:

<!-- settings:startup -->

| Key         | Default | Set here | What it does                                                                  |
| ----------- | ------- | -------- | ----------------------------------------------------------------------------- |
| `enabled`   | `true`  | –        | Replace Pi's startup banner with the boxed header                             |
| `maxWidth`  | `88`    | –        | Widest the header box grows, in terminal cells                                |
| `pinBottom` | `false` | `false`  | Keep the composer at the bottom of the screen while the conversation is short |

<!-- /settings -->

- Pair with `quietStartup: true` (set here) to hide Pi's resource listing.

### turn-summary

`turn-summary/` (`index.ts`; `usage.ts` token accounting). After each run, a dim line above the composer: `12K in · 1.2K out · cache 80% · 4s · 3m ago`, shortened to fit. Clears when the next run starts; after an abort or on resume it shows only the age of the last user message.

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

Work Dock has two states: a collapsed one-line count below the composer, and an expanded roster. `process-dock` and `subagent-dock` publish providers through Pi events; see [the provider contract](COMPOSITION.md#work-dock-publish-live-rows).

### work-dock

`work-dock/index.ts`. Collects rows from published providers and shows counts like `󰚩 2 subagents ·  1 process` below the composer, using the same agent and process icons and theme colors as Quiet Transcript. Expanded rows begin with the colored icon and type name. Providers can choose an optional `icon` and theme `color`; status and selection keep their own styling. RPC clients get plain collapsed counts without icons or color.

- With the composer empty, **↓** or **←** opens the roster. Use **↑**/**↓** to select, **Enter** to inspect, and **x** to stop the selected item. You’ll see a toast if the item doesn’t support stopping. Pressing **↑** on the first row closes the roster and returns focus to the composer. **Esc**, `Ctrl+C`, and `Ctrl+D` also close the roster.
- Inspector keys: `Tab` (or `←`/`→`) switches Output / Details, `↑`/`↓`, `PageUp`/`PageDown`, `Ctrl+U`/`Ctrl+D`, `Home`/`End` scroll (scrolling up pauses following; `End` resumes), the tools-expand key (`app.tools.expand`, `Ctrl+O` by default) toggles the provider's view when offered, `Esc` goes back.
- Settings: `settings.json` → `workDock` (none set here). The `processes` keys configure `process-dock`; `processes.enabled` takes effect on `/reload`:

<!-- settings:workDock -->

| Key                   | Default | Set here | What it does                                                                         |
| --------------------- | ------- | -------- | ------------------------------------------------------------------------------------ |
| `maxRows`             | `5`     | –        | Most roster rows listed at once when expanded (also capped by terminal height)       |
| `processes.enabled`   | `true`  | –        | Publish `pi-processes` background processes to the dock and show their activity rows |
| `processes.maxRows`   | `3`     | –        | Most process rows in the activity widget                                             |
| `processes.tailLines` | `500`   | –        | Log lines the process inspector shows                                                |

<!-- /settings -->

### process-dock

`process-dock/index.ts`. Listens to `npm:@aliou/pi-processes` and publishes live rows with inspect and stop actions. The process activity widget shows the latest output line on the composer rail, even when Work Dock isn't loaded. Current and legacy process notifications use the same quiet renderer, even when `workDock.processes.enabled` is false.

- `processes.json` (next to the extensions) is pi-processes' settings file, edited by that package's `/ps:settings`: here `widget.showStatusWidget: false` and `widget.dockDefaultState: "closed"`.

### subagent-dock

`subagent-dock/index.ts`. Subscribes to live runs from `subagents` and adds inspectable, stoppable rows to Work Dock. Disable this bridge to hide just those rows; `/subagents`, the separate activity widget, and Goal's idle checks still use the subagent runtime.

### manual-skill-tool-policy

`manual-skill-tool-policy/index.ts`. A rule makes matching tool calls manual-only. Submit an allowed `/skill:<name>` while Pi is idle to grant up to `maxCalls` matching attempts in that request. Pasted skill text and extension messages do not grant calls, and child sessions cannot acquire grants. Codemode calls count toward the same budget as direct calls.

Set rules in user `settings.json`, not project settings. Use an exact tool name and, optionally, exact values for the argument fields you want to match. Unlisted fields can vary. Omit `args` to match every call to that tool. Overlapping or invalid rules block tool calls until the settings are fixed and Pi is reloaded.

The checked-in rule grants `/skill:review` one `subagent` call with `definition: "scope-reviewer"`. Calls to `delegate` are unaffected. Keep `disable-model-invocation: true` in a skill's front matter if it should also stay out of the model's skill list.

<!-- settings:manualSkillToolPolicy -->

| Key     | Default | Set here                                                                                                                | What it does                                                                |
| ------- | ------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `rules` | `[]`    | `[{"match":{"tool":"subagent","args":{"definition":"scope-reviewer"}},"allowFrom":{"skills":["review"],"maxCalls":1}}]` | Explicit skill grants for matching tool calls; read from user settings only |

<!-- /settings -->

### subagents

`subagents/index.ts` + modules (`tools.ts`, `run.ts`, `session.ts`, `registry.ts`, `status.ts`, `quiet.ts`, `saved.ts`, `activity-widget.ts`, `browser.ts`, `definitions.ts`, `config.ts`, `completion-notice.ts`, `supervisor-notice.ts`, `transcript-view.ts`, `prompt.md`, tests in `test/`). Delegates work to child subagent sessions and shows them in a live widget above the composer and in the Work Dock.

- Tools registered: `subagent`, `subagent_message`, `subagent_status`, `subagent_stop`, `subagent_reply`, `contact_supervisor`. Children get a subset (`contact_supervisor` for asking the parent; `subagent` only while below `maxDepth`). Children have built-in `bash` but do not load or share `pi-processes`.
- Native children do not load global or project extensions. Their independent HTTP/SSE transport bypasses process-global fetch and WebSocket hooks, including Billion Context's proxy interception. They have no Billion Context tools or history rewriting; Pi's built-in compaction remains available.
- Runs default to background at depths 1 and 2. Depth-1 subagents can delegate; depth-2 subagents have no delegation tools. Background child results return to their owning subagent after its current turn; the owner stays live until those children finish and it handles their results. Stopping the owner stops its descendants.
- Commands: `/subagents` browses runs and definitions (`←`/`→`/`Tab` switch tab, `↑`/`↓` select, `Enter` opens a run, `Esc` closes). Below the retained runs it lists transcripts saved by this session's earlier runs, which open read-only.
- Definitions: Markdown files with front matter (`name`, `description`, optional `model`, `thinking`, `deny`, `hidden`, `guarded`, `resumable`) in `~/.pi/agent/subagents/` and, in trusted projects, `<repo>/.pi/subagents/`. A built-in `delegate` subagent always exists. Duplicate names within one scope are dropped with a warning.
- `hidden: true` omits the definition from the model's subagent list. `guarded: true` requires manual policy approval for the launch's final arguments, even if the policy extension is unavailable. `resumable: false` prevents restarting a finished run by ID; it can still be inspected and, while live, stopped or steered.
- No-progress watchdog: reports a run once per quiet stretch. Nonempty assistant text, reasoning, and tool-argument deltas; tool starts, completions, new partial output, or changed progress values; and real phase transitions reset the timer. Repeated heartbeats, polling, and queued steers do not. Supervisor waits and scheduled retry backoff are not alerted. Background runs wake the supervisor; foreground runs surface a warning. A stalled nested child is reported once through its owning root run. The watchdog never auto-stops a run.
- Settings: `settings.json` → `subagents`:

<!-- settings:subagents -->

| Key                                  | Default     | Set here                                                                                                                                                                                              | What it does                                                                                                                                                                 |
| ------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultModel`                       | unset       | `"snowflake-chat/deepseek-v4-flash"`                                                                                                                                                                  | Model for subagents whose request and definition name none (`provider/model` or a unique model ID); the parent's model when unset                                            |
| `allowedModels`                      | `[]`        | `["snowflake-chat/deepseek-v4-flash","snowflake-gpt/openai-gpt-6-luna","snowflake-gpt-sub/openai-gpt-6.1-sol","snowflake-claude/claude-opus-5-6","snowflake-claude/claude-sonnet-5-6"]`               | Allowed subagent models as exact `provider/model` IDs. A non-empty list limits all launches and supplies the tool's model choices; empty means unrestricted by this setting. |
| `blockedModels`                      | `[]`        | `[{"model":"snowflake-gpt/openai-gpt-6.1-sol","message":"Its 400K window crosses Sol's 272K long-context pricing. Use snowflake-gpt-sub/openai-gpt-6.1-sol instead, even if the parent is on Sol."}]` | Models subagents may not run on; a launch naming one, or inheriting one from the parent, fails with the entry's message                                                      |
| `maxDepth`                           | `2`         | –                                                                                                                                                                                                     | Deepest nesting of subagents (1–2); the main session is depth 0                                                                                                              |
| `quietAfterSeconds`                  | `300`       | –                                                                                                                                                                                                     | Integer seconds without observable progress before reporting a run as quiet; 0 disables; maximum 2,147,483                                                                   |
| `maxLiveRuns`                        | `4`         | –                                                                                                                                                                                                     | Live child sessions across the session, including waiting and nested runs                                                                                                    |
| `maxRetainedRuns`                    | `20`        | –                                                                                                                                                                                                     | Finished runs kept for inspection and follow-up messages; older ones are dropped                                                                                             |
| `transcripts`                        | `"persist"` | –                                                                                                                                                                                                     | Where child sessions live: persisted beside the parent session's file, or in memory only (always in memory when the parent session is not saved)                             |
| `activityWidget.maxRuns`             | `3`         | –                                                                                                                                                                                                     | Most runs listed in the activity widget                                                                                                                                      |
| `activityWidget.outputLayout`        | `"off"`     | –                                                                                                                                                                                                     | Where live output from running subagents appears in the widget: stacked previews under each run, one inline line, or off                                                     |
| `activityWidget.stackedPreviewLines` | `3`         | –                                                                                                                                                                                                     | Preview rows per run in the stacked layout                                                                                                                                   |
| `activityWidget.contextThreshold`    | `70`        | –                                                                                                                                                                                                     | Context use, in percent, at which a run's row shows it                                                                                                                       |

<!-- /settings -->

- Transcript: completion (`subagents-complete`) and supervisor question/answer rows are custom messages/entries rendered as quiet notices by `completion-notice.ts` and `supervisor-notice.ts`. Child transcripts are separate and inspected with `/subagents` or the dock.
- Model selection: an explicit override takes precedence over the definition, then `defaultModel`, then the parent model. A non-empty `allowedModels` list limits the resolved model for every launch and supplies the optional `model` choices in the tool. `blockedModels` wins, even for models on the list. Omit `allowedModels` or set it to `[]` to keep the free-form model field.
- The choices are built at session startup, not refreshed from the model catalog between turns. After editing `subagents` in `settings.json`, run `/reload`.
- Child transcripts: with `transcripts: "persist"`, each child session is saved as `<parent session file without .jsonl>.subagents/<timestamp>_<run id>.jsonl`, named after the run's label and pointing back at the parent. `/resume` does not list them. They hold every message with its usage, stop reason, and errors, so a slow or failed run can be examined after it ends. A parent started without a session file keeps its children in memory.
- Activity widget rows: subagent, model, label, output tokens, context use once it reaches `activityWidget.contextThreshold`, elapsed time, and status. Narrow rows drop effort, model, tokens, context, and the subagent name in that order; elapsed time goes last because it is what shows a run is stuck. Waiting runs keep ticking each second.
- Usage: each run tracks turns, context use (`getContextUsage`), compactions, and provider retries. The inspector status line and `subagent_status` show them as `ctx 41% of 256K · compacted 1× · 2 retries`.
- Compaction: children use Pi's built-in auto-compaction. They load no user extensions, so the parent's context-management tools and hooks do not apply to them.
- Results: the parent receives the child's final message followed by one stats line, e.g. `[Claude Sonnet 5.5 · 14 turns · 3m 12s · ctx 41% of 256K · transcript: ~/.pi/agent/sessions/…/x.jsonl]`. A failed or stopped run also returns the latest reply it had written. `subagent_status` with `includeActions` lists the run's latest tool calls, one line each with ✓, ✗, or … for still running.
- `subagent_status` without `id` lists the caller's live runs as `<run id> · <label> · <state>`. A launch past `maxLiveRuns` fails with the occupying runs in the same format, and the `subagent` tool description states the limit.
- `subagent`, `subagent_message`, `subagent_status`, `subagent_stop` and `pr` declare an `outputSchema`, so codemode scripts get objects: `{ id, label, result? }` (`result` for foreground runs), `{ runs: { id, label, state }[] }` or `{ id, label, state, text }` for status, and `{ prs: { url, label, summary, state?, ci?, review?, title? }[] }` for `pr`. The model still reads the text.
- A run that shows `Thinking…` for minutes with no new output is waiting on the model. `subagent_status` with `includeOutput` shows its latest output and `includeActions` its latest tool calls; steer it with `subagent_message` or stop it with `subagent_stop`.
- `thinking` has no effect on models whose `models.json` entry sets `compat.supportsReasoningEffort: false`.
- Needs `quiet-transcript/api.ts`. Work Dock is optional. Disable subagents by deleting `subagents/`.
- Migrating from `agents`: close Pi and back up your Pi config and sessions. From the dotfiles root, run `node .pi/scripts/migrate-subagents.mjs --dry-run` to preview, then run it without `--dry-run` to move definitions and transcripts and update settings and saved entries. Add `--project <repo>` for each repo with `.pi/agents/` or project-level settings. If both old and new paths exist, the script reports the conflict without overwriting either.

## Review & files

### todo

`todo/` provides the `todo` tool and `/todos` command. The tool supports individual and atomic batch creation, dependency checks, status changes, ownership, metadata, filtering, and tombstones. Its task panel uses Composer Layout as an ordinary reference widget. Click the heading or press `Ctrl+Shift+T` to collapse it; completed tasks leave the panel on the next turn.

This is a local MIT fork of `@juicesharp/rpiv-todo` 2.16.0. It keeps the tool schema, response format, task IDs, and `rpiv-todo-state` session entries, so existing sessions and goal/Slack readers keep working. Settings live under `todo`; tool guidance is set here to track only work that benefits from a task list. [`todo/api.ts`](todo/api.ts) publishes session-scoped task snapshots; see [the event contract](COMPOSITION.md#todo-task-change-snapshots) and [source attribution](todo/README.md).

<!-- settings:todo -->

| Key                         | Default          | Set here                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | What it does                                                                               |
| --------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `maxWidgetLines`            | `12`             | –                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Maximum TODO content rows, including the heading and overflow summary; 0 hides the widget. |
| `collapseKey`               | `"ctrl+shift+t"` | –                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Collapse/expand key; off disables the shortcut. Reload after changing it.                  |
| `guidance.promptSnippet`    | unset            | `"Track tasks when explicitly requested or when dependencies, blockers, or coordination make a checklist useful."`                                                                                                                                                                                                                                                                                                                                                                                                                                                          | TODO tool prompt snippet; unset uses built-in guidance.                                    |
| `guidance.promptGuidelines` | unset            | `["Use `todo` only when the user asks for task tracking or the work has meaningful dependencies, blockers, or coordination to track. The number of steps alone is not a reason to use it.","Skip `todo` for routine installs, localized edits, follow-up tweaks, and their normal verification. Do not turn inspect, edit, and test into separate tasks for a small change.","When using `todo`, track meaningful milestones, mark work in progress when it starts, and mark it complete only after it is verified. Record blockers when they affect the remaining work."]` | TODO tool prompt guidelines; unset uses built-in guidance. Reload after changing them.     |

<!-- /settings -->

### goal

`goal/index.ts`. Start with `/goal <prompt>`. Pi saves the prompt verbatim, and the worker records an objective and ordered verification criteria through the `goal` tool. The tool stays declared throughout the session but rejects calls without an open goal. Goals follow the current session branch and survive compaction and resume without starting a turn.

At turn end, an open goal can trigger one automatic reminder and continuation, and only when no subagent or process is running. The reminder contains the saved goal, criteria, and open TODOs. If the goal is still open when the continuation ends, Pi settles with the goal open. Background notifications handle their own wake-ups. Goal mode does not poll or inject requirements into every model request. Aborted or failed turns are left stopped.

A completion proposal must cover every criterion exactly once; missing evidence can be stated honestly. Open TODOs block the proposal before preparing a judge request or spending review budget. Resolving the checklist is a prerequisite, not proof of completion. Regular user messages during an open goal are preserved as corrections; composer-queued messages count when released. Changes to an existing definition require confirmation. A standalone completion tool returns `terminate: true`, avoiding a wrap-up request.

**Optional judge.** Set `goal.judge.enabled` and `goal.judge.model` in settings. `goal.judge.reasoning` sets the reasoning effort (default `low`); supported levels depend on the model. There is no default model or fallback. The judge receives the saved request and corrections, the criteria, the proposal, and bounded excerpts of cited evidence. It can request excerpts of exact citations with `read_evidence` or finish with `submit_goal_verdict`. It cannot browse files or run shell commands.

Active goals sit above TODOs. Each judge review leaves its own line in the main transcript, such as **Goal · unverified · 1/2 · criterion 4**, even when tool output is collapsed. Use `Ctrl+O` (the default expand key) to see the full reason, model, usage, and submitted evidence. A failed or unverified review can send the worker back for one revision. The retry gets its own line, so the first verdict stays visible whether or not the retry passes. Spent review budget follows the goal across the session tree.

The judge appears as **Goal judge** in the normal Subagents widget and Work Dock, with its resolved model and live activity. Inspect its streamed transcript or stop it through the usual keyboard controls. The display does not start a child agent loop or add a model request. Results retain the verdict, usage/cost, packet size, and omitted evidence. User corrections invalidate an in-flight review.

Evidence references are `path:1-20` (also `path:L1-L20`), `diff:path` for tracked workspace changes against HEAD, `tool:<toolCallId>`, or `entry:<sessionEntryId>` for captured tool results on the current branch. To cite a file outside the workspace, use an absolute path, such as `/tmp/goal-tests.log:1-15`. The judge can request that excerpt or a narrower range; the initial review packet does not include the external file's contents. Cite only material suitable to send to the judge model. References are read as data, never run as commands. If the requirements and claims alone exceed the packet limit, completion is unverified without sending a judge request.

<!-- settings:goal -->

| Key                    | Default | Set here                            | What it does                                                                       |
| ---------------------- | ------- | ----------------------------------- | ---------------------------------------------------------------------------------- |
| `judge.enabled`        | `false` | `true`                              | Review valid completion proposals with the bundled goal judge (opt-in)             |
| `judge.model`          | `""`    | `"snowflake-gpt/openai-gpt-6-luna"` | Judge model: provider/model or a unique model ID; required when judging is enabled |
| `judge.reasoning`      | `"low"` | `"high"`                            | Judge reasoning effort; support depends on the configured model                    |
| `judge.maxPacketChars` | `24000` | –                                   | Maximum judge packet characters, including requirements, claims and evidence       |

<!-- /settings -->

### dashboard

`dashboard/index.ts` + modules (server, web UI, tests). Starts a loopback web dashboard for the current session: context usage, code and Markdown review with draft comments sent back to Pi, and previews of self-contained HTML visualizations. In code diffs, hovering an identifier previews its definition and `⌘`/`Ctrl`+click jumps to it (search-based, at the reviewed revision). Footer status `dashboard · <state> · Open ↗` links to Markdown (`dashboard.page` = `context`, `code` or `markdown` picks the page). Full usage in [dashboard/README.md](dashboard/README.md).

- Commands: `/dashboard` starts (or shows) the server; `url` prints the full URL (keep it private; it grants access); `stop` closes it.
- Settings: `settings.json` → `dashboard`. Diff and text choices made in the browser win over these defaults:

<!-- settings:dashboard -->

| Key                       | Default      | Set here | What it does                                                                                                           |
| ------------------------- | ------------ | -------- | ---------------------------------------------------------------------------------------------------------------------- |
| `page`                    | `"markdown"` | –        | Page the status link opens: `context`, `code`, or `markdown`                                                           |
| `visualizationsDirectory` | `""`         | –        | Visualization folder (absolute or relative to Pi’s working directory); empty uses the default `visualizations/` folder |
| `theme`                   | `"mocha"`    | –        | Interface theme: `mocha`, `graphite`, `paper`, or `system`                                                             |
| `markdownTheme`           | `"cursor"`   | –        | Markdown preview theme: `cursor`, `inherit`, `graphite`, `mocha`, or `paper`                                           |
| `diffMode`                | `"unified"`  | –        | Diff layout when the browser has no choice saved: `unified` or `split`                                                 |
| `wrapLines`               | `true`       | –        | Wrap long lines in diffs and Markdown when the browser has no choice saved                                             |
| `textSize`                | `"normal"`   | –        | Diff and Markdown text size when the browser has no choice saved                                                       |
| `pollMs`                  | `3000`       | –        | How often a visible review checks the worktree, and how often the page polls Pi while idle                             |
| `requestTimeoutMs`        | `15000`      | –        | Deadline for one dashboard request before it surfaces as an error                                                      |

<!-- /settings -->

- Setup: Pi 1.6.1+, Node 22.19+, Git; `npm run setup` in `.pi`; `gh` authenticated for PR review.
- Disable: delete `dashboard/`. The `pi-dashboard` footer status goes with it.

### session-files

`/changed` (or Ctrl+V) opens the current Git worktree in Neovim Diffview. Press `q` to return to Pi. Requires an idle Pi TUI, `nvim` on your PATH, and the `diffview.nvim` plugin. Use Alt+V to paste from the clipboard in Pi.

- Settings: `settings.json` → `changedFiles` (not set here):

<!-- settings:changedFiles -->

| Key       | Default | Set here | What it does        |
| --------- | ------- | -------- | ------------------- |
| `enabled` | `true`  | –        | Register `/changed` |

<!-- /settings -->

- Disable: set `changedFiles.enabled` to `false` or delete `session-files.ts`.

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

### environment-context

`environment-context/` (`reminder.ts` plus one provider per fact). Each provider injects a `<environment_context>` custom message before an agent run and after compaction, whenever its content differs from the last reminder of that type in the model’s context. When display is enabled, the transcript shows a one-row notice that expands to the injected text. Set `environmentContext.display` to `false` to hide new notices without changing what the model receives.

- Date (`date.ts`): the local date and timezone, and tells the model to run `date` in bash for the time. Shown as a `▸ date · <date> · <tz>` notice.
- Rex (`rex.ts`): whether `$REX_BLOCK` identifies a verified Rex pane, an unverified one, or none. Verification runs `rex whoami --json`. Nothing is injected when there is no `REX_BLOCK` and nothing was injected earlier. Shown as a `▸ rex · pane verified|pane unverified|no pane` notice.
- Settings: `settings.json` → `environmentContext`:

<!-- settings:environmentContext -->

| Key             | Default | Set here | What it does                                          |
| --------------- | ------- | -------- | ----------------------------------------------------- |
| `display`       | `true`  | `false`  | Show date and Rex reminders in the transcript         |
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

### billion-context (ACP)

`settings.json` pins `npm:billion-context@0.1.219` for context compression and the `compress` / `decompress` tools. Don't load it alongside `billion-context-pi`; the two integrations can compress the same request twice.

Keep an eye out for inflated context estimates, a footer showing several hundred percent, or replies that stop with `stopReason: "length"` after a tiny output budget. The standalone `billion-context-pi` 0.1.83 dropped timestamps from custom messages, which previously caused those symptoms ([issue #691](https://github.com/ranxianglei/billion-context-pi/issues/691)). An isolated test with `billion-context` 0.1.219 preserved the custom message's role, timestamp, and metadata. It did not reproduce the historical 16-token failure on Pi 1.6.1, whose estimator has changed, and did not test a long compressed session.

Existing `billion-context-pi` sidecars and the new package's SQLite store are separate; migration of old compression state has not been verified. Keep the session transcripts and sidecars, and test a copy before resuming a large compressed session. The review extension reads legacy sidecars, so its ACP details may be stale and won't show the new store's folds. The quiet-transcript nudge renderer still handles old entries but does not capture new proxy nudges.
