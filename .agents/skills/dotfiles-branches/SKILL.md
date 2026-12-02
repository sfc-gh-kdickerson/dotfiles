---
name: dotfiles-branches
description: >-
  Keep the dotfiles repo's two branches straight: main holds generic config,
  work is main plus one commit of work-only integrations, rebased on main.
  Use for any commit, push, cherry-pick, or rebase in ~/repo/dotfiles
  (/home/repo/dotfiles), when deciding whether a dotfiles change is generic or
  work-specific, when asked to "update main", "push this to main", "put this on
  work", "rebase work", or after editing Pi extensions, skills, shell, tmux,
  Neovim, Rex, or other configs in that repo. Main must never get work content.
---

# Dotfiles branches

`main` is the public, generic config. `work` is `main` plus one commit,
`Dotfiles: layer work integrations over the generic config`, that adds the
Snowflake and CWS pieces. Every machine checks out `work`. Changes reach `main`
first, then `work` is rebased onto it.

```mermaid
graph LR
  M[origin/main<br/>generic] --> W[origin/work<br/>main + 1 work commit]
  C[generic change] -->|cherry-pick, check-main, push| M
  K[work change] -->|fixup into the work commit| W
```

A work leak on `main` is the one mistake that is hard to take back: `main` is
pushed to GitHub and history there is not rewritten. When unsure, treat a change
as work-only and ask. Read every change headed for main yourself; the guard
script below backs that review up and never replaces it.

## Decide where a change goes

It goes on **work** if any part of it names or needs:

- Snowflake, CWS, snowbox, `sf`/`sfid`, SnowCI, Jenkins hosts, Artifactory, AI
  Gateway, Glean, Natoma, Snowhouse, Jira, internal hostnames or repos
- work MCP servers, models, tokens, credentials, accounts, or calendars
- teammates, the work GitHub account, or work-only apps (cafe, prisma,
  GlobalProtect, FirstPass)

Everything else goes on **main**: generic behavior, refactors, bug fixes,
settings schemas, tests, docs.

A change with both parts is split. The generic code goes on main with an
optional hook or setting; the work values go on work. Pi extensions read their
work values from `settings.json`, so extension code is always main.

### Where work plugs in

Main loads these only when the file exists, and work provides them:

| Main loads (if present) | Work file |
|---|---|
| `.zshrc.d/startup-env`, `startup-login`, `startup-path` (from `.zshenv`, `.zprofile`, `.zshrc`) | CWS shell startup, `sf` wrapper, PATH |
| `.zshrc.d/*.sh` | `cws*.sh`, `sf-shell.sh`, `opencode-token.sh`, `snowci.sh` |
| `~/.config/tmux/local.conf` | projects key, clipboard, CWS pill |
| Rex `picker_local.lua` | snowbox bindings and session labels |
| tmux-picker plugins dir | `snowbox.lua` |
| Neovim `kaleb.python_toolchain`, `kaleb.lualine_extra`, `kaleb.yaml_schemas` | GS Python toolchain, Metals, schemas |
| SketchyBar `events.local.sh` | calendar name |

New work behavior should follow the same pattern: add a hook on main, add the
file on work. Don't edit a generic file on work when a hook can do it.

Work edits these shared files in place, because they have no include mechanism.
Treat every hunk in them as suspect when it is headed for main:

- `.config/aerospace/aerospace.toml`
- `.config/opencode/opencode.jsonc`
- `.gitignore`
- `.pi/agent/AGENTS.md`, `.pi/agent/settings.json`, `.pi/agent/extensions/README.md`

`git log --format= --name-status origin/main..origin/work` lists exactly what
work adds (`A`) and edits (`M`).

## Land a generic change on main

Changes are usually made and tested in the `work` checkout. Commit the generic
part on its own; never mix it with a work hunk in one commit.

