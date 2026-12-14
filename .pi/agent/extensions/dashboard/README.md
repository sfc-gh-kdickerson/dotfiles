# Pi Dashboard

Inspect context and cache usage, review Git changes or rendered Markdown, preview HTML visualizations, and send feedback to the connected Pi session.

## Start

Requires Pi 1.6.1+, Node 22.19+, and Git. Pull request reviews also require a recent `gh` CLI authenticated for the selected repository (`gh auth login`).

```sh
cd ~/dotfiles/.pi
npm run setup
```

Put this directory at `~/.pi/agent/extensions/dashboard` (a symlink works), then restart Pi or run `/reload`. Run `/dashboard` and click **Open ↗** in the terminal status. It opens Markdown by default; set `dashboard.page` in `settings.json` to `"context"`, `"code"`, or `"markdown"` to open a different page. Use the page header to switch between Context, Code, Markdown, and Visualizations. `/dashboard url` prints the same link. If your terminal does not support clickable links, run `/dashboard url` and open the full URL, including its `#` fragment. Keep the URL private: it grants access to the dashboard. An open tab reconnects at the same URL after `/clear` or `/new`; drafts, review messages, and content inspection reset. `/dashboard stop` closes the listener and clears the terminal status.

## Context

- **Current occupancy** is Pi’s estimate for the selected model, separate from the input/output usage reported by earlier requests.
- **Composition** groups estimated text tokens by role. It uses the latest context observed by the running dashboard, or reconstructs from the active branch if none was observed. The context hook is before provider conversion; it is not a snapshot of the provider’s final payload.
- **Turn timeline** distinguishes first requests from follow-ups and marks model selections, compactions, and cache-warm requests. Missing counters are unknown, not zero. Cache reads report past reuse, not a promise about the next request.
- **Cache diagnostics** shows Pi’s estimated uncached-input and cache-write costs. Timing signals group requests but don’t identify the cause of a miss. With ACP enabled, the dashboard shows configured thresholds and recent fold markers. Use `/acp` for the live input budget and Pi’s `acp_cache` tool for fold payback and cache reconciliation.
- **Inspect content** is off by default. Enabling it grants that browser tab access to up to 60 bounded text previews, including tool output. Images, thinking blocks, and tool arguments are excluded. Captured previews are memory-only; Stop and session lifecycle changes clear them. The usage endpoint never includes message text.

## Review

- **Worktree:** Pick the worktree Pi started in, a linked Git worktree, or a repository discovered under Pi’s working directory. The rescan button updates the list. Markdown can also use a non-Git working directory.
- **Find files:** Browse folders in **Tree** view or switch to **List**. Use **Files** to hide or show the side panel, and **Review** to collapse the Review to Pi panel; the toggle keeps the draft count visible. Each panel also has its own collapse button at the top, which stays in view while you scroll; a hidden panel leaves a small tab on its edge of the page to bring it back. **Find file** (`Ctrl`/`⌘` + `K` or `/`) searches changed files or Markdown documents in the current worktree and still works with the panel hidden. Type an abbreviation or parts of the path; use the arrow keys and Enter to open a result.
- **Code:** Choose unstaged changes (including untracked files), enter a commit ref, or review the open GitHub pull request for the selected worktree’s branch. View unified or split diffs. Select an old or new line, or Shift-click a second line for a range. If the initial preview skips hunks, use **Load diff** on a file to review its full patch from the same snapshot. Files above 24,000 diff lines or 2 MiB of patch text still need Git or GitHub.
- **Definitions:** Hover an identifier in a code diff to preview its definition: the declaration line, any comment just above it, and its `file:line`. `⌘`+click (macOS) or `Ctrl`+click goes there. One match opens directly; several open a picker ordered by the same file, files in this review, nearby folders, then other languages. A line the diff shows scrolls into view and flashes; anything else opens read-only in a panel at the same revision, up to 400 lines around it, where hover and click work again. Plain clicks and text selection are unchanged.
  - Lookups run one `git grep` with per-language definition patterns for Python, TypeScript/JavaScript, Java, Kotlin, Scala, Go, Rust, C/C++, Ruby, Swift, Lua, and shell. There is no language server, so dynamic, generated, or macro-built definitions can be missed, and same-named symbols in unrelated scopes can show up. Assignment-style matches (`name = …`) only count when the language has no keyword definition (`def`, `function`, `class`, …).
  - The search reads the revision under review: the commit, the pull request's head commit, or, for unstaged changes, the working tree with untracked files that aren't ignored. A pull request head that isn't in the local repository (an unfetched fork, say) shows "Definition lookup is unavailable for this revision"; nothing is fetched. Only files below the selected worktree folder are searched, and symbolic links aren't followed.
  - Up to 50 results; lines over 2,000 characters (minified code) are skipped, and the panel opens files up to 1 MiB. Identifiers inside comments and strings, and language keywords, aren't looked up.
