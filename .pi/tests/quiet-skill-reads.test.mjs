import assert from "node:assert/strict";
import { test } from "node:test";
import { AssistantMessageComponent, getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, setKeybindings, stripTerminalSequences, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import quietTranscript from "../agent/extensions/quiet-transcript/index.ts";
import { publishToolPresentation, requestQuietTranscript } from "../agent/extensions/quiet-transcript/api.ts";
import { createTranscriptView, sessionSource } from "../agent/extensions/subagents/transcript-view.ts";

const theme = { fg: (_role, text) => text, bold: text => text, italic: text => text };
const keyText = () => "";

let fixtureId = 0;
// Pi installs a keybindings manager that includes its app actions.
const PI_KEYBINDINGS = { ...TUI_KEYBINDINGS, "app.tools.expand": { defaultKeys: "ctrl+o" } };
setKeybindings(new KeybindingsManager(PI_KEYBINDINGS));

function setup(quietTranscriptSettings, calls, publish = () => {}, thinking, { live = false, hideThinkingBlock = false } = {}) {
  const handlers = new Map();
  const listeners = new Map();
  const events = {
    on: (channel, handler) => {
      const channelListeners = listeners.get(channel) ?? new Set();
      listeners.set(channel, channelListeners.add(handler));
      return () => channelListeners.delete(handler);
    },
    emit: (channel, payload) => {
      for (const handler of listeners.get(channel) ?? []) handler(payload);
    },
  };
  let resolveRenderer;
  let handler;
  let settingsActive = true;
  let toolsExpanded = false;
  const notifications = [];
  const statuses = new Map();
  const widgets = new Map();
  const inputHandlers = new Set();
  const components = new Map();
  let workingVisible = true;
  let hiddenThinkingLabel;
  let focused = true;
  const composer = { getText() {}, setText() {}, handleInput() {} };
  const tui = { requestRender() {}, hasOverlay: () => false, getFocusedComponent: () => (focused ? composer : null) };
  const ui = {
    theme,
    onTerminalInput: fn => {
      inputHandlers.add(fn);
      return () => inputHandlers.delete(fn);
    },
    setWidget: (key, content, options) => {
      if (content === undefined) {
        widgets.get(key)?.dispose?.();
        widgets.delete(key);
      } else if (typeof content === "function") widgets.set(key, content(tui, theme));
      else widgets.set(key, { content, options });
    },
    setWorkingVisible: value => {
      workingVisible = value;
    },
    setHiddenThinkingLabel(value) {
      hiddenThinkingLabel = value;
    },
    getToolsExpanded: () => toolsExpanded,
    setToolsExpanded: value => {
      toolsExpanded = value;
    },
    notify: (...args) => notifications.push(args),
    setStatus: (key, value) => (value === undefined ? statuses.delete(key) : statuses.set(key, value)),
  };
  quietTranscript({
    events,
    getSettings: () => {
      assert.ok(settingsActive, "settings read from a stale extension");
      return { quietTranscript: quietTranscriptSettings, hideThinkingBlock };
    },
    registerToolRenderer: resolver => {
      resolveRenderer = resolver;
    },
    registerCommand: (_name, command) => {
      handler = command.handler;
    },
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    registerMarkdownTransformer() {},
    on: (event, handler) => handlers.set(event, handler),
  });
  publish(events);
  const content = calls.map(call => ({
    type: "toolCall",
    id: `call-${++fixtureId}`,
    ...(typeof call === "string" ? { name: "read", arguments: { path: call } } : call),
  }));
  const sessionManager = {
    getBranch: () =>
      live
        ? []
        : [
            {
              type: "message",
              message: {
                role: "assistant",
                content: thinking ? [{ type: "thinking", thinking }, ...content] : content,
              },
            },
          ],
  };
  handlers.get("session_start")({}, { mode: "rpc", hasUI: false, sessionManager });
  const native = {};
  const assistantMessage = { role: "assistant", content, usage: { output: 0, totalTokens: 0 } };
  return {
    events,
    native: resolveRenderer(content[0].name, () => native) === native,
    command: (args = "") => handler(args, { hasUI: true, ui }),
    toggleExpanded: () => ui.setToolsExpanded(!toolsExpanded),
    // Pi applies the toggle in an input handler and draws in a later turn; the microtask lets quiet-transcript's per-pass read expire.
    setThinkingHidden: async value => {
      hideThinkingBlock = value;
      await Promise.resolve();
    },
    startTui: () => handlers.get("session_start")({}, { mode: "tui", hasUI: true, ui, sessionManager }),
    stopTui: () => handlers.get("session_shutdown")(),
    reload: () => {
      handlers.get("session_shutdown")({ type: "session_shutdown", reason: "reload" });
      settingsActive = false;
    },
    renderMounted: () => [...components.values()].flatMap(row => row.render(100)).join("\n"),
    beginLive: () => {
      handlers.get("agent_start")({ type: "agent_start" });
      handlers.get("message_start")({ type: "message_start", message: assistantMessage });
    },
    finishLiveMessage: () => handlers.get("message_end")({ type: "message_end", message: assistantMessage }),
    finishRun: () => handlers.get("agent_settled")({ type: "agent_settled" }),
    toolEvent: (type, toolCallId = content[0].id) => handlers.get(type)({ type, toolCallId, isError: false }),
    messageEvent: (type, role, content) =>
      handlers.get(type)({
        type,
        message: { role, content, usage: { output: 0, totalTokens: 0 } },
      }),
    setFocused: value => {
      focused = value;
    },
    sendKey: data => [...inputHandlers].some(fn => fn(data)?.consume),
    notifications,
    statuses,
    widgets,
    get hiddenThinkingLabel() {
      return hiddenThinkingLabel;
    },
    get workingVisible() {
      return workingVisible;
    },
    render(expanded = toolsExpanded, failed = false) {
      return content
        .flatMap(({ id, name, arguments: args, output = "File preview", details, isError, isPartial = false }, i) => {
          const renderer = resolveRenderer(name, () => native);
          if (renderer === native) return [];
          const context = {
            toolCallId: id,
            lastComponent: components.get(id),
            args,
            cwd: "/project",
            expanded,
            outputPad: 1,
            isPartial,
            isError: isError ?? (failed && i === 0),
            executionStarted: true,
            invalidate() {},
            keyText,
          };
          renderer.renderResult({ content: [{ type: "text", text: output }], details }, {}, theme, context);
          const component = renderer.renderCall(args, theme, context);
          components.set(id, component);
          return [component];
        })
        .flatMap(row => row.render(100))
        .join("\n");
    },
  };
}

for (const nextOutput of ["tool", "thinking", "reply", "settle"]) {
  test(`minimal bash command and output stay in the dock until ${nextOutput}`, async t => {
    const h = setup(
      { levels: { thinking: "minimal", bash: "minimal" } },
      [{ name: "bash", arguments: { command: "make check" }, output: "checks passed" }],
      undefined,
      undefined,
      { live: true },
    );
    h.startTui();
    t.after(h.stopTui);
    const dock = () => h.widgets.get("quiet-transcript-live")?.render(80).join("\n") ?? "";
    h.beginLive();
    h.toolEvent("tool_execution_start");
    h.render();
    h.toolEvent("tool_execution_end");
    h.messageEvent("message_start", "toolResult", []);
    h.messageEvent("message_start", "assistant", []);
    h.messageEvent("message_update", "assistant", [{ type: "thinking", thinking: " " }]);
    assert.match(dock(), /make check[\s\S]*checks passed/);
    await h.setThinkingHidden(true);
    h.messageEvent("message_update", "assistant", [{ type: "thinking", thinking: "Hidden thought" }]);
    assert.match(dock(), /checks passed/);
    await h.setThinkingHidden(false);
    const history = h.render();
    assert.match(history, /bash/);
    assert.doesNotMatch(history, /checks passed/);

    if (nextOutput === "tool") h.toolEvent("tool_execution_start", "next-tool");
    else if (nextOutput === "settle") h.finishRun();
    else
      h.messageEvent(
        "message_update",
        "assistant",
        nextOutput === "thinking" ? [{ type: "thinking", thinking: "**Reviewing results**" }] : [{ type: "text", text: "Done" }],
      );
    assert.doesNotMatch(dock(), /make check|checks passed/);
    if (nextOutput === "thinking") assert.match(dock(), /Reviewing results/);
  });
}

test("minimal web search holds its last output line live and shows a result excerpt in Expanded", t => {
  const h = setup(
    { levels: { thinking: "minimal", web_search: "minimal" } },
    [
      {
        name: "web_search",
        arguments: { query: "release notes" },
        output: "Answer starts here\nSecond result row\nThird result row\nFourth result row\n## Sources\nSource link",
        isPartial: true,
      },
    ],
    undefined,
    undefined,
    { live: true },
  );
  h.startTui();
  t.after(h.stopTui);
  const dock = () => h.widgets.get("quiet-transcript-live")?.render(80).join("\n") ?? "";
  h.beginLive();
  h.finishLiveMessage();
  h.toolEvent("tool_execution_start");
  h.render();
  const live = dock();
  assert.equal(live.split("\n").length, 1);
  assert.match(live, /release notes.* › Source link/);
  assert.doesNotMatch(live, /Answer starts here|Second result row|Fourth result row/);

  h.toolEvent("tool_execution_end");
  h.messageEvent("message_start", "assistant", []);
  assert.match(dock(), /release notes[\s\S]*Source link/);
  const collapsed = h.render(false);
  assert.match(collapsed, /web_search/);
  assert.doesNotMatch(collapsed, /result row|Source link/);
  const expanded = h.render(true);
  assert.match(expanded, /release notes[\s\S]*Answer starts here[\s\S]*Second result row[\s\S]*Third result row/);
  assert.doesNotMatch(expanded, /Fourth result row|Sources|Source link/);
  h.messageEvent("message_update", "assistant", [{ type: "text", text: "Here are the results." }]);
  assert.doesNotMatch(dock(), /release notes|Source link/);
});

test("another transcript gets its own quiet rows and uses the two views", () => {
  const h = setup({}, ["README.md"]);
  const quiet = requestQuietTranscript(h.events);
  assert.ok(quiet);
  const args = { path: "CHILD.md" };
  quiet.restore([{ role: "assistant", content: [{ type: "toolCall", id: "child-1", name: "read", arguments: args }] }]);
  const renderer = quiet.renderersFor("read");
  assert.equal(renderer?.renderShell, "self");
  const context = {
    toolCallId: "child-1",
    args,
    cwd: "/project",
    expanded: false,
    outputPad: 1,
    isPartial: false,
    isError: false,
    invalidate() {},
    keyText: () => "",
  };
  renderer.renderResult({ content: [{ type: "text", text: "child preview" }] }, {}, theme, context);
  const row = expanded =>
    renderer
      .renderCall(args, theme, { ...context, expanded })
      .render(100)
      .join("\n");
  assert.equal(row(false), h.render(false));
  assert.match(row(true), /CHILD\.md/);
  assert.doesNotMatch(row(true), /child preview/);
  assert.doesNotMatch(h.render(true), /CHILD/);
  assert.deepEqual(
    [quiet.nextViewLabel(false), quiet.cycleView(false), quiet.nextViewLabel(true), quiet.cycleView(true)],
    ["expanded", { expanded: true, label: "expanded" }, "collapsed", { expanded: false, label: "collapsed" }],
  );
  assert.equal(requestQuietTranscript(setup({ levels: { read: "native" } }, ["README.md"]).events)?.renderersFor("read"), undefined);
  assert.equal(requestQuietTranscript({ on() {}, emit() {} }), undefined);
});

test("a reopened subagent transcript preserves the active tool's actual start time", t => {
  initTheme("dark", false);
  let now = 1_000;
  t.mock.method(Date, "now", () => now);
  const listeners = new Set();
  const args = { path: "CHILD.md" };
  const source = sessionSource({
    messages: [{ role: "assistant", content: [{ type: "toolCall", id: "child-1", name: "read", arguments: args }] }],
    state: {},
    isStreaming: true,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getToolDefinition: () => undefined,
    sessionManager: { getCwd: () => "/project" },
    settingsManager: { getOutputPad: () => 0, getHideThinkingBlock: () => true, getCodeBlockIndent: () => "  " },
  });
  now = 2_000;
  for (const listener of listeners) listener({ type: "tool_execution_start", toolCallId: "child-1", toolName: "read", args });
  const h = setup({}, ["fixture"]);
  const open = () => {
    const view = createTranscriptView(
      source,
      { requestRender() {} },
      {
        quiet: requestQuietTranscript(h.events),
        theme,
        elapsedMs: () => now - 1_000,
        changed() {},
      },
    );
    view.toggle();
    return view;
  };
  now = 61_000;
  const first = open();
  assert.match(stripTerminalSequences(first.render(100).join("\n")), /59\.0s/);
  now = 62_000;
  assert.match(stripTerminalSequences(first.render(100).join("\n")), /1m00s/);
  first.dispose();
  now = 121_000;
  const reopened = open();
  try {
    assert.match(stripTerminalSequences(reopened.render(100).join("\n")), /1m59s/);
    for (const listener of listeners)
      listener({
        type: "tool_execution_end",
        toolCallId: "child-1",
        toolName: "read",
        result: { content: [] },
        isError: false,
        durationMs: 119_000,
      });
    assert.equal(source.toolStartedAt("child-1"), undefined);
  } finally {
    reopened.dispose();
  }
});

test("another transcript's live row uses its host's run clock", t => {
  let now = 61_000;
  t.mock.method(Date, "now", () => now);
  const h = setup({}, ["fixture"]);
  const quiet = requestQuietTranscript(h.events);
  quiet.restore([], { elapsedMs: () => now - 1_000, toolStartedAt: () => 2_000 });
  quiet.observe({ type: "agent_start" });
  const args = { path: "CHILD.md" };
  quiet.observe({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "child-1", name: "read", arguments: args }],
      usage: { output: 0 },
    },
  });
  quiet.renderersFor("read").renderCall(args, theme, {
    toolCallId: "child-1",
    args,
    cwd: "/project",
    executionStarted: true,
    isPartial: true,
    expanded: false,
    outputPad: 0,
    invalidate() {},
    keyText,
  });
  assert.match(stripTerminalSequences(quiet.liveRows(theme, 100).join("\n")), /1m 0s.*59\.0s/);
  now = 62_000;
  assert.match(stripTerminalSequences(quiet.liveRows(theme, 100).join("\n")), /1m 1s.*1m00s/);
});

