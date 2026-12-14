import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { renderBlocks, renderedText, renderReply } from "../markdown.ts";
import { startReviewServer } from "../server.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "pi-markdown-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = (path: string, source: string) => writeFile(join(root, path), source);
  return { root, write };
}

async function reviewApi(t: TestContext, root: string) {
  const delivered: string[] = [];
  const server = await startReviewServer(root, {
    isIdle: () => true,
    hasModel: () => true,
    sendPrompt: prompt => delivered.push(prompt),
  });
  t.after(server.close);
  const url = new URL(server.url);
  const authorization = `Bearer ${url.hash.slice(1)}`;
  const { epoch } = await (await fetch(`${url.origin}/api/session`, { headers: { authorization } })).json();
  const raw = (route: string, body?: unknown) =>
    fetch(`${url.origin}/api/${route}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization, "X-Pi-Session": epoch, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const api = async (route: string, body?: unknown) => {
    const response = await raw(route, body);
    const value = await response.json();
    assert.ok(response.ok, JSON.stringify(value));
    return value;
  };
  const [workspace] = await api("workspaces");
  const target = (path: string) => ({ workspace: workspace.id, target: { mode: "markdown", path } });
  return { delivered, server, raw, api, workspace, target };
}

function draft(data: { id: string; path: string; blocks: ReturnType<typeof renderBlocks> }, selection = "", index = 0) {
  const block = data.blocks[index]!;
  return {
    id: randomUUID(),
    snapshot: data.id,
    anchor: { kind: "markdown", path: data.path, start: block.start, end: block.end, selection },
    quote: block.source.slice(0, 4_000),
    body: `Comment on ${data.path}`,
  };
}

test("preserves source anchors across metadata, split list items, footnotes and disclosures", () => {
  const source = [
    "---",
    'title: "Hello"',
    "tags: [example]",
    "---",
    "",
    "# My *title* &amp; stuff",
    "",
    "3. First",
    "   more",
    "4. Second[^1]",
    "",
    "[^1]: A **note**",
    "    drawn out",
    "",
    "<details open>",
    "<summary>More</summary>",
    "",
    "# My *title* &amp; stuff",
    "",
    "</details>",
    "",
    "| Left | Center | Right |",
    "| :--- | :---: | ---: |",
    "| a | b | c |",
    "",
  ].join("\n");
  const blocks = renderBlocks(source);
  assert.deepEqual(
    blocks.map(b => [b.start, b.end]),
    [
      [6, 6],
      [8, 9],
      [10, 10],
      [12, 13],
      [15, 20],
      [22, 23],
      [24, 24],
    ],
  );
  for (const block of blocks)
    assert.equal(
      block.source,
      source
        .split("\n")
        .slice(block.start - 1, block.end)
        .join("\n"),
    );
  assert.deepEqual(blocks[0]!.anchors, [{ id: "md-my-title--stuff", text: "My title & stuff", level: 1 }]);
  assert.match(blocks[1]!.html, /<ol start="3">/);
  assert.match(blocks[2]!.html, /<ol start="4">.*data-md-fragment="fn-1"/s);
  assert.match(blocks[3]!.html, /id="md-fn-1".*<strong>note<\/strong>/);
  assert.match(blocks[4]!.html, /<details open>.*<summary>More<\/summary>.*id="md-my-title--stuff-1".*<\/details>/s);
  assert.deepEqual(blocks[5]!.table, { header: true, columns: 3 });
  assert.deepEqual(blocks[6]!.table, { header: false, columns: 3 });
  assert.match(blocks[5]!.html, /<th align="center">Center<\/th>/);
  assert.match(blocks[6]!.html, /<td align="right">c<\/td>/);
  assert.equal(renderedText(blocks[6]!.html), "a b c");
  assert.match(renderBlocks("---\nPlain title\n---\n")[0]!.html, /<hr/);
  assert.match(
    renderBlocks("---\n# A heading\n---\n")
      .map(block => block.html)
      .join(""),
    /<h1/,
  );
  assert.deepEqual(renderBlocks("---\ntitle: Solo metadata\n---"), []);
});

test("emits safe worktree-relative document and fragment links and inlined raw images", async t => {
  const { root, write } = await fixture(t);
  await mkdir(join(root, "docs"));
  await write("icon.png", "image bytes");
  await write(
    "docs/a.md",
    [
      "[doc](../Other%20doc.MD#A%20heading) [section](#another-heading)",
      "[gone](gone.md) [escape](../../outside.md) [scheme](javascript:alert%281%29) [root](/secret.md)",
      '<a href="other.md" data-md-path="forged.md" onclick="evil()">raw link</a>',
      "",
      '<img src="../icon.png" title="Local" onerror="evil()">',
      '<img src="https://example.invalid/counter.png"><img src="data:image/png;base64,QQ==">',
    ].join("\n"),
  );
  const { api, target } = await reviewApi(t, root);
  const { data } = await api("snapshot", target("docs/a.md"));
  const html = data.blocks.map((block: { html: string }) => block.html).join("");
  assert.match(html, /data-md-path="Other doc\.MD" data-md-fragment="a-heading"/);
  assert.match(html, /<a data-md-fragment="another-heading"/);
  assert.match(html, /data-md-path="docs\/gone\.md"/);
  assert.match(html, /data-md-path="docs\/other\.md"/);
  assert.match(html, /<img src="data:image\/png;base64,aW1hZ2UgYnl0ZXM=" title="Local"/);
  assert.doesNotMatch(html, /outside\.md|secret\.md|forged\.md|javascript:|onerror|onclick|counter\.png|QQ==/);
});

test("expires Git document lists and omits deleted tracked files", async t => {
  const { root, write } = await fixture(t);
  execFileSync("git", ["-C", root, "init", "-q"]);
  await write("tracked.md", "Tracked");
  execFileSync("git", ["-C", root, "add", "tracked.md"]);
  const { api, raw, workspace, target } = await reviewApi(t, root);
  assert.deepEqual(await api("documents", { workspace: workspace.id }), ["tracked.md"]);
  await rm(join(root, "tracked.md"));
  await write("new.md", "New");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(3_001);
  assert.deepEqual(await api("documents", { workspace: workspace.id }), ["new.md"]);
  assert.equal((await raw("snapshot", target("tracked.md"))).status, 404);
  assert.equal((await raw("snapshot", target("missing.md"))).status, 404);
});

test("revalidates folder listings at a slower cadence without rescanning them for a snapshot", async t => {
  const { root, write } = await fixture(t);
  for (const dir of ["docs", "dist", "nested"]) await mkdir(join(root, dir));
  await write("docs/original.md", "Original");
  await write("dist/ignored.md", "Ignored");
  await write("nested/.git", "nested worktree sentinel");
  await write("nested/ignored.md", "Ignored");
  const { api, raw, workspace, target } = await reviewApi(t, root);
  const docs = { workspace: workspace.id };
  assert.deepEqual(await api("documents", docs), ["docs/original.md"]);
  await write("docs/new.md", "New");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(3_001);
  assert.deepEqual(await api("documents", docs), ["docs/original.md"]);
  assert.equal((await api("snapshot", target("docs/new.md"))).data.path, "docs/new.md");
  for (const path of ["dist/ignored.md", "nested/ignored.md"]) assert.equal((await raw("snapshot", target(path))).status, 404);
  t.mock.timers.tick(27_000);
  assert.deepEqual(await api("documents", docs), ["docs/new.md", "docs/original.md"]);
});

test("reconciles full block hashes and submits every saved document, even after snapshot eviction", async t => {
  const { root, write } = await fixture(t);
  const before = "Long paragraph " + "x".repeat(4_100);
  await write("a.md", `---\nname: review\n---\n\n${before}\n`);
  await write("b.md", "Original **chosen passage** here.\n");
  const { server, delivered, api, raw, target, workspace } = await reviewApi(t, root);
  const a = await api("snapshot", target("a.md"));
  const b = await api("snapshot", target("b.md"));
  const da = draft(a.data),
    db = draft(b.data, "chosen passage");
  const save = (state: typeof a, ds: ReturnType<typeof draft>[]) =>
    api("drafts", { snapshot: state.data.id, version: state.version, drafts: ds });
  const savedA = await save(a, [da]);
  const saved = await save(b, [db]);
  assert.deepEqual(saved.documentDrafts, [
    { path: "a.md", count: 1 },
    { path: "b.md", count: 1 },
  ]);
  const unchanged = await api("snapshot", { ...target("b.md"), known: b.data.id });
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.reviewVersion, saved.reviewVersion);
  assert.deepEqual(unchanged.documentDrafts, saved.documentDrafts);
  // A block with the same first 4,000 characters must not make the original ambiguous.
  await write("a.md", `# Added header\n\n${before}\n\n${before}different\n`);
  await write("b.md", "# Moved\n\nA better sentence with the **chosen passage** unchanged.\n");
  const moved = await api("snapshot", target("a.md"));
  assert.equal(moved.data.blocks[1].hash, a.data.blocks[0].hash);
  assert.equal(moved.drafts[0].anchor.start, 3);
  assert.equal(moved.drafts[0].stale, undefined);
  for (let i = 0; i < 9; i++) {
    const path = `other-${i}.md`;
    await write(path, "Other");
    await api("snapshot", target(path));
  }
  const open = await api("snapshot", target("other-8.md"));
  const send = { snapshot: open.data.id, kind: "review", note: "Please review." };
  assert.equal((await raw("send", { ...send, reviewVersion: savedA.reviewVersion })).status, 409);
  const sent = await api("send", { ...send, reviewVersion: saved.reviewVersion });
  assert.equal(sent.reviewPending, true);
  assert.deepEqual(sent.documentDrafts, []);
  assert.equal(
    (await raw("document-drafts", { workspace: workspace.id, removePath: "a.md", reviewVersion: sent.reviewVersion })).status,
    409,
  );
  await setImmediate();
  assert.equal(delivered.length, 1);
  const payload = JSON.parse(delivered[0]!.slice(delivered[0]!.indexOf("\n\n") + 2));
  assert.deepEqual(
    payload.sources.map((source: { path: string }) => source.path),
    ["a.md", "b.md"],
  );
  assert.deepEqual(
    payload.comments.map((comment: { path: string; start: number; excerpt: string }) => [comment.path, comment.start, comment.excerpt]),
    [
      ["a.md", 3, before.slice(0, 4_000)],
      ["b.md", 3, "A better sentence with the **chosen passage** unchanged."],
    ],
  );
  server.delivery!.messageEnded({ role: "user", content: delivered[0]!, timestamp: 0 });
  server.delivery!.agentSettled(true);
  const restored = await api("document-drafts", { workspace: workspace.id });
  assert.equal(restored.reviewPending, false);
  assert.deepEqual(restored.documentDrafts, saved.documentDrafts);
});

