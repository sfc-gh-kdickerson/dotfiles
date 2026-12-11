# Codemode recipes for Google Doc sync

Copy the relevant block into `codemode` and fill in its inputs. The scripts pass full responses and payloads between tools but print only what you need for the next step. The review, approval, and verification steps in `SKILL.md` still apply.

## Find the target tab or subtab

`natoma_google_drive` is the Pi alias for the managed Cortex Tools Drive connector. Match the exact title and, for child tabs, the exact `parentTabId`. Do not infer a tab ID from its index.

```js
const documentId = "<doc ID>";
const r = await tools.mcp__natoma_google_drive__list_doc_tabs({documentId});
const raw = r.content?.[0]?.text ?? "";
if (r.isError) throw new Error(raw.slice(0, 400));
// Strip the matched envelope only to parse the enclosed untrusted data as JSON.
const payload = raw.match(/^[^\r\n]*\r?\n<(untrusted-doc-data-[a-f0-9-]+)>\r?\n([\s\S]*)\r?\n<\/\1>\r?\n?$/)?.[2] ?? raw;
const {result: tabs} = JSON.parse(payload);
if (!Array.isArray(tabs)) throw new Error("Expected a tab list");
text(tabs.map(({tabId, title, parentTabId, index}) => ({tabId, title, parentTabId, index})));
```

## Create an empty tab or subtab

Use only when the user requested a new tab. List tabs first to verify the parent and check whether the intended tab already exists. Omit `parentTabId` for a top-level tab; `index` is a zero-based position among siblings.

```js
const documentId = "<doc ID>";
const title = "<new tab title>";
const parentTabId = "<verified parent tab ID>"; // undefined for a top-level tab
const index = 0; // set the intended position among siblings
const r = await tools.mcp__natoma_google_drive__batch_update_doc({
  documentId,
  requests: [{addDocumentTab: {tabProperties: {title, parentTabId, index}}}],
});
const raw = r.content?.[0]?.text ?? "";
if (r.isError) throw new Error(raw.slice(0, 400));
const result = JSON.parse(raw);
const tab = result.replies?.[0]?.addDocumentTab?.tabProperties;
if (result.documentId !== documentId || !tab?.tabId || tab.title !== title ||
    (tab.parentTabId || undefined) !== parentTabId) {
  throw new Error("Unexpected create response; list tabs before retrying");
}
text({tabId: tab.tabId, url: `https://docs.google.com/document/d/${documentId}/edit?tab=${tab.tabId}`});
```

Re-list to confirm the new tab before running `gdoc_sync.py init` with its URL. If the reply is lost or invalid, re-list before retrying so you don't create a duplicate.

## Import Markdown as a new standalone Doc

If the user asked for a **new Doc**, call `mcp__natoma_google_drive__create_file` with `name`, the Markdown string as `content`, `sourceMimeType: "text/markdown"`, and `mimeType: "application/vnd.google-apps.document"`. This uses Drive's native importer. It cannot target an existing doc or tab. For structural edits in an existing tab, use the Playwright recipe below; `modify_doc_text` inserts Markdown literally.

## Fetch a tab for planning or verification

Use the IDs from the link sidecar. The output is the path to pass to `gdoc_sync.py plan`, plus any paste markers still present. The full response is written to disk, not printed.

```js
const documentId = "<doc ID>";
const tabId = "<tab ID>";
const path = "/tmp/gdoc-sync-<stem>.json";

const r = await tools.mcp__natoma_google_drive__get_doc_content({documentId, tabId});
const raw = typeof r === "string" ? r : r.content?.[0]?.text ?? "";
if (r.isError) throw new Error(raw.slice(0, 400));
// Strip the matched Cortex Tools envelope only to parse the enclosed untrusted data as JSON.
const payload = raw.match(/^[^\r\n]*\r?\n<(untrusted-doc-data-[a-f0-9-]+)>\r?\n([\s\S]*)\r?\n<\/\1>\r?\n?$/)?.[2] ?? raw;
let doc;
try {
  doc = JSON.parse(payload);
} catch {
  const saved = raw.match(/Full output saved to: (\/tmp\/\S+)/)?.[1];
  throw new Error(saved ? `Full response saved at ${saved}; extract the Docs JSON payload before using it.` : "Drive MCP did not return Docs JSON");
}
if (doc.documentId !== documentId || !doc.tabs?.some(tab => tab.tabId === tabId) ||
    !Array.isArray(doc.body?.content)) throw new Error("Expected the linked document's tab body");
await tools.write({path, content: payload});
text({path, markers: [...new Set(payload.match(/GDOCSYNC\d+X[0-9A-F]{6}/g) ?? [])]});
```

## Apply the approved API batch

Run this only after the plan has been approved and, if it contains paste groups, after checking Playwright is connected. Keep the plan and request files from the same run.

```js
const dir = "/absolute/path/to/plan-output";
const plan = JSON.parse(await tools.read({path: `${dir}/plan.json`}));
const requests = JSON.parse(await tools.read({path: `${dir}/requests.json`}));
if (JSON.stringify(requests) !== JSON.stringify(plan.requests)) throw new Error("Plan and requests do not match");
if (!requests.length) return text("No API requests to apply");

