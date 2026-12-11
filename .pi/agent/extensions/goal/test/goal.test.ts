import assert from "node:assert/strict";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ExtensionToolContext, SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { fakeCtx, fakePi } from "../../../../tests/fake-pi.ts";
import { COLLECT, type DockProvider } from "../../work-dock/api.ts";
import subagents from "../../subagents/index.ts";
import { installGoalMode } from "../index.ts";
import type { JudgeResult, requestJudge } from "../judge.ts";
import { STATE, BUDGET, coverageErrors, goalReminder, restoreGoal, type Goal, type GoalInput, type Snapshot } from "../state.ts";
import { phaseLabel, renderGoal, reviewText } from "../view.ts";
import { dockGoal } from "../../composer-layout/roles.ts";

const defined = {
  action: "define" as const,
  objective: "Fix the flake without retries",
  verification: ["Explain the cause", "Run the targeted test"],
};
const proposed = {
  action: "propose_completion" as const,
  summary: "Fixed teardown ordering",
  evidence: [
    { criterion: 1, finding: "The worker outlived its fixture", refs: [] },
    { criterion: 2, finding: "Targeted test passed", refs: ["tool:test-call"] },
  ],
};
const pass: JudgeResult = {
  outcome: "verdict",
  model: "test/judge",
  verdict: { verdict: "pass", reason: "Evidence supports the requirements" },
};
const judgeModel: Model<Api> = {
  api: "openai-responses",
  provider: "test",
  id: "judge",
  name: "Judge",
  baseUrl: "https://example.test",
  reasoning: false,
  input: ["text"],
  contextWindow: 128000,
  maxTokens: 4096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function harness({
  enabled = false,
  reasoning = "low",
  judge = async () => pass,
  branch = [] as SessionEntry[],
  entries = [...branch],
  confirm = true,
  modelAvailable = true,
  packetFits = true,
  tracking = true,
}: {
  enabled?: boolean;
  reasoning?: Parameters<typeof requestJudge>[0]["reasoning"];
  judge?: typeof requestJudge;
  branch?: SessionEntry[];
  entries?: SessionEntry[];
  confirm?: boolean;
  modelAvailable?: boolean;
  packetFits?: boolean;
  tracking?: boolean;
} = {}) {
  const requests: Parameters<typeof requestJudge>[0][] = [];
  const notes: string[] = [];
  const widgets = new Map<string, unknown>();
  const pi = fakePi({
    settings: { goal: { judge: { enabled, model: "test/judge", reasoning } } },
    appendEntry(customType, data) {
      const entry: SessionEntry = {
        type: "custom",
        customType,
        data,
        id: `entry${entries.length}`,
        parentId: branch.at(-1)?.id ?? null,
        timestamp: new Date().toISOString(),
      };
      branch.push(entry);
      entries.push(entry);
    },
  });
  pi.getActiveTools = () => ["read", "todo", "goal"];
  pi.setActiveTools = () => assert.fail("goal must not change the tool declaration");
  const ctx = fakeCtx({
    cwd: process.cwd(),
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    hasPendingMessages: () => false,
    isProjectTrusted: () => false,
    sessionManager: { getBranch: () => branch, getEntries: () => entries, getSessionFile: () => undefined },
    modelRegistry: { getAll: () => [judgeModel], getAvailable: () => (modelAvailable ? [judgeModel] : []) },
    ui: {
      notify: (message: string) => notes.push(message),
      confirm: async () => confirm,
      select: async () => assert.fail("completion must not ask the user to judge"),
      input: async () => assert.fail("completion must not ask the user for review feedback"),
      setWidget: (key: string, value: unknown) => widgets.set(key, value),
    },
  }) as ExtensionCommandContext & ExtensionToolContext;
  installGoalMode(pi, {
    judge: async input => {
      requests.push(input);
      return judge(input);
    },
    packet: async ({ goal, proposal }) => {
      const text = JSON.stringify({
        originalRequest: goal.originalRequest,
        corrections: goal.corrections,
        definition: goal.definition,
        proposal,
      });
      return { text, chars: text.length, omissions: [], fits: packetFits };
    },
  });
  if (tracking) subagents(pi);
  const command = (args: string) => pi.commands.find(command => command.name === "goal")!.options.handler(args, ctx);
  const call = (input: GoalInput, signal?: AbortSignal) =>
    pi.tools.find(tool => tool.name === "goal")!.execute("goal-call", input, signal, undefined, ctx);
  const saved = () =>
    (branch.findLast(entry => entry.type === "custom" && entry.customType === STATE) as { data: Snapshot } | undefined)?.data.goal ?? null;
  const deliver = (text: string) => {
    const entry: SessionEntry = {
      type: "message",
      id: `user${entries.length}`,
      parentId: branch.at(-1)?.id ?? null,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: text, timestamp: Date.now() },
    };
    branch.push(entry);
    entries.push(entry);
    return entry;
  };
  return {
    pi,
    ctx,
    command,
    call,
    saved,
    deliver,
    requests,
    notes,
    widgets,
    entries,
    get branch() {
      return branch;
    },
    navigate: async (next: SessionEntry[]) => {
      branch = next;
      await pi.emit("session_tree", {}, ctx);
    },
  };
}
async function start(h: ReturnType<typeof harness>) {
  await h.pi.emit("session_start", {}, h.ctx);
  await h.command("Fix the flake; no retries.");
  await h.call(defined);
}

