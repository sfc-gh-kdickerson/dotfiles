import assert from "node:assert/strict";
import { test } from "node:test";
import type { Question } from "../agent/work-extensions/slack-track/questions.ts";
import {
  closedQuestionMessage,
  homeView,
  linkTitle,
  questionMessage,
  questionModal,
  readQuestionModal,
  threadCard,
} from "../agent/work-extensions/slack-track/bot/ui.ts";

type Block = Record<string, any>;
const id = "0b5f0f1e-6a5c-4a9e-9d52-2a3d5f1b7c11";
const opt = (label: string, hasPreview = false) => ({ label, description: `${label} description`, hasPreview });
const single: Question = { question: "Which path?", header: "Path", multiSelect: false, options: [opt("Fast"), opt("Safe")] };
const multi: Question = { question: "Which checks?", header: "Checks", multiSelect: true, options: [opt("Unit"), opt("Lint"), opt("E2E")] };

const actionsOf = (message: { blocks: object[] }) => (message.blocks as Block[]).find(b => b.type === "actions")!.elements as Block[];
const walk = (value: unknown, visit: (v: Block) => void): void => {
  if (Array.isArray(value)) value.forEach(v => walk(v, visit));
  else if (value && typeof value === "object") {
    visit(value as Block);
    Object.values(value).forEach(v => walk(v, visit));
  }
};

test("single-select question with few options gets direct buttons", () => {
  const message = questionMessage(id, [single], "Q4");
  const elements = actionsOf(message);
  assert.deepEqual(
    elements.map(e => e.action_id),
    ["pi.question.choose.0", "pi.question.choose.1", "pi.question.open", "pi.question.cancel"],
  );
  assert.ok(elements.every(e => e.value === id));
  assert.equal(elements[0]!.text.text, "1. Fast");
  assert.match(message.text, /Which path\?/);
  assert.match(message.text, /1\. Fast — Fast description/);
  assert.match(message.text, /pi: answer Q4 1/);
});

test("closed question card retains escaped prompt and options with only its outcome", () => {
  const evil: Question = {
    question: "Choose <one> & only one",
    header: "<Path>",
    multiSelect: false,
    options: [opt("Fast <now>"), opt("Safe & sound")],
  };
  const message = closedQuestionMessage([evil], "Q4", "Answered in Slack");
  assert.match(message.text, /Question Q4/);
  assert.match(message.text, /Choose &lt;one&gt; &amp; only one/);
  assert.match(message.text, /1\. Fast &lt;now&gt; — Fast &lt;now&gt; description/);
  assert.match(message.text, /Answered in Slack/);
  assert.ok(!message.text.includes("pi: answer") && !message.text.includes("replying in this thread"));
  assert.ok(!message.blocks.some(b => (b as Block).type === "actions"));
  const serialized = JSON.stringify(message.blocks);
  assert.ok(serialized.includes("Choose &lt;one&gt; &amp; only one"));
  assert.ok(serialized.includes("Fast &lt;now&gt;"));
  assert.ok(serialized.includes("Answered in Slack"));
  assert.ok(!serialized.includes("pi.question") && !serialized.includes("reply in this thread"));
  const outcome = (message.blocks.at(-1) as Block).elements[0];
  assert.deepEqual(outcome, { type: "plain_text", text: "Answered in Slack", emoji: false });
});

test("closed question card is escaped and capped like an open card", () => {
  const long = "x".repeat(10_000);
  const q: Question = {
    question: long,
    header: long,
    multiSelect: false,
    options: [{ label: long, description: long, hasPreview: false }],
  };
  const message = closedQuestionMessage([q, q, q, q], "<Q>", "Closed when the turn ended");
  assert.ok(message.text.length <= 3500);
  assert.ok(message.text.includes("Closed when the turn ended"));
  assert.ok(message.blocks.length <= 50);
  assert.ok(!message.blocks.some(b => (b as Block).type === "actions"));
  walk(message.blocks, v => {
    if (v.type === "mrkdwn") assert.ok(v.text.length <= 3000);
    if (v.type === "plain_text") assert.ok(v.text.length <= 3000);
  });
  assert.match((message.blocks[0] as Block).text.text, /&lt;Q&gt;/);
  const untrustedOutcome = closedQuestionMessage([single], "Q1", "<".repeat(10_000));
  assert.ok(untrustedOutcome.text.length <= 3500);
  assert.match(untrustedOutcome.text, /&lt;/);
});

