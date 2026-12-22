-- Familiar tmux controls, based on ~/.tmux.conf.
-- Appearance is configured in Rex Settings, separately from this file.
local prefix = "ctrl+space>"
local function bind(key, action, args)
  rex.bind(prefix .. key, action, args)
end

bind("ctrl+space", "pane.send_key", { key = "ctrl+space" })

-- Rex has no last-session action. Track visits through our session shortcuts.
-- History belongs to each app client and starts fresh after config reloads.
local session_history = {}
local function remember_session(ctx, session_id)
  local client = ctx.client_id or "local"
  local history = session_history[client] or {}
  session_history[client] = history
  session_id = session_id or ctx.session_id
  if not session_id then return history end
  for index = #history, 1, -1 do
    if history[index] == session_id then table.remove(history, index) end
  end
  table.insert(history, 1, session_id)
  return history
end

local function available_sessions(ctx)
  local sessions, seen = {}, {}
  local function include(result, server)
    for _, session in ipairs(result and result.sessions or {}) do
      if not seen[session.session_id] then
        session.server = server
        table.insert(sessions, session)
        seen[session.session_id] = #sessions
      end
    end
  end

  local current = rex.call("session.list", {})
  if ctx.server then
    -- Rex routes rex.call to the active remote host. Use the local socket
    -- explicitly to include this Mac, which rex.servers() does not list.
    local home = assert(os.getenv("HOME"))
    local cli = home .. "/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"
    local result = rex.exec({ cli, "--autostart=false", "--server",
      home .. "/Library/Application Support/rex/server.sock", "ls", "--json" },
      { timeout = 2 })
    if result and result.ok then include(rex.json.decode(result.stdout)) end
  else
    include(current)
  end
  for _, server in ipairs(rex.servers()) do
    if server == ctx.server then
      include(current, server)
    else
      include(rex.server(server).call("session.list", {}), server)
    end
  end
  return sessions, seen
end

-- session.select is restricted to the current host in this Rex build.
-- Native cycling follows the app's host/session order across machines.
local function go_to_session(ctx, sessions, available, target)
  local from, to = available[ctx.session_id], available[target]
  if not from or not to then return end
  local steps = (to - from) % #sessions
  local direction = "next"
  if steps > #sessions / 2 then
    direction, steps = "previous", #sessions - steps
  end
  for _ = 1, steps do rex.client.queue("session." .. direction) end
end

rex.action{
  name = "change_session",
  title = "Change Session (Remember Previous)",
  run = function(ctx)
    remember_session(ctx)
    rex.client.queue("session.switch")
  end,
}
rex.action{
  name = "cycle_session",
  title = "Cycle Session (Remember Previous)",
  args = { direction = "string" },
  run = function(ctx, args)
    remember_session(ctx)
    rex.client.queue("session." .. args.direction)
  end,
}
rex.action{
  name = "last_session",
  title = "Last Session",
  run = function(ctx)
    local history = remember_session(ctx)
    local sessions, available = available_sessions(ctx)
    local target
    for index = 2, #history do
      if available[history[index]] then target = history[index]; break end
    end
    -- With two sessions across all hosts, the other is the only destination.
    if not target and #sessions == 2 then
      for _, session in ipairs(sessions) do
        if session.session_id ~= ctx.session_id then target = session.session_id end
      end
    end
    if target then go_to_session(ctx, sessions, available, target) end
  end,
}

-- Windows in tmux are tabs in Rex; both count from 1 here. tab-numbers.lua
-- labels the tabs "1", "2: name", ... as tmux does.
local has_numbers, numbers_error = pcall(require, "tab-numbers")
if not has_numbers then rex.log("error", "tab-numbers: " .. tostring(numbers_error)) end
bind("c", "client.tab.new")
bind("n", "client.tab.next")
bind("ctrl+n", "client.tab.next")
bind("ctrl+p", "client.tab.previous")
for index = 1, 9 do
  bind(tostring(index), "client.tab.goto", { index = index })
end
bind(",", "client.tab.rename")
bind("shift+4", "session.rename") -- $
rex.bind("cmd+k", "change_session")
bind("l", "last_session")
bind("shift+9", "cycle_session", { direction = "previous" }) -- (
bind("shift+0", "cycle_session", { direction = "next" })     -- )
bind("d", "client.window.close") -- Server keeps the session running.

-- Rex's native splits inherit the source terminal's working directory.
bind("shift+5", "pane.split", { direction = "right" }) -- %
bind("shift+'", "pane.split", { direction = "down" })  -- "
bind("z", "pane.zoom")
bind("x", "client.close") -- Also closes a tab when it has only one pane.
bind("shift+x", "client.tab.close")