const receipt = (result: { details?: unknown }): string => {
  const details = result.details;
  assert.ok(details && typeof details === "object" && "display" in details);
  assert.ok(typeof details.display === "string");
  return details.display;
};

test("goal remains declared while opt-in controls execution; resume never starts a turn", async () => {
  const h = harness();
  await h.pi.emit("session_start", {}, h.ctx);
  const tools = h.pi.getActiveTools();
  assert.equal(h.pi.tools.find(tool => tool.name === "goal")!.defaultActive, true);
  assert.equal(h.pi.tools.find(tool => tool.name === "goal")!.exposure, "model-only");
  assert.match(JSON.stringify(await h.call(defined)), /No open goal/);
  await h.command("  Fix the flake; no retries.  ");
  assert.equal(h.saved()?.originalRequest, "  Fix the flake; no retries.  ");
  assert.equal(h.pi.messages.length, 1);
  assert.match(JSON.stringify(h.pi.messages[0]), /Call goal with action define/);
  assert.equal(h.pi.userMessages.length, 0);
  const resumed = harness({ branch: h.branch });
  await resumed.pi.emit("session_start", {}, resumed.ctx);
  assert.equal(resumed.pi.messages.length, 0);
  assert.equal(resumed.pi.userMessages.length, 0);
  assert.deepEqual(h.pi.getActiveTools(), tools);
});

test("without a judge the proposal finishes unverified without user review", async () => {
  const h = harness();
  await start(h);
  const result = await h.call(proposed);
  assert.equal(result.terminate, true);
  assert.equal(h.saved()?.phase.kind, "completed");
  assert.deepEqual(receipt(result).split("\n").slice(0, 3), ["Goal finished", "Fix the flake; no retries.", "Review off"]);
  assert.equal(h.widgets.get("goal"), undefined);
  assert.equal(h.requests.length, 0);
  assert.deepEqual(h.pi.getActiveTools(), ["read", "todo", "goal"]);
});

test("queued instructions are delivered before a completion proposal can be reviewed", async () => {
  const h = harness({ enabled: true });
  await start(h);
  h.ctx.hasPendingMessages = () => true;
  const blocked = await h.call(proposed);
  assert.match(JSON.stringify(blocked), /Handle the pending messages/);
  assert.notEqual(blocked.terminate, true);
  assert.equal(h.requests.length, 0);
  assert.equal(h.saved()?.reviews, 0);
  h.ctx.hasPendingMessages = () => false;
  h.deliver("Also explain the timeout.");
  await h.call(proposed);
  assert.equal(h.requests.length, 1);
  assert.match(h.requests[0]!.packet, /Also explain the timeout/);
});