test("multi, multi-question and many-option prompts open the modal", () => {
  for (const questions of [[multi], [single, single], [{ ...single, options: Array.from({ length: 6 }, (_, i) => opt(`o${i}`)) }]]) {
    const ids = actionsOf(questionMessage(id, questions)).map(e => e.action_id);
    assert.deepEqual(ids, ["pi.question.open", "pi.question.cancel"]);
  }
});

test("terminal previews are noted and mrkdwn from user text is neutralized", () => {
  const evil: Question = { question: "<!channel> <@U1> *hi* & <https://x|y>", header: "H", multiSelect: false, options: [opt("A", true)] };
  const message = questionMessage(id, [evil]);
  assert.match(message.text, /Option previews are available in the terminal\./);
  const sections = (message.blocks as Block[]).filter(b => b.type === "section").map(b => b.text.text as string);
  const joined = sections.join("\n");
  assert.ok(!joined.includes("<!channel>") && !joined.includes("<@U1>") && !joined.includes("<https"));
  assert.match(joined, /&lt;!channel&gt; &lt;@U1&gt;/);
  assert.match(joined, /&amp;/);
  assert.ok(!message.text.includes("<!channel>") && !message.text.includes("<@U1>"));
});

test("message respects Slack lengths", () => {
  const long = "x".repeat(10_000);
  const q: Question = {
    question: long,
    header: long,
    multiSelect: false,
    options: [{ label: long, description: long, hasPreview: false }],
  };
  const message = questionMessage(id, [q, q, q, q]);
  assert.ok(message.text.length <= 3500);
  assert.ok(message.blocks.length <= 50);
  walk(message.blocks, v => {
    if (v.type === "mrkdwn") assert.ok(v.text.length <= 3000);
    if (v.type === "button") assert.ok(v.text.text.length <= 75 && v.accessibility_label.length <= 75);
  });
  const last = message.blocks.at(-1) as Block;
  assert.equal(last.type, "actions");
});

test("modal without room is not offered; decline stays", () => {
  const big = { ...multi, options: Array.from({ length: 101 }, (_, i) => opt(`o${i}`)) };
  assert.deepEqual(
    actionsOf(questionMessage(id, [big])).map(e => e.action_id),
    ["pi.question.cancel"],
  );
  assert.throws(() => questionModal(id, [big]), RangeError);
  assert.throws(() => questionMessage("", [single]), RangeError);
});

test("modal structure carries id, callback and optional selects plus text", () => {
  const modal = questionModal(id, [single, multi]) as Block;
  assert.equal(modal.callback_id, "pi.question.submit");
  assert.equal(modal.private_metadata, id);
  assert.ok(modal.title.text.length <= 24 && modal.submit.text.length <= 24 && modal.close.text.length <= 24);
  const inputs = (modal.blocks as Block[]).filter(b => b.type === "input");
  assert.deepEqual(
    inputs.map(b => b.block_id),
    ["pi.q.0.choice", "pi.q.0.text", "pi.q.1.choice", "pi.q.1.text"],
  );
  assert.ok(inputs.every(b => b.optional === true));
  assert.deepEqual(
    inputs.map(b => b.element.type),
    ["static_select", "plain_text_input", "multi_static_select", "plain_text_input"],
  );
  assert.equal(inputs[1]!.element.max_length, 3000);
  assert.deepEqual(
    inputs[0]!.element.options.map((o: Block) => o.value),
    ["0", "1"],
  );
  assert.ok(modal.blocks.length <= 100);
});

test("modal truncates option text and keeps plain_text safe", () => {
  const q: Question = {
    question: "q",
    header: "h",
    multiSelect: false,
    options: [{ label: "L".repeat(200), description: "D".repeat(200), hasPreview: true }],
  };
  const modal = questionModal(id, [q]) as Block;
  const option = (modal.blocks as Block[]).find(b => b.type === "input")!.element.options[0];
  assert.ok(option.text.text.length <= 75 && option.description.text.length <= 75);
  assert.match(option.description.text, /\(preview in terminal\)$/);
  walk(modal, v => {
    if (v.type === "plain_text") assert.equal(v.emoji, false);
  });
  assert.equal((modal.blocks as Block[])[0]!.type, "context");
});