bind("h", "pane.focus", { direction = "left" })
bind("j", "pane.focus", { direction = "down" })
bind("k", "pane.focus", { direction = "up" })

-- Direct navigation, like vim-tmux-navigator's root-table bindings.
-- Let editors, fzf, and nested tmux keep their own navigation keys.
rex.action{
  name = "navigate_pane",
  title = "Navigate Pane (Editor Aware)",
  args = { key = "string", direction = "string" },
  run = function(ctx, args)
    local process = rex.block.call("com.superlogical.terminal", "process", {})
    local foreground = process and process.foreground
    local name = foreground and foreground.name or ""
    name = name:lower():match("([^/]+)$") or ""
    local is_editor = name == "nvim" or name == "vim" or name == "view"
      or name == "vi" or name == "gvim" or name == "vimdiff"
      or name == "nvimdiff" or name == "fzf"
    local is_multiplexer = name == "tmux" or name == "tmate" or name:match("^tmux:")
    if not foreground or is_editor or is_multiplexer then
      rex.client.queue("pane.send_key", { key = args.key })
    else
      rex.client.queue("pane.focus", { direction = args.direction })
    end
  end,
}
for key, direction in pairs({ h = "left", j = "down", k = "up", l = "right" }) do
  rex.bind("ctrl+" .. key, "navigate_pane", {
    key = "ctrl+" .. key,
    direction = direction,
  })
end

for _, direction in ipairs({ "left", "down", "up", "right" }) do
  bind(direction, "pane.focus", { direction = direction })
  -- Rex uses percent of the split, rather than tmux's number of cells.
  -- Each resize requires the prefix; Rex has no tmux repeat-time timer.
  bind("ctrl+" .. direction, "pane.resize", {
    direction = direction,
    amount = 5,
  })
end
bind("ctrl+l", "pane.send_key", { key = "ctrl+l" })
bind("shift+r", "client.config.reload") -- R, as in your running tmux.
bind("shift+;", "client.palette.toggle") -- : opens the command palette.
bind("shift+/", "client.palette.toggle") -- ? shows available Rex commands.

-- Ghostty input customizations: delete a word, and send a literal newline.
rex.bind("alt+backspace", "com.superlogical.terminal.write", { data = "\27\127" })
rex.bind("shift+enter", "com.superlogical.terminal.write", { data = "\n" })

-- A persistent scratch shell per window, shown as a centered floating pane.
-- Hiding minimizes its floating layer: the shell keeps running and the tiled
-- layout is never touched, so toggling doesn't reflow (or flicker) the window.
local popup_bounds = { 0.15, 0.15, 0.70, 0.70 } -- x, y, width, height
local popup_return = {}
local popup_label = "scratch"
-- Labels from older versions of this action: "rex-scratch-popup", optionally
-- followed by ":<window_id>". They are renamed to popup_label when found.
local function legacy_popup_label(label)
  return label == "rex-scratch-popup" or (label or ""):find("^rex%-scratch%-popup:") ~= nil
end
rex.action{
  name = "toggle_popup",
  title = "Toggle Scratch Popup",
  run = function(ctx)
    local view = assert(rex.session.view{})
    local window_id = view.active_window_id
    local blocks = assert(rex.session.list_blocks{}).blocks or {}
    for _, block in ipairs(blocks) do
      -- Pass Ctrl+P through when the picker owns the focused pane.
      if block.block_id == ctx.block_id and block.label == "rex-picker-popup" then
        assert(rex.call("com.superlogical.terminal.write", {
          session_id = ctx.session_id, block_id = block.block_id, args = { data = "\16" },
        }))
        return
      end
    end

    -- The popup's floating layer in this window, if it has one.
    local layer, popup_id
    for _, window in ipairs(view.windows) do
      if window.window_id == window_id then
        for _, candidate in ipairs(window.layers or {}) do
          for _, block in ipairs(candidate.kind == "floating" and candidate.blocks or {}) do
            if block.label == popup_label or legacy_popup_label(block.label) then
              layer, popup_id = candidate, block.block_id
              if block.label ~= popup_label then
                assert(rex.session.set_block_label{ block_id = popup_id, label = popup_label })
              end
            end
          end
        end
      end
    end

    if layer then
      if ctx.block_id == popup_id and layer.state ~= "minimized" then
        assert(rex.session.set_layer_state{ layer_id = layer.layer_id, state = "minimized" })
        -- Minimizing already refocuses; prefer the pane the popup was opened from.
        if popup_return[window_id] then
          rex.session.focus_block{ block_id = popup_return[window_id] }
        end
      else
        popup_return[window_id] = ctx.block_id
        assert(rex.session.set_layer_state{ layer_id = layer.layer_id, state = "normal", focus = true })
      end
      return
    end

    -- Migrate a popup that an older version of this action detached: reattaching
    -- goes through a split before it can float (once; it stays a layer after).
    local detached
    for _, block in ipairs(blocks) do
      if block.placement ~= "placed" and legacy_popup_label(block.label)
        and (block.window_id == window_id or block.label == "rex-scratch-popup"
          or block.label == "rex-scratch-popup:" .. window_id) then
        detached = block
        break
      end
    end
    if detached then
      popup_return[window_id] = ctx.block_id
      assert(rex.session.set_block_label{ block_id = detached.block_id, label = popup_label })
      assert(rex.session.move_block{ block_id = detached.block_id, anchor_block_id = ctx.block_id })
      assert(rex.session.float_block{ block_id = detached.block_id, bounds = popup_bounds })
      assert(rex.session.focus_block{ block_id = detached.block_id })
      return
    end

    popup_return[window_id] = ctx.block_id
    local process = rex.block.call("com.superlogical.terminal", "process", {})
    local source = process and (process.foreground or process.child)
    local options = {}
    if source and source.cwd then options.cwd = source.cwd end
    assert(rex.session.new_layer{
      window_id = window_id,
      bounds = popup_bounds,
      focus = true,
      layout = { block = {
        flavor = "com.superlogical.terminal.shell",
        label = popup_label,
        options = options,
      } },
    })
  end,
}
rex.bind("ctrl+p", "toggle_popup")

