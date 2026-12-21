import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { readConfig, toolLevel } from "../agent/extensions/quiet-transcript/config.ts";
import { createToolRows, type TranscriptEvent } from "../agent/extensions/quiet-transcript/tool-rows.ts";

const theme = {
  fg: (_role: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  colors: {
    userMessageBg: { kind: "indexed", index: 0 },
    toolDiffAdded: { kind: "indexed", index: 2 },
    toolDiffRemoved: { kind: "indexed", index: 1 },
  },
  getColorMode: () => "256color",
} as Theme;
const tool = (id: string, name = "read") => ({ type: "toolCall", id, name });
const thought = (thinking: string) => ({ type: "thinking", thinking });
const reply = { role: "assistant", content: [{ type: "text", text: "Reply" }] };
const assistant = (...content: unknown[]) => ({ role: "assistant", content });
const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences).join("\n");

const fixture = (thinking = "minimal") => {
  const config = readConfig({ levels: { thinking, write: "persistent" } });
  const rows = createToolRows({
    config,
    presentations: new Map(),
    levelOf: name => toolLevel(config, name),
    thinkingVisible: () => true,
    inlineThinking: () => false,
  });
  const mount = (id: string, name = "read", output: string | null = "Done") => {
    const renderers = rows.renderersFor(name);
    assert.ok(renderers?.renderCall && renderers.renderResult);
    const context: Parameters<NonNullable<ToolRenderers["renderCall"]>>[2] = {
      toolCallId: id,
      args: name === "write" ? { path: `${id}.ts`, content: "const value = 1;" } : { path: `${id}.ts` },
      lastComponent: undefined,
      state: {},
      cwd: "/project",
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: false,
      isError: false,
      durationMs: undefined,
      outputPad: 1,
      invalidate() {},
      keyText: () => "Ctrl+O",
      keyHint: () => "",
    };
    const result = (text: string, partial = false) => {
      context.isPartial = partial;
      renderers.renderResult!({ content: [{ type: "text", text }], details: undefined }, context, theme, context);
    };
    if (output !== null) result(output);
    return {
      result,
      draw(expanded = false, width = 100) {
        context.expanded = expanded;
        const component = renderers.renderCall!(context.args, theme, context);
        context.lastComponent = component;
        return component.render(width);
      },
    };
  };
  return { rows, mount, observe: (event: TranscriptEvent) => rows.observe(event) };
};

test("unrelated run, message, and tool events reuse historical frames in both views", t => {
  const { rows, mount, observe } = fixture();
  rows.restore([assistant(tool("read-a"), tool("read-b")), reply, assistant(tool("write", "write")), reply]);
  const history = [mount("read-a"), mount("read-b"), mount("write", "write")];
  for (const row of history) {
    row.draw();
    row.draw(true);
  }
  const frames = history.map(row => [row.draw(), row.draw(true)]);
  const drawCall = t.mock.method(rows.renderer, "drawCall");
  const message = assistant(thought("Inspect"), tool("new"));
  const events: TranscriptEvent[] = [
    { type: "agent_start" },
    { type: "message_start", message: { role: "user" } },
    { type: "message_start", message },
    { type: "message_update", message: assistant(thought("Inspect more"), tool("new")) },
    { type: "message_end", message },
    { type: "tool_execution_start", toolCallId: "new" },
    { type: "tool_execution_end", toolCallId: "new", isError: false },
    { type: "agent_settled" },
  ];
  for (const event of events) {
    observe(event);
    for (const [index, row] of history.entries()) {
      assert.strictEqual(row.draw(), frames[index]![0], event.type);
      assert.strictEqual(row.draw(true), frames[index]![1], event.type);
    }
    assert.equal(drawCall.mock.callCount(), 0, event.type);
  }
});

test("changes to a grouped call redraw its group, not other history", t => {
  const { rows, mount } = fixture();
  rows.restore([assistant(tool("a"), tool("b")), reply, assistant(tool("other")), reply]);
  const a = mount("a");
  const b = mount("b");
  const other = mount("other");
  const before = a.draw(true);
  b.draw(true);
  const unaffected = other.draw(true);
  const drawCall = t.mock.method(rows.renderer, "drawCall");
  b.result("Changed result");
  assert.notStrictEqual(a.draw(true), before);
  assert.strictEqual(other.draw(true), unaffected);
  assert.deepEqual(
    drawCall.mock.calls.map(call => call.arguments[0]),
    ["a"],
  );
});

test("appending to a historical group refreshes its summary", () => {
  const { rows, mount, observe } = fixture();
  rows.restore([assistant(tool("a"))]);
  const a = mount("a");
  assert.doesNotMatch(plain(a.draw()), /read 2/);
  observe({ type: "agent_start" });
  const message = assistant(tool("b"));
  observe({ type: "message_start", message });
  const b = mount("b");
  observe({ type: "message_end", message });
  assert.match(plain(a.draw()), /read 2/);
  assert.deepEqual(b.draw(), []);
});

test("folded thinking refreshes its historical group without tool result changes", () => {
  const { rows, mount, observe } = fixture("inline");
  rows.restore([assistant(tool("a"))]);
  const a = mount("a");
  assert.doesNotMatch(plain(a.draw(true)), /Checking again/);
  observe({ type: "agent_start" });
  observe({ type: "message_end", message: assistant(thought("Checking again")) });
  assert.match(plain(a.draw(true)), /Checking again/);
});

test("a completed persistent row publishes when an earlier call completes", () => {
  const { rows, mount } = fixture();
  rows.restore([assistant(tool("first"), tool("second", "write"))]);
  const first = mount("first", "read", null);
  const second = mount("second", "write");
  first.result("Still running", true);
  first.draw();
  assert.deepEqual(second.draw(), []);
  first.result("Finished");
  assert.match(plain(second.draw()), /second\.ts/);
});

test("a completed minimal segment publishes when an earlier persistent call completes", () => {
  const { rows, mount } = fixture();
  rows.restore([assistant(tool("first", "write"), tool("second"))]);
  const first = mount("first", "write", null);
  const second = mount("second");
  first.result("Still running", true);
  first.draw();
  assert.deepEqual(second.draw(), []);
  const version = rows.calls.callVersion("second");
  first.result("Finished");
  assert.equal(rows.calls.callVersion("second"), version);
  assert.match(plain(second.draw()), /read/);
});

test("settling a live segment folds its rows and aborts unfinished calls", () => {
  const { mount, observe } = fixture("inline");
  observe({ type: "agent_start" });
  const message = assistant(tool("a"), tool("b"));
  observe({ type: "message_start", message });
  const a = mount("a");
  const b = mount("b", "read", null);
  a.draw(true);
  b.draw(true);
  observe({ type: "message_end", message });
  observe({ type: "agent_settled" });
  assert.match(plain(a.draw(true)), /failed/);
  assert.deepEqual(b.draw(true), []);
});
