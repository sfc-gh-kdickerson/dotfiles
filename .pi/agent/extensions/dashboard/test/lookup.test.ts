import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { findDefinitions, readFileText } from "../lookup.ts";
import { startReviewServer } from "../server.ts";

const signal = new AbortController().signal;
const idlePi = { isIdle: () => true, hasModel: () => true, sendPrompt: () => {} };
async function repository(t: TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "pi-lookup-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "repo");
  await mkdir(root);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Review Test");
  git("config", "user.email", "review@example.invalid");
  const write = async (path: string, text: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  };
  return { dir, root, git, write };
}
function client(url: string) {
  const base = new URL(url),
    authorization = `Bearer ${base.hash.slice(1)}`;
  let epoch: Promise<string> | undefined;
  const raw = async (name: string, body?: unknown) => {
    epoch ??= fetch(`${base.origin}/api/session`, { headers: { authorization } }).then(async r => (await r.json()).epoch);
    const json: Record<string, string> = body === undefined ? {} : { "Content-Type": "application/json" };
    return fetch(`${base.origin}/api/${name}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization, ...json, "X-Pi-Session": await epoch },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  };
  const api = async (name: string, body?: unknown) => {
    const response = await raw(name, body);
    const value = await response.json();
    assert.ok(response.ok, JSON.stringify(value));
    return value;
  };
  return { raw, api };
}
type Found = { definitions: { path: string; line: number; text: string; comment?: string[]; inReview: boolean }[]; truncated: boolean };
const where = (result: Found) => result.definitions.map(d => `${d.path}:${d.line}`);

test("looks up definitions at the reviewed commit, not the working tree, best match first", async t => {
  const { root, git, write } = await repository(t);
  await write("lib/util.ts", "// Adds one.\nexport function helper(x: number) {\n  return x + 1;\n}\n");
  await write("src/main.ts", 'import { helper } from "../lib/util.ts";\nconsole.log(helper(1));\n');
  await write("src/near.ts", "export const shared = 1;\n");
  await write("deep/a/b/far.ts", "export const shared = 2;\n");
  await write("tools/shared.py", "def shared():\n    pass\n");
  await write("README.md", "# Notes\n");
  git("add", ".");
  git("commit", "-qm", "base");
  await write("src/main.ts", 'import { helper } from "../lib/util.ts";\nexport function shared() {}\nconsole.log(helper(shared()));\n');
  git("commit", "-qam", "use shared");
  const head = git("rev-parse", "HEAD").trim();
  // The working tree moves the helper; a commit review must still find it where the commit has it.
  await write("lib/util.ts", "\n\n\n// Adds one.\nexport function helper(x: number) {\n  return x + 1;\n}\n");
  await write("src/untracked.ts", "export function fresh() {}\n");

  const server = await startReviewServer(root, idlePi);
  t.after(server.close);
  const { raw, api } = client(server.url);
  const [{ id: workspace }] = await api("workspaces");
  const commit = await api("snapshot", { workspace, target: { mode: "code", source: "commit", ref: "HEAD" } });
  assert.deepEqual(commit.data.lookup, { kind: "tree", oid: head });
  const lookup = (snapshot: string, symbol: unknown, path = "src/main.ts") => api("definitions", { snapshot, symbol, path });

  const atCommit: Found = await lookup(commit.data.id, "helper");
  assert.deepEqual(where(atCommit), ["lib/util.ts:2"]);
  assert.deepEqual(atCommit.definitions[0]!.comment, ["// Adds one."]);
  assert.equal(atCommit.definitions[0]!.inReview, false);
  assert.deepEqual((await lookup(commit.data.id, "fresh")).definitions, []);

  // Same file, then files in the review, then nearby folders, then other languages.
  const shared: Found = await lookup(commit.data.id, "shared");
  assert.deepEqual(where(shared), ["src/main.ts:2", "src/near.ts:1", "deep/a/b/far.ts:1", "tools/shared.py:1"]);
  assert.equal(shared.definitions[0]!.inReview, true);
  assert.deepEqual(where(await lookup(commit.data.id, "shared", "tools/run.py"))[0], "tools/shared.py:1");

  const unstaged = await api("snapshot", { workspace, target: { mode: "code", source: "unstaged" } });
  assert.deepEqual(unstaged.data.lookup, { kind: "worktree" });
  assert.deepEqual(where(await lookup(unstaged.data.id, "helper")), ["lib/util.ts:5"]);
  assert.deepEqual(where(await lookup(unstaged.data.id, "fresh")), ["src/untracked.ts:1"]);

  // The file view reads the same revision, highlighted, around the requested line.
  const file = await api("file-text", { snapshot: commit.data.id, path: "lib/util.ts", line: 2 });
  assert.deepEqual([file.start, file.line, file.total, file.truncated, file.revision], [1, 2, 4, false, head]);
  assert.equal(file.lines[1], "export function helper(x: number) {");
  assert.match(file.html[1], /<span class="hljs-keyword">function<\/span>/);
  const live = await api("file-text", { snapshot: unstaged.data.id, path: "lib/util.ts", line: 5 });
  assert.deepEqual([live.lines[4], live.revision], ["export function helper(x: number) {", "working tree"]);

  for (const symbol of ["a.b", "-e", "--all", "x|y", "(", "foo bar", "1x", "x".repeat(129), "", 3, undefined])
    assert.equal((await raw("definitions", { snapshot: commit.data.id, symbol, path: "src/main.ts" })).status, 400, String(symbol));
  for (const path of ["../outside.ts", "/etc/passwd", "a/./b.ts", "", "a//b.ts"]) {
    assert.equal((await raw("definitions", { snapshot: commit.data.id, symbol: "helper", path })).status, 400, path);
    assert.equal((await raw("file-text", { snapshot: commit.data.id, path, line: 1 })).status, 400, path);
  }
  assert.equal((await raw("file-text", { snapshot: commit.data.id, path: "lib/util.ts", line: 0 })).status, 400);
  assert.equal((await raw("file-text", { snapshot: commit.data.id, path: "lib", line: 1 })).status, 422);
  assert.equal((await raw("definitions", { snapshot: "0".repeat(24), symbol: "helper", path: "src/main.ts" })).status, 409);
  const markdown = await api("snapshot", { workspace, target: { mode: "markdown", path: "README.md" } });
  assert.equal((await raw("definitions", { snapshot: markdown.data.id, symbol: "x", path: "README.md" })).status, 400);
});

test("stays inside a nested workspace, skips symlinks, caps results, and degrades for a missing revision", async t => {
  const { dir, root, git, write } = await repository(t);
  await write("outside.ts", "export function target() {}\n");
  await write("projects/demo/inside.ts", "export function target() {}\n");
  for (let i = 0; i < 60; i++) await write(`projects/demo/many/m${i}.ts`, "export const many = 1;\n");
  await write("projects/demo/big.ts", Array.from({ length: 1000 }, (_, i) => `const line${i} = ${i};`).join("\n") + "\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const head = git("rev-parse", "HEAD").trim();
  const demo = join(root, "projects", "demo");
  await writeFile(join(dir, "elsewhere.ts"), "export function target() {}\n");
  await symlink(join(dir, "elsewhere.ts"), join(demo, "linked.ts"));
  await symlink(join(root, "outside.ts"), join(demo, "linked-outside.ts"));
  const tree = { kind: "tree", oid: head } as const;

  for (const revision of [tree, { kind: "worktree" } as const]) {
    const found = await findDefinitions(demo, revision, "target", "inside.ts", new Set(), signal);
    assert.deepEqual(where(found), ["inside.ts:1"], revision.kind);
  }
  const many = await findDefinitions(demo, tree, "many", "many/m0.ts", new Set(), signal);
  assert.equal(many.definitions.length, 50);
  assert.equal(many.truncated, true);
  assert.equal(many.definitions[0]!.path, "many/m0.ts");

  const window = await readFileText(demo, tree, "big.ts", 900, signal);
  assert.deepEqual([window.start, window.lines.length, window.total, window.truncated], [601, 400, 1000, true]);
  assert.equal(window.lines[900 - window.start], "const line899 = 899;");
  await assert.rejects(readFileText(demo, { kind: "worktree" }, "linked.ts", 1, signal), /symbolic link/);

  // A pull request head that was never fetched, or an identifier that isn't an object ID.
  for (const oid of ["0".repeat(40), "head"]) {
    const missing = await findDefinitions(demo, { kind: "tree", oid }, "target", "inside.ts", new Set(), signal);
    assert.deepEqual(missing, {
      symbol: "target",
      definitions: [],
      truncated: false,
      unavailable: "Definition lookup is unavailable for this revision.",
    });
    await assert.rejects(readFileText(demo, { kind: "tree", oid }, "inside.ts", 1, signal), /unavailable for this revision/);
  }
});
