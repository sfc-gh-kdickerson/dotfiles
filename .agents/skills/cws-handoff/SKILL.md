---
name: cws-handoff
description: >-
  Stands up a new Snowflake cloud workspace and copies Cursor agent sessions
  plus tmux resurrect state from an old one. Covers moving the Pi Slack
  bridge if configured. Use when creating a new CWS, running sf ws create,
  migrating a cloud workspace, or copying Cursor CLI sessions / tmux
  resurrect to a new workspace.
---

# CWS handoff

Move from an old Cloud Workspace to a new one. Env comes from published
dev-config + `~/setup.sh`. Session blobs go through `cws-handoff`. Do not
use `sf ws create --from`. Do not rsync `$HOME`. Do not copy `auth.json`.

Script: `~/.local/bin/cws-handoff`. Install the work helpers from the dotfiles
checkout after Stow; the runtime `~/.local` tree is managed separately:

```sh
mkdir -p "$HOME/.local/bin"
for helper in cws-handoff sf-ai-token; do
  ln -s "$PWD/.local/bin/$helper" "$HOME/.local/bin/$helper"
done
```

See [reference.md](reference.md) for handoff details.

## Workflow

Copy this checklist:

```
- [ ] Preflight old box
- [ ] Create (no --from) if needed
- [ ] ~/setup.sh on the new box
- [ ] ~/.snowflake/connections.toml + config.toml, ~/.config/graphite/auth
- [ ] Stop agents on the old box
- [ ] cws-handoff OLD NEW
- [ ] Move the Pi Slack bridge if configured on OLD
- [ ] Copy Snow Review reviews if present on OLD
- [ ] leftovers + Rex host (or connect for tmux)
```

### 1. Preflight

`sf ws ls`. Default old workspace is the running one (b823 was the
source for the first live handoff; 1549 is the destination).

`cws-handoff --dry-run <old>` first. It checks declared repos, extra git
worktrees, and `/src` / `wt-*` checkouts from tmux `last`. **Stop** if any
row is `problem` (dirty, no upstream, or ahead of upstream). Do not create
the new workspace. Do not commit or push unless the user asks. Show the
paths and wait.

Without `--from`, uncommitted or unpushed work dies with the old volume.
`--force-dirty` is an explicit user override, not a default.

Confirm published `configs/kdickerson/cloud-workspaces/default/config.star`
declares the repos you need. A clean create is supposed to clone that
list, not whatever sits on the old disk. Verify dests after create;
personal GitHub repos have been skipped.

### 2. Create

If no destination exists, match the old box. `sf ws create` defaults are
`arm64` and `us-west-1`, not what b823 was:

```bash
sf ws create --arch amd64 --region us-west-2 --customization default
```

Wait until `sf ws list` shows RUNNING. Never pass `--from`. Do not parse
`sf ws show -o json` as a nested object (it is a category/key/value list).
Do not name a zsh variable `status`.

After RUNNING, check that `config.star` dests actually exist. Personal
repos (`~/dotfiles`, `~/.tmux/plugins/tpm`) have been skipped on a clean
create even when declared. Clone them yourself (`/home/repo/<name>` +
symlink, same layout as the old box) before setup.

### 3. Setup

Customization drops `~/setup.sh`; it does not run it. Non-TTY
`sf ws ssh <new> -c '~/setup.sh'` hangs on the trailing `exec zsh -l`.
Either use a TTY or:

```bash
ssh <new> 'sed "\$d" ~/setup.sh | sh'
```

It does home-manager, `git checkout work` + stow, cargo tools, TPM
`install_plugins`, MCP registration. `mdfried` and remote MCP servers
can fail; the rest should still finish.

Before copying, confirm on the new box:

- `~/dotfiles` exists and is on `work`
- `~/.tmux.conf` is a symlink into `dotfiles/.tmux.conf`
- `~/.tmux/plugins/tmux-resurrect` exists
- `~/.tmux/plugins/tmux-mem-cpu-load/tmux-mem-cpu-load` is a built
  binary, not just the cloned repo. TPM's cmake hook fails because
  cmake is not on PATH. The status-right resources pill
  (`scripts/tmux-mem-cpu-pills`) then exits 0 with no output. Build:

```bash
nix shell nixpkgs#cmake nixpkgs#gnumake --command \
  sh -c 'cd ~/.tmux/plugins/tmux-mem-cpu-load && cmake -DCMAKE_BUILD_TYPE=Release . && cmake --build .'
```

If you pushed commits after `sf ws create` started, `git pull --ff-only`
those remotes on the new box. The create clone is a snapshot.

`cws-handoff` copies `~/.snowflake/connections.toml`,
`~/.snowflake/config.toml`, and `~/.config/graphite/auth` (chmod 600).
Create may drop a stub connections.toml. Do not print these files. Do
not commit them. Do not copy `pats.txt` or `logs/` unless asked. If
you are not running the script yet, hop through a Mac temp file:

```bash
for f in .snowflake/connections.toml .snowflake/config.toml .config/graphite/auth; do
  scp OLD:~/$f /tmp/cws-secret
  ssh NEW "mkdir -p ~/$(dirname "$f")"
  scp /tmp/cws-secret NEW:~/$f
  ssh NEW "chmod 600 ~/$f"
  rm /tmp/cws-secret
done
```

### 4. Handoff

Tell the user to stop `agent` processes on the old box (live SQLite). Then:

```bash
cws-handoff <old> <new>
```

`--all-chats` copies the full chats tree. `--force` copies with agents still
running. `--force-dirty` copies despite dirty/unpushed git. The script
refuses a live copy without those flags. The skill does not pass them unless
the user asked.

Do not implement rsync yourself. The script hops through a Mac temp dir
because macOS openrsync cannot do remote-to-remote and rejects
`--info=stats1`. Do not copy `~/.config/cursor/auth.json`. If the new box
is logged out: `sfid -l cursor` on the Mac.

If the user says copy dirt instead of committing: do that **after** setup,
only the files they care about, then hash-compare against the old tree.
Skip `results/`, zips, `.venv`, watch logs, and huge mixed dirty trees
(ray-upgrade was 404 files). Restow after overlay. Setup/TPM will have
written different bytes for some of the same paths; a copy done before
setup drifts. The new checkout will also grow setup-only dirt (`.claude/`,
`mcp.json`, `cli-config.json`) — that is not a failed copy.

CWS-only **commits** that are not on Mac `origin/work`: push to a side
branch (`work-cws-<oldid>`). Do not force-push `origin/work`.

Remote shells are zsh. `====` is a glob. Use `ssh <ws> bash -s <<'EOF'`.

### 5. Move the Pi Slack bridge (if configured)

`cws-handoff` does not copy `~/.config/pi-slack/`. If `~/.config/pi-slack/.env`
exists on OLD, move it separately after setup and Stow. It contains
`SLACK_OWNER_USER_ID`, `SLACK_APP_ID`, `SLACK_BOT_TOKEN`, and `SLACK_APP_TOKEN`.
Reuse the existing Slack app; there is no need to reinstall it. Do not print the
file, add it to Git, or overwrite a different `.env` already on NEW.

Run from the Mac, replacing `OLD` and `NEW` with the SSH hosts:

```sh
ssh NEW 'umask 077; mkdir -p ~/.config/pi-slack && chmod 700 ~/.config/pi-slack &&
  test ! -e ~/.config/pi-slack/.env && test ! -L ~/.config/pi-slack/.env' &&
  scp -3 -p OLD:.config/pi-slack/.env NEW:.config/pi-slack/.env &&
  ssh NEW 'chmod 600 ~/.config/pi-slack/.env'
```

The directory and file must be owned by the destination user, and `.env` must
be a regular file, not a symlink. Never copy `bridge.sock`. To reuse Slack
threads for Pi sessions you are resuming with the same IDs, also copy the
matching `threads-*.json` file (mode `600`) after stopping the old bridge. It
maps session IDs to Slack threads; it does not contain the Pi sessions, which
`cws-handoff` does not transfer.

Stop and disable the old bridge **before** starting the new one. Two Socket
Mode connections for the same app can split incoming events.

```sh
ssh OLD 'systemctl --user disable --now pi-slack.service'
```

