---
name: teammates
description: >
  Directory of Kaleb Dickerson's immediate teammates and frequent collaborators,
  with each person's pronouns, Slack user ID, GitHub username, and email. Use
  whenever you need a teammate's identifier to act on their behalf — DMing,
  pinging, or tagging someone on
  Slack, requesting them as a PR reviewer (gh pr edit --add-reviewer <handle>),
  @-mentioning them in a PR or issue, or looking up their email / commit-author
  address. Fires on phrasings like "DM/ping/message <name>", "add <name> as a
  reviewer", "tag <name> on this PR", "what's <name>'s github / email / handle",
  or "who's on my team". Complements the slack-message skill (which only carries
  Slack IDs) by adding GitHub handles and emails.
---

# Teammates directory

Kaleb Dickerson's (self) immediate team — manager **Pradeep Dorairaj**'s org,
Engineering / ML Platform / AIML — as of 2026-12-11. Slack IDs and roles come
from the `slack-message` skill's roster; pronouns were confirmed by the user on
2026-10-14; emails are from each person's Slack
profile and GitHub handles are verified against the `snowflake-eng/snowflake`
monorepo (login → real name confirmed via the GitHub users API).

| Name | Pronouns | Role | Slack ID | GitHub | Email |
|------|----------|------|----------|--------|-------|
| Kaleb Dickerson (self) | he/him | SWE, ML Platform | `U093HAAA338` | `kaleb-dickerson_snow` | kaleb.dickerson@snowflake.com |
| Pradeep Dorairaj (manager) | he/him | Manager, SW Eng | `U01F6HFTC1X` | `pradeep-dorairaj_snow` | pradeep.dorairaj@snowflake.com |
| Aryan Vats | not confirmed | SWE, AIML | `U09741Z6J1F` | `aryan-vats_snow` | aryan.vats@snowflake.com |
| Jiewen Huang | he/him | Staff SWE, ML Platform | `U08P3R225CL` | `jiewen-huang_snow` | jiewen.huang@snowflake.com |
| Gary Ren | he/him | Staff SWE, ML Platform / Data Sharing | `U045UA9UZC2` | `gary-ren_snow` | gary.ren@snowflake.com |
| Goutam Murlidhar | he/him | Staff SWE, SPCS / SnowVM / K8s | `U046TEAAMRR` | `goutam-murlidhar_snow` | goutam.murlidhar@snowflake.com |
| Pavithran Ramachandran | he/him | Sr SWE, AIML / ML Platform | `U06U7VAUQ2Z` | `p-ramachandran_snow` | p.ramachandran@snowflake.com |
| Tyler Hoyt | he/him | Sr SWE, AIML / ML Platform | `U04GX8YQYHG` | `tyler-hoyt_snow` | tyler.hoyt@snowflake.com |
| Smitha Koduri | she/her | Sr SWE, Engineering | `U03PFQUK52A` | `smitha-koduri_snow` | smitha.koduri@snowflake.com |
| Chaoguang Lin | he/him | Sr SWE, ML Platform / FDB Core | `WGYKPCVJT` | `chaoguang-lin_snow` | chaoguang.lin@snowflake.com |
| Haoran Yu | he/him | SWE, AIML / ML Platform / ML | `U02C5HPR4BD` | `haoran-yu_snow` | haoran.yu@snowflake.com |
| Sasank Chindirala | he/him | SWE, ML Platform | `U08QN81PVPA` | `sasank-chindirala_snow` | sasank.chindirala@snowflake.com |
| Sherry Li | she/her | SWE, AIML / ML Platform | `U09ANJVNKFZ` | `sherry-li_snow` | sherry.li@snowflake.com |
| Jack Douglas | he/him | SWE, AIML | `U09JUGAHS9K` | `jack-douglas_snow` | jack.douglas@snowflake.com |
| Huy Ngo | he/him | SWE, ML Platform | `U0AHSD3U7NF` | `huy-ngo_snow` | huy.ngo@snowflake.com |

## Frequent cross-team collaborators

These people are active collaborators, not members of
Pradeep Dorairaj's direct-report group. Pronouns have not been confirmed; ask
rather than guessing.

| Name | Pronouns | Role | Slack ID | GitHub | Email |
|------|----------|------|----------|--------|-------|
| Sumit Das | not confirmed | Principal SWE II, AIML / ML Platform | `U02SK7MT476` | `sumit-das_snow` | sumit.das@snowflake.com |
| Benjamin Prosnitz | not confirmed | Staff SWE, AIML / ML Platform | `U05HPP6E0FJ` | `benjamin-prosnitz_snow` | benjamin.prosnitz@snowflake.com |
| Khalid Bijon | not confirmed | Principal SWE I | `WEGNB705P` | `khalid-bijon_snow` | khalid.bijon@snowflake.com |

If the user says only “Sumit”, ask which person they mean before using a Slack ID.

## Usage

- **Slack ID** → pass directly as the `channel_id` for the `natoma_slack_remote` tools
  to DM the person (or as `thread_ts`/channel context). Skip `slack_search_users`
  for anyone listed here.
- **GitHub** → request as a PR reviewer with
  `gh pr edit <pr> --add-reviewer <handle>` (the monorepo org is `snowflake-eng`),
  or `@<handle>` to mention them in a PR/issue comment.
- **Pronouns** → use confirmed pronouns when referring to someone in messages,
  PRs, or replies to the user. They come from the user, not from the name, so
  don't guess; ask when they're marked `not confirmed` or aren't listed.
- **Email** → direct contact, calendar invites, and commit-author lookups
  (e.g. `gh api "repos/snowflake-eng/snowflake/commits?author=<email>"`).

## Refresh

After a re-org or new hire, re-derive the immediate-team roster from Glean
employee search with `reportsto:"Pradeep Dorairaj"`. Review the cross-team
collaborator list separately, then re-run the per-person lookups: Slack email
via `slack_read_user_profile`, and GitHub handle via the monorepo commits API
(`gh api "repos/snowflake-eng/snowflake/commits?author=<email>&per_page=1" --jq
'.[0].author.login'`), verifying each login's name with `gh api /users/<login>
--jq .name`. Handles follow the `<first>-<last>_snow` pattern.