test("the goal command accepts only a prompt, not an action menu", async () => {
  const h = harness();
  await h.command("");
  assert.match(h.notes.at(-1)!, /Usage: \/goal <prompt>/);
  assert.equal(h.pi.commands.find(command => command.name === "goal")!.options.getArgumentCompletions, undefined);
});

test("judge requests use the reasoning level from JSON settings", async () => {
  const h = harness({ enabled: true, reasoning: "medium" });
  await start(h);
  await h.call(proposed);
  assert.equal(h.requests[0]?.reasoning, "medium");
});

test("judge pass finishes verified without user acceptance", async () => {
  const h = harness({ enabled: true });
  await start(h);
  const result = await h.call(proposed);
  assert.equal(result.terminate, true);
  assert.equal(h.requests.length, 1);
  assert.match(JSON.stringify(result), /Goal finished · verified/);
  assert.equal(h.saved()?.phase.kind, "completed");
  assert.equal(h.widgets.get("goal"), undefined);
  assert.equal(receipt(result).split("\n")[2], "Verified: Evidence supports the requirements");
  assert.match(reviewText(h.saved()!.lastReview!), /Verified:/);
});

for (const verdict of [
  { verdict: "fail" as const, target: 1, reason: "The patch adds retries" },
  { verdict: "unverified" as const, target: 2, needed: "Show the targeted test output" },
])
  test(`${verdict.verdict} returns the saved goal and gap for one revision, with a fresh second packet`, async () => {
    const h = harness({ enabled: true, judge: async () => ({ ...pass, outcome: "verdict", verdict }) });
    await start(h);
    const first = await h.call(proposed);
    assert.notEqual(first.terminate, true);
    assert.equal(h.saved()?.phase.kind, "active");
    assert.equal(h.saved()?.revisionUsed, true);
    assert.match(JSON.stringify(first.content), /Fix the flake; no retries/);
    assert.match(JSON.stringify(first.content), /ALL saved criteria/);
    await h.call({ ...proposed, summary: "Revised patch" });
    assert.equal(h.requests.length, 2);
    assert.equal(h.saved()?.phase.kind, "completed");
    assert.match(h.requests[1]!.packet, /Revised patch/);
    assert.doesNotMatch(h.requests[1]!.packet, /The patch adds retries|Show the targeted test output/);
    assert.equal(phaseLabel(h.saved()!), "not completed");
    assert.equal(h.widgets.get("goal"), undefined);
    const text = reviewText(h.saved()!.lastReview!);
    assert.match(
      text,
      verdict.verdict === "fail" ? /Requirement not met: The patch adds retries/ : /Not verified: Show the targeted test output/,
    );
  });

for (const result of [
  { outcome: "no_verdict" as const, reason: "Request failed", model: "test/judge" },
  { outcome: "verdict" as const, verdict: { verdict: "ask" as const, question: "Which behavior is intended?" }, model: "test/judge" },
])
  test(`${result.outcome} stops unverified rather than asking the user to accept`, async () => {
    const h = harness({ enabled: true, judge: async () => result });
    await start(h);
    const response = await h.call(proposed);
    assert.equal(response.terminate, true);
    assert.equal(h.saved()?.phase.kind, "completed");
    assert.match(JSON.stringify(response), /Goal finished without verification/);
    assert.equal(h.widgets.get("goal"), undefined);
    assert.match(
      receipt(response).split("\n")[2] ?? "",
      result.outcome === "no_verdict" ? /Review unavailable: Request failed/ : /Review needs clarification: Which behavior is intended/,
    );
  });