```bash
cd /home/repo/dotfiles
git add -p        # only the generic hunks; never `git add -A` across shared files
git commit -m "Pi: <what changed>"
git fetch origin

git worktree add /tmp/gw/main origin/main -b main-update
cd /tmp/gw/main
git cherry-pick <commit>     # one or more generic commits
```

Then, in the main worktree:

1. Review every line yourself before running anything else. Read the full
   diff and the commit messages, not a summary or a stat:

   ```bash
   git log --format='%h %B' origin/main..HEAD
   git diff origin/main HEAD
   ```

   For each hunk, ask whether it would make sense to someone with no access to
   Snowflake. The guard script only knows a word list. It can't see work content
   that uses none of those words:

   - model IDs, provider names, endpoints, internal URLs, hostnames, IPs, ports
   - paths that only exist on work machines (`/home/repo/...` checkouts, CWS
     mounts) and work repo names
   - people, teams, channels, calendars, accounts, org or project names
   - tokens, credential helpers, MCP server names, auth flows
   - defaults, examples, comments, test fixtures, and README text that describe
     a work setup, including a generic-looking default tuned for work
   - behavior that only makes sense with work tooling, even when the code names
     none of it

   If a hunk is in doubt, it goes on work, or you ask. Say what you reviewed in
   your report: the files, and anything you moved or rewrote.
2. Run the guard as a second check. It must print `✓`, but a pass doesn't make
   the change safe; it only means none of the known words turned up:

   ```bash
   /home/repo/dotfiles/.agents/skills/dotfiles-branches/scripts/check-main HEAD
   ```

   It fails on work terms anywhere in the tree, on lines or commit messages the
   change adds, on files that only work has, and if the candidate contains
   `work`'s commits. It also lists shared files the change touches; read those
   hunks again. A failure means fix the commit, not the script. Only widen its
   patterns, never loosen them to get a pass.
3. Run the checks for what changed. For Pi extensions:

   ```bash
   cd .pi && ln -s /home/repo/dotfiles/.pi/node_modules node_modules
   npm run -s typecheck && npm test && npm run -s docs:check
   rm node_modules
   ```

   `codemode-view`, `md-viewer`, `review`, and `shell-guard` keep their own
   gitignored `node_modules`. A fresh worktree lacks them, so type and test
   failures there can be spurious. Symlink those too, or confirm the same code
   passes in the work checkout (`git diff origin/main origin/work -- '*.ts'`
   should be empty).
4. Push main as a fast-forward. Never force-push main.

   ```bash
   git push origin main-update:main
   ```

Clean up and rebase work:

```bash
cd /home/repo/dotfiles
git worktree remove /tmp/gw/main && git branch -D main-update
git fetch origin && git rebase origin/main   # drops the cherry-picked duplicates
git log --oneline origin/main..              # should be the work commit (plus any WIP fixups)
git push --force-with-lease origin work
```

If the rebase conflicts in a shared file, keep main's generic side and reapply
the work values. A conflict in a generated settings table in
`.pi/agent/extensions/README.md` is resolved by `cd .pi && npm run docs`.

## Land a work-only change

Fold it into the work commit so `work` stays main plus one commit:

```bash
git add <work files>
git commit --fixup=<work commit>
git rebase -i --autosquash origin/main
git push --force-with-lease origin work
```

## After either push

- Restow in the checkout: `cd /home/repo/dotfiles && stow --restow --target="$HOME" .`.
  `.local` is not stowed. Link `cws-handoff` and `sf-ai-token` by hand (see the
  cws-handoff skill).
- After Pi extension changes, `/reload` in Pi.
- Other machines need `git pull --rebase` on `work` (it was force-pushed), then a restow.

## Never

- `git push origin work:main`, merging `work` into `main`, or rebasing `main`
  onto `work`
- cherry-picking a commit that touches work-only files or work hunks of shared files
- pushing main while `check-main` fails, or because it passed without reading the diff yourself
- force-pushing `main`
- committing on `main` from the work checkout; build main in a worktree from `origin/main`
