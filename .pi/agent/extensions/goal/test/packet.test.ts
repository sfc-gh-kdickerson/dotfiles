import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { run } from "../../lib/exec.ts";
import { buildPacket } from "../packet.ts";
import type { Definition, Goal, Proposal } from "../state.ts";

const goal: Goal & { definition: Definition } = {
  id: "goal",
  originalRequest: "Fix the flake without retries",
  corrections: ["Preserve cancellation"],
  definition: { objective: "Fix teardown", verification: ["Explain the cause"] },
  reviews: 1,
  revisionUsed: false,
  phase: { kind: "active" },
};
const proposal: Proposal = { summary: "Fixed teardown", evidence: [{ criterion: 1, finding: "The logs show a race", refs: [] }] };
const temp = async (fn: (cwd: string) => Promise<void>) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-goal-packet-"));
  try {
    await fn(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};
const packet = (cwd: string, refs: string[], options: { branch?: SessionEntry[]; maxChars?: number } = {}) =>
  buildPacket({
    goal,
    proposal: { ...proposal, evidence: [{ ...proposal.evidence[0]!, refs }] },
    cwd,
    branch: options.branch ?? [],
    maxChars: options.maxChars ?? 24000,
  });

test("resolves file ranges and labels actual evidence separately from claims", async () =>
  temp(async cwd => {
    await mkdir(join(cwd, "src"));
    await writeFile(join(cwd, "src/fix.ts"), "first\nconst fixed = true;\nthird\n");
    const result = await packet(cwd, ["src/fix.ts:L2-L3"]);
    assert.equal(result.fits, true);
    assert.match(result.text, /originalRequest/);
    assert.match(result.text, /Preserve cancellation/);
    assert.match(result.text, /workerClaims/);
    assert.match(result.text, /2: const fixed = true/);
    assert.doesNotMatch(result.text, /1: first/);
    assert.match(result.text, /Current file/);
    assert.deepEqual(result.omissions, []);
  }));

test("FIFO file citations resolve as unresolved without hanging", async () =>
  temp(async cwd => {
    const fifo = join(cwd, "evidence.fifo");
    await run("mkfifo", [fifo], { cwd, timeoutMs: 5000 });
    const childCode = `
      import { buildPacket } from ${JSON.stringify(new URL("../packet.ts", import.meta.url).href)};
      const result = await buildPacket({
        goal: ${JSON.stringify(goal)},
        proposal: ${JSON.stringify({ ...proposal, evidence: [{ ...proposal.evidence[0]!, refs: [fifo] }] })},
        cwd: ${JSON.stringify(cwd)},
        branch: [],
        maxChars: 24000,
      });
      console.log(JSON.stringify(result.omissions));
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", childCode], {
      cwd,
      encoding: "utf8",
      timeout: 5000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const omissions: unknown = JSON.parse(child.stdout);
    assert.ok(Array.isArray(omissions));
    assert.match(omissions.join(" "), /evidence\.fifo: unresolved \(not a regular file\)/);
  }));

test("tool citations preserve provenance and honor the latest branch context edits", async () =>
  temp(async cwd => {
    const branch: SessionEntry[] = [
      {
        type: "message",
        id: "assistant",
        parentId: null,
        timestamp: "2026-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "test-call", name: "bash", arguments: { command: "npm test" } }],
          api: "openai-responses",
          provider: "test",
          model: "worker",
          stopReason: "toolUse",
          timestamp: 1,
          usage: {
            input: 0,
            output: 0,
            totalTokens: 0,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      },
      {
        type: "message",
        id: "result",
        parentId: "assistant",
        timestamp: "2026-01-01T00:00:01Z",
        message: {
          role: "toolResult",
          toolName: "bash",
          toolCallId: "test-call",
          content: [{ type: "text", text: "18 tests passed" }],
          isError: false,
          timestamp: 2,
        },
      },
    ];
    for (const ref of ["tool:test-call", "entry:result"]) {
      const result = await packet(cwd, [ref], { branch });
      assert.match(result.text, /18 tests passed/);
      assert.match(result.text, /npm test/);
      assert.match(result.text, /Historical output is not proof of the current checkout/);
      assert.match(result.text, /2026-01-01/);
    }
    const missing = await packet(cwd, ["tool:test-call"]);
    assert.match(missing.omissions.join(), /not found in current branch context/);
    const edit = (id: string, targetId: string, replacement: { content: string } | null): SessionEntry => ({
      type: "context_edit",
      id,
      targetId,
      replacement,
      parentId: branch.at(-1)?.id ?? null,
      timestamp: "2026-01-01T00:00:02Z",
    });
    branch.push(edit("edit-result", "result", { content: "redacted test result" }));
    branch.push(edit("edit-call", "assistant", { content: "redacted command" }));
    const redacted = await packet(cwd, ["tool:test-call"], { branch });
    assert.match(redacted.text, /redacted test result/);
    assert.doesNotMatch(redacted.text, /18 tests passed|npm test/);
    branch.push(edit("remove-result", "result", null));
    const removed = await packet(cwd, ["entry:result"], { branch });
    assert.match(removed.omissions.join(), /removed/);
    assert.doesNotMatch(removed.text, /18 tests passed|redacted test result/);
  }));

test("diff refs show staged and unstaged changes without treating paths as options", async () =>
  temp(async cwd => {
    const git = (args: string[]) => run("git", args, { cwd, timeoutMs: 5000 });
    await git(["init", "-q"]);
    await writeFile(join(cwd, "fix.ts"), "original\n");
    await git(["add", "fix.ts"]);
    await git(["-c", "user.name=Goal Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture"]);
    await writeFile(join(cwd, "fix.ts"), "staged\n");
    await git(["add", "fix.ts"]);
    await writeFile(join(cwd, "fix.ts"), "current\n");
    const result = await packet(cwd, ["diff:fix.ts", "diff:--output=bad"]);
    assert.match(result.text, /-original/);
    assert.match(result.text, /\+current/);
    assert.deepEqual(result.omissions, []);
  }));

test("unresolved and truncated evidence is marked and the packet stays bounded", async () =>
  temp(async cwd => {
    await writeFile(join(cwd, "large.log"), "long line: " + "a".repeat(10000));
    const result = await packet(cwd, ["missing.ts:2", "large.log", "large.log:90000"], { maxChars: 2000 });
    assert.ok(result.chars <= 2000);
    assert.equal(result.chars, result.text.length);
    assert.ok(result.omissions.length > 0);
    assert.match(result.text, /[Cc][Uu][Tt]|omitted|unresolved/);
  }));

test("oversized requirements stop judging instead of silently cutting the user request", async () => {
  const result = await buildPacket({
    goal: { ...goal, originalRequest: "x".repeat(3000) },
    proposal,
    cwd: process.cwd(),
    branch: [],
    maxChars: 2000,
  });
  assert.equal(result.fits, false);
  assert.match(result.omissions.join(), /exceed packet limit/);
});

test("an aborted packet build stops before resolving evidence", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    buildPacket({
      goal,
      proposal: { ...proposal, evidence: [{ ...proposal.evidence[0]!, refs: ["file.ts"] }] },
      cwd: process.cwd(),
      branch: [],
      maxChars: 24000,
      signal: controller.signal,
    }),
    /abort/i,
  );
});