test("invalid definitions, coverage, and mixed tool batches do not call the judge", async () => {
  const h = harness({ enabled: true });
  await h.pi.emit("session_start", {}, h.ctx);
  await h.command("Fix it");
  assert.match(JSON.stringify(await h.call(proposed)), /Define the objective/);
  await h.call(defined);
  for (const evidence of [[], [proposed.evidence[0]!, proposed.evidence[0]!], [{ ...proposed.evidence[0]!, criterion: 3 }]])
    assert.match(JSON.stringify(await h.call({ ...proposed, evidence })), /exactly once/);
  assert.equal(h.requests.length, 0);
  assert.deepEqual(coverageErrors({ objective: "x", verification: ["x"] }, { summary: "x", evidence: [] }), ["Missing criterion: 1"]);
});

test("honestly reporting a missing check covers its criterion", async () => {
  const h = harness({ enabled: true });
  await start(h);
  await h.call({ ...proposed, evidence: [proposed.evidence[0]!, { criterion: 2, finding: "I did not run the test", refs: [] }] });
  assert.equal(h.requests.length, 1);
});

for (const preflight of ["model", "packet", "tracking"] as const)
  test(`${preflight} preflight failure leaves review budget intact`, async () => {
    const h = harness({
      enabled: true,
      modelAvailable: preflight !== "model",
      packetFits: preflight !== "packet",
      tracking: preflight !== "tracking",
    });
    await start(h);
    await h.call(proposed);
    assert.equal(h.requests.length, 0);
    assert.equal(h.saved()?.reviews, 0);
    assert.equal(phaseLabel(h.saved()!), "finished without verification");
  });

test("normal follow-up after completion does not reopen or alter the goal", async () => {
  const h = harness();
  await start(h);
  await h.call(proposed);
  const completed = structuredClone(h.saved());
  await h.pi.emit("input", { source: "interactive", text: "Actually the test still fails" }, h.ctx);
  h.deliver("Actually the test still fails");
  assert.deepEqual(h.saved(), completed);
  assert.equal(h.pi.messages.length, 1);
});

test("a correction invalidates a running judge; the next proposal sees delivered user changes", async () => {
  let finish!: (result: JudgeResult) => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => {
    entered = resolve;
  });
  const h = harness({
    enabled: true,
    judge: async () => {
      entered();
      return new Promise(resolve => {
        finish = resolve;
      });
    },
  });
  await start(h);
  const pending = h.call(proposed);
  await started;
  await h.pi.emit("input", { source: "interactive", text: "Preserve cancellation" }, h.ctx);
  assert.equal(h.requests[0]!.signal?.aborted, true);
  finish(pass);
  assert.match(JSON.stringify(await pending), /invalidated/);
  assert.equal(h.saved()?.phase.kind, "active");
  h.deliver("Preserve cancellation");
  await h.call(defined);
  assert.deepEqual(h.saved()?.corrections, ["Preserve cancellation"]);
});

test("Work Dock exposes the judge as a normal subagent and stop yields an unverified result", async () => {
  let entered!: () => void;
  const started = new Promise<void>(resolve => {
    entered = resolve;
  });
  const h = harness({
    enabled: true,
    judge: async ({ signal }) => {
      entered();
      await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
      return pass;
    },
  });
  await start(h);
  const pending = h.call(proposed);
  await started;
  const providers: DockProvider[] = [];
  h.pi.events.emit(COLLECT, { add: (provider: DockProvider) => providers.push(provider) });
  const provider = providers.find(provider => provider.id === "subagents")!;
  const item = provider.snapshot()[0]!;
  assert.equal(item.label, "Goal judge");
  await provider.kill!(item.id, h.ctx);
  assert.equal((await pending).terminate, true);
  assert.match(reviewText(h.saved()!.lastReview!), /Review unavailable: Goal review interrupted/);
  assert.equal(phaseLabel(h.saved()!), "finished without verification");
  assert.equal(h.widgets.get("goal"), undefined);
});

test("criteria changes require confirmation with cancellation propagated", async () => {
  const h = harness({ confirm: false });
  await start(h);
  assert.match(JSON.stringify(await h.call({ ...defined, verification: ["Just pass tests"] })), /user approval/);
  assert.deepEqual(h.saved()?.definition?.verification, defined.verification);
  const signal = AbortSignal.abort();
  assert.equal((await h.call(defined, signal)).terminate, true);
});

