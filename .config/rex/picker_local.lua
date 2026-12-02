return function(bind, on_session_host, picker_error, picker_view_keys)
  -- Snowbox projects: choose what to do, then which project.
  local project_tasks = {
    { id = "switch", title = "Switch", subtitle = "Open a project's session, or type a name", icon = "folder" },
    { id = "create", title = "Create", subtitle = "Start a new project", icon = "plus" },
    { id = "archive", title = "Archive", subtitle = "Archive a project", icon = "package" },
    { id = "unarchive", title = "Unarchive", subtitle = "Restore an archived project and open it", icon = "clock" },
  }
  -- Archiving destroys worktrees, which can outlast any call, so it runs on its
  -- own and ends in an OSC 777 notification that Rex shows, written to a
  -- terminal of the asking session. A failure's reason is what the snowbox
  -- plugin logged to rex-picker's notify.log during the run.
  local archive_run = [[
set -u
target="$1" session="$2"
picker="$HOME/scripts/rex-picker"
[ -x "$picker" ] || { echo "rex-picker is not installed on this host" >&2; exit 1; }
log="${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}/rex-picker/notify.log"
notify() {
  rex="$(PATH="$HOME/.local/bin:$PATH" command -v rex)" || return 0
  block="$("$rex" block ls -s "$session" --json 2>/dev/null | awk -F'"' '
    $2 == "block_id" { id = $4 }
    $2 == "creator_name" { creator = $4 }
    $2 == "placement" && creator == "com.superlogical.terminal" && $4 == "placed" { print id; exit }')"
  [ -n "$block" ] || return 0
  pid="$("$rex" block call -b "$block" process 2>/dev/null | sed -n 's/.*"child":{"pid":\([0-9]*\).*/\1/p')"
  tty="$(ps -o tty= -p "${pid:-0}" 2>/dev/null | tr -d ' ')"
  [ -n "$tty" ] && [ -w "/dev/$tty" ] || return 0
  printf '\033]777;notify;%s;%s\007' "$(printf %s "$1" | tr -d '\000-\037;')" \
    "$(printf %s "$2" | tr '\n' ' ' | tr -d '\000-\037')" >"/dev/$tty"
}
(
  trap '' HUP
  before="$(wc -l <"$log" 2>/dev/null || echo 0)"
  slug="${target##*/}"
  if out="$(REX_SESSION="$session" "$picker" action snowbox.archive "$target" project projects 2>&1)"; then
    notify "Archived $slug" ""
  else
    reason="$(tail -n +"$((before + 1))" "$log" 2>/dev/null | sed 's/^[0-9: -]*rex-picker: //' | head -n 1)"
    notify "Archive of $slug failed" "${reason:-${out#tmux-picker: }}"
  fi
) >/dev/null 2>&1 </dev/null &
]]
  rex.action{
    name = "project_archive",
    title = "Archive Project",
    args = { target = "string" },
    run = function(ctx, args)
      local result = rex.exec({ "/bin/sh", "-c", archive_run, "project-archive", args.target, ctx.session_id or "" },
        { timeout = 5 })
      if result and result.ok then return {} end
      return { error = (result and result.stderr ~= "" and result.stderr) or "project archive failed" }
    end,
  }
  rex.action{
    name = "project_manager",
    title = "Manage Projects",
    run = function(ctx)
      local task = rex.ui.pick{ title = "Projects", items = project_tasks }
      if type(task) ~= "string" then return end
      local apply
      if task == "create" then
        local slug = rex.ui.input{ title = "New project", placeholder = "slug, such as fix-login-bug", confirm = "Create" }
        if type(slug) == "table" then slug = slug.text end
        if type(slug) ~= "string" or slug:match("^%s*$") then return end
        apply = { command = "query", first = "projects", second = slug }
      else
        local view = task == "unarchive" and "projects-archived" or "projects"
        local listing, err = on_session_host(ctx, "pick_items", { view = view })
        if not listing or not listing.items then return picker_error(err or "no items") end
        if #listing.items == 0 then return picker_error("no " .. (task == "unarchive" and "archived " or "") .. "projects") end
        local answer = rex.ui.pick{
          title = project_tasks[({ switch = 1, archive = 3, unarchive = 4 })[task]].title .. " project",
          items = listing.items,
          allow_other = task == "switch",
        }
        if not answer then return end
        if type(answer) == "table" then
          apply = { command = "query", first = "projects", second = answer.text or "" }
        else
          local kind, target = answer:match("^([^\t]*)\t(.*)$")
          if task == "archive" then
            local _, failure = on_session_host(ctx, "project_archive", { target = target })
            if failure then picker_error(failure) end
            return
          else
            apply = { command = "accept", first = kind, second = target }
          end
        end
      end
      local _, failure = on_session_host(ctx, "pick_apply", apply)
      if failure then picker_error(failure) end
    end,
  }
  bind("p", "project_manager")
  picker_view_keys.projects = "\16"
  bind("shift+p", "picker_popup", { view = "projects" })

  return function(sessions, items)
    local projects = {}
    local hosts = {}
    for _, session in ipairs(sessions) do
      if session.server and not hosts[session.server] then
        hosts[session.server] = true
        local reply = rex.server(session.server).call("client.action", {
          action = "pick_items", session_id = session.session_id, args = { view = "projects" },
        })
        for _, project in ipairs(reply and reply.result and reply.result.items or {}) do
          projects[session.server .. "\t" .. project.title] = project
        end
      end
    end
    for index, session in ipairs(sessions) do
      local item = items[index]
      local project = session.server and projects[session.server .. "\t" .. item.title]
      if project then
        item.subtitle = project.subtitle
        item.icon = "folder"
      end
    end
  end
end
