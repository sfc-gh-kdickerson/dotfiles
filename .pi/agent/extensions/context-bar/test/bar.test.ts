import assert from "node:assert/strict";
import { test } from "node:test";
import { usedCells } from "../index.ts";

test("fills against model capacity rather than the length of session history", () => {
  assert.equal(usedCells(32, 58_300, 272_000), 7);
  assert.equal(usedCells(32, 0, 272_000), 0);
  assert.equal(usedCells(32, null, 272_000), 0);
  assert.equal(usedCells(32, 300_000, 272_000), 32);
  assert.equal(usedCells(4, 1, 272_000), 1);
});
