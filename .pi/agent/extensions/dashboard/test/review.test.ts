import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { getOsc8LinkAtColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { marked } from "marked";
import review from "../index.ts";
import { startReviewServer } from "../server.ts";
import { discover, documents, renderBlocks, snapshot } from "../sources.ts";

const signal = new AbortController().signal;
const idlePi = { isIdle: () => true, hasModel: () => true, sendPrompt: () => {} };
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "pi-review-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "repo");
  await mkdir(root);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Review Test");
  git("config", "user.email", "review@example.invalid");
  await writeFile(join(root, "retry file.ts"), Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
  await writeFile(join(root, "README.md"), "# Header\n\nKeep **this text** here.\n\n## More\n\nNice.\n");
  await writeFile(join(root, "binary"), Buffer.from([0, 1]));
  git("add", ".");
  git("commit", "-qm", "base");
  return { root, dir, git };
}
function client(url: string) {
  const base = new URL(url),
    authorization = `Bearer ${base.hash.slice(1)}`;
  const request = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base.origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  let connecting: Promise<string> | undefined;
  const epoch = () =>
    (connecting ??= request("/api/session").then(async response => {
      assert.ok(response.ok);
      return (await response.json()).epoch;
    }));
  const raw = async (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    request(path, body, path.startsWith("/api/") && path !== "/api/session" ? { "X-Pi-Session": await epoch(), ...headers } : headers);
  const api = async (name: string, body?: unknown) => {
    const r = await raw(`/api/${name}`, body);
    const value = await r.json();
    assert.ok(r.ok, JSON.stringify(value));
    return value;
  };
  return { base, raw, api, epoch };
}

test("discovers linked worktrees and sibling repositories; distinguishes staged and unstaged edits", async t => {
  const { root, dir, git } = await fixture(t);
  const linked = join(dir, "feature"),
    other = join(dir, "other");
  git("worktree", "add", "-qb", "feature", linked);
  await mkdir(other);
  execFileSync("git", ["-C", other, "init", "-q"]);
  const workspaces = await discover(dir, signal);
  assert.deepEqual(new Set(workspaces.filter(w => w.git).map(w => w.name)), new Set(["repo", "feature", "other"]));
  assert.deepEqual([(await discover(linked, signal))[0]?.branch, (await discover(linked, signal))[0]?.detached], ["feature", false]);
  const main = workspaces.find(w => w.root === root)!;
  const path = join(root, "retry file.ts");
  await writeFile(path, Array.from({ length: 40 }, (_, i) => (i === 1 ? "staged" : `line ${i + 1}`)).join("\n") + "\n");
  git("add", "--", "retry file.ts");
  await writeFile(
    path,
    Array.from({ length: 40 }, (_, i) => (i === 1 ? "working" : i === 37 ? "second hunk" : `line ${i + 1}`)).join("\n") + "\n",
  );
  await writeFile(join(root, "binary"), Buffer.from([0, 2]));
  await writeFile(join(root, "line\nbreak.md"), "new file with no newline");
  const current = await snapshot(main, { mode: "code", source: "unstaged", ref: "" }, signal);
  if (current.mode !== "code") assert.fail();
  const changed = current.files.find(f => f.path === "retry file.ts")!;
  assert.equal(changed.hunks.length, 2);
  assert.ok(changed.hunks[0]?.rows.some(r => r.old === 2 && r.kind === "del" && r.text === "staged"));
  assert.ok(changed.hunks[0]?.rows.some(r => r.new === 2 && r.kind === "add" && r.text === "working"));
  assert.match(current.files.find(f => f.path === "binary")?.notice ?? "", /No text diff/);
  assert.equal(current.files.find(f => f.path === "line\nbreak.md")?.hunks[0]?.rows[0]?.new, 1);
  assert.deepEqual(await documents(main, signal), ["README.md", "line\nbreak.md"]);
  const commit = await snapshot(main, { mode: "code", source: "commit", ref: "HEAD" }, signal);
  assert.equal(commit.mode, "code");
  assert.match(commit.description, /empty tree/);
  assert.ok(commit.files.some(f => f.status === "A" && f.path === "README.md"));
  assert.ok(commit.files.every(f => f.status === "A"));
  // Unstaged: "staged"→"working" and "line 38"→"second hunk" in the tracked file, plus the untracked one-line file.
  assert.deepEqual(current.stats, { additions: 3, deletions: 2 });
  assert.equal(commit.stats.deletions, 0);
  assert.ok(commit.stats.additions > 0);
});

test("scopes the launch folder inside a parent repository and lists top-level worktrees, symlinked or not", async t => {
  const { root, dir, git } = await fixture(t);
  const project = join(root, "projects", "demo"),
    linked = join(dir, "elsewhere");
  await mkdir(join(project, "notes"), { recursive: true });
  await writeFile(join(project, "notes", "plan.md"), "# Plan\n");
  git("add", ".");
  git("commit", "-qm", "project");
  git("worktree", "add", "-qb", "linked", linked);
  await symlink(linked, join(project, "stack"));
  await mkdir(join(project, "nested"));
  execFileSync("git", ["-C", join(project, "nested"), "init", "-q", "-b", "trunk"]);
  await mkdir(join(project, "nested", "deeper"));
  const [here, ...rest] = await discover(project, signal);
  assert.deepEqual([here!.name, here!.root, here!.branch, here!.git], ["demo", project, "main", true]);
  assert.deepEqual(
    rest.map(w => [w.name, w.root, w.branch]),
    [
      ["nested", join(project, "nested"), "trunk"],
      ["stack", linked, "linked"],
    ],
  );
  await writeFile(join(project, ".gitignore"), "scratch/\n");
  await mkdir(join(project, "scratch"));
  await writeFile(join(project, "scratch", "ignored.md"), "# Ignored\n");
  assert.deepEqual([here!.listing, rest.map(w => w.listing)], ["files", ["git", "git"]]);
  assert.deepEqual(await documents(here!, signal), ["notes/plan.md", "scratch/ignored.md"]);
  assert.equal((await snapshot(here!, { mode: "markdown", path: "scratch/ignored.md" }, signal)).mode, "markdown");
  await writeFile(join(project, "notes", "plan.md"), "# Plan v2\n");
  await writeFile(join(root, "README.md"), "outside the project\n");
  const changes = await snapshot(here!, { mode: "code", source: "unstaged", ref: "" }, signal);
  if (changes.mode !== "code") assert.fail();
  assert.deepEqual(
    changes.files.filter(f => f.status !== "?").map(f => f.path),
    ["notes/plan.md"],
  );
  const commit = await snapshot(here!, { mode: "code", source: "commit", ref: "HEAD" }, signal);
  if (commit.mode !== "code") assert.fail();
  assert.deepEqual(
    commit.files.map(f => f.path),
    ["notes/plan.md"],
  );
  const folder = (await discover(dir, signal))[0]!;
  assert.deepEqual([folder.name, folder.git, folder.branch], [basename(dir), false, ""]);
});

test("highlights diff rows by file language and keeps multiline spans within each row", async t => {
  const { root, git } = await fixture(t);
  const path = join(root, "demo.ts");
  await writeFile(path, "/* opening\n * before <tag>\n */\nconst value = 'before';\n");
  git("add", "demo.ts");
  git("commit", "-qm", "seed TypeScript");
  await writeFile(path, "/* opening\n * after <tag>\n */\nconst value: string = 'after';\n");
  await writeFile(join(root, "init.lua"), "local value = 'lua' -- comment\n");
  await writeFile(join(root, "settings.toml"), '[demo]\nvalue = "toml"\n');
  await writeFile(join(root, "plain.unknown"), "<tag>\n");
  const [workspace] = await discover(root, signal);
  const review = await snapshot(workspace!, { mode: "code", source: "unstaged", ref: "" }, signal);
  if (review.mode !== "code") assert.fail();
  const rows = (path: string) => review.files.find(file => file.path === path)!.hunks.flatMap(hunk => hunk.rows);
  const ts = rows("demo.ts");
  assert.equal(ts.find(row => row.kind === "del" && row.old === 2)?.html, '<span class="hljs-comment"> * before &lt;tag&gt;</span>');
  const changed = ts.find(row => row.kind === "add" && row.new === 2);
  assert.equal(changed?.html, '<span class="hljs-comment"> * after &lt;tag&gt;</span>');
  assert.equal(changed?.text, " * after <tag>");
  assert.match(ts.find(row => row.new === 4)?.html ?? "", /hljs-built_in.*string.*hljs-string.*after/);
  assert.match(rows("init.lua")[0]?.html ?? "", /hljs-keyword.*local.*hljs-string.*lua.*hljs-comment/);
  assert.match(rows("settings.toml")[1]?.html ?? "", /hljs-attr.*value.*hljs-string.*toml/);
  assert.equal(rows("plain.unknown")[0]?.html, undefined);
});

test("keeps regular diffs available alongside unmerged files and type changes", async t => {
  const { root, git } = await fixture(t);
  await symlink("README.md", join(root, "link"));
  git("add", "link");
  git("commit", "-qm", "Add link");
  git("switch", "-qc", "feature");
  await writeFile(join(root, "README.md"), "Feature edit\n");
  git("commit", "-qam", "Feature");
  git("switch", "-q", "main");
  await writeFile(join(root, "README.md"), "Main edit\n");
  git("commit", "-qam", "Main");
  try {
    git("merge", "feature");
    assert.fail("Git should report a conflict");
  } catch (e) {
    assert.equal((e as { status?: number }).status, 1);
  }
  const w = (await discover(root, signal))[0]!;
  const changes = () => snapshot(w, { mode: "code", source: "unstaged", ref: "" }, signal);
  const conflictOnly = await changes();
  if (conflictOnly.mode !== "code") assert.fail();
  assert.match(conflictOnly.files[0]?.notice ?? "", /Unmerged file/);
  await rm(join(root, "link"));
  await writeFile(join(root, "link"), "Contents\n");
  const mixed = await changes();
  if (mixed.mode !== "code") assert.fail();
  assert.equal(mixed.files.find(f => f.path === "README.md")?.status, "U");
  assert.equal(mixed.files.find(f => f.path === "link")?.hunks.length, 2);
});

test("renders Markdown with line ranges and safe markup", () => {
  const blocks = renderBlocks(
    '# Heading\n\nAn **important** `note`.\n\n- [x] task\n\n[link](https://example.invalid) [unsafe](javascript:alert%281%29)\n\n<img src="https://example.invalid/icon" onerror="alert(1)"><script>alert(1)</script>\n',
  );
  assert.deepEqual(
    blocks.slice(0, 3).map(b => [b.start, b.end]),
    [
      [1, 1],
      [3, 3],
      [5, 5],
    ],
  );
  assert.match(blocks[1]!.html, /<strong>important<\/strong> <code>note<\/code>/);
  assert.match(blocks[2]!.html, /disabled/);
  const html = blocks.map(b => b.html).join(" ");
  assert.match(html, /href="https:\/\/example.invalid"/);
  assert.doesNotMatch(html, /javascript|onerror|<img|<script|alert\(1\)/);
});

test("highlights known fenced languages while preserving Markdown anchors and escaping code", () => {
  const blocks = renderBlocks(
    '## Heading\n\n```TS title=example\nconst html = "<script>";\n```\n\n> ```py\n> def test():\n>     return 1\n> ```\n\n```mystery\n<img onerror="alert(1)">\n```\n',
  );
  assert.deepEqual(
    blocks.map(({ start, end }) => [start, end]),
    [
      [1, 1],
      [3, 5],
      [7, 10],
      [12, 14],
    ],
  );
  assert.match(blocks[1]!.html, /class="hljs-keyword">const<\/span>/);
  assert.match(blocks[1]!.html, /&lt;script&gt;/);
  assert.doesNotMatch(blocks[1]!.html, /<script>/);
  assert.match(blocks[2]!.html, /class="hljs-keyword">def<\/span>/);
  assert.match(blocks[3]!.html, /<code class="language-mystery">&lt;img/);
  assert.doesNotMatch(blocks[3]!.html, /<img|hljs-/);
  assert.doesNotMatch(renderBlocks(`\`\`\`js\nconst big = '${"x".repeat(34 * 1024)}';\n\`\`\`\n`)[0]!.html, /hljs-/);
});

test("lexes Markdown once per snapshot and skips rendering on reuse", async t => {
  const { root } = await fixture(t);
  const quote = "> Build overview\n> ![Flow][chart]";
  await writeFile(join(root, "README.md"), `# Header\n\n${quote}\n\n[chart]: flow.png\n`);
  await writeFile(join(root, "flow.png"), Buffer.from([0, 1, 2]));
  const [workspace] = await discover(root, signal);
  const target = { mode: "markdown", path: "README.md" } as const;
  const lexer = t.mock.method(marked, "lexer");
  const parser = t.mock.method(marked, "parser");

  const built = await snapshot(workspace!, target, signal);
  assert.equal(lexer.mock.callCount(), 1);
  if (built.mode !== "markdown") assert.fail();
  const [, block] = built.blocks;
  assert.ok(block);
  assert.deepEqual([block.start, block.end, block.source], [3, 4, quote]);
  assert.match(block.html, /<img src="data:image\/png;base64,AAEC" alt="Flow"/);

  const parseCount = parser.mock.callCount();
  const reused = await snapshot(workspace!, target, signal, id => (id === built.id ? built : undefined));
  assert.equal(reused, built);
  assert.equal(parser.mock.callCount(), parseCount);
});

test("loads a paginated PR snapshot with its description and checks through gh and rejects a moving head", async t => {
  const { root, dir } = await fixture(t);
  const bin = join(dir, "bin");
  await mkdir(bin);
  const originalPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = originalPath;
  });
  process.env.PATH = `${bin}:${originalPath}`;
  await writeFile(
    join(bin, "gh"),
    `#!/usr/bin/env node
const args = process.argv.slice(2); const fs = require('fs');
if (args[0] === 'pr') {
  if (args.join(' ') !== 'pr view --json number,state,url') process.exit(1);
  const failure = ${JSON.stringify(join(dir, "gh-failure"))};
  if (fs.existsSync(failure)) { console.error(fs.readFileSync(failure, 'utf8')); process.exit(1); }
  const branch = require('child_process').execFileSync('git', ['branch', '--show-current'], {encoding:'utf8'}).trim();
  const number = branch === 'feature' ? 44 : Number(fs.readFileSync(${JSON.stringify(join(dir, "gh-number"))}, 'utf8'));
  console.log(JSON.stringify({number,state:'OPEN',url:'https://github.com/upstream/relay/pull/'+number}));
}
else if (args.at(-1).includes('/check-runs')) {
  if (fs.existsSync(${JSON.stringify(join(dir, "gh-checks-failure"))})) { console.error('gh: Resource not accessible by integration (HTTP 403)'); process.exit(1); }
  const app = {name:'GitHub Actions'};
  console.log(JSON.stringify([
    {total_count:5,check_runs:[{name:'build',status:'completed',conclusion:'success',html_url:'https://github.com/upstream/relay/runs/1',app},{name:'lint',status:'in_progress',conclusion:null,html_url:'javascript:alert(1)',app}]},
    {total_count:5,check_runs:[{name:'deploy-preview',status:'completed',conclusion:'cancelled',app},{name:'docs',status:'completed',conclusion:'skipped',app},{name:'e2e',status:'queued',conclusion:null,app}]},
  ]));
}
else if (args.at(-1).includes('/status')) {
  const statuses = fs.existsSync(${JSON.stringify(join(dir, "gh-checks-failure"))}) ? [] : [
    {context:'ci/jenkins',state:'failure',description:'Build #12 failed',target_url:'https://ci.example/12'},
    {context:'build',state:'success',description:null,target_url:null},
    {context:'lint',state:'failure',description:'Lint failed',target_url:'https://ci.example/lint'},
  ];
  console.log(JSON.stringify({state:'failure',statuses}));
}
else if (args.includes('--paginate')) console.log(JSON.stringify([[{filename:'new name.ts',previous_filename:'old name.ts',status:'renamed',patch:'@@ -8 +8 @@\\n-old\\n+new'}],[{filename:'asset',status:'added'}]]));
else { const file = ${JSON.stringify(join(dir, "gh-called"))};
const endpoint = args.at(-1); const moving = endpoint.endsWith('/pulls/43'); const moved = moving && fs.existsSync(file); if (moving) fs.writeFileSync(file,'');
const body = endpoint.endsWith('/pulls/44') ? null : '## Summary\\n\\n- [x] Ship it <script>alert(1)</script>\\n\\n<!-- template -->';
console.log(JSON.stringify({title:'Update',body,base:{ref:'main',sha:'base'},head:{ref:'feature',sha:moved?'changed':'head'},changed_files:2})); }
`,
    { mode: 0o755 },
  );
  const w = (await discover(root, signal))[0]!;
  await writeFile(join(dir, "gh-number"), "42");
  const result = await snapshot(w, { mode: "code", source: "pr" }, signal);
  if (result.mode !== "code") assert.fail();
  assert.equal(result.title, "PR #42 · Update");
  const { description, checks, ...identity } = result.pullRequest!;
  assert.deepEqual(identity, {
    number: 42,
    title: "Update",
    url: "https://github.com/upstream/relay/pull/42",
    repository: "upstream/relay",
    base: { ref: "main", sha: "base" },
    head: { ref: "feature", sha: "head" },
  });
  assert.match(description, /<h2>Summary<\/h2>/);
  assert.match(description, /<input type="checkbox" disabled checked/);
  assert.doesNotMatch(description, /<script|alert|template/);
  // Check runs and commit statuses merge by name, keep the worst state, and list failures first.
  assert.deepEqual(checks, {
    checks: [
      { name: "ci/jenkins", state: "failing", source: "Commit status", note: "Build #12 failed", url: "https://ci.example/12" },
      { name: "deploy-preview", state: "failing", source: "GitHub Actions", note: "cancelled", url: undefined },
      { name: "lint", state: "failing", source: "Commit status", note: "Lint failed", url: "https://ci.example/lint" },
      { name: "e2e", state: "pending", source: "GitHub Actions", note: "queued", url: undefined },
      { name: "build", state: "passing", source: "GitHub Actions", note: "", url: "https://github.com/upstream/relay/runs/1" },
      { name: "docs", state: "skipped", source: "GitHub Actions", note: "", url: undefined },
    ],
  });
  const unstaged = await snapshot(w, { mode: "code", source: "unstaged", ref: "" }, signal);
  assert.equal(unstaged.mode === "code" && unstaged.pullRequest, undefined);
  assert.equal(result.truncation.files, 0);
  assert.equal(result.files[0]?.oldPath, "old name.ts");
  assert.match(result.files[0]?.fingerprint ?? "", /^[a-f0-9]{64}$/);
  assert.equal(result.files[0]?.hunks[0]?.rows[1]?.new, 8);
  assert.match(result.files[1]?.notice ?? "", /did not provide/);
  await writeFile(join(dir, "gh-number"), "43");
  await assert.rejects(snapshot(w, { mode: "code", source: "pr" }, signal), /changed while loading/);
  const failure = join(dir, "gh-failure");
  await writeFile(failure, 'no pull requests found for branch "main"');
  await assert.rejects(snapshot(w, { mode: "code", source: "pr" }, signal), /No pull request is associated with branch main.*gh pr create/);
  await writeFile(failure, "You are not logged in to any GitHub hosts. Run gh auth login to authenticate.");
  await assert.rejects(snapshot(w, { mode: "code", source: "pr" }, signal), /GitHub CLI is not authenticated.*gh auth login/);
  await rm(failure);
  execFileSync("git", ["-C", root, "switch", "-qc", "feature"]);
  await writeFile(join(dir, "gh-checks-failure"), "");
  const switched = await snapshot(w, { mode: "code", source: "pr" }, signal);
  assert.equal(switched.title, "PR #44 · Update");
  if (switched.mode !== "code") assert.fail();
  // No description and unreadable checks leave the review itself intact.
  assert.equal(switched.pullRequest?.description, "");
  assert.deepEqual(switched.pullRequest?.checks, { checks: [], unavailable: "gh: Resource not accessible by integration (HTTP 403)" });
  assert.equal(switched.files.length, 2);
  execFileSync("git", ["-C", root, "checkout", "--detach", "-q", "HEAD"]);
  assert.equal((await discover(root, signal))[0]?.detached, true);
  await assert.rejects(snapshot(w, { mode: "code", source: "pr" }, signal), /HEAD is detached/);
});