-- tmux-picker's views through ~/scripts/rex-picker, run on the host of the focused
-- session in a floating terminal that closes after a pick or Esc.
local picker_bounds = { 0.15, 0.10, 0.70, 0.80 }
local picker_label = "rex-picker-popup"
-- The control bytes fzf binds to each view's switch key.
local picker_view_keys = { agents = "\5", sessions = "\20", zoxide = "\24" }
local picker_launch = [[
picker="$HOME/scripts/rex-picker"
if [ -x "$picker" ]; then exec "$picker" "$1"; fi
echo "rex-picker is not installed on this host"; sleep 2
]]
rex.action{
  name = "picker_popup",
  title = "Open Picker Popup",
  args = { view = "string" },
  run = function(ctx, args)
    local view = assert(rex.session.view{})
    for _, window in ipairs(view.windows) do
      if window.window_id == view.active_window_id and window.zoomed_block_id then
        assert(rex.session.zoom_block{ block_id = window.zoomed_block_id, zoom = false })
      end
    end
    assert(rex.session.new_layer{
      window_id = view.active_window_id,
      bounds = picker_bounds,
      focus = true,
      layout = { block = {
        flavor = "com.superlogical.terminal.shell",
        label = picker_label,
        options = {
          command = { "/bin/sh", "-c", picker_launch, "rex-picker", args.view or "agents" },
          shell = "none",
          exit = { on_completion = true },
        },
      } },
    })
  end,
}
-- The native picker, without fzf: rex.ui.pick shows on the app, while the rows come
-- from ~/scripts/rex-picker on the session's host. Actions run on the server that
-- holds the session, which for a remote host is a call through ctx.server, so
-- pick_items and pick_apply run there and pick_view asks them.
local picker_titles = { agents = "Agents", sessions = "Sessions" }
local picker_run = [[
set -u
picker="$HOME/scripts/rex-picker"
[ -x "$picker" ] || { echo "rex-picker is not installed on this host" >&2; exit 1; }
if [ "$1" = items ]; then exec "$picker" items "$2"; fi
# The optional action context follows the target; other commands keep their ABI.
verb="$1" first="$2" session="$3" client="$4" second="$5"
if [ "$verb" = action ]; then
  set -- "$verb" "$first" "$second" "${6:-session}" "${7:-sessions}"
else
  set -- "$verb" "$first" "$second"
fi
# Let a slow picker command finish after the call gives up on it.
out="$(mktemp)"
REX_SESSION="$session" REX_PICKER_CLIENT="$client" nohup "$picker" "$@" >"$out" 2>&1 </dev/null &
pid=$!
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 80 ]; do sleep 0.1; i=$((i + 1)); done
if kill -0 "$pid" 2>/dev/null; then rm -f "$out"; exit 0; fi
wait "$pid" || { rc=$?; cat "$out" >&2; rm -f "$out"; exit "$rc"; }
rm -f "$out"
]]

local function picker_exec(ctx, ...)
  local command = { "/bin/sh", "-c", picker_run, "rex-picker", ... }
  return rex.exec(command, { timeout = 9 })
end

