# Prefer the named Buildkite check over a duplicate commit status.
_pr_gates_filter_checks() {
    jq -c 'if any(.[]; .name | startswith("Buildkite - "))
           then map(select(.name | startswith("buildkite/") | not))
           else . end' <<<"$1"
}

_pr_gates_extra() {
    local repo=$1 sha=$2 host=$3
    _toneln "$FG_YELLOW$B" "Precommit enforcer"
    local precommit_summary filtered
    precommit_summary=$(
        gh api --hostname "$host" "repos/${repo}/commits/${sha}/check-runs" \
            --jq '.check_runs[] | select(.name=="SnowCI: Precommit-Enforcer (New)") | .output.summary' 2>/dev/null
    )

    _precommit_tone() {
        local label=$1 value=$2
        case "$label" in
            Reason|Message) _tone "$FG_WHITE" "$value" ;;
            'Has NO_PRECOMMIT_RUN'|'Precommit build state')
                case "$value" in
                    N/A|false) _tone "$FG_GREEN" "$value" ;;
                    *) _tone "$FG_RED" "$value" ;;
                esac ;;
            'Precommit build commit')
                case "$value" in
                    N/A) _tone "$FG_YELLOW" "$value" ;;
                    *) _tone "$FG_GREEN" "$value" ;;
                esac ;;
            *) _tone "$FG_CYAN" "$value" ;;
        esac
    }

    if (( ${#precommit_summary} == 0 )); then
        _kv "Status" "$FG_MUTED" "(no Precommit-Enforcer check found)"
    else
        filtered=$(command rg '^(Reason|Message|Precommit build state|Precommit build commit|Has NO_PRECOMMIT_RUN):' <<<"${precommit_summary//\`/}") || return 0
        local line label value
        while IFS= read -r line; do
            label="${line%%:*}"
            value="${line#*: }"
            value="${value#"${value%%[![:space:]]*}"}"
            printf '  %-22s ' "$label"
            _precommit_tone "$label" "$value"
            print
        done <<< "$filtered"
    fi
}