Once the old service is stopped, copy thread bindings if needed, then start NEW.
Check that linger is enabled on NEW so the service stays up after logout.

```sh
ssh NEW 'loginctl show-user "$USER" -p Linger'
ssh NEW 'systemctl --user daemon-reload && systemctl --user enable --now pi-slack.service'
ssh NEW 'journalctl --user-unit=pi-slack.service -n 20 --no-pager'
```

Once the new journal reports `Pi Slack: connected.`, run `/track` in Pi and check
that the session appears in Slack App Home. See the [Pi Slack setup guide](../../../.pi/agent/work-extensions/slack-track/README.md#set-up-the-slack-app)
for the Node requirement and troubleshooting.

### 6. Copy Snow Review reviews (if present)

`cws-handoff` does not copy `~/.local/share/snow-review/`. If it exists on OLD,
copy it after setup so in-progress reviews (viewed hunks, comments, pi's
walkthroughs and findings, pi sessions) carry over. Skip `review-ext/`; the app
rewrites it on start. Run from the Mac:

```sh
ssh NEW 'test ! -e ~/.local/share/snow-review' &&
  scp -3 -rp OLD:.local/share/snow-review NEW:.local/share/snow-review
```

The `snow-review-*` worktrees stay behind. On NEW, `snow-review status` shows
each review's worktree as missing; opening a review (or
`snow-review relink <pr>`) recreates it. Do not recreate them with `sf wt create`
by hand.

### 7. Leftovers

Print the script's leftover section. Recreate only the `/src/*` and `wt-*`
cwds that appear in tmux `last`. Do not copy `/src`. Do not recreate every
`sf wt` that happened to exist on the old box.

```bash
sf wt init
sf wt create <name> --repo <repo>   # no --branch
```

`sf wt create` may resume `kdickerson/*` (CWS `origin.fetch` already
tracks those). Other branches (`kaleb/…`) need an explicit fetch because
the clone only tracks `main` + `kdickerson-*`:

```bash
git fetch origin '+refs/heads/<branch>:refs/remotes/origin/<branch>'
git checkout -B <branch> FETCH_HEAD
```

`/home/repo/wt-*` are ordinary git worktrees of `/home/repo/snowml`, not
`sf wt`:

```bash
git -C /home/repo/snowml fetch origin '+refs/heads/<branch>:refs/remotes/origin/<branch>'
git -C /home/repo/snowml worktree add -b <branch> /home/repo/wt-<name> origin/<branch>
```

The script also copies each project's `.workspace-trusted` and MCP
approvals, sets up `rex.socket`, linger, and `rex-snapshot.service` on the
new box, and runs `cws-link use <new>` when the launchd job is installed.
Then point the Mac app's single `cws` Rex host at the new box (adding a
second host instead leaves a duplicate the app keeps re-adding):

```bash
rex hosts edit cws --endpoint ssh://kdickerson@<new>
cws-link status            # tunnel ready, facade active, ssh-agent forward working
```

`cws-link` (launchd) replaces typing `connect`: it keeps the Mac MCP tunnel
and the `sf` ssh session that forwards ssh-agent and dev-daemon up. Rex's own
ssh clears all forwards, so without it git over ssh fails on the box. If the
old box ran `rex-snapshot`, the new empty server restores its Rex sessions
(agents via `agent --resume`) within 15 seconds.

For tmux instead:

```bash
connect <new>
```

First tmux start loads the stowed conf. Continuum restores layout only.
Do not add `agent` to `@resurrect-processes` — that starts a fresh chat and
blocks the assistant hook.

Upstream assistant-resurrect's `lib-cursor-pid.sh` only matches the older
`agent --use-system-ca …/index.js` argv. Newer CLI builds run as
`agent …/cursor-agent/versions/<v>/index.js` and are missed;
`.cursor/hooks/agent-status.sh` has its own fallback, the plugin does not.
If the probe shows
`assistant_sessions` near-empty while agents are running, the `sessionStart`
hook never wrote sidecars (typical for processes started before TPM installed
the hook). Restart those agents once on the old box if you want
`assistant-sessions.json` filled; chats copy still lets `agent resume` work
without it.