rex.action{
  name = "pick_items",
  title = "Picker Items",
  args = { view = "string" },
  run = function(ctx, args)
    local result = picker_exec(ctx, "items", args.view)
    if result and result.ok then return { items = rex.json.decode(result.stdout) } end
    return { error = (result and result.stderr ~= "" and result.stderr) or "rex-picker items failed" }
  end,
}
rex.action{
  name = "pick_apply",
  title = "Picker Apply",
  args = { command = "string", first = "string", second = "string", kind = "string", view = "string" },
  run = function(ctx, args)
    local result = picker_exec(ctx, args.command, args.first, ctx.session_id or "", ctx.client_id or "",
      args.second, args.kind, args.view)
    if result and result.ok then return {} end
    return { error = (result and result.stderr ~= "" and result.stderr) or "rex-picker failed" }
  end,
}

local function on_session_host(ctx, name, args)
  if name == "pick_apply" then
    args.kind = args.kind or "session"
    args.view = args.view or "sessions"
  end
  local call = { action = name, session_id = ctx.session_id, args = args }
  local reply, err
  if ctx.server then
    reply, err = rex.server(ctx.server).call("client.action", call)
  else
    reply, err = rex.call("client.action", call)
  end
  if not reply then return nil, err end
  local result = reply.result or {}
  return result, result.error
end