test("loads and annotates deferred hunks from the exact snapshot", async t => {
  const { root, git } = await fixture(t);
  const path = join(root, "large.ts");
  const original = Array.from({ length: 4101 }, (_, i) => `const line${i} = ${i};`).join("\n") + "\n";
  await writeFile(path, original);
  git("add", "large.ts");
  git("commit", "-qm", "add large file");
  const firstContent = Array.from({ length: 4101 }, (_, i) => `const line${i} = ${i + 1};`).join("\n") + "\n";
  await writeFile(path, firstContent);
  const prompts: string[] = [];
  const server = await startReviewServer(root, { ...idlePi, sendPrompt: prompt => prompts.push(prompt) });
  t.after(server.close);
  const { raw, api } = client(server.url);
  const [{ id: workspace }] = await api("workspaces");
  const request = { workspace, target: { mode: "code", source: "unstaged" } };
  const { data: first, version } = await api("snapshot", request);
  const firstFile = first.files[0];
  assert.equal(firstFile.path, "large.ts");
  assert.equal(firstFile.hunks.length, 0);
  assert.equal(firstFile.deferred, true);
  assert.match(firstFile.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(first.truncation, { files: 1, hunks: 1, rows: 8202 });

  await writeFile(path, firstContent.replace("const line0 = 1;", "const line0 = 9;"));
  const full = await api("file-diff", { snapshot: first.id, path: "large.ts" });
  assert.equal(full.fingerprint, firstFile.fingerprint);
  assert.equal(full.hunks[0].rows.length, 8202);
  assert.equal(full.hunks[0].rows.at(-1).text, "const line4100 = 4101;");
  assert.ok(full.hunks[0].rows.some((row: { text: string }) => row.text === "const line0 = 1;"));
  assert.equal((await raw("/api/file-diff", { snapshot: first.id, path: "../README.md" })).status, 404);
  assert.equal((await raw("/api/file-diff", { snapshot: "0".repeat(24), path: "large.ts" })).status, 409);
  const draft = {
    id: "4aa29d20-0000-1111-2222-33334444ffff",
    snapshot: first.id,
    body: "Keep the final value",
    anchor: { kind: "diff", path: "large.ts", side: "new", start: 4101, end: 4101 },
    quote: "const line4100 = 4101;",
  };
  await api("drafts", { snapshot: first.id, version, drafts: [draft] });
  const second = await api("snapshot", request);
  assert.notEqual(second.data.files[0].fingerprint, firstFile.fingerprint);
  assert.equal(second.data.files[0].hunks.length, 0);
  assert.deepEqual(second.drafts, [{ ...draft, snapshot: second.data.id }]);
  const persisted = await api("drafts", { snapshot: second.data.id, version: second.version, drafts: second.drafts });
  await api("send", { snapshot: second.data.id, version: persisted.version, kind: "review", note: "" });
  assert.match(prompts[0]!, /"excerpt": "const line4100 = 4101;"/);
});

test("protects review APIs, scopes files, and persists drafts until session shutdown", async t => {
  const { root, dir } = await fixture(t);
  await writeFile(join(dir, "outside.md"), "outside the worktree");
  await symlink(join(dir, "outside.md"), join(root, "outside.md"));
  const delivered: string[] = [];
  let hasModel = true;
  const server = await startReviewServer(root, { ...idlePi, hasModel: () => hasModel, sendPrompt: prompt => delivered.push(prompt) });
  t.after(server.close);
  const { base, raw, api } = client(server.url);
  const page = await raw("/");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("connection"), "keep-alive");
  assert.equal((await raw("/api/workspaces", undefined, { authorization: "Bearer bad" })).status, 401);
  assert.equal((await raw("/api/workspaces", undefined, { Origin: "https://different.example" })).status, 403);
  const badHost = await new Promise<number | undefined>(resolve =>
    request(new URL("/api/workspaces", base), { headers: { Host: "elsewhere.invalid" } }, r => {
      r.resume();
      resolve(r.statusCode);
    }).end(),
  );
  assert.equal(badHost, 403);
  const [w] = await api("workspaces");
  const load = (path: string) => ({ workspace: w.id, target: { mode: "markdown", path } });
  const listed = await api("documents", { workspace: w.id });
  await writeFile(join(root, "later.md"), "# Later\n");
  assert.deepEqual(await api("documents", { workspace: w.id }), listed);
  assert.ok((await api("documents", { workspace: w.id, fresh: true })).includes("later.md"));
  assert.equal((await api("snapshot", load("later.md"))).data.path, "later.md");
  assert.equal((await raw("/api/snapshot", load("./README.md"))).status, 422);
  assert.equal((await raw("/api/snapshot", load("../outside.md"))).status, 422);
  assert.equal((await raw("/api/snapshot", load("outside.md"))).status, 422);
  const initial = await api("snapshot", load("README.md"));
  const s = initial.data.id,
    version = initial.version;
  const anchor = { kind: "markdown", path: "README.md", start: 3, end: 3, selection: "this text" };
  const draft = {
    id: "4aa29d20-0000-1111-2222-33334444ffff",
    anchor,
    snapshot: s,
    body: "Clarify this wording.",
    quote: "Keep **this text** here.",
  };
  const saved = await api("drafts", { snapshot: s, version, drafts: [draft] });
  assert.equal((await raw("/api/drafts", { snapshot: s, version, drafts: [] })).status, 409);
  assert.deepEqual((await api("snapshot", load("README.md"))).drafts, [draft]);
  assert.equal((await raw("/api/send", { snapshot: s, kind: "ask", anchor: { ...anchor, end: 99 }, note: "What?" })).status, 409);
  const submission = { snapshot: s, reviewVersion: saved.reviewVersion, kind: "review", note: "Focus on clarity." };
  hasModel = false;
  const rejected = await raw("/api/send", submission);
  assert.equal(rejected.status, 422);
  assert.match((await rejected.json()).error, /Select a model in Pi/);
  assert.deepEqual(await api("messages"), []);
  assert.deepEqual((await api("snapshot", load("README.md"))).drafts, [draft]);
  hasModel = true;
  const { message, version: heldVersion } = await api("send", submission);
  assert.equal(message.state, "queued");
  await setImmediate();
  assert.match(delivered[0] ?? "", /Clarify this wording/);
  assert.match(delivered[0] ?? "", /Keep \*\*this text\*\* here/);
  assert.equal((await api("snapshot", load("README.md"))).drafts.length, 0);
  assert.equal((await raw("/api/drafts", { snapshot: s, version: heldVersion, drafts: [draft] })).status, 409);
  const busy = await raw("/api/send", { snapshot: s, kind: "ask", anchor, note: "What?" });
  assert.equal(busy.status, 409);
  assert.match((await busy.json()).error, /already queued or running/);
  server.delivery!.messageEnded({ role: "user", content: delivered[0]!, timestamp: 0 });
  server.delivery!.agentSettled(true);
  assert.deepEqual(await api("messages"), [
    { ...message, state: "failed", reply: "The Pi run was stopped. Drafts are available again after Refresh." },
  ]);
  assert.deepEqual((await api("snapshot", load("README.md"))).drafts, [draft]);
  await server.close();
  await assert.rejects(raw("/api/workspaces"));
});

