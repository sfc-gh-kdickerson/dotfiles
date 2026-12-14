import assert from "node:assert/strict";
import { test } from "node:test";
import { imagePath, renderBlocks } from "../sources.ts";

test("resolves image references inside the workspace only", () => {
  assert.equal(imagePath("notes/doc.md", "../docs/images/flow.png"), "docs/images/flow.png");
  assert.equal(imagePath("notes/doc.md", "a%20b.png?raw=1"), "notes/a b.png");
  assert.equal(imagePath("doc.md", "../outside.png"), undefined);
  assert.equal(imagePath("doc.md", "/etc/x.png"), undefined);
  assert.equal(imagePath("doc.md", "https://example.com/x.png"), undefined);
  assert.equal(imagePath("doc.md", "notes.txt"), undefined);
});

test("renders loaded images as data URIs and others as alt text", () => {
  const src = "data:image/png;base64,AAAA";
  const [block] = renderBlocks('![Flow "x"](flow.png) ![Gone](gone.png)', new Map([["flow.png", src]]));
  assert.ok(block);
  assert.match(block.html, new RegExp(`<img src="${src}" alt="Flow &quot;x&quot;"`));
  assert.match(block.html, /<span class="image-missing">\[image: Gone\]<\/span>/);
  const [remote] = renderBlocks("![x](javascript:alert(1))");
  assert.ok(remote);
  assert.doesNotMatch(remote.html, /<img/);
});