const state = (values: Record<string, Block>) => values;
const picked = (...indexes: number[]) => ({ type: "static_select", selected_option: { value: String(indexes[0]) } });
const pickedMany = (...indexes: number[]) => ({ type: "multi_static_select", selected_options: indexes.map(i => ({ value: String(i) })) });
const typed = (value: string | null) => ({ type: "plain_text_input", value });

test("readQuestionModal returns answers for selects and text", () => {
  const result = readQuestionModal(
    state({
      "pi.q.0.choice": { choice: picked(1) },
      "pi.q.0.text": { text: typed(null) },
      "pi.q.1.choice": { choice: { type: "multi_static_select", selected_options: [] } },
      "pi.q.1.text": { text: typed("  both\nin parallel  ") },
    }),
    [single, multi],
  );
  assert.deepEqual(result, {
    answers: [
      { questionIndex: 0, optionIndexes: [1] },
      { questionIndex: 1, text: "both\nin parallel" },
    ],
  });
  assert.deepEqual(readQuestionModal(state({ "pi.q.0.choice": { choice: pickedMany(2, 0, 2) } }), [multi]), {
    answers: [{ questionIndex: 0, optionIndexes: [0, 2] }],
  });
});

test("readQuestionModal reports synchronous per-field errors", () => {
  const result = readQuestionModal(
    state({
      "pi.q.0.choice": { choice: picked(0) },
      "pi.q.0.text": { text: typed("also this") },
      "pi.q.1.text": { text: typed("   ") },
    }),
    [single, multi],
  );
  assert.deepEqual(Object.keys((result as any).errors), ["pi.q.0.text", "pi.q.1.choice"]);
  assert.ok(!("answers" in result));
});

test("readQuestionModal rejects malformed, out-of-range and oversized input", () => {
  const bad = (values: unknown, q: Question = single) =>
    (readQuestionModal(values, [q]) as any).errors as Record<string, string> | undefined;
  assert.deepEqual(Object.keys(bad(state({ "pi.q.0.choice": { choice: picked(2) } }))!), ["pi.q.0.choice"]);
  assert.deepEqual(Object.keys(bad(state({ "pi.q.0.choice": { choice: { selected_option: { value: "abc" } } } }))!), ["pi.q.0.choice"]);
  assert.deepEqual(Object.keys(bad(state({ "pi.q.0.choice": { choice: { selected_options: "nope" } } }), multi)!), ["pi.q.0.choice"]);
  assert.deepEqual(Object.keys(bad(state({ "pi.q.0.text": { text: typed("x".repeat(3001)) } }))!), ["pi.q.0.text"]);
  for (const junk of [undefined, null, 7, "x", [], {}]) assert.deepEqual(Object.keys(bad(junk)!), ["pi.q.0.choice"]);
});

test("thread card carries reserved actions", () => {
  const card = threadCard("Fix <flaky> test", "Waiting for your answer", "30% context");
  assert.match(card.text, /Fix <flaky> test \(Waiting for your answer · 30% context\)/);
  const blocks = card.blocks as Block[];
  assert.equal(blocks[0]?.text.text, "*Fix &lt;flaky&gt; test* · *Waiting for your answer* · 30% context");
  const elements = blocks.find(b => b.type === "actions")!.elements as Block[];
  assert.deepEqual(
    elements.map(e => [e.action_id, e.value]),
    [
      ["pi.thread.status", "status"],
      ["pi.thread.help", "help"],
    ],
  );
});

