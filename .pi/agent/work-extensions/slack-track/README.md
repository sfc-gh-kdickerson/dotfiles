# Pi in Slack

Run `/track` in a Pi terminal to open a private thread in the Pi app’s Messages tab. Pi’s footer shows the connection status. Open the thread from the app’s Home tab. Your terminal prompt appears between two divider lines under **You · Pi terminal**, followed by Pi’s final answer. Pick up the same conversation by replying in the thread. 👀 means Pi queued your Slack reply; ✅ means it posted an answer; ⚠️ means it stopped or couldn’t produce an answer. `!status` shows what Pi is doing, how many replies are queued, and how much of its context window is in use.

Starting from Slack instead? Choose **Connect a Pi terminal** in the app’s Messages tab, or send `!pair` as a new message there. Slack replies with a short-lived code. Run `/track CODE` in the Pi terminal you want to connect. Slack can’t start a terminal, switch sessions, or attach on its own.

| In Pi                  | In Slack                                                                                                                                                                                                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Footer and reply queue | The live thread card and App Home show state, queued replies, and context usage when known. **Busy in the terminal** means your Slack reply will wait. Use App Home or `!status` in threads started with `!pair`.                                                      |
| App Home dashboard     | Each connected session has an **Open thread** button and a compact status line. Failures and requests for a reply appear first, then plan progress and other activity. Disconnected sessions are listed separately. Tool output, commands, and paths aren’t copied. |
| Working indicator      | Shared turns show **Working** whether started in Slack or Pi. Longer turns show **Thinking steps** with activity and any plan, not model reasoning. The same message can hold the final answer. **Stop** cancels the shared turn, not unshared work or queued replies. |
| Session name           | Use `/name` in Pi or rename the agent session in Slack. Names stay in sync while tracked.                                                                                                                                                                              |
| Question widget        | Pick an answer on the card, open **Answer…** or **Other…**, or follow the card’s typed-reply instructions. A plain reply won’t be queued while Pi is waiting for an answer. The card keeps the question and its outcome, but not text entered in the terminal.         |
| Local approval         | Slack shows **Waiting at the terminal**. Review and approve in Pi.                                                                                                                                                                                                     |

Pi mirrors ordinary text prompts that start a turn while tracking is on. It doesn’t backfill earlier messages or copy slash commands, shell input, attachments, or terminal messages submitted while Pi is busy. If one of those messages is delivered into a tracked turn, Pi keeps the mixed answer in the terminal. Date and Rex reminders, Markdown viewer context, and tracked-PR notices don’t interrupt a turn. To override that list, set `slackTrack.contextMessageTypes` in Pi’s user settings. Only list trusted context messages here, never messages that carry separate prompts. Progress uses fixed labels. Model reasoning, raw tool calls and results, option previews, and approval details stay in Pi.

## Set up the Slack app

1. Use the `work` checkout with the Pi config stowed, then `/reload` Pi.
2. Apply [`slack-manifest.yaml`](slack-manifest.yaml) to the approved Slack app and install or reinstall it in your workspace. In the Slack app dashboard under **App Home → Show Tabs**, confirm **Messages Tab** is on and users are allowed to send messages there. Slack rejects `/track` with `messages_tab_disabled` if the tab is off. The workspace needs Slack’s **Agent messaging experience** for native status and Stop. For Slack-to-Pi name sync, the installed manifest must subscribe to `agent_session_title_changed`.
3. In Basic Information, copy the app ID and generate an app-level token with `connections:write`. Get the bot token under OAuth & Permissions and copy your Slack member ID from your profile. Keep them outside the repository:

   ```dotenv
   # ~/.config/pi-slack/.env (chmod 600; directory chmod 700)
   SLACK_OWNER_USER_ID=U…
   SLACK_APP_ID=A…
   SLACK_BOT_TOKEN=xoxb-…
   SLACK_APP_TOKEN=xapp-…
   ```

4. On CWS, enable the stowed [`pi-slack.service`](../../../../.config/systemd/user/pi-slack.service) as a user service. It runs independently of Rex and restarts on failure. It requires Node 22.18 or later.

   ```sh
   systemctl --user daemon-reload
   systemctl --user enable --now pi-slack.service
   journalctl --user-unit=pi-slack.service -f
   ```

   When the journal reports `Pi Slack: connected.`, run `/track`. Without systemd, run `node ~/.pi/agent/work-extensions/slack-track/bot/main.ts` in the foreground instead. Run only one copy.

Try this in an approved test workspace before using it for work. Check that a Pi-created thread appears in the app and that its card updates. Send a prompt that takes a few seconds from Slack and then from Pi to confirm Working, Thinking steps, and Stop appear in Slack. Try both a question button and a modal. An answer containing `` `a < b && c > d` `` is a useful formatting check. On Enterprise Grid, confirm a reply and a button click arrive under the same workspace as the bot installation. If native status is unavailable, check the service log for Slack’s error code.

If the service exits without cleaning up `~/.config/pi-slack/bridge.sock`, confirm no service is running before removing the stale socket. Do not run another copy of the service with the same app on a different host: Slack distributes Socket Mode events across connections.

## How the bridge works

```mermaid
flowchart LR
    Slack[Private app DM and App Home] <-->|Socket Mode events and Web API| Service[One local Pi Slack service]
    Service <-->|Private Unix socket| A[Tracked Pi session A]
    Service <-->|Private Unix socket| B[Tracked Pi session B]
```

Socket Mode carries messages and interactions without polling or a public endpoint. The service accepts only the configured app, workspace, Slack owner, and bound DM thread. Slack’s [Agent Sessions API](https://docs.slack.dev/ai/agent-sessions/) provides native Working and Stop. A [Slack stream](https://docs.slack.dev/reference/methods/chat.startStream/) supplies Thinking steps and can include the final answer once the turn settles. Short turns, answers that don’t fit Slack’s stream limit, and turns whose progress stream closed before completion use a normal thread reply. The thread card and App Home show status independently of the stream.

While tracking is enabled, Pi’s footer shows the Slack connection and current activity. Press `Ctrl+T` in the Pi editor to toggle tracking, or run `/track off` to disconnect without ending the Pi session. `Ctrl+Alt+T` toggles thinking in the editor and the tool-results filter in `/tree`. Changing sessions or exiting Pi also disconnects the thread. Running `/track` again in the same session reuses its thread. Slack tells you when a disconnected thread can’t deliver your reply. Reconnect and resend; replies sent while disconnected aren’t replayed. Slack retains the messages Pi posts, and Pi saves Slack prompts in its session transcript. Track only work that can be shared in Slack.

## Text answers

To answer by replying in the thread, use the question ID shown on the card:

```text
pi: answer Q1 2
pi: answer Q1 1,3
pi: answer Q1 text: Run both in parallel
pi: answer Q1 cancel
```

For several questions, send one reply with the question ID on the first line, followed by `1=2`, `2=1,3`, or `3=text: Start with the smaller one`, each on its own line.