test("tree navigation keeps spent budgets but restores branch-local requirements", async () => {
  const h = harness({ enabled: true });
  await start(h);
  const before = [...h.branch];
  await h.call(proposed);
  await h.navigate(before);
  assert.equal(restoreGoal(h.branch, h.entries)?.reviews, 1);
  assert.equal(h.saved()?.phase.kind, "active");
  const replay = harness({ branch: h.branch, entries: h.entries, enabled: true });
  await replay.pi.emit("session_start", {}, replay.ctx);
  await replay.call(proposed);
  assert.equal(replay.saved()?.reviews, 2);
  const after = replay.entries.filter(entry => entry.type === "custom" && entry.customType === BUDGET);
  assert.equal(after.length, 2);
});

test("interrupted replay preserves model and packet metadata and finishes unverified", async () => {
  const h = harness();
  await start(h);
  const goal = h.saved()!;
  goal.phase = { kind: "reviewing", proposal: proposed, model: "test/judge", packetChars: 1000, omissions: ["missing file"] };
  h.pi.appendEntry(STATE, { version: 1, goal });
  const restored = restoreGoal(h.branch)!;
  assert.equal(restored.phase.kind, "completed");
  const text = reviewText(restored.phase.review);
  assert.match(text, /test\/judge/);
  assert.match(text, /1000 characters/);
  assert.match(text, /missing file/);
});

test("goal hooks do not modify any per-request system/tool history", async () => {
  const h = harness({ tracking: false });
  await start(h);
  assert.equal(h.pi.handlers.has("context"), false);
  assert.equal(h.pi.handlers.has("context_with_system"), false);
  assert.equal(h.pi.handlers.has("before_agent_start"), false);
  assert.deepEqual(h.pi.getActiveTools(), ["read", "todo", "goal"]);
});

