import assert from "node:assert/strict";
import test from "node:test";
import { decodeSection } from "../agent/extensions/lib/settings.ts";
import { changedFilesSettings } from "../agent/extensions/session-files.ts";

test("changedFiles takes its defaults when unset", () => {
  assert.deepEqual(decodeSection(changedFilesSettings, {}).value, { enabled: true });
});

test("invalid changedFiles.enabled falls back to the default", () => {
  const changed = decodeSection(changedFilesSettings, { changedFiles: { enabled: "no" } });
  assert.deepEqual(changed.value, { enabled: true });
  assert.deepEqual(
    changed.problems.map(problem => problem.split(":")[0]),
    ["changedFiles.enabled"],
  );
});