test("skill reads keep their label, expanded header, and failures", () => {
  const h = setup({ skillReads: true }, [".agents/skills/rex/SKILL.md", "README.md"]);
  assert.match(h.render(false), /skill: rex.*\bread\b/);
  assert.match(h.render(true, true), /skill: rex/);
  assert.match(h.render(true, true), /failed/);
  assert.doesNotMatch(h.render(true), /File preview/);
  assert.match(h.render(true), /read +README\.md/);
});

test("grouped summaries show skill names and the option respects read visibility", () => {
  const paths = ["/skills/rex/SKILL.md", "/skills/plans/SKILL.md", "notes/NOT-SKILL.md"];
  const h = setup({ skillReads: true, collapsedView: "grouped" }, paths);
  assert.match(h.render(false), /skill 2.*rex, plans/);
  assert.match(h.render(false), /read 1.*NOT-SKILL\.md/);
  assert.match(setup({ skillReads: true, collapsedView: "grouped" }, paths.slice(0, 1)).render(false), /skill: rex/);
  assert.doesNotMatch(setup({}, paths).render(false), /\bskill\b/);
  assert.equal(setup({ skillReads: true, levels: { read: "hidden" } }, paths).render(false), "");
  assert.equal(setup({ skillReads: true, levels: { read: "native" } }, paths).native, true);
});