test("open TODOs block proposals before packet construction, judging, or budget debits", async () => {
  const h = harness({ enabled: true });
  await start(h);
  h.pi.appendEntry("rpiv-todo-state", { tasks: [{ id: 7, subject: "Run the test", status: "in_progress" }], nextId: 8 });
  const blocked = await h.call(proposed);
  assert.notEqual(blocked.terminate, true);
  assert.match(JSON.stringify(blocked), /#7 Run the test/);
  assert.equal(h.requests.length, 0);
  assert.equal(h.saved()?.reviews, 0);
  assert.equal(h.saved()?.phase.kind, "active");
  assert.ok(!h.entries.some(entry => entry.type === "custom" && entry.customType === BUDGET));
  h.pi.appendEntry("rpiv-todo-state", { tasks: [{ id: 7, subject: "Run the test", status: "completed" }], nextId: 8 });
  await h.call(proposed);
  assert.equal(h.requests.length, 1);
});

for (const open of [false, true])
  for (const todos of [false, true])
    for (const process of [false, true])
      for (const subagent of [false, true])
        test(`idle reminder: goal=${open}, todos=${todos}, process=${process}, subagent=${subagent}`, async () => {
          const h = harness({ tracking: false });
          await h.pi.emit("session_start", {}, h.ctx);
          if (open) {
            await h.command("Saved goal request");
            await h.call(defined);
          }
          if (todos) h.pi.appendEntry("rpiv-todo-state", { tasks: [{ id: 1, subject: "Remaining work", status: "pending" }], nextId: 2 });
          h.pi.events.on("processes:request:list", request =>
            (request as { reply(value: unknown): void }).reply(process ? [{ id: "p", name: "Tests", status: "running" }] : []),
          );
          h.pi.events.on(COLLECT, request =>
            (request as { add(provider: DockProvider): void }).add({
              id: "subagents",
              singular: "run",
              plural: "runs",
              snapshot: () => (subagent ? [{ id: "r", label: "Worker", status: "running" }] : []),
              subscribe: () => () => {},
            }),
          );
          const results = await h.pi.emit(
            "agent_before_settle",
            { outcome: "completed", continue: false, entries: [], context: { canContinue: false, pendingMessages: [] } },
            h.ctx,
          );
          const reminder = results.find(Boolean) as { continue: boolean; entries: { content: string }[] } | undefined;
          assert.equal(Boolean(reminder), open && !process && !subagent);
          if (reminder) {
            assert.equal(reminder.continue, true);
            assert.match(reminder.entries[0]!.content, /Saved goal request/);
            assert.equal(reminder.entries[0]!.content.includes("#1 Remaining work"), todos);
          }
          assert.equal(h.requests.length, 0, "an idle reminder is not a judge request");
        });

test("completed goals, aborts, errors, and existing continuations do not get idle reminders", async () => {
  const h = harness();
  await start(h);
  const emit = (outcome: string, continuing = false) =>
    h.pi.emit(
      "agent_before_settle",
      { outcome, continue: continuing, entries: [], context: { canContinue: false, pendingMessages: [] } },
      h.ctx,
    );
  for (const args of [["aborted"], ["error"], ["completed", true]] as const)
    assert.ok((await emit(args[0], args[1])).every(value => value === undefined));
  await h.call(proposed);
  assert.ok((await emit("completed")).every(value => value === undefined));
});

test("saved snapshots remain hidden and goal rows fit narrow Unicode widths", async () => {
  const h = harness();
  await start(h);
  const theme = { fg: (_color: string, text: string) => text } as Theme;
  const render = h.pi.entryRenderers.get(STATE)!;
  const entry = h.branch.find(entry => entry.type === "custom" && entry.customType === STATE)!;
  assert.equal(render(entry as never, { expanded: true, keyText: () => "", keyHint: () => "" }, theme), undefined);
  const goal = { ...h.saved()!, definition: { ...defined, objective: "修复问题".repeat(30) } };
  for (const width of [0, 4, 20, 80]) assert.ok(renderGoal(goal, width, theme).every(line => visibleWidth(line) <= width));
  assert.deepEqual(renderGoal(h.saved()!, 80, theme), ["Goal", "╰ Fix the flake without retries · active"]);
  assert.deepEqual(
    renderGoal({ ...goal, phase: { kind: "reviewing", proposal: proposed } }, 80, theme).map(line => line.includes("checking completion")),
    [false, true],
  );
  assert.match(goalReminder(goal), /Resolve open TODO/);
});

test("goal heading and rail use the shared widget theme colors", async () => {
  const h = harness();
  await start(h);
  const colors: [string, string][] = [];
  const theme = {
    fg: (color: string, text: string) => {
      colors.push([color, text]);
      return text;
    },
  } as Theme;
  renderGoal(h.saved()!, 80, theme);
  assert.ok(colors.some(([color, text]) => color === "accent" && text === "Goal"));
  assert.ok(colors.some(([color, text]) => color === "borderMuted" && text === "╰ "));
  assert.ok(colors.some(([color, text]) => color === "muted" && text === "active"));
});

test("finished goals leave the widget and stay hidden on session replay", async () => {
  const h = harness();
  await start(h);
  const theme = { fg: (_color: string, text: string) => text } as Theme;
  const create = h.widgets.get("goal") as (_tui: unknown, theme: Theme) => { render(width: number): string[] };
  const component = create({}, theme);
  assert.equal(Reflect.get(component, dockGoal), true);
  assert.deepEqual(component.render(80), ["Goal", "╰ Fix the flake without retries · active"]);
  await h.call(proposed);
  assert.equal(h.widgets.get("goal"), undefined);
  assert.deepEqual(component.render(80), []);
  assert.deepEqual(renderGoal(h.saved()!, 80, theme), []);
  const replay = harness({ branch: h.branch });
  await replay.pi.emit("session_start", {}, replay.ctx);
  assert.equal(replay.widgets.get("goal"), undefined);
  assert.equal(replay.pi.messages.length, 0);
});