const r = await tools.mcp__natoma_google_drive__batch_update_doc({
  documentId: plan.documentId,
  requests,
  confirmExternalLink: plan.needs.confirmExternalLink,
  confirmBulkDelete: plan.needs.confirmBulkDelete,
});
const raw = r.content?.[0]?.text ?? "";
if (r.isError) throw new Error(raw.slice(0, 400));
const applied = JSON.parse(raw);
if (applied.documentId !== plan.documentId) throw new Error("Unexpected batch response; check the doc before retrying");
text({applied: requests.length, markers: plan.pastes.map(p => p.marker)});
```

## Paste one marker with Playwright

With the linked Docs tab selected in Playwright **after** applying the batch, set the IDs and the `marker` and `file` from one `pastes` entry. Run once per marker, sequentially. On failure, inspect the tab before retrying; the script may have left a search box open or already sent the paste.

```js
const documentId = "<doc ID>";
const tabId = "<tab ID>";
const marker = "<marker>";
const file = "/absolute/path/to/paste-N.md";

// Read in chunks: embedded images can make even a single line exceed tool output limits.
const quote = s => "'" + s.replace(/'/g, "'\\''") + "'";
let md = "";
for (let offset = 0; ; offset += 8000) {
  const part = await tools.bash({command:
    `python3 -c 'import json, pathlib, sys; s = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"); i = int(sys.argv[2]); print(json.dumps(s[i:i+8000], ensure_ascii=False))' ${quote(file)} ${offset}`});
  if (typeof part === "string" || part.exit_code || part.truncated) throw new Error("Could not read paste file");
  const chunk = JSON.parse(part.output);
  if (!chunk) break;
  md += chunk;
}
if (!md || !/^GDOCSYNC\d+X[0-9A-F]{6}$/.test(marker)) throw new Error("Expected a nonempty snippet and a plan marker");

const ok = (step, r) => {
  // Playwright echoes evaluated code and payloads. Never print that section.
  const out = r.content?.[0]?.text ?? "";
  if (r.isError || !out || out.startsWith("### Error")) {
    throw new Error(`${step}: ${out.split("### Ran Playwright code")[0].slice(0, 240)}`);
  }
  return out;
};
const docPath = `/document/d/${documentId}/`;
const snapshot = async () => {
  const out = ok("Snapshot", await tools.mcp__playwright__browser_snapshot({}));
  const current = out.match(/^- Page URL: (\S+)/m)?.[1] ?? "";
  const query = current.split("#")[0].split("?")[1] ?? "";
  if (!current.startsWith(`https://docs.google.com${docPath}`) || !query.split("&").includes(`tab=${encodeURIComponent(tabId)}`)) throw new Error("Wrong Docs tab");
  return out;
};
const press = async key => ok(key, await tools.mcp__playwright__browser_press_key({key}));
const type = async (field, pattern, value) => {
  const target = (await snapshot()).match(pattern)?.[1];
  if (!target) throw new Error(`Could not find ${field}`);
  ok(field, await tools.mcp__playwright__browser_type({target, text: value}));
};
const wait = async text => ok(text, await tools.mcp__playwright__browser_wait_for({text, time: 3}));

await snapshot();
const visibility = ok("Check tab visibility", await tools.mcp__playwright__browser_evaluate({function: "() => document.visibilityState"}));
if (!visibility.startsWith('### Result\n"visible"')) throw new Error("Show agent-chrome on the unlocked Mac before pasting");
await press("Meta+f");
await type("Find in document", /textbox "Find in document"[^\n]*\[ref=([^\]]+)\]/, marker);
await wait("1 of 1");
if (!/generic[^\n]*: 1 of 1\s*$/m.test(await snapshot())) throw new Error(`Expected one match for ${marker}`);
await press("Escape");

const copied = ok("Clipboard write", await tools.mcp__playwright__browser_evaluate({function: `async () => {
  const url = new URL(location.href);
  if (url.origin !== "https://docs.google.com" || !url.pathname.startsWith(${JSON.stringify(docPath)}) || url.searchParams.get("tab") !== ${JSON.stringify(tabId)}) throw new Error("Wrong Docs tab");
  await navigator.clipboard.writeText(${JSON.stringify(md)});
  return "Clipboard write OK";
}`}));
if (!copied.startsWith('### Result\n"Clipboard write OK"')) throw new Error("Clipboard write not confirmed");

await press("Alt+/");
await type("Menus", /combobox "Menus[^\n]*\[active\][^\n]*\[ref=([^\]]+)\]/, "Paste from Markdown");
await wait("Paste from Markdown");
if (!(await snapshot()).includes('option "Paste from Markdown"')) throw new Error("Paste from Markdown option not visible");
await press("Enter");
text({marker, status: "Paste sent; verify against Docs JSON"});
```