test("rejects forged or ambiguous anchors and requires explicit discard for unavailable documents", async t => {
  const { root, write } = await fixture(t);
  await write("a.md", "Passage text\n");
  await write("b.md", "Another block\n");
  const { delivered, api, raw, target, workspace } = await reviewApi(t, root);
  const a = await api("snapshot", target("a.md"));
  const d = draft(a.data, "Passage");
  const save = { snapshot: a.data.id, version: a.version };
  for (const anchor of [
    { ...d.anchor, path: "b.md" },
    { ...d.anchor, start: 50 },
    { ...d.anchor, selection: "invented" },
  ]) {
    if (anchor.start > anchor.end) anchor.end = anchor.start;
    assert.equal((await raw("drafts", { ...save, drafts: [{ ...d, anchor }] })).status, 409);
  }
  assert.equal((await raw("drafts", { ...save, drafts: [{ ...d, quote: "invented" }] })).status, 409);
  const index = await api("drafts", { ...save, drafts: [d] });
  await write("a.md", "Passage text\n\nPassage text\n");
  const ambiguous = await api("snapshot", target("a.md"));
  assert.equal(ambiguous.drafts[0].stale, true);
  const b = await api("snapshot", target("b.md"));
  const send = { snapshot: b.data.id, reviewVersion: index.reviewVersion, kind: "review", note: "" };
  assert.match(await (await raw("send", send)).text(), /no longer matches/);
  await rm(join(root, "a.md"));
  await symlink(join(root, "b.md"), join(root, "a.md"));
  const unavailable = await raw("send", send);
  assert.equal(unavailable.status, 409);
  assert.match(await unavailable.text(), /document is unavailable: a\.md/);
  assert.equal(delivered.length, 0);
  const discard = { workspace: workspace.id, reviewVersion: index.reviewVersion };
  const unrelated = await api("document-drafts", { ...discard, removePath: "../outside.md" });
  assert.deepEqual(unrelated.documentDrafts, index.documentDrafts);
  const empty = await api("document-drafts", { ...discard, removePath: "a.md" });
  assert.deepEqual(empty.documentDrafts, []);
  const undone = await api("document-drafts", { ...discard, reviewVersion: empty.reviewVersion, undoToken: empty.undoToken });
  assert.deepEqual(undone.documentDrafts, index.documentDrafts);
});

