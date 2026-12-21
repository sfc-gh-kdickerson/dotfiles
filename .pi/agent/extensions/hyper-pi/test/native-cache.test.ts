import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, type AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Text, stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { liveTheme } from "../../lib/patch.ts";
import { readConfig, toolLevel } from "../../quiet-transcript/config.ts";
import { mountInlineThinking } from "../../quiet-transcript/thinking-mount.ts";
import { createToolRows } from "../../quiet-transcript/tool-rows.ts";
import { installPrefixCache } from "../prefix-cache.ts";
import { nativeCachePolicy } from "../native-cache.ts";

const assistant = (content: AssistantMessage["content"]) => ({ ...fauxAssistantMessage(""), content });
const toolCall = (id: string) => ({ type: "toolCall" as const, id, name: "read", arguments: { path: `${id}.txt` } });
const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined, isError: false });

function fixture(visible: () => boolean) {
  const config = readConfig({ levels: { thinking: "minimal" } });
  const rows = createToolRows({
    config,
    presentations: new Map(),
    levelOf: name => toolLevel(config, name),
    thinkingVisible: visible,
    inlineThinking: () => true,
  });
  const message = assistant([{ type: "thinking", thinking: "**Inspecting**" }, toolCall("a"), toolCall("b")]);
  const reply = assistant([{ type: "text", text: "A completed answer" }]);
  rows.restore([message, reply]);
  const chat = new Container();
  const user = new UserMessageComponent("Original request");
  const thinking = new AssistantMessageComponent(message, false);
  const tools = ["a", "b"].map(id => {
    const tool = new ToolExecutionComponent(
      "read",
      id,
      { path: `${id}.txt` },
      { showImages: false },
      rows.renderersFor("read"),
      { requestRender() {} } as unknown as TUI,
      "/tmp",
    );
    tool.setArgsComplete();
    tool.updateResult(result(`Result ${id}`), false);
    return tool;
  });
  for (const child of [user, thinking, ...tools, new AssistantMessageComponent(reply, false)]) chat.addChild(child);
  return { chat, user, thinking, tools, rows, message };
}

test("native cached and uncached transcripts agree through tool, thinking, display, width, theme, and branch transitions", t => {
  initTheme("dark", false);
  let visible = true;
  const thinking = mountInlineThinking(
    "minimal",
    () => "minimal",
    liveTheme,
    () => false,
    () => false,
    4,
    () => visible,
  );
  t.after(() => {
    thinking.dispose();
    initTheme("dark", false);
  });
  const reference = fixture(() => visible);
  const cached = fixture(() => visible);
  let cache = installPrefixCache(cached.chat, nativeCachePolicy, 1);
  t.after(() => cache.dispose());
  const compare = (label: string, width = 90) => assert.deepEqual(cached.chat.render(width), reference.chat.render(width), label);
  for (let i = 0; i < 5; i++) compare("warm unchanged history");
  for (const f of [reference, cached]) f.tools[0]!.updateResult(result("Streaming result"), true);
  compare("partial result updates immediately");
  for (const f of [reference, cached]) f.tools[0]!.updateResult(result("Final changed result"), false);
  compare("completed historical result");
  for (const f of [reference, cached]) f.tools[0]!.setExpanded(true);
  compare("expanded tool");
  visible = false;
  compare("hidden thinking");
  visible = true;
  thinking.fold();
  compare("folded historical thinking");
  for (const f of [reference, cached])
    f.thinking.updateContent(assistant([{ type: "thinking", thinking: "**Revised inspection**" }, toolCall("a"), toolCall("b")]), false);
  compare("updated assistant");
  for (const f of [reference, cached]) f.user.setOutputPad(3);
  compare("historical padding");
  compare("narrow reflow", 35);
  initTheme("light", false);
  compare("theme change", 35);
  for (const f of [reference, cached]) {
    f.chat.children.reverse();
    f.chat.children.splice(1, 1, new UserMessageComponent("Forked branch"));
    f.chat.invalidate();
  }
  cache.clear();
  compare("branch/reorder and explicit invalidation");
  cache.dispose();
  compare("disabled");
  cache = installPrefixCache(cached.chat, nativeCachePolicy, 1);
  compare("reinstalled");
  for (const f of [reference, cached]) {
    f.chat.clear();
    f.chat.addChild(new UserMessageComponent("New session"));
  }
  compare("new session");
});

test("native-looking per-instance custom renderers and unknown descendants stay live", () => {
  initTheme("dark", false);
  let value = "first";
  const chat = new Container();
  const user = new UserMessageComponent("native");
  user.render = () => [value];
  const customDescendant = new UserMessageComponent("native subtree");
  const dynamic = new Text("ignored", 0, 0);
  dynamic.render = () => [value];
  customDescendant.clear();
  customDescendant.addChild(dynamic);
  chat.addChild(user);
  chat.addChild(customDescendant);
  const cache = installPrefixCache(chat, nativeCachePolicy, 0);
  try {
    assert.deepEqual(chat.render(80).map(stripTerminalSequences), ["first", "first"]);
    value = "second";
    assert.deepEqual(chat.render(80).map(stripTerminalSequences), ["second", "second"]);
  } finally {
    cache.dispose();
  }
});