test("accepts forwarded loopback authorities while enforcing origin and authorization", async t => {
  const { root } = await fixture(t);
  const server = await startReviewServer(root, idlePi);
  t.after(server.close);
  const base = new URL(server.url);
  const port = base.port === "12345" ? "12346" : "12345";
  const host = `localhost:${port}`;
  const authorization = `Bearer ${base.hash.slice(1)}`;
  const sessionHeader = { "X-Pi-Session": await client(server.url).epoch() };
  const forwarded = (path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      request(
        new URL(path, base),
        {
          method: body === undefined ? "GET" : "POST",
          headers: { Host: host, ...sessionHeader, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
        },
        r => {
          r.resume();
          resolve(r.statusCode);
        },
      )
        .on("error", reject)
        .end(body);
    });
  assert.equal(await forwarded("/"), 200);
  assert.equal(await forwarded("/review.js", { "Sec-Fetch-Site": "same-origin" }), 200);
  assert.equal(await forwarded("/api/workspaces"), 401);
  assert.equal(await forwarded("/api/rescan", { authorization, Origin: `http://${host}`, "Sec-Fetch-Site": "same-origin" }, "{}"), 200);
  for (const alias of [`127.0.0.1:${port}`, `[::1]:${port}`]) {
    assert.equal(await forwarded("/api/workspaces", { authorization, Host: alias }), 200);
  }
  assert.equal(await forwarded("/api/workspaces", { authorization, Origin: base.origin }), 403);
  assert.equal(await forwarded("/api/workspaces", { authorization, "Sec-Fetch-Site": "cross-site" }), 403);
  assert.equal(await forwarded("/", { Host: `localhost.example:${port}` }), 403);
  assert.equal(await forwarded("/", { Host: "localhost:65536" }), 403);
});