test("an extension can present an exact tool name without replacing transcript folding", () => {
  const calls = [
    { name: "mcp__sample__check", arguments: { suite: "unit" } },
    { name: "mcp__sample__other", arguments: {} },
  ];
  const publish = events => {
    publishToolPresentation(events, calls[0].name, {
      label: "\x1b[31mChecks\x1b[0m",
      icon: "✓",
      color: "success",
      summarize: ({ suite }, cwd) => `${suite}\n${cwd}`,
    });
    publishToolPresentation(events, calls[0].name, { label: "Duplicate" });
  };
  const h = setup({ collapsedView: "grouped" }, calls, publish);
  assert.match(h.render(false), /✓ Checks 1.*unit \/project/);
  assert.match(h.render(false), /\bmcp 1\b/);
  assert.doesNotMatch(h.render(false), /Duplicate|File preview|\x1b\[31m/);
  assert.match(h.render(true), /Checks +unit \/project/);
  assert.doesNotMatch(h.render(true), /File preview/);

  for (const level of ["native", "hidden"]) {
    const h = setup({ levels: { [calls[0].name]: level } }, calls.slice(0, 1), publish);
    assert.equal(h.native, level === "native");
    assert.equal(h.render(false), "");
  }
});

test("a throwing summary falls back to the built-in detail", () => {
  const h = setup({ collapsedView: "grouped" }, ["README.md"], events => {
    publishToolPresentation(events, "read", {
      label: "File",
      summarize() {
        throw new Error("fixture");
      },
    });
  });
  assert.match(h.render(false), /File 1.*README\.md/);
});

const fixture = (name, args, output, rest = {}) => ({ name, arguments: args, output, ...rest });

test("Expanded renders chronological per-call headers and hides successful read output", () => {
  const h = setup({ collapsedView: "grouped" }, [
    fixture("read", { path: "first.ts" }, "FIRST-READ-BODY"),
    fixture("bash", { command: "check-middle" }, "MIDDLE-BASH-BODY"),
    fixture("read", { path: "last.ts" }, "LAST-READ-BODY"),
  ]);
  const out = h.render(true);
  const first = out.indexOf("first.ts");
  const middle = out.indexOf("bash");
  const last = out.indexOf("last.ts");
  assert.ok(first >= 0 && middle > first && last > middle, out);
  assert.doesNotMatch(out, /FIRST-READ-BODY|LAST-READ-BODY/);
  assert.match(out, /MIDDLE-BASH-BODY/);
});

test("Expanded omits hidden and native calls", () => {
  const h = setup({ levels: { secret_tool: "hidden", delegated_tool: "native" } }, [
    fixture("read", { path: "before.ts" }, "BEFORE-BODY"),
    fixture("secret_tool", { value: "HIDDEN-ARGS" }, "HIDDEN-BODY"),
    fixture("delegated_tool", { value: "NATIVE-ARGS" }, "NATIVE-BODY"),
    fixture("read", { path: "after.ts" }, "AFTER-BODY"),
  ]);
  const out = h.render(true);
  assert.ok(out.indexOf("before.ts") >= 0 && out.indexOf("after.ts") > out.indexOf("before.ts"), out);
  assert.doesNotMatch(out, /secret_tool|HIDDEN-ARGS|HIDDEN-BODY|delegated_tool|NATIVE-ARGS|NATIVE-BODY/);
});

test("Expanded bounds failed output to its final three lines", () => {
  const error = Array.from({ length: 8 }, (_, i) => `FAILURE-${i + 1}!`).join("\n");
  const h = setup({}, [fixture("bash", { command: "check-all" }, error, { isError: true })]);
  const out = h.render(true);
  assert.doesNotMatch(out, /FAILURE-[1-5]!/);
  assert.match(out, /FAILURE-6![\s\S]*FAILURE-7![\s\S]*FAILURE-8!/);
});

test("inline and inline-until-done calls retain their live bodies", () => {
  const h = setup(
    { levels: { read: "inline", bash: "inline-until-done" } },
    [fixture("read", { path: "inline.ts" }, "INLINE-READ-BODY"), fixture("bash", { command: "check-inline" }, "INLINE-BASH-BODY")],
    undefined,
    undefined,
    { live: true },
  );
  h.beginLive();
  const out = h.render(false);
  h.finishRun();
  assert.match(out, /inline\.ts[\s\S]*INLINE-READ-BODY[\s\S]*check-inline[\s\S]*INLINE-BASH-BODY/);
});

test("thinking history shows only its headline", () => {
  const h = setup({}, [fixture("bash", { command: "check-all" }, "BASH-BODY")], undefined, "Weighing the options. SECOND-THOUGHT-LINE");
  const out = h.render(true);
  assert.match(out, /Weighing the options\./);
  assert.doesNotMatch(out, /SECOND-THOUGHT-LINE/);
});

test("thinking visibility follows Pi's setting independently of tool view and cached rows", async () => {
  for (const collapsedView of ["compact", "grouped", "auto"]) {
    for (const bash of ["minimal", "persistent"]) {
      const h = setup(
        { collapsedView, levels: { thinking: "minimal", bash } },
        [fixture("bash", { command: "check-all" }, "TOOL-FAILURE", { isError: true })],
        undefined,
        "THOUGHT-HEADLINE. THOUGHT-DETAIL",
      );
      const shown = [h.render(false), h.render(true)];
      for (const out of shown) assert.match(out, /THOUGHT-HEADLINE/);
      await h.setThinkingHidden(true);
      for (const expanded of [false, true]) {
        const out = h.render(expanded);
        assert.doesNotMatch(out, /THOUGHT|thinking|󰧑/);
        assert.match(out, /bash/);
        assert.match(out, /failed/);
        if (expanded || bash === "persistent") assert.match(out, /TOOL-FAILURE/);
      }
      await h.setThinkingHidden(false);
      assert.deepEqual([h.render(false), h.render(true)], shown);
      assert.equal(h.notifications.length, 0);
      assert.equal(h.statuses.size, 0);
    }
  }
});

test("mounted tool rows keep thinking hidden when rendered during reload", async () => {
  const h = setup(
    { levels: { thinking: "minimal" } },
    [fixture("bash", { command: "check-all" }, "BASH-BODY")],
    undefined,
    "THOUGHT-HEADLINE",
  );
  h.startTui();
  assert.match(h.render(true), /THOUGHT-HEADLINE/);
  await h.setThinkingHidden(true);
  h.reload();
  const out = h.renderMounted();
  assert.match(out, /BASH-BODY/);
  assert.doesNotMatch(out, /THOUGHT-HEADLINE/);
});

test("native thinking keeps its content while hidden thinking has no placeholder", () => {
  initTheme("dark", false);
  const h = setup({ levels: { thinking: "native" } }, ["README.md"]);
  h.startTui();
  try {
    assert.equal(h.hiddenThinkingLabel, "");
    const message = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "NATIVE-THOUGHT" },
        { type: "text", text: "REPLY" },
      ],
    };
    const component = new AssistantMessageComponent(message, true, getMarkdownTheme(), h.hiddenThinkingLabel);
    const hidden = component.render(80).map(stripTerminalSequences).join("\n");
    assert.match(hidden, /REPLY/);
    assert.doesNotMatch(hidden, /NATIVE-THOUGHT|Thinking|thinking/);
    component.setHideThinkingBlock(false);
    assert.match(component.render(80).map(stripTerminalSequences).join("\n"), /NATIVE-THOUGHT/);
  } finally {
    h.stopTui();
  }
});

