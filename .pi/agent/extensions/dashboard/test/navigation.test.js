import assert from "node:assert/strict";
import { test } from "node:test";
import { fileTree, findFiles } from "../navigation.js";

const paths = [
  "src/ui/FileTree.ts",
  "docs/setup/Quick Start.md",
  "src/tree-helper.ts",
  "File Tree.md",
  "src/ui/theme.ts",
  "__proto__/notes.md",
];

test("groups nested files without losing their original paths", () => {
  const tree = fileTree(paths);
  assert.deepEqual(tree.files, [{ path: "File Tree.md", name: "File Tree.md" }]);
  assert.equal(tree.folders.get("src").folders.get("ui").path, "src/ui/");
  assert.deepEqual(
    tree.folders
      .get("src")
      .folders.get("ui")
      .files.map(file => file.path),
    ["src/ui/FileTree.ts", "src/ui/theme.ts"],
  );
  assert.equal(tree.folders.get("__proto__").files[0].path, "__proto__/notes.md");
});

test("ranks fuzzy filename matches and supports terms from directory and file names", () => {
  assert.equal(findFiles(paths, "filetr")[0], "src/ui/FileTree.ts");
  assert.ok(findFiles(paths, "fltr").includes("File Tree.md"));
  assert.deepEqual(findFiles(paths, "  DOCS qst  "), ["docs/setup/Quick Start.md"]);
  assert.deepEqual(findFiles(paths, "src/ thm"), ["src/ui/theme.ts"]);
  assert.deepEqual(findFiles(paths, "no-match"), []);
  assert.equal(findFiles(paths, "", "src/ui/theme.ts")[0], "src/ui/theme.ts");
});