test("lists and refreshes only top-level HTML visualizations at the Git root", async t => {
  const { root, dir } = await fixture(t);
  const cwd = join(root, "subdir");
  const directory = join(root, "visualizations");
  await mkdir(cwd);
  await mkdir(join(directory, "nested.html"), { recursive: true });
  await writeFile(join(dir, "outside.html"), "not a visualization");
  await writeFile(join(directory, "nested.html", "inside.html"), "nested");
  await writeFile(join(directory, "zeta.html"), "zeta");
  await writeFile(join(directory, "alpha.html"), "alpha");
  await writeFile(join(directory, "README.md"), "markdown");
  await writeFile(join(directory, "not-html.html\n"), "not an HTML extension");
  await symlink(join(dir, "outside.html"), join(directory, "link.html"));
  const server = await startReviewServer(cwd, idlePi);
  t.after(server.close);
  const { api, raw } = client(server.url);
  assert.deepEqual(await api("visualizations"), { directory, files: ["alpha.html", "zeta.html"] });
  for (const file of ["../alpha.html", "nested.html/inside.html", join(dir, "outside.html"), "nested.html", "link.html", "README.md"]) {
    assert.ok([400, 404].includes((await raw("/api/visualizations/preview", { file })).status), file);
  }
  const { url } = await api("visualizations/preview", { file: "alpha.html" });
  const preview = () => fetch(new URL(url, server.url));
  assert.match(await (await preview()).text(), /^alpha\n<script>/);
  await writeFile(join(directory, "alpha.html"), "updated alpha");
  await writeFile(join(directory, "beta.html"), "beta");
  assert.deepEqual((await api("visualizations")).files, ["alpha.html", "beta.html", "zeta.html"]);
  assert.match(await (await preview()).text(), /^updated alpha\n<script>/);
  await rm(join(directory, "alpha.html"));
  await symlink(join(dir, "outside.html"), join(directory, "alpha.html"));
  assert.notEqual((await preview()).status, 200);
});

