---
name: mac-computer-use
description: Drive the user's Mac and authenticated Chrome browser from the cloud workspace through the playwright and mac-host MCPs. Covers Chrome automation (Playwright accessibility snapshots, ref-based clicks/typing, tabs, network/console, screenshots), OS-level Mac UI (window screenshots with OCR, Retina-aware click/type/key/scroll), clipboard, and file transfers. Use when the user says "control my browser/Mac", "look at my Chrome tab", "take a screenshot", "click X", "check the dashboards I have open", or otherwise asks the agent to see or act on their laptop.
---

# Mac & Chrome computer use (`playwright` + `mac-host` MCPs)

Two MCP namespaces reach the user's laptop through the `cws-link` reverse tunnel:

- **`playwright`** (`http://127.0.0.1:18767/mcp` on CWS, shared browser context connected to Mac Chrome over CDP on `127.0.0.1:9222`) — **default for anything in Google Chrome**. Gives accessibility snapshots with element refs, real input events, auto-waiting, network/console inspection, and tab management on the user's real logged-in Chrome profile.
- **`mac-host`** (`http://127.0.0.1:18765/mcp` on CWS) — **for macOS UI outside Chrome, clipboard, notifications, and file transfers**.

## Ground rules

- **Hands-off by default.** Inspect, snapshot, and read freely. Do not type into fields, submit forms, click destructive controls, send messages, or change settings unless the user asked for that action.
- **The user is using the machine too.** Prefer reading or opening a new tab over hijacking their active tab. If they switch tabs or close a window mid-task, stop and re-check before acting.
- **Clean up.** Close tabs you opened, restore URLs/state you modified, and say what you changed in your summary.
- **Do not capture `frontmost_window`** with `mac-host` `screenshot` — it usually grabs the user's terminal.
- **Tell the user when they can take control back.** After any browser use or screen control, send a Rex notification as the last step, once the Mac is idle (see Notify when done).

## Driving Chrome (`playwright` MCP — preferred)

**Mac prerequisite:** Run `agent-chrome` on the Mac (a dedicated persistent Chrome instance at `~/.local/share/chrome-agent` listening on `http://127.0.0.1:9222`, isolated from the user's daily Chrome with no remote-debugging Allow popups). All CWS agent sessions share that browser context (`--shared-browser-context`).

1. **Discover tabs:** `browser_tabs` with `action: "list"`. Switch with `action: "select", index: N`, or open a fresh tab with `action: "new"` + `browser_navigate`.
2. **Read structure first:** `browser_snapshot` returns the accessibility tree with element `ref`s. Prefer snapshots over screenshots — they are smaller, exact, and give refs for actions.
3. **Interact by ref:** `browser_click`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_press_key`, `browser_hover`, `browser_wait_for`.
4. **Inspect visually or programmatically:** `browser_take_screenshot` for visual layout/charts, `browser_evaluate` for custom JS, `browser_network_requests` / `browser_console_messages` for debugging.
5. **Limits & errors:**
   - `browser_close` and `browser_resize` are blocked so agents cannot close or resize the user's Chrome window. Close individual tabs with `browser_tabs` (`action: "close", index: N`) only if you opened them.
   - If `playwright` fails to connect to `http://127.0.0.1:9222`, check `mac-host` `host_status` first. If the tunnel is up, ask the user to run `agent-chrome` on their Mac.

## Mac UI and files (`mac-host` MCP)

If a `mac-host` tool errors, call `host_status` before retrying (the laptop may be asleep or disconnected).

| Tool | Use |
|---|---|
| `host_status` / `host_info` | Check tunnel connectivity, Mac hostname, inbox/outbox paths. |
| `list_windows` (`app: "..."`) | Get `window_id` and screen bounds in front-to-back order. |
| `screenshot` | `target: "window", window_id: N` or `target: "region", x, y, width, height`. Set `include_ocr: true` for Vision OCR text. Returns a `screenshot_id`. |
| `click` / `scroll` | Pass `screenshot_id` + PNG pixel `x, y`. Automatically handles Retina scaling and follows moved/resized windows. |
| `type_text` / `key` | Type Unicode text or press keys with modifiers (`command`, `control`, `option`, `shift`). Optional `screenshot_id` raises that window first. |
| `open_url` / `open_path` / `reveal_in_finder` | Open HTTPS URLs in Chrome or local paths/Finder on the Mac. |
| `pull_from_cws` / `push_to_cws` | Copy files/directories between the CWS and Mac (`~/CWS-inbox`, `~/CWS-outbox`). |
| `clipboard_get` / `clipboard_set` / `notify` | Read/write Mac pasteboard or show a macOS notification. |
| `run_applescript` | Last resort only; unrestricted execution on the laptop (`timeout_seconds` max 120). |

### Tips for `mac-host` UI automation

- Re-run `list_windows` and take a fresh `screenshot` after any action that moves, resizes, or changes UI state.
- For dense tables or small buttons, capture a `region` so image downscaling does not blur text or click targets.

## Notify when done

When you finish driving the Mac, send a Rex system notification so the user knows the screen and keyboard are theirs again. Rex shows an OSC 777 `notify` escape written to the tty of the pi block. The bash tool has no tty, so look up the block's tty through Rex:

```sh
pid=$(rex block call -b "$REX_BLOCK" process | sed -n 's/.*"child":{"pid":\([0-9]*\).*/\1/p')
tty=$(ps -o tty= -p "$pid" | tr -d ' ')
[ -w "/dev/$tty" ] && printf '\033]777;notify;%s;%s\007' "Mac control done" "Safe to take over" > "/dev/$tty"
```

- Send it once, after the last click, keystroke, or tab change and after cleanup, not between steps.
- Rex clears a block's notifications when the user focuses that block, and a macOS Focus mode that doesn't allow Rex delays the banner. If the user didn't see it, check the Mac's log: `log show --last 5m --predicate 'process == "usernoted" AND eventMessage CONTAINS "superlogical"'`.
- Put a short summary of what you did in the body if it fits on one line. Strip `;` and control characters from the title and body.
- This is separate from the mac-host `notify` tool, which posts a macOS notification and does not use Rex.