- **Markdown:** **Changed** lists modified, staged, and untracked Markdown in Git; **Recent** lists other documents you opened in this browser. Select a passage across up to eight adjacent blocks, or click **+** to comment on one block or table row. **Undo** restores the last removed drafts. Code fences are syntax-highlighted when the language is recognized. Supported Mermaid fences render as local images; unsupported or oversized diagrams stay as source. **Source** shows the Markdown as written. Pi’s answers render as Markdown in **View conversation**. The page URL records the worktree and open document (`?<folder>&ws=<worktree>&md=<path>`), so a reload or copied link reopens it.
- **Wrap lines:** On by default in both diff layouts, Markdown source, and rendered code blocks. Uncheck it to scroll long lines horizontally.
- **Text size:** Choose **Small**, **Default**, **Large**, or **Extra large** for diffs and Markdown (rendered and source). The browser remembers text size and line wrapping for the current review URL.
- **Ask Pi** sends a question immediately or queues it if Pi is busy. **Submit review** stays at the bottom right as you scroll, even when the review panel is hidden. It collects the target’s drafts and an optional overall note into one message. Replies appear under **View conversation** and in the terminal. Nothing is posted to GitHub. In the terminal transcript, each message is drawn as a compact `review` notice (target, comment count, note preview; Ctrl+O expands the comments and quoted excerpts) instead of raw JSON; the model still receives the full prompt. The notice uses `transcript.ts`, so it needs Pi's native transcript hook (`native-transcript/insertion.ts`).
- Unstaged changes and Markdown update on their own every few seconds while the tab is visible; commits and PRs update when Pi finishes a message. Updates wait while you have text selected or a dialog open. Reopening a view, or switching back from Context, shows its last snapshot at once and then checks it against the worktree. **Refresh** loads a fresh snapshot right away. If an anchor changed, reattach it to a new excerpt or remove the draft. Drafts survive a browser reload or close and last until the review server stops or the Pi session ends.

The server listens on loopback only. Each working directory gets the same port every time (in the 30000–32767 range, moving to the next free one if it is taken), so a port forward to it only needs setting up once; the `#` token still changes on every start. If a port forwarder such as Rex opens the review on a different localhost port, keep the original `#` fragment in the forwarded URL. Connections stay open and idle ones are never closed, so a forwarder never reuses a socket the server has dropped and repeat requests skip the cost of opening a new tunneled connection. Every request has a 15-second deadline; reads retry once, and anything still stalled shows an error instead of loading forever. The browser reads review data and saves drafts; only Pi, acting on your submitted instructions, can edit project files. Binary files and large or unavailable patches are labeled rather than rendered. Markdown images that point to files inside the worktree (PNG, JPEG, GIF, WebP, SVG, AVIF; up to 4 MB each and 12 MB per document) are embedded in the page. Remote, missing, or oversized images show their alt text.

## Visualizations

Open **Visualizations** in the browser dashboard, then pick a file to preview it. Wide pages scale down to fit the preview. Use **Files** to hide or show the sidebar. The list shows `.html` files directly inside the repository’s top-level `visualizations/` directory. Outside Git, it looks for `visualizations/` under Pi’s working directory. Click **Refresh** after adding or editing a file.

Set `dashboard.visualizationsDirectory` in `settings.json` to use another directory. Use an absolute path for a collection shared across sessions, or a path relative to Pi’s working directory for a project-specific collection.

Use self-contained UTF-8 HTML files up to 2 MiB. Inline CSS and JavaScript run inside the preview; linked files and network resources don’t load, and scripts cannot access the dashboard page or its token.

## Appearance

The review interface defaults to **Catppuccin Mocha**. Markdown previews default to **Cursor Light Modern**, with a white page, neutral grays, and blue links. Use the sun icon to choose either theme independently, or select **Match UI** for Markdown. Choices, the file view, and panel visibility are remembered in the browser for the current review URL. New review servers start with your Pi defaults.

Set defaults in Pi’s `settings.json`, for example:

```json
{
  "dashboard": {
    "theme": "mocha",
    "markdownTheme": "paper"
  }
}
```

- `theme`: `mocha` (default), `graphite`, `paper`, or `system`.
- `markdownTheme`: `cursor` (default), `inherit`, `graphite`, `mocha`, or `paper`.
- `diffMode`: `unified` (default) or `split`. A choice saved in the browser wins.
- `wrapLines`: `true` by default. A choice saved in the browser wins.
- `textSize`: `normal` (default), `small`, `large`, or `extra-large`. A choice saved in the browser wins.
- `pollMs`: `3000`. How often a visible review checks the worktree and how often the page polls Pi while idle. While Pi is working on a message the page polls at `1000`, or at `pollMs` when that is shorter.
- `requestTimeoutMs`: `15000`. The deadline for one dashboard request.

## Checks

```sh
cd ~/dotfiles/.pi
npm ci
npm test --workspace pi-dashboard
```

Tests use local Git repositories and an offline `gh` fixture.