test("uses the working directory outside Git and honors an absolute visualization override", async t => {
  const { dir, root } = await fixture(t);
  const directory = join(dir, "visualizations");
  const server = await startReviewServer(dir, idlePi);
  t.after(server.close);
  assert.deepEqual(await client(server.url).api("visualizations"), { directory, files: [] });
  await mkdir(directory);
  await writeFile(join(directory, "chart.html"), "chart");
  assert.deepEqual(await client(server.url).api("visualizations"), { directory, files: ["chart.html"] });
  server.attach(root, idlePi, undefined, undefined, directory);
  assert.deepEqual(await client(server.url).api("visualizations"), { directory, files: ["chart.html"] });
});

test("requires dashboard credentials and limits preview grants by file, time, and session", async t => {
  const { root } = await fixture(t);
  const directory = join(root, "visualizations");
  await mkdir(directory);
  await writeFile(join(directory, "chart.html"), "chart");
  await writeFile(join(directory, "other.html"), "other");
  const server = await startReviewServer(root, idlePi);
  t.after(server.close);
  const { base, api, raw } = client(server.url);
  const file = { file: "chart.html" };
  for (const [path, body] of [
    ["/api/visualizations", undefined],
    ["/api/visualizations/preview", file],
  ] as const) {
    assert.equal((await raw(path, body, { authorization: "" })).status, 401);
    assert.equal((await raw(path, body, { "X-Pi-Session": "stale" })).status, 409);
  }
  assert.equal((await raw("/visualization-preview")).status, 404);
  t.mock.timers.enable({ apis: ["Date"] });
  const { url } = await api("visualizations/preview", file);
  const preview = new URL(url, base);
  preview.searchParams.set("file", "other.html");
  assert.equal(preview.hash, "");
  assert.equal(preview.pathname, "/visualization-preview");
  const response = await fetch(preview);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy") ?? "", /^sandbox allow-scripts; default-src 'none';/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.match(await response.text(), /^chart\n<script>/);
  assert.equal((await raw(url, undefined, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  const grant = preview.searchParams.get("grant");
  assert.ok(grant);
  assert.equal((await raw("/api/visualizations", undefined, { authorization: `Bearer ${grant}` })).status, 401);
  t.mock.timers.tick(60_000);
  assert.equal((await fetch(preview)).status, 404);
  const fresh = await api("visualizations/preview", file);
  assert.equal((await fetch(new URL(fresh.url, base))).status, 200);
  server.attach(root, idlePi);
  assert.equal((await fetch(new URL(fresh.url, base))).status, 404);
});

test("dashboard starts a listener, keep review delivery, and revoke the URL on stop", async t => {
  const { root } = await fixture(t);
  const handlers = new Map<string, (...args: any[]) => any>();
  const sends: string[] = [];
  const theme = { fg: (_color: string, text: string) => text };
  let status: string | undefined, widget: string[] | undefined;
  const notifications: string[] = [];
  let idle = false;
  await mkdir(join(root, "charts"));
  await writeFile(join(root, "charts", "saved.html"), "saved");
  const ctx = {
    cwd: root,
    hasUI: true,
    mode: "tui",
    model: { id: "test" },
    isIdle: () => idle,
    ui: {
      theme,
      notify: (text: string) => notifications.push(text),
      setStatus: (key: string, text?: string) => {
        assert.equal(key, "pi-dashboard");
        status = text;
      },
      setWidget: (_key: string, content?: string[]) => {
        widget = content;
      },
    },
  };
  await review({
    registerMessageRenderer: () => {},
    getSettings: () => ({
      dashboard: { theme: "mocha", markdownTheme: "paper", ignored: "not sent", page: "nope", visualizationsDirectory: "charts" },
    }),
    registerCommand: (name: string, { handler }: { handler: (...args: any[]) => any }) => handlers.set(name, handler),
    on: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn),
    sendUserMessage: (text: string, options: unknown) => {
      assert.deepEqual(options, { deliverAs: "followUp" });
      sends.push(text);
    },
  } as unknown as Parameters<typeof review>[0]);
  const dashboard = handlers.get("dashboard")!;
  t.after(() => handlers.get("session_shutdown")!({ reason: "quit" }, ctx));
  await dashboard("url", ctx);
  assert.equal(notifications.at(-1), "Run /dashboard to start the dashboard.");
  const opening = dashboard("", ctx);
  await Promise.all([opening, dashboard("stop", ctx)]);
  assert.equal(status, undefined);
  await Promise.all([dashboard("", ctx), dashboard("", ctx)]);
  const ready = status;
  assert.ok(ready);
  assert.equal(stripTerminalSequences(ready), "dashboard · ● Ready · Open ↗");
  const url = getOsc8LinkAtColumn(ready, visibleWidth(ready) - 1);
  assert.ok(url);
  assert.equal(widget, undefined);
  assert.equal(new URL(url).pathname, "/");
  assert.equal(new URL(url).search, "?repo&md=");
  await dashboard("url", ctx);
  assert.equal(notifications.at(-1), url);
  await dashboard("", { ...ctx, mode: "rpc" });
  assert.deepEqual(widget, ["Dashboard · Ready", url]);
  await dashboard("", ctx);
  assert.equal(getOsc8LinkAtColumn(status!, visibleWidth(status!) - 1), url);
  const { api, raw } = client(url);
  assert.deepEqual(await api("appearance"), {
    theme: "mocha",
    markdownTheme: "paper",
    diffMode: "unified",
    wrapLines: true,
    textSize: "normal",
    pollMs: 3000,
    requestTimeoutMs: 15000,
  });
  assert.deepEqual(await api("visualizations"), { directory: join(root, "charts"), files: ["saved.html"] });
  assert.ok(notifications.some(text => text.includes("dashboard.page")));
  assert.equal((await raw("/api/appearance", undefined, { authorization: "Bearer bad" })).status, 401);
  const [w] = await api("workspaces");
  const { data } = await api("snapshot", { workspace: w.id, target: { mode: "markdown", path: "README.md" } });
  const { message } = await api("send", {
    snapshot: data.id,
    kind: "ask",
    note: "What does this mean?",
    anchor: { kind: "file", path: "README.md" },
  });
  await setImmediate();
  assert.equal(sends.length, 0);
  assert.match(status ?? "", /Question queued/);
  idle = true;
  handlers.get("agent_settled")!({ aborted: false }, ctx);
  assert.equal(sends.length, 0);
  // A later settled handler (the composer queue) can start a terminal prompt before Review checks idle.
  idle = false;
  await setImmediate();
  assert.equal(sends.length, 0);
  assert.equal((await api("messages"))[0].state, "queued");
  idle = true;
  handlers.get("agent_settled")!({ aborted: false }, ctx);
  await setImmediate();
  assert.equal(sends.length, 1);
  assert.match(sends[0]!, /Do not edit files/);
  const end = handlers.get("message_end")!;
  end({ message: { role: "user", content: sends[0] } }, ctx);
  end({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "This is a guide." }] } }, ctx);
  handlers.get("agent_settled")!({ aborted: false }, ctx);
  assert.deepEqual((await api("messages"))[0], {
    ...message,
    state: "answered",
    reply: "This is a guide.",
    replyHtml: "<p>This is a guide.</p>\n",
  });
  assert.match(status ?? "", /Question sent/);
  await dashboard("stop", ctx);
  assert.equal(status, undefined);
  await assert.rejects(raw("/"));
});