test("caps the total drafts across documents in a worktree", async t => {
  const { root, write } = await fixture(t);
  await write("a.md", "First");
  await write("b.md", "Second");
  const { api, raw, target } = await reviewApi(t, root);
  const a = await api("snapshot", target("a.md"));
  const b = await api("snapshot", target("b.md"));
  const ds = Array.from({ length: 30 }, () => draft(a.data));
  const first = { snapshot: a.data.id, version: a.version };
  const saved = await api("drafts", { ...first, drafts: ds });
  assert.deepEqual(saved.documentDrafts, [{ path: "a.md", count: 30 }]);
  const second = { snapshot: b.data.id, version: b.version, drafts: [draft(b.data)] };
  assert.equal((await raw("drafts", second)).status, 409);
  await api("drafts", { ...first, version: saved.version, drafts: ds.slice(1) });
  assert.deepEqual((await api("drafts", second)).documentDrafts, [
    { path: "a.md", count: 29 },
    { path: "b.md", count: 1 },
  ]);
});

test("renders bounded Mermaid as an inert local image and sanitizes Markdown replies", () => {
  const diagram = "```mermaid\ngraph LR\n  A[Start] --> B[End]\n```";
  const [block] = renderBlocks(diagram);
  const image = block?.html.match(/src="data:image\/svg\+xml;base64,([^\"]+)"/);
  assert.ok(image, block?.html);
  const svg = Buffer.from(image[1]!, "base64").toString("utf8");
  assert.match(svg, /^<svg .*viewBox=/);
  assert.match(svg, />Start<\/text>/);
  assert.doesNotMatch(svg, /@import|fonts\.googleapis|<script/);
  assert.equal(block?.source, diagram);
  for (const diagramSource of ['pie\n"A": 1', "graph LR\nA[" + "x".repeat(2100) + "] --> B"])
    assert.match(renderBlocks(`\`\`\`mermaid\n${diagramSource}\n\`\`\``)[0]!.html, /<pre><code class="language-mermaid">/);
  const html = renderReply(
    [
      "## Result",
      "",
      "- **First**",
      "- `second`",
      "",
      diagram,
      "",
      '<img src="https://example.invalid/reply.png" onerror="bad()"> <script>bad()</script>',
      "[good](https://example.invalid) [bad](javascript:bad) [local](elsewhere.md)",
    ].join("\n"),
  );
  assert.match(html, /<h2>Result<\/h2>.*<ul>.*<strong>First<\/strong>.*<code>second<\/code>.*<\/ul>/s);
  assert.match(html, /data:image\/svg\+xml;base64,/);
  assert.match(html, /href="https:\/\/example.invalid" target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /reply\.png|onerror|<script|bad\(\)|javascript:|data-md-path|elsewhere\.md/);
});