test("another transcript follows the shared thinking visibility setting", async () => {
  const h = setup({ levels: { thinking: "minimal" } }, ["README.md"]);
  const quiet = requestQuietTranscript(h.events);
  const args = { path: "CHILD.md" };
  quiet.restore([
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "CHILD-THOUGHT. Detail" },
        { type: "toolCall", id: "child-1", name: "read", arguments: args },
      ],
    },
  ]);
  const renderer = quiet.renderersFor("read");
  const context = {
    toolCallId: "child-1",
    args,
    cwd: "/project",
    expanded: false,
    outputPad: 1,
    isPartial: false,
    isError: false,
    invalidate() {},
    keyText: () => "",
  };
  renderer.renderResult({ content: [{ type: "text", text: "contents" }] }, {}, theme, context);
  const row = renderer.renderCall(args, theme, context);
  const shown = row.render(100);
  assert.match(shown.join("\n"), /CHILD-THOUGHT/);
  await h.setThinkingHidden(true);
  const hidden = row.render(100).join("\n");
  assert.doesNotMatch(hidden, /CHILD-THOUGHT|thinking|󰧑/);
  assert.match(hidden, /read/);
  await h.setThinkingHidden(false);
  assert.deepEqual(row.render(100), shown);
});

test("thinking headlines stay compact around persistent blocks in both views", async () => {
  const thought = "Weighing the options. SECOND-THOUGHT-LINE";
  const own = setup({ levels: { bash: "persistent" } }, [fixture("bash", { command: "own-block" }, "OWN-BODY")], undefined, thought);
  assert.match(own.render(), /Weighing the options\.[\s\S]*own-block/);
  assert.match(own.render(), /Weighing the options\./);
  assert.doesNotMatch(own.render(), /SECOND-THOUGHT-LINE/);
  await own.command("expanded");
  assert.match(own.render(), /Weighing the options\.[\s\S]*own-block/);
  assert.doesNotMatch(own.render(), /SECOND-THOUGHT-LINE/);
});

