import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EMPTY_DENIALS } from "../definitions.ts";
import { loadPiMcpConfig } from "../mcp-config.ts";
import { filterMcpConfig } from "../session.ts";

test("Pi MCP reader preserves trusted overrides, global configuration, errors, and inherited denials", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-mcp-contract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  const global = {
    command: "offline-fixture-never-executed",
    args: ["global-argument"],
    env: { FIXTURE_VALUE: "synthetic" },
  };
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { "shared-server": global } }));
  const project = join(cwd, ".pi", "mcp.json");
  writeFileSync(
    project,
    JSON.stringify({
      autoEnableCodemode: false,
      mcpServers: {
        "shared-server": { enabled: false, exposure: "deferred" },
        local: { command: "another-offline-fixture" },
      },
    }),
  );
  const load = await loadPiMcpConfig();
  const untrusted = load({ agentDir, cwd, projectTrusted: false });
  assert.deepEqual(untrusted.errors, []);
  assert.deepEqual(
    untrusted.servers.map(server => server.name),
    ["shared-server"],
  );
  assert.deepEqual(untrusted.servers[0]?.config, global);
  const trusted = load({ agentDir, cwd, projectTrusted: true });
  assert.deepEqual(trusted.errors, []);
  assert.equal(trusted.autoEnableCodemode, false);
  assert.deepEqual(
    trusted.servers.map(server => server.name),
    ["shared-server", "local"],
  );
  assert.deepEqual(trusted.servers[0]?.config, { ...global, enabled: false, exposure: "deferred" });
  assert.equal(trusted.servers[0]?.source, join(agentDir, "mcp.json"));
  const filtered = filterMcpConfig(trusted, { ...EMPTY_DENIALS, mcp: ["shared_server"] });
  assert.deepEqual(
    filtered.servers.map(server => server.name),
    ["local"],
  );
  assert.equal(filtered.autoEnableCodemode, false);
  writeFileSync(project, "{ invalid fixture JSON");
  const invalid = load({ agentDir, cwd, projectTrusted: true });
  assert.equal(invalid.errors.length, 1);
  assert.ok(invalid.errors[0]?.includes(project));
  assert.deepEqual(filterMcpConfig(invalid, EMPTY_DENIALS).errors, invalid.errors);
  assert.deepEqual(load({ agentDir, cwd, projectTrusted: false }).errors, []);
});