test("grouped document listing reports tracked, staged, and untracked changes only", async t => {
  const { root, write } = await fixture(t);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null", ...args]);
  git("init", "-q");
  for (const path of ["clean.md", "dirty.MDX", "staged.markdown", "deleted.md"]) await write(path, `Old ${path}\n`);
  await write(".gitignore", "ignored.md\n");
  git("add", ".");
  git("-c", "user.name=Tester", "-c", "user.email=test@example.com", "commit", "-qm", "Docs");
  await write("dirty.MDX", "Dirty");
  await write("staged.markdown", "Staged");
  await write("untracked.md", "Untracked");
  await write("ignored.md", "Ignored");
  await rm(join(root, "deleted.md"));
  git("add", "staged.markdown");
  const { api, workspace } = await reviewApi(t, root);
  assert.deepEqual(await api("documents", { workspace: workspace.id, grouped: true }), {
    paths: ["clean.md", "dirty.MDX", "staged.markdown", "untracked.md"],
    changed: ["dirty.MDX", "staged.markdown", "untracked.md"],
  });
});

test("anchors table rows and cross-block selections; undoes removal after the document moves", async t => {
  const { root, write } = await fixture(t);
  const path = "draft.md";
  const source = "| Name | State |\n| --- | --- |\n| first | ready |\n| second | pending |\n\nA **separate** paragraph.\n";
  await write(path, source);
  const { api, raw, workspace, target } = await reviewApi(t, root);
  const initial = await api("snapshot", target(path));
  const row = draft(initial.data, "", 2);
  const span = { ...draft(initial.data, "pending A separate", 2), quote: source.split("\n").slice(3, 6).join("\n") };
  span.anchor.end = 6;
  const save = { snapshot: initial.data.id, version: initial.version };
  assert.equal((await raw("drafts", { ...save, drafts: [{ ...span, anchor: { ...span.anchor, selection: "invented" } }] })).status, 409);
  const saved = await api("drafts", { ...save, drafts: [row, span] });
  const deleted = await api("drafts", { ...save, version: saved.version, drafts: [row], undoRemoval: true });
  assert.ok(deleted.undoToken);
  await write(path, `# Added\n\n${source.replace("paragraph", "section")}`);
  const undo = { workspace: workspace.id, reviewVersion: deleted.reviewVersion, undoToken: deleted.undoToken };
  assert.equal((await raw("document-drafts", { ...undo, reviewVersion: saved.reviewVersion })).status, 409);
  assert.deepEqual((await api("document-drafts", undo)).documentDrafts, [{ path, count: 2 }]);
  const restored = await api("snapshot", target(path));
  assert.deepEqual(
    restored.drafts.map((d: typeof row) => [d.id, d.anchor.start, d.anchor.end, d.quote]),
    [
      [row.id, 6, 6, "| second | pending |"],
      [span.id, 6, 8, "| second | pending |\n\nA **separate** section."],
    ],
  );
  assert.equal((await raw("document-drafts", { ...undo, reviewVersion: restored.reviewVersion })).status, 409);
});