-- Find checkout roots on the session host. Emit the launch path and physical
-- root separately so aliases don't create duplicate choices.
local git_review_scan = [[
physical_dir() ( CDPATH= cd -P "$1" 2>/dev/null && pwd -P )
checkout_root() (
  root=$(git -C "$1" rev-parse --show-toplevel 2>/dev/null) || exit 1
  physical_dir "$root"
)
cwd=$1
command -v git >/dev/null || exit 1
if root=$(checkout_root "$cwd"); then
  printf '%s\000%s\000' "$cwd" "$root"
fi
base=${cwd%/}
for path in "$base"/* "$base"/.[!.]* "$base"/..?*; do
  [ -d "$path" ] && [ -e "$path/.git" ] || continue
  root=$(checkout_root "$path") || continue
  [ "$root" = "$(physical_dir "$path")" ] || continue
  printf '%s\000%s\000' "$path" "$root"
done
]]

local function git_review_worktrees(cwd)
  local result = rex.exec({ "/bin/sh", "-c", git_review_scan, "git-review", cwd })
  if not result or not result.ok then return { error = "Could not look for Git checkouts" } end
  local paths, seen = {}, {}
  for path, root in result.stdout:gmatch("([^%z]+)%z([^%z]+)%z") do
    if not seen[root] then
      seen[root] = true
      paths[#paths + 1] = path
    end
  end
  return { paths = paths }
end

rex.action{
  name = "git_review_worktrees",
  title = "Find Git Review Worktrees",
  args = { cwd = "string" },
  run = function(_, args) return git_review_worktrees(args.cwd) end,
}

local git_review_label = "rex-git-review-popup"
local git_review_return = {}
local function choose_git_review_cwd(ctx, cwd)
  local listing, err
  if cwd then
    if ctx.server then
      listing, err = on_session_host(ctx, "git_review_worktrees", { cwd = cwd })
    else
      listing = git_review_worktrees(cwd)
      err = listing.error
    end
  end
  local paths = listing and listing.paths or {}
  if #paths == 1 then return paths[1] end
  if #paths == 0 then
    rex.ui.pick{
      title = err or (cwd and "No Git checkout in this directory or its children"
        or "No working directory for this pane"),
      items = { { id = "dismiss", title = "Dismiss" } },
    }
    return
  end

  local items = {}
  for i, path in ipairs(paths) do
    items[i] = { id = tostring(i), title = path == cwd and "Current directory" or path:match("[^/]+$"), detail = path }
  end
  local answer = rex.ui.pick{ title = "Review Git changes in…", items = items }
  if type(answer) == "string" then return paths[tonumber(answer)] end
end

-- Let the client send the popup's geometry before Neovim reads the PTY.
-- Use a bounded wait because the actual grid could also be 80 × 24.
-- This runs on the session's host, which may be remote, so Neovim is looked up
-- there. Rex's PATH is minimal, so add the usual install locations first.
local git_review_start = [[
PATH="$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export PATH
for _ in 1 2 3 4 5 6 7 8 9 10; do
  size=$(stty size </dev/tty) || break
  [ "$size" != "24 80" ] && break
  sleep 0.05
done
exec "$@"
]]

rex.action{
  name = "git_review_popup",
  title = "Toggle Git Review Popup",
  run = function(ctx)
    local view = assert(rex.session.view{})
    local window_id = view.active_window_id
    local window
    for _, candidate in ipairs(view.windows) do
      if candidate.window_id == window_id then
        window = candidate
        break
      end
    end
    if not window then return end
    for _, layer in ipairs(window.layers or {}) do
      for _, block in ipairs(layer.kind == "floating" and layer.blocks or {}) do
        if block.label == git_review_label then
          if ctx.block_id == block.block_id and layer.state ~= "minimized" then
            assert(rex.session.set_layer_state{ layer_id = layer.layer_id, state = "minimized" })
            if git_review_return[window_id] then
              rex.session.focus_block{ block_id = git_review_return[window_id] }
            end
          else
            git_review_return[window_id] = ctx.block_id
            assert(rex.session.set_layer_state{ layer_id = layer.layer_id, state = "normal", focus = true })
          end
          return
        end
      end
    end

    local process = rex.block.call("com.superlogical.terminal", "process", {})
    local cwd = process and (process.foreground and process.foreground.cwd or process.child and process.child.cwd)
    cwd = choose_git_review_cwd(ctx, cwd)
    if not cwd then return end
    if window.zoomed_block_id then
      assert(rex.session.zoom_block{ block_id = window.zoomed_block_id, zoom = false })
    end
    git_review_return[window_id] = ctx.block_id
    assert(rex.session.new_layer{
      window_id = window_id,
      bounds = { 0.025, 0.025, 0.95, 0.95 },
      focus = true,
      layout = { block = {
        flavor = "com.superlogical.terminal.shell",
        label = git_review_label,
        options = {
          command = {
            "/bin/sh", "-c", git_review_start, "git-review",
            "nvim",
            "--cmd", "let g:git_review = v:true",
            "-c", "DiffviewOpen",
            "-c", "nnoremap q <Cmd>qa<CR>",
          },
          cwd = cwd,
          shell = "none",
          exit = { on_completion = true },
        },
      } },
    })
  end,
}
bind("g", "git_review_popup")

local function picker_error(message)
  rex.ui.pick{
    title = "rex-picker: " .. tostring(message):gsub("^tmux%-picker: ", ""):gsub("%s+$", ""),
    items = { { id = "dismiss", title = "Dismiss", icon = "gear" } },
  }
end

rex.action{
  name = "pick_view",
  title = "Pick From View",
  args = { view = "string" },
  run = function(ctx, args)
    local listing, err = on_session_host(ctx, "pick_items", { view = args.view })
    if not listing or not listing.items then return picker_error(err or "no items") end
    local answer = rex.ui.pick{
      title = picker_titles[args.view] or args.view,
      items = listing.items,
      allow_other = true,
    }
    if not answer then return end
    local apply
    if type(answer) == "table" then
      apply = { command = "query", first = args.view, second = answer.text or "" }
    else
      local kind, target = answer:match("^([^\t]*)\t(.*)$")
      apply = { command = "accept", first = kind, second = target }
    end
    local _, failure = on_session_host(ctx, "pick_apply", apply)
    if failure then picker_error(failure) end
  end,
}
bind("e", "pick_view", { view = "agents" })

-- A site module can add bindings and decorate the session picker.
local decorate_sessions
local has_local, configure_local = pcall(require, "picker_local")
if has_local then
  decorate_sessions = configure_local(bind, on_session_host, picker_error, picker_view_keys)
else
  bind("p", "client.tab.previous")
end

-- Cmd+K stays Rex's own switcher, with its blocks and activity tabs.
--
-- prefix+o is an fzf popup instead. Every row, including its preview text, is
-- rendered here and passed to fzf as one argument, so the popup's only work is
-- drawing: no shell profile, no Lua runtime, and no data call inside it.
local session_picker_label = "rex-session-picker"
local session_picker_preview_cols = 56
local hue = {
  text = "\27[38;2;205;214;244m", dim = "\27[38;2;108;112;134m", faint = "\27[38;2;88;91;112m",
  mauve = "\27[38;2;203;166;247m", green = "\27[38;2;166;227;161m", yellow = "\27[38;2;249;226;175m",
  teal = "\27[38;2;148;226;213m", peach = "\27[38;2;250;179;135m", bold = "\27[1m", off = "\27[0m",
}

local function tilde(path)
  local home = os.getenv("HOME")
  if path and home and path:sub(1, #home) == home then return "~" .. path:sub(#home + 1) end
  return path
end

-- A row shows a path's last two segments; the preview carries the whole thing.
local function short_path(path)
  path = tilde(path)
  if not path then return nil end
  local parts = {}
  for part in path:gmatch("[^/]+") do parts[#parts + 1] = part end
  if #parts < 3 then return path end
  return "…/" .. parts[#parts - 1] .. "/" .. parts[#parts]
end

-- One snapshot of the active host: windows, panes, and what each pane runs.
-- About twelve milliseconds for a dozen sessions, all in this process.
local function session_details()
  local detail = {}
  local all = rex.call("session.attach_all", { event_scope = "session" })
  for _, s in ipairs(all and all.sessions or {}) do
    local view = rex.call("session.view", { session_id = s.session_id })
    if view then
      local info = { windows = {}, panes = 0 }
      for index, w in ipairs(view.windows or {}) do
        local window = { index = index, label = w.label, panes = {} }
        for _, layer in ipairs(w.layers or {}) do
          for _, b in ipairs(layer.blocks or {}) do
            -- A popup this file opens carries a "rex-" label and is not a pane.
            if layer.kind == "tiled" and not (b.label or ""):find("^rex%-") then
              local pane = { block_id = b.block_id, focused = b.block_id == w.focused_block_id }
              if b.creator_name == "com.superlogical.terminal" then
                local p = rex.call("com.superlogical.terminal.process",
                  { session_id = s.session_id, block_id = b.block_id })
                local fg, child = (p or {}).foreground or {}, (p or {}).child or {}
                pane.cwd = fg.cwd or child.cwd
                local argv0 = ((fg.argv0 or ""):match("([^/]+)$") or ""):gsub("^%-", "")
                pane.command = argv0 ~= "" and argv0 or fg.name or child.name
              end
              info.panes = info.panes + 1
              window.panes[#window.panes + 1] = pane
              if pane.focused and w.window_id == view.active_window_id then info.focused = pane end
            end
          end
        end
        if #window.panes > 0 then info.windows[#info.windows + 1] = window end
      end
      if not info.focused then
        local first = info.windows[1]
        info.focused = first and first.panes[1]
      end
      detail[s.session_id] = info
    end
  end
  return detail
end

-- One tab-separated line per session: the session, the pane whose screen the
-- preview captures, the preview body with its newlines escaped, then the row.
local function session_picker_rows(ctx, detail, order)
  local label_cols = 12
  for _, session in ipairs(order) do
    label_cols = math.max(label_cols, math.min(#(session.label or ""), 28))
  end
  local lines, row_cols = {}, 0
  for _, session in ipairs(order) do
    local info = detail[session.session_id] or {}
    local focused = info.focused or {}
    local current = session.session_id == ctx.session_id
    local live = #(info.windows or {}) > 0
    local tail = session.subtitle
      or (session.server ~= ctx.server and session.server)
      or short_path(focused.cwd)
      or ""
    local row = string.format("%s●%s %s%-" .. label_cols .. "s%s  %s%-7s%s %s%s%s",
      current and hue.yellow or (live and hue.green or hue.faint), hue.off,
      current and hue.bold .. hue.text or hue.text, session.label or session.session_id, hue.off,
      hue.teal, focused.command or "", hue.off,
      hue.faint, tail, hue.off)
    row_cols = math.max(row_cols, 4 + label_cols + 9 + #tail)

    local head = hue.bold .. hue.mauve .. (session.label or "session") .. hue.off
    if current then head = head .. hue.dim .. "  current" .. hue.off end
    local body = { head, "" }
    for _, window in ipairs(info.windows or {}) do
      body[#body + 1] = string.format("%s%d%s %s%s%s", hue.teal, window.index, hue.off,
        hue.text, window.label or ("window " .. window.index), hue.off)
      for _, pane in ipairs(window.panes) do
        body[#body + 1] = string.format("  %s%s%s %s%-8s%s %s%s%s",
          pane.focused and hue.peach or hue.faint, pane.focused and "▌" or "│", hue.off,
          hue.text, pane.command or "", hue.off, hue.faint, tilde(pane.cwd or ""), hue.off)
      end
    end
    if not live then body[#body + 1] = hue.dim .. "no panes on this host" .. hue.off end
    if focused.block_id then
      body[#body + 1] = ""
      body[#body + 1] = hue.faint .. string.rep("─", session_picker_preview_cols - 4) .. hue.off
    end

    -- printf %b in the preview command turns these back into control bytes.
    local preview = table.concat(body, "\\n"):gsub("\t", " "):gsub("\27", "\\033")
    lines[#lines + 1] = table.concat({ session.session_id, focused.block_id or "", preview, row }, "\t")
  end
  return table.concat(lines, "\n"), row_cols
end

-- The popup hugs its content, so it never floats in a half empty panel.
local function popup_bounds(ctx, view, rows, cols)
  local function rect_of(node, block_id)
    if not node then return nil end
    if node.block_id == block_id then return node.rect end
    local split = node.split
    return split and (rect_of(split.before, block_id) or rect_of(split.after, block_id))
  end

  local window_cols, window_rows = 120, 36
  for _, w in ipairs(view.windows) do
    if w.window_id == view.active_window_id and w.focused_block_id then
      local size = rex.call("com.superlogical.terminal.size",
        { session_id = ctx.session_id, block_id = w.focused_block_id })
      local rect
      for _, layer in ipairs(w.layers or {}) do
        if layer.kind == "tiled" then rect = rect_of(layer.layout, w.focused_block_id) end
      end
      if size and rect then
        window_cols = size.columns / math.max(rect[3], 0.05)
        window_rows = size.rows / math.max(rect[4], 0.05)
      end
    end
  end

  local width = math.min(0.94, math.max(0.5, cols / window_cols))
  local height = math.min(0.86, math.max(0.3, rows / window_rows))
  return { (1 - width) / 2, (1 - height) / 3, width, height }
end

-- Rows arrive as "$1". The pick returns to this client through session_select.
local session_picker_script = [[
set -u
PATH="$HOME/.local/bin:$HOME/.nix-profile/bin:/opt/homebrew/bin:/usr/local/bin:${PATH:-/usr/bin:/bin}"
export PATH
# A Mac keeps its CLI inside the server app bundle rather than on PATH.
rex=$(command -v rex) || rex="$HOME/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"
export rex
pick=$(printf '%s\n' "$1" | fzf --ansi --delimiter='\t' --with-nth=4.. \
  --layout=reverse --height=100% --border=none --no-scrollbar --cycle \
  --input-border=bottom --input-label='  sessions  ' --input-label-pos=3 \
  --prompt='❯ ' --ghost='switch to…' --pointer='▌' --marker='▌' \
  --highlight-line --info=inline-right \
  --preview='printf "%b\n" {3}; "$rex" --autostart=false capture -s {1} -b {2} --trim 2>/dev/null | tail -n 30' \
  --preview-window="right,$2,border-left,<110(up,55%,border-bottom)" \
  --preview-label='  session  ' --preview-label-pos=3 --bind='ctrl-/:toggle-preview' \
  --footer='enter switch · ctrl-/ preview · esc close' --footer-border=top \
  --color='fg:#a6adc8,fg+:#cdd6f4,bg:-1,bg+:#313244,hl:#cba6f7,hl+:#f5c2e7' \
  --color='border:#45475a,label:#cba6f7,preview-border:#45475a,preview-label:#cba6f7' \
  --color='input-border:#45475a,input-label:#cba6f7,footer:#6c7086,footer-border:#45475a' \
  --color='pointer:#cba6f7,marker:#a6e3a1,prompt:#cba6f7,info:#585b70,gutter:-1') || exit 0
id=$(printf '%s' "$pick" | cut -f1)
[ -n "$id" ] || exit 0
exec "$rex" --autostart=false -C "$3" do session_select session_id="$id"
]]

-- The popup runs on the session's host, so the switch comes back as a client call.
rex.action{
  name = "session_select",
  title = "Switch To Session",
  args = { session_id = "string" },
  run = function(ctx, args)
    if not args.session_id or args.session_id == ctx.session_id then return end
    local sessions, available = available_sessions(ctx)
    remember_session(ctx)
    remember_session(ctx, args.session_id)
    go_to_session(ctx, sessions, available, args.session_id)
  end,
}

rex.action{
  name = "session_picker",
  title = "Pick Session",
  run = function(ctx)
    local sessions = available_sessions(ctx)
    local detail = session_details()

    -- Most recently visited first, so prefix+o then enter is prefix+l.
    local rank, order = {}, {}
    for index, id in ipairs(remember_session(ctx)) do rank[id] = index end
    for _, session in ipairs(sessions) do
      if session.session_id ~= ctx.session_id then order[#order + 1] = session end
    end
    table.sort(order, function(a, b)
      local ra, rb = rank[a.session_id] or math.huge, rank[b.session_id] or math.huge
      if ra ~= rb then return ra < rb end
      return (a.label or "") < (b.label or "")
    end)
    for _, session in ipairs(sessions) do
      if session.session_id == ctx.session_id then order[#order + 1] = session end
    end

    -- A site module names the sessions on other hosts, which have no detail.
    if decorate_sessions then
      local items = {}
      for index, session in ipairs(order) do
        items[index] = { id = session.session_id, title = session.label or session.session_id }
      end
      decorate_sessions(order, items)
      for index, session in ipairs(order) do
        if not detail[session.session_id] then session.subtitle = items[index].subtitle end
      end
    end

    local rows, row_cols = session_picker_rows(ctx, detail, order)
    local view = assert(rex.session.view{})
    for _, window in ipairs(view.windows) do
      if window.window_id == view.active_window_id and window.zoomed_block_id then
        assert(rex.session.zoom_block{ block_id = window.zoomed_block_id, zoom = false })
      end
    end
    assert(rex.session.new_layer{
      window_id = view.active_window_id,
      bounds = popup_bounds(ctx, view, math.max(#order + 5, 18),
        row_cols + session_picker_preview_cols + 4),
      focus = true,
      layout = { block = {
        flavor = "com.superlogical.terminal.shell",
        label = session_picker_label,
        options = {
          command = { "/bin/sh", "-c", session_picker_script, session_picker_label, rows,
            tostring(session_picker_preview_cols), ctx.client_id or "" },
          shell = "none",
          exit = { on_completion = true },
        },
      } },
    })
  end,
}
bind("o", "session_picker")
-- Use the fzf popup when a preview is wanted.
bind("shift+e", "picker_popup", { view = "agents" })

bind("[", "pane.copy_mode.enter")

-- prefix+w: list the web links on the focused terminal's screen (OSC 8
-- hyperlinks and plain URLs, newest first) and open the one you pick, as
-- Cmd+click would.
-- client.url.open is that same path: it opens the browser on this Mac and, for
-- a localhost URL in a remote session, forwards the port first.
local links = require("links")
-- Rex only dumps the screen together with its scrollback, which can hold up to
-- 64 MiB. Read the newest part of it and keep the lines that are on screen.
local link_read_bytes = 960 * 1024
local link_tail_bytes = 900 * 1024
local function terminal_html()
  local terminal = "com.superlogical.terminal"
  local reply = rex.block.call(terminal, "format", {
    format = "html", unwrap = true, max_bytes = link_read_bytes,
  })
  if not reply then return "" end
  local content = reply.content or ""
  if not (reply.id and reply.total) then return content end
  local parts, offset = {}, math.max(0, reply.total - link_tail_bytes)
  while true do
    local chunk = rex.block.call(terminal, "blob_read", {
      id = reply.id, offset = offset, max_bytes = link_read_bytes,
    })
    if not chunk or chunk.data == "" then break end
    parts[#parts + 1] = chunk.data
    offset = offset + #chunk.data
    if chunk.eof then break end
  end
  if #parts == 0 then return content end
  -- The tail starts mid-line.
  return (table.concat(parts):gsub("^[^\n]*\n", "", 1))
end

-- The app opens a link as a client of the server the link belongs to, and only
-- that client's open can forward a port on that host. For a localhost URL in a
-- remote session, ask the app's connection to the host to do the opening, as
-- Cmd+click does. Anything else just opens on this Mac.
local function open_link(ctx, url)
  if ctx.server and links.is_local(url) then
    local host = rex.server(ctx.server)
    local listed = host.call("client.list", {})
    local target, attached = nil, 0
    for _, client in ipairs(listed and listed.clients or {}) do
      if client.info and client.info.kind == "app" and client.connection_state ~= "lost" then
        if ctx.client_id then
          if client.client_id == ctx.client_id then
            target = client.client_id
            break
          end
        else
          for _, id in ipairs(client.session_ids or {}) do
            if id == ctx.session_id then
              target = client.client_id
              attached = attached + 1
              break
            end
          end
        end
      end
    end
    if attached > 1 then target = nil end
    if target then
      local done, err = host.call("client.perform", {
        client_id = target,
        action = "client.url.open",
        args = { url = url },
        session_id = ctx.session_id,
      })
      if done then return end
      rex.log("warn", "pick_link: could not forward through " .. ctx.server .. ": " .. tostring(err))
    end
  end
  rex.client.queue("client.url.open", { url = url })
end

rex.action{
  name = "pick_link",
  title = "Open Link on Screen…",
  run = function(ctx)
    local size = rex.block.call("com.superlogical.terminal", "size", {})
    local found = links.extract(terminal_html(), size)
    local items = {}
    for index, link in ipairs(found) do
      if index > 500 then break end
      items[index] = {
        id = link.url,
        title = link.url,
        subtitle = link.label,
        icon = "link",
        detail = links.is_local(link.url) and "localhost" or nil,
      }
    end
    if #items == 0 then
      rex.ui.pick{ title = "No links on screen", items = { { id = "dismiss", title = "Dismiss" } } }
      return
    end
    local url = rex.ui.pick{ title = "Open link", items = items }
    if type(url) ~= "string" or url == "" then return end
    open_link(ctx, url)
  end,
}
bind("w", "pick_link")

-- Remaining gaps: status-line formats, lock-client, and the worktree plugin binding.
