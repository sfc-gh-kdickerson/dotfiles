local M = {}

-- bazel-bin points at <output_base>/execroot/_main/bazel-out/<config>/bin.
-- The repo conda env lives in <output_base>/external, not on PATH.
function M.find(start, walk_parents)
  local found
  walk_parents(start, function(dir)
    local link = dir .. "/bazel-bin"
    if vim.fn.getftype(link) ~= "link" then
      return false
    end
    local output_base = vim.fn.fnamemodify(vim.fn.resolve(link), ":h:h:h:h:h")
    local external = output_base .. "/external"
    if vim.fn.isdirectory(external) == 0 then
      return false
    end
    for _, name in ipairs(vim.fn.readdir(external)) do
      if name:find("conda_env", 1, true) then
        local python = external .. "/" .. name .. "/env/bin/python"
        if vim.fn.executable(python) == 1 then
          found = python
          return true
        end
      end
    end
    return false
  end)
  if found then return found, "Found Bazel conda env: " .. found end
end

return M
