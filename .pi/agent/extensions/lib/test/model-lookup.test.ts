import assert from "node:assert/strict";
import test from "node:test";
import { lookupModel } from "../model-lookup.ts";

test("model lookup prefers an exact qualified reference, then requires a unique bare ID", () => {
  const qualified = { provider: "vendor", id: "model" };
  const unique = { provider: "other", id: "unique" };
  const models = [
    { provider: "other", id: "vendor/model" },
    { provider: "third", id: "vendor/model" },
    qualified,
    { provider: "other", id: "model" },
    unique,
  ] as const;

  assert.deepEqual(lookupModel(models, "vendor/model"), { kind: "found", model: qualified });
  assert.deepEqual(lookupModel(models, "unique"), { kind: "found", model: unique });
  assert.deepEqual(lookupModel(models, "model"), { kind: "ambiguous" });
  assert.deepEqual(lookupModel(models, "missing/model"), { kind: "missing" });
  assert.deepEqual(lookupModel(models, " vendor/model "), { kind: "missing" });
});
