import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSlackEnv } from "../agent/work-extensions/slack-track/local-config.ts";

test("Pi Slack reads the owner from a private local env file", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-slack-env-"));
  const file = join(dir, ".env");
  try {
    assert.throws(() => readSlackEnv(dir), /Create ~\/\.config\/pi-slack\/\.env/);
    writeFileSync(file, "SLACK_APP_ID=ATEST01\n", { mode: 0o600 });
    assert.throws(() => readSlackEnv(dir), /Set SLACK_OWNER_USER_ID/);
    writeFileSync(file, "SLACK_APP_ID=ATEST01\nSLACK_OWNER_USER_ID=UTEST01\n");
    const { env, ownerId } = readSlackEnv(dir);
    assert.equal(ownerId, "UTEST01");
    assert.equal(env.SLACK_APP_ID, "ATEST01");
    chmodSync(file, 0o644);
    assert.throws(() => readSlackEnv(dir), /private regular files/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