test("home view shows onboarding when no sessions are connected and groups old links below live sessions", () => {
  assert.equal(linkTitle("<session>", "javascript:alert(1)"), "&lt;session&gt;");
  const empty = homeView([]) as Block;
  assert.equal(empty.type, "home");
  const emptyJson = JSON.stringify(empty);
  assert.match(emptyJson, /No connected sessions.*\/track`.*!pair.*\/track CODE/);

  const past = { title: "Old", permalink: "javascript:alert(1)", status: "disconnected" };
  const pastOnly = homeView([past]);
  assert.match(JSON.stringify(pastOnly), /No connected sessions.*Disconnected/);
  const home = homeView([
    past,
    { title: "Fix | <tests>", permalink: "https://slack.com/archives/D1/p1", status: "Idle", context: "30% context" },
  ]) as Block;
  const [header, count, title, status, divider, pastHeading, pastRow] = home.blocks as Block[];
  assert.equal(header?.text.text, "Pi sessions");
  assert.equal(count?.elements[0].text, "1 live");
  assert.deepEqual(title?.text, { type: "plain_text", text: "○  Fix | <tests>", emoji: false });
  assert.equal(title?.accessory.type, "button");
  assert.equal(title?.accessory.text.text, "Open thread ↗");
  assert.equal(title?.accessory.url, "https://slack.com/archives/D1/p1");
  assert.equal(status?.elements[0].text, "Idle · 30% context");
  assert.equal(divider?.type, "divider");
  assert.match(pastHeading?.elements[0].text, /Disconnected.*\/track/);
  assert.equal(pastRow?.text.text, "Old");
  const badLink = homeView([{ ...past, status: "Idle" }]) as Block;
  assert.equal(badLink.blocks[2].accessory, undefined);
});

test("home view makes quiet sessions compact and emphasizes statuses that need attention", () => {
  const statuses = [
    "Idle",
    "Working",
    "Busy in the terminal · 1 queued",
    "Waiting for your answer",
    "Waiting at the terminal",
    "Reconnecting",
  ];
  const home = homeView(statuses.map(status => ({ title: "Session", permalink: "https://x.y/z", status }))) as Block;
  const blocks = (home.blocks as Block[]).slice(2);
  assert.deepEqual(
    blocks.slice(0, 5).map(b => b.type),
    ["section", "context", "divider", "section", "context"],
  );
  assert.deepEqual(
    blocks
      .filter(b => b.type === "section")
      .slice(0, 2)
      .map(b => b.text.text),
    ["○  Session", "●  Session"],
  );
  assert.deepEqual(
    blocks.filter(b => b.type === "context").map(b => b.elements[0].text),
    ["Idle", "Working", "Busy in the terminal · 1 queued", "*Waiting for your answer*", "*Waiting at the terminal*", "*Reconnecting*"],
  );
});

test("Home shows subagent, process, PR and plan status without interpreting widget labels as mentions", () => {
  const home = homeView([
    {
      title: "Test runner",
      status: "Working",
      context: "45% context",
      permalink: "https://x.y/z",
      dashboard: {
        model: "test-model",
        subagents: [{ name: "Review <!channel>", state: "waiting" }],
        processes: [{ name: "Dev server", state: "running" }],
        prs: [{ url: "https://github.com/team/repo/pull/2", label: "team/repo#2", ci: "failed", review: "CHANGES_REQUESTED" }],
        plan: [
          { id: 1, title: "Read", state: "completed" },
          { id: 2, title: "Run", state: "in_progress" },
        ],
      },
    },
  ]) as Block;
  const [, , , status, attention, plan, activity] = home.blocks as Block[];
  assert.equal(status?.elements[0].text, "Working · test-model · 45% context");
  assert.deepEqual(attention?.text.text.split("\n"), [
    "*Needs attention*",
    "🔴 <https://github.com/team/repo/pull/2|team/repo#2> · *CI failed* · changes requested",
    "🟡 Subagent Review &lt;!channel&gt; · *needs a reply*",
  ]);
  assert.match(plan?.elements[0].text, /Plan · 1\/2 shown steps done\*\n› Run · \*in progress\*/);
  assert.match(activity?.text.text, /Background processes\*\n• Dev server · running/);
});

test("home view stays within Slack's block limit and prioritizes complete live cards", () => {
  const many = homeView([
    ...Array.from({ length: 100 }, (_, i) => ({ title: `old${i}`, permalink: "https://x.y/z", status: "Disconnected" })),
    { title: "Live", permalink: "https://x.y/z", status: "Idle" },
  ]) as Block;
  assert.equal(many.blocks.length, 100);
  assert.equal(many.blocks[2].accessory.url, "https://x.y/z");
  assert.equal(many.blocks[3].elements[0].text, "Idle");
  assert.match(JSON.stringify(many.blocks.at(-1)), /\+7 more sessions not shown/);

  const busy = homeView(
    Array.from({ length: 60 }, (_, i) => ({
      title: `Live ${i}`,
      permalink: "https://x.y/z",
      status: "Working",
      dashboard: { processes: [{ name: "Build", state: "failed" }] },
    })),
  ) as Block;
  const blocks = busy.blocks as Block[];
  assert.ok(blocks.length <= 100);
  assert.equal(blocks.filter(b => b.accessory).length, 24);
  assert.equal(blocks.filter(b => b.text?.text?.startsWith("*Needs attention*")).length, 24);
  assert.match(JSON.stringify(blocks.at(-1)), /\+36 more sessions not shown/);
});
