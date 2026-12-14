import assert from "node:assert/strict";
import { test } from "node:test";
import { identifierAt } from "../symbols.js";

test("finds the identifier under or just before an offset", () => {
  const text = "  const $el = obj.naïveValue(x_1) + 42;";
  const at = word => identifierAt(text, text.indexOf(word) + 1)?.name;
  assert.equal(at("const"), "const");
  assert.equal(at("$el"), "$el");
  assert.equal(at("naïve"), "naïveValue");
  assert.equal(at("x_1"), "x_1");
  assert.deepEqual(identifierAt(text, text.indexOf("obj") + 3), { name: "obj", start: 14, end: 17 });
  assert.equal(identifierAt(text, 0), null);
  assert.equal(identifierAt(text, text.indexOf("42") + 1), null);
  assert.equal(identifierAt(text, text.indexOf("+")), null);
  assert.equal(identifierAt("", 0), null);
  assert.equal(identifierAt("x".repeat(129), 3), null);
});
