---
name: gdoc-sync
description: Push edits from a local markdown file into one Google Doc tab without wiping comments. Prose edits go through the Cortex Tools Google Drive connector as small insert/delete ranges; images, code blocks, and structural changes go through Docs' "Paste from Markdown" driven by the Playwright MCP. Use when the user says "sync/push/apply this to the Google Doc", "update the doc tab from the markdown", "publish notes/x.md to the doc", or links a local .md file to a docs.google.com URL.
---

# Google Doc sync (markdown → doc tab)

The local markdown is the source of truth. You iterate on it with the user, then run this skill to apply only what changed to the doc tab. Never paste the whole document once people have commented: every comment anchored in replaced text is lost.

## Which tool does what

| Change | Route | Why |
|---|---|---|
| Prose edits in paragraphs, headings, list items, table cells; inline formatting; heading renames | Drive MCP `batch_update_doc` | Minimal insert/delete ranges keep comment anchors, runs headless |
| New paragraphs, headings, same-level list items next to existing prose | Drive MCP `batch_update_doc` | Inserted by splitting the neighbour paragraph |
| Images, code blocks (new or changed), tables that change shape, list nesting/kind changes, anything else structural | Paste from Markdown via `playwright` | Docs API rejects `data:` image URIs and can't create native code blocks |
| Deleted blocks | Drive MCP `batch_update_doc` | |
| New tab or subtab in an existing Doc | Drive MCP `batch_update_doc` with `addDocumentTab` | Creates an empty tab without opening Chrome; sync the content separately |
| New standalone Doc from Markdown | Drive MCP `create_file` | Imports rich Markdown, including tables, fenced code, and embedded images; cannot target an existing tab |

`scripts/gdoc_sync.py` chooses the route per block when syncing an existing tab. Use its generated requests for content edits. `create_file` is only for a new standalone Doc the user requested; don't use whole-document import to sync a tab or replace anchored comments.

## Files

- `scripts/gdoc_sync.py` (run directly; `uv` resolves `markdown-it-py`):
  - `init MD URL` writes `.<name>.gdoc.json` next to the markdown (doc id + tab id). The URL must include `?tab=`.
  - `plan MD DOC_JSON [--force] [--verify]` writes `~/CWS-outbox/gdoc-sync/<stem>/{plan.json,requests.json,paste-N.md}` and prints a summary.
  - `accept MD` copies the markdown to `.<name>.gdoc-base.md`, the last-synced base.
- [`references/codemode.md`](references/codemode.md) has recipes for listing and creating tabs, fetching, applying, and pasting without dumping document JSON, request arrays, images, or browser snapshots into the conversation.

The managed connector (`n-google-drive` in Cortex Tools) is exposed here under the Pi alias `natoma_google_drive`. The alias does not tell you which backend is serving it. If `list_doc_tabs` is missing or a known child tab can't be found, check `sf mcp natoma list -o json` for the Drive entry’s `GATEWAY`. If it shows `natoma` rather than `cortex-tools`, ask the user to connect Drive at [go/cortextools](https://go/cortextools) and reload Pi. Never fall back to editing the first tab.

The base file makes the diff three-way. A block the doc changed but the markdown didn't (an accepted suggestion, a teammate's fix) is reported as a warning and left alone. It is not reverted.

## Workflow

```
- [ ] 1. Link (first time only)
- [ ] 2. Fetch the doc tab JSON
- [ ] 3. Plan and review with the user
- [ ] 4. Apply API requests
- [ ] 5. Run paste groups (Playwright)
- [ ] 6. Verify
- [ ] 7. Accept
```

**1. Link.** Use `list_doc_tabs` to confirm the target tab ID and, for a subtab, its parent. If the user asked for a new tab, use the create-tab recipe and confirm the resulting ID before linking it. Run `gdoc_sync.py init notes/doc.md 'https://docs.google.com/document/d/<id>/edit?tab=t.xxxx'`. If the tab already has content and no base exists, the first plan does a two-way diff against the doc. Show the user that plan before applying it.

**2. Fetch.** Call `natoma_google_drive.get_doc_content` with both `documentId` and `tabId`, even for a top-level tab. The fetch recipe checks the response and saves the JSON for the planner. For an existing sidecar, list tabs again if the target or its parent is unclear.

**3. Plan.** `gdoc_sync.py plan notes/doc.md <doc.json>`. Before applying anything, tell the user:
- the counts (API edits, inserts, deletes, paste groups);
- every warning. "Doc edited remotely" means offer to pull that text into the markdown. "Conflict" means ask; `--force` overwrites the doc;
- any paste group whose `replaces` text overlaps a comment's quoted text (`read_doc_comments`, `quotedFileContent`), because that comment will lose its anchor.

**4. Apply.** If `pastes` is nonempty, first check that Playwright can reach `agent-chrome` and that `browser_evaluate` → `() => document.visibilityState` returns `"visible"` on the active tab. The apply recipe passes `requests.json` unchanged to `natoma_google_drive.batch_update_doc` and sets `confirmExternalLink` / `confirmBulkDelete` from `plan.json` → `needs`. The links come from the user's own markdown. Requests are ordered bottom-up, so send them as one batch and don't reorder or split them. The batch also inserts one marker paragraph (`GDOCSYNC<n>X<hex>`) per paste group.

**5. Paste groups** (skip if `pastes` is empty). Tell the user first that this drives `agent-chrome` and writes to the Mac clipboard. Follow `mac-computer-use` for browser cleanup and the Rex notification.
1. Open a fresh Playwright tab at the linked Docs URL, including `?tab=`. Open it after the API batch so it sees the markers.
2. Run the paste recipe in `references/codemode.md` for each entry in `plan.json` → `pastes`, one at a time. It uses `Meta+f` and `Escape` to select the unique marker, loads the Markdown with `navigator.clipboard.writeText`, then invokes Docs' **Paste from Markdown** through the `Alt+/` menu search. Ordinary paste doesn't convert Markdown.
3. Wait for Docs to show **Saved to Drive** before fetching.

If the clipboard write fails, check that Playwright is still on the intended tab before retrying. If a paste lands in the wrong place, undo it with `Meta+z` before retrying. If blocked, report any markers still in the doc and don't accept.

**6. Verify.** Fetch again, then run `gdoc_sync.py plan --verify notes/doc.md <doc.json>`. It must print `verify: CLEAN` (exit 0), and the JSON must not contain `GDOCSYNC`. If something remains, run a normal `plan` and apply the leftovers. Images can't be compared against the doc, so `--verify` treats them as synced.

**7. Accept.** `gdoc_sync.py accept notes/doc.md`. Only accept after a clean verify, because the base drives image change detection and remote-edit protection.

## Gotchas

- Paste from Markdown inserts at the cursor. With the cursor in the middle of a paragraph, the first pasted block merges into that paragraph. Always paste over a selected marker.
- Code block changes are always replaced whole, so syntax highlighting stays right. Comments inside a code block don't survive an edit to that block.
- Paragraphs with smart chips (people, dates, links shown as chips) are skipped with a warning; editing them would drop the chips.
- API edits apply directly even if the doc is in Suggesting mode.
- Inline styles the planner sets: code is Roboto Mono in green, links are underlined in blue (matching what Paste from Markdown produces). Named heading styles come from the doc's theme.
- Ordered and unordered lists aren't distinguished when inserting list items through the API. A new item copies its neighbour's list.