test("fresh sessions keep the URL but isolate drafts, inspection grants, and delivery", async t => {
  const { root } = await fixture(t);
  async function runtime(file: string) {
    const handlers = new Map<string, (...args: any[]) => any>();
    const sends: string[] = [];
    let status: string | undefined;
    let idle = false;
    const ctx = {
      cwd: root,
      hasUI: true,
      mode: "tui",
      model: { id: "test" },
      isIdle: () => idle,
      getContextUsage: () => undefined,
      sessionManager: {
        getSessionFile: () => file,
        getBranch: () => [],
        buildSessionProjection: () => ({ messages: [] }),
      },
      ui: {
        theme: { fg: (_color: string, text: string) => text },
        setStatus: (_key: string, text?: string) => {
          status = text;
        },
      },
    };
    await review({
      registerMessageRenderer: () => {},
      getSettings: () => ({}),
      registerCommand: (name: string, { handler }: { handler: (...args: any[]) => any }) => handlers.set(name, handler),
      on: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn),
      sendUserMessage: (text: string) => sends.push(text),
    } as unknown as Parameters<typeof review>[0]);
    const start = () => handlers.get("session_start")!({ reason: "new" }, ctx);
    const shutdown = (reason: string, targetSessionFile?: string) => handlers.get("session_shutdown")!({ reason, targetSessionFile }, ctx);
    t.after(() => shutdown("quit"));
    const settle = () => {
      idle = true;
      handlers.get("agent_settled")!({ aborted: false }, ctx);
    };
    return {
      start,
      shutdown,
      settle,
      sends,
      observe: (content: string) => handlers.get("context_with_system")!({ messages: [{ role: "user", content }] }, ctx),
      run: () => handlers.get("dashboard")!("", ctx),
      url: () => status && getOsc8LinkAtColumn(status, visibleWidth(status) - 1),
    };
  }
  const old = await runtime("old.jsonl");
  await old.run();
  const url = old.url();
  assert.ok(url);
  const prior = client(url);
  old.observe("old session context");
  assert.equal((await prior.api("context/usage")).breakdown.source, "observed");
  const [workspace] = await prior.api("workspaces");
  const target = { workspace: workspace.id, target: { mode: "markdown", path: "README.md" } };
  const { data, version } = await prior.api("snapshot", target);
  const anchor = { kind: "file", path: "README.md" };
  const ask = { snapshot: data.id, kind: "ask", note: "Check this draft", anchor };
  await prior.api("drafts", {
    snapshot: data.id,
    version,
    drafts: [{ id: "4aa29d20-0000-1111-2222-33334444ffff", snapshot: data.id, body: "Old draft", anchor, quote: "" }],
  });
  const { grant } = await prior.api("context/inspection", { enabled: true });
  await prior.api("send", ask);
  await old.shutdown("new", "fresh.jsonl");
  assert.equal(old.url(), undefined);
  assert.equal((await prior.raw("/")).status, 200);
  assert.equal((await prior.raw("/api/send", ask)).status, 503);

  const fresh = await runtime("fresh.jsonl");
  await fresh.start();
  assert.equal(fresh.url(), url);
  const next = client(url);
  assert.notEqual(await next.epoch(), await prior.epoch());
  assert.equal((await next.api("context/usage")).breakdown.source, "reconstructed");
  fresh.observe("new session context");
  assert.equal((await next.api("context/usage")).breakdown.source, "observed");
  assert.deepEqual(await next.api("messages"), []);
  const refreshed = await next.api("snapshot", target);
  assert.deepEqual(refreshed.drafts, []);
  assert.equal((await next.raw("/api/context/content", undefined, { "X-Pi-Inspection": grant })).status, 403);
  for (const [path, body] of [
    ["/api/messages", undefined],
    ["/api/send", ask],
  ] as const) {
    const stale = await prior.raw(path, body);
    assert.equal(stale.status, 409);
    assert.equal(stale.headers.get("x-pi-session-changed"), "1");
  }
  assert.deepEqual(await next.api("messages"), []);
  const { message } = await next.api("send", { ...ask, snapshot: refreshed.data.id });
  old.settle();
  await setImmediate();
  assert.deepEqual(old.sends, []);
  assert.equal(fresh.sends.length, 0);
  fresh.settle();
  await setImmediate();
  assert.equal(fresh.sends.length, 1);
  assert.ok(fresh.sends[0]?.includes(`[${message.id}]`));
  await fresh.shutdown("quit");
  await assert.rejects(next.raw("/"));
});

