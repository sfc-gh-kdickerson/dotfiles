-- Rows for the prefix+o session picker, rendered on the session's own host.
--
-- An action in init.lua runs in the client, so from the Mac every rex.call to a
-- cloud workspace is a round trip: a dozen sessions cost seconds. The popup,
-- though, is a block on that host, so this script runs there and reads the
-- windows, panes and processes over the local socket in milliseconds.
--
-- rex do session_rows.lua --args '{"current":"session:…","sessions":[…]}'
--
-- The preview's rule between a session's tree and its live screen is drawn by
-- the preview command, which knows how wide the preview window ended up.
--
-- Each line is "session id \t preview block \t preview body \t row": fzf shows
-- the row, captures the block, and prints the whole line back to the picker.

local args = rex.args or {}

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

-- One snapshot of this host: windows, panes, and what each pane runs. The view
-- of the session the popup is in comes back too, for the zoom below.
local function session_details()
  local detail, own = {}, nil
  local all = rex.call("session.attach_all", { event_scope = "session" })
  for _, s in ipairs(all and all.sessions or {}) do
    local view = rex.call("session.view", { session_id = s.session_id })
    if view then
      local info = { windows = {}, panes = 0 }
      for index, w in ipairs(view.windows or {}) do
        local window = { index = index, label = w.label, panes = {} }
        for _, layer in ipairs(w.layers or {}) do
          for _, b in ipairs(layer.blocks or {}) do
            -- A popup the config opens carries a "rex-" label and is not a pane.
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
      if s.session_id == rex.session_id then own = view end
    end
  end
  return detail, own
end

-- A zoomed pane fills its window, so the popup would float over one pane's
-- worth of it. The client used to unzoom before opening the popup, a round
-- trip away; from in here the same call is local.
local function unzoom(view)
  for _, w in ipairs(view and view.windows or {}) do
    if w.window_id == view.active_window_id and w.zoomed_block_id then
      rex.call("session.zoom_block",
        { session_id = rex.session_id, block_id = w.zoomed_block_id, zoom = false })
    end
  end
end

local sessions = args.sessions or {}
local detail, own_view = session_details()
unzoom(own_view)

local label_cols = 12
for _, session in ipairs(sessions) do
  label_cols = math.max(label_cols, math.min(#(session.label or ""), 28))
end

local lines = {}
for _, session in ipairs(sessions) do
  local info = detail[session.id] or {}
  local focused = info.focused or {}
  local current = session.id == args.current
  local live = #(info.windows or {}) > 0
  local tail = session.subtitle or short_path(focused.cwd) or ""
  lines[#lines + 1] = table.concat({
    session.id,
    focused.block_id or "",
    (function()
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
      -- printf %b in the preview command turns these back into control bytes.
      return table.concat(body, "\\n"):gsub("\t", " "):gsub("\27", "\\033")
    end)(),
    string.format("%s●%s %s%-" .. label_cols .. "s%s  %s%-7s%s %s%s%s",
      current and hue.yellow or (live and hue.green or hue.faint), hue.off,
      current and hue.bold .. hue.text or hue.text, session.label or session.id, hue.off,
      hue.teal, focused.command or "", hue.off,
      hue.faint, tail, hue.off),
  }, "\t")
end

print(table.concat(lines, "\n"))