test("the tool-view key follows Pi's app.tools.expand binding", () => {
  const h = setup({}, [fixture("bash", { command: "check-all" }, "FAILURE-BODY", { isError: true })]);
  setKeybindings(new KeybindingsManager(PI_KEYBINDINGS, { "app.tools.expand": "ctrl+y" }));
  try {
    h.startTui();
    h.setFocused(true);
    assert.equal(h.sendKey("\x0f"), false);
    assert.equal(h.sendKey("\x19"), true);
  } finally {
    setKeybindings(new KeybindingsManager(PI_KEYBINDINGS));
    h.stopTui();
  }
});

test("Ctrl+O toggles two states only from the composer and is removed on shutdown", async () => {
  const h = setup({}, [
    fixture("read", { path: "example.ts" }, "READ-BODY"),
    fixture("bash", { command: "check-all" }, "FAILURE-BODY", { isError: true }),
  ]);
  const ctrlO = "\x0f";
  h.startTui();
  h.startTui(); // Restarting must replace the listener.
  assert.equal(h.workingVisible, false);
  try {
    h.setFocused(false);
    assert.equal(h.sendKey(ctrlO), false);
    assert.doesNotMatch(h.render(), /READ-BODY|FAILURE-BODY/);
    h.setFocused(true);
    assert.equal(h.statuses.has("tool-view"), false);
    assert.equal(h.sendKey("o"), false);
    assert.equal(h.sendKey(ctrlO), true);
    assert.match(h.render(), /FAILURE-BODY/);
    assert.doesNotMatch(h.render(), /READ-BODY/);
    assert.equal(h.statuses.has("tool-view"), false);
    assert.equal(h.sendKey(ctrlO), true);
    assert.doesNotMatch(h.render(), /READ-BODY|FAILURE-BODY/);
    assert.equal(h.statuses.has("tool-view"), false);
  } finally {
    h.stopTui();
  }
  assert.equal(h.sendKey(ctrlO), false);
  assert.equal(h.statuses.has("tool-view"), false);
  assert.equal(h.workingVisible, true);
  assert.equal(h.widgets.has("quiet-transcript-live"), false);
  await h.command("unknown");
  assert.deepEqual(h.notifications.at(-1), ["Usage: /tool-view [collapsed|expanded]", "warning"]);
});