test("pages carry the session epoch and link assets by content hash", async t => {
  const { root } = await fixture(t);
  const server = await startReviewServer(root, idlePi);
  t.after(server.close);
  const base = new URL(server.url);
  const page = await (await fetch(new URL("/", base))).text();
  assert.equal(page.match(/name="pi-session" content="(\w+)"/)?.[1], await client(server.url).epoch());
  const script = page.match(/src="(\/review\.js\?v=[\w-]+)"/)?.[1];
  assert.ok(script);
  const versioned = await fetch(new URL(script, base));
  assert.match(versioned.headers.get("cache-control") ?? "", /immutable/);
  assert.match(await versioned.text(), /from "\.\/session\.js\?v=[\w-]+"/);
  const plain = await fetch(new URL("/review.js", base));
  assert.equal(plain.headers.get("cache-control"), "no-cache");
  assert.equal((await fetch(new URL("/review.js", base), { headers: { "If-None-Match": plain.headers.get("etag")! } })).status, 304);
});

test("keeps a directory on the same port and falls back to a free one when it is taken", async t => {
  const { root } = await fixture(t);
  const { preferredPorts } = await import("../server.ts");
  const ports = preferredPorts("/work/a");
  assert.deepEqual(ports, preferredPorts("/work/a"));
  assert.equal(new Set(ports).size, ports.length);
  assert.equal(ports.at(-1), 0);
  assert.ok(ports.slice(0, -1).every(p => p >= 30000 && p < 32768));
  const first = await startReviewServer(root, idlePi);
  const second = await startReviewServer(root, idlePi);
  t.after(() => {
    void first.close();
    void second.close();
  });
  assert.equal(Number(new URL(first.url).port), preferredPorts(root)[0]);
  assert.notEqual(new URL(first.url).port, new URL(second.url).port);
});
