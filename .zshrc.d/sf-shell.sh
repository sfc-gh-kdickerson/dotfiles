# sfid / sf wrapper from `sf aliases`. Cache so every pane does not fork sf.
_shell_before_conda() {
  local sf_bin cache
  sf_bin="$(command -v sf 2>/dev/null)" || return
  cache="${XDG_CACHE_HOME:-$HOME/.cache}/sf-aliases.zsh"
  mkdir -p "${cache:h}"
  if [[ ! -r $cache || $sf_bin -nt $cache ]]; then
    command sf aliases >|"$cache" 2>/dev/null || return
  fi
  source "$cache"
}

_shell_after_conda() {
  alias coco="cortex"
  alias cc="CLAUDE_CODE_EFFORT_LEVEL=auto ENABLE_TOOL_SEARCH=true sf ai claude -- --dangerously-skip-permissions --model 'claude-sonnet-5[1m]'"
  alias cx="sf ai codex -- --yolo"

  # Cortex CLI completion (disable via /settings in cortex)
  [[ -s ~/.zsh/completions/cortex.zsh ]] && source ~/.zsh/completions/cortex.zsh
}

export JIRA_URL="https://snowflakecomputing.atlassian.net"
export JIRA_USERNAME="kaleb.dickerson@snowflake.com"
