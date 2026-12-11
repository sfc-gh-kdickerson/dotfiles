import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readDashboard } from "../agent/work-extensions/slack-track/bot/dashboard.ts";
import { createDashboard } from "../agent/work-extensions/slack-track/dashboard.ts";
import { sharedEvents } from "./fake-pi.ts";

test("dashboard collects optional providers by event and ignores malformed snapshots", () => {
  const events = sharedEvents();
  const ctx = { sessionManager: { getLeafId: () => null, getBranch: () => [] } } as unknown as ExtensionContext;
  const collect = createDashboard(events, ctx);
  assert.equal(collect(), undefined);

  const offProcesses = events.on("processes:request:list", request => {
    const { reply } = request as { reply(value: unknown): void };
    reply([
      null,
      { name: "missing ID", status: "running" },
      { id: "1", name: "older build", status: "exited", exitCode: "2", endTime: Infinity, startTime: 20 },
      { id: "2", name: "newer build", status: "exited", exitCode: 2, endTime: 30, command: "private command" },
      { id: "3", name: "dev server", status: "running", startTime: 10, cwd: "/private/path" },
    ]);
    reply({ invalid: true });
  });
  const offSubagents = events.on("work-dock:v1:collect", request => {
    const { add } = request as { add(value: unknown): void };
    add(null);
    add({ id: "subagents", snapshot: false });
    add({ id: "subagents", snapshot: () => ({ label: "not a list" }) });
    add({
      id: "subagents",
      snapshot() {
        throw new Error("optional provider failed");
      },
    });
    add({
      id: "subagents",
      snapshot: () => [
        null,
        { label: "running subagent", status: "running" },
        { label: "needs input", status: "waiting", secondary: "private" },
      ],
    });
  });
  const url = "https://github.com/team/repo/pull/12";
  const offPrs = events.on("session-prs:v1:snapshot", request => {
    const { reply } = request as { reply(value: unknown): void };
    reply([null, { url, ci: "passed", review: "APPROVED_BLOCKED", state: "OPEN", title: "private title" }]);
    reply("not a list");
  });
  assert.deepEqual(collect(), {
    model: undefined,
    processes: [
      { name: "dev server", state: "running" },
      { name: "newer build", state: "failed" },
      { name: "older build", state: "exited" },
    ],
    subagents: [
      { name: "needs input", state: "waiting" },
      { name: "running subagent", state: "running" },
    ],
    prs: [{ url, label: "team/repo#12", ci: "passed", review: "APPROVED_BLOCKED", state: "OPEN" }],
    plan: undefined,
  });
  offSubagents();
  offProcesses();
  offPrs();
  assert.equal(collect(), undefined);
});

test("dashboard PR links must already be canonical HTTPS URLs and labels come from the URL", () => {
  const base = "https://github.com/team/repo/pull/";
  const enterprise = "https://git.example.com/some-team/Some_Repo/pull/2";
  const url = `${base}${Number.MAX_SAFE_INTEGER}`;
  const invalid = [
    "team/repo#1",
    "http://github.com/team/repo/pull/1",
    "https://user@github.com/team/repo/pull/1",
    `${base}1/files`,
    `${base}1?x=1`,
    `${base}1#section`,
    `${base}1\n`,
    `${base}1|other link`,
    `${base}01`,
    `${base}9007199254740992`,
    `https://github.com/team/${"a".repeat(256)}/pull/1`,
  ];
  const dashboard = readDashboard({
    prs: [...invalid.map(url => ({ url })), { url: enterprise, label: "forged", state: "unknown", ci: "passed", review: {} }, { url }],
  });
  assert.deepEqual(dashboard?.prs, [
    { url: enterprise, label: "some-team/Some_Repo#2", state: undefined, ci: "passed", review: undefined },
    { url, label: "team/repo#9007199254740991", state: undefined, ci: undefined, review: undefined },
  ]);
});
