import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { initTheme, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  Input,
  KeybindingsManager,
  stripTerminalSequences,
  TUI_KEYBINDINGS,
  TuiMainScreen,
  visibleWidth,
  type Component,
  type Terminal,
} from "@earendil-works/pi-tui";
import type { BtwSettings } from "../agent/extensions/btw/config.ts";
import registerBtw from "../agent/extensions/btw/index.ts";
import { snapshot } from "../agent/extensions/btw/thread.ts";
import { toastChannel } from "../agent/extensions/toast/api.ts";
import { fakePi } from "./fake-pi.ts";

initTheme("dark");
type Custom = ExtensionContext["ui"]["custom"];
const keys = new KeybindingsManager(TUI_KEYBINDINGS) as unknown as Parameters<Parameters<Custom>[0]>[2];
const defaultModel = fauxProvider().getModel();
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
const panelBg = "\x1b[48;5;236m";

function setup({
  model = defaultModel,
  models = [model],
  thinkingLevel,
  config,
}: {
  model?: typeof defaultModel;
  models?: (typeof defaultModel)[];
  thinkingLevel?: ExtensionContext["thinkingLevel"];
  config?: BtwSettings;
} = {}) {
  const pi = fakePi({ settings: { btw: config } });
  registerBtw(pi);
  const toasts: unknown[] = [];
  pi.events.on(toastChannel, toast => toasts.push(toast));
  const mainAbort = new AbortController();
  let main = user("original main context");
  const draft = new Input();
  draft.setValue("unsent main draft");
  const noop = () => {};
  let press: (data: string) => void = noop;
  const terminal = {
    columns: 100,
    rows: 24,
    kittyProtocolActive: false,
    start: (onInput: (data: string) => void) => {
      press = onInput;
    },
    stop: noop,
    drainInput: async () => {},
    write: noop,
    moveBy: noop,
    hideCursor: noop,
    showCursor: noop,
    clearLine: noop,
    clearFromCursor: noop,
    clearScreen: noop,
    setTitle: noop,
    setProgress: noop,
    setProgramStatus: noop,
  } satisfies Terminal;
  const tui = new TuiMainScreen(terminal);
  tui.addChild(draft);
  tui.setFocus(draft);
  tui.start();
  let overlay: Component | undefined;
  type Registry = ExtensionContext["modelRegistry"];
  const requests: { args: Parameters<Registry["streamSimple"]>; stream: ReturnType<Registry["streamSimple"]> }[] = [];
  const modelRegistry: Pick<Registry, "getAll" | "streamSimple"> = {
    getAll: () => models,
    streamSimple(...args) {
      const stream = createAssistantMessageEventStream();
      args[2]?.signal?.addEventListener("abort", () => stream.end(fauxAssistantMessage("", { stopReason: "aborted" })), { once: true });
      requests.push({ args, stream });
      return stream;
    },
  };
  const ctx = {
    mode: "tui",
    signal: mainAbort.signal,
    isIdle: () => false,
    model,
    thinkingLevel,
    modelRegistry,
    sessionManager: { buildSessionProjection: () => ({ messages: [main] }) },
    ui: {
      custom: ((factory, options) =>
        new Promise((resolve, reject) => {
          assert.equal(options?.overlay, true);
          let handle: ReturnType<typeof tui.showOverlay> | undefined;
          const done: Parameters<typeof factory>[3] = result => {
            handle?.hide();
            overlay = undefined;
            resolve(result);
          };
          Promise.resolve(factory(tui, theme, keys, done)).then(component => {
            overlay = component;
            handle = tui.showOverlay(
              component,
              typeof options.overlayOptions === "function" ? options.overlayOptions() : options.overlayOptions,
            );
          }, reject);
        })) satisfies Custom,
      notify: (message: string) => assert.fail(message),
    },
  } as unknown as ExtensionCommandContext;
  const theme = {
    fg: (_role: string, text: string) => text,
    bg: (_role: string, text: string) => text,
    bold: (text: string) => text,
    getBgAnsi: () => panelBg,
  } as unknown as ExtensionContext["ui"]["theme"];
  const command = pi.commands.find(({ name }) => name === "btw")!.options.handler;
  const raw = (width = 70) => overlay?.render(width) ?? [];
  const render = (width = 70) => raw(width).map(stripTerminalSequences);
  const finish = (index: number, answer: string) => {
    requests[index]!.stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage(answer) });
    return setImmediate();
  };
  return {
    pi,
    tui,
    terminal,
    mainAbort,
    toasts,
    requests,
    draft,
    raw,
    render,
    finish,
    press: (data: string) => press(data),
    open: (prompt = "") => command(prompt, ctx),
    shortcut: () => pi.shortcuts[0]![1].handler(ctx),
    setMain: (content: string) => {
      main = user(content);
    },
    shutdown: () => pi.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx),
  };
}

test("Ctrl+C leaves a streaming side answer and restores the untouched main draft", async t => {
  const f = setup();
  t.after(() => f.tui.stop());
  await f.shortcut();
  assert.match(f.render().join("\n"), /Ask a side question/);
  assert.equal(f.requests.length, 0);
  f.press("first question");
  f.press("\r");
  const {
    args: [, request, options],
    stream,
  } = f.requests[0]!;
  assert.equal(request.tools, undefined);
  assert.equal(options?.reasoning, undefined);
  assert.notEqual(options?.signal, f.mainAbort.signal);
  stream.push({ type: "text_delta", contentIndex: 0, delta: "Live text", partial: fauxAssistantMessage("Live text") });
  await setImmediate();
  assert.match(f.render().join("\n"), /Live text/);
  f.press("follow-up draft");
  f.press("\x03");
  assert.equal(f.tui.getFocusedComponent(), f.draft);
  assert.equal(f.draft.getValue(), "unsent main draft");
  assert.equal(options?.signal?.aborted, false);
  assert.equal(f.mainAbort.signal.aborted, false);
  await f.finish(0, "**Finished answer**");
  assert.match(JSON.stringify(f.toasts), /Answer ready/);
  await f.open();
  assert.match(f.render().join("\n"), /Finished answer/);
  assert.match(f.render().join("\n"), /follow-up draft/);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.pi.messages, []);
  assert.deepEqual(f.pi.userMessages, []);
  assert.deepEqual(f.pi.entries, []);
});

test("BTW model and reasoning independently override the active session defaults", async t => {
  const model = { ...defaultModel, reasoning: true };
  const side = { ...model, id: "side-model", thinkingLevelMap: { low: null } };
  const reference = `${side.provider}/${side.id}`;
  for (const [config, selected, effort] of [
    [undefined, model, "high"],
    [{ model: reference }, side, "high"],
    [{ reasoning: "off" }, model, undefined],
    [{ model: side.id, reasoning: "low" }, side, "medium"],
  ] as const) {
    const f = setup({ model, models: [model, side], thinkingLevel: "high", config });
    t.after(() => f.tui.stop());
    await f.open("quick question");
    const [actualModel, , options] = f.requests[0]!.args;
    assert.equal(actualModel, selected);
    assert.equal(options?.reasoning, effort);
    await f.finish(0, "answer");
  }
});

test("an unknown configured BTW model does not silently send the question to the active model", async t => {
  const f = setup({ config: { model: "missing-provider/missing-model" } });
  t.after(() => f.tui.stop());
  await f.open("quick question");
  assert.equal(f.requests.length, 0);
  assert.match(f.render(80).join("\n"), /BTW model missing-provider\/missing-model was not found/);
});

test("follow-ups keep their snapshot; a prompt starts fresh; Esc and shutdown abort only side requests", async t => {
  const f = setup();
  t.after(() => f.tui.stop());
  await f.open("original question");
  await f.finish(0, "original answer");
  f.setMain("updated main context");
  f.press("new follow-up");
  f.press("\r");
  const [, followUp, followOptions] = f.requests[1]!.args;
  assert.deepEqual(
    followUp.messages.map(message => message.role),
    ["user", "assistant", "user"],
  );
  assert.match(JSON.stringify(followUp.messages), /original main context.*original question.*original answer.*new follow-up/);
  assert.doesNotMatch(JSON.stringify(followUp.messages), /updated main context/);
  f.press("\x1b");
  assert.equal(followOptions?.signal?.aborted, true);
  assert.equal(f.mainAbort.signal.aborted, false);
  assert.match(f.render().join("\n"), /new follow-up +│\n│ +stopped/);
  f.press("\x1b");
  assert.match(f.render().join("\n"), /new follow-up +│\n│ +stopped/);

  f.press("\x03");
  await f.open("fresh question");
  const [, fresh, freshOptions] = f.requests[2]!.args;
  assert.equal(fresh.messages.length, 1);
  assert.match(JSON.stringify(fresh.messages), /updated main context.*fresh question/);
  assert.doesNotMatch(f.render().join("\n"), /original question/);
  f.press("\x03");
  await f.open("replacement");
  assert.equal(freshOptions?.signal?.aborted, true);
  await f.shutdown();
  assert.equal(f.requests[3]!.args[2]?.signal?.aborted, true);
  assert.equal(f.mainAbort.signal.aborted, false);
  assert.equal(f.tui.getFocusedComponent(), f.draft);
  assert.deepEqual(f.toasts, []);
});

test("the popup stays within narrow bounds and scrolls older replies", async t => {
  const f = setup();
  t.after(() => f.tui.stop());
  f.terminal.rows = 16;
  await f.open("Wide question 漢字");
  await f.finish(0, ["oldest line", ...Array.from({ length: 20 }, (_, i) => `漢字 response ${i}`)].join("\n\n"));
  assert.match(f.render(24).join("\n"), /response 19/);
  assert.doesNotMatch(f.render(24).join("\n"), /oldest line/);
  for (let i = 0; i < 10; i++) f.press("\x1b[5~");
  assert.match(f.render(24).join("\n"), /oldest line/);
  assert.match(f.render(24).join("\n"), /ctrl\+c back/);
  for (const width of [1, 8, 24, 80]) {
    const rows = f.render(width);
    assert.ok(rows.length <= 10);
    assert.ok(
      rows.every(row => visibleWidth(row) <= width),
      `popup exceeds ${width} columns`,
    );
  }
});

test("the popup reads like the composer: running, settled, and failed rows with right-aligned hints", async t => {
  const f = setup();
  t.after(() => f.tui.stop());
  await f.open("What does retry do?");
  f.requests[0]!.stream.push({ type: "text_delta", contentIndex: 0, delta: "It retries", partial: fauxAssistantMessage("It retries") });
  await setImmediate();
  const running = f.render(60);
  assert.match(running[0]!, /^╭─ BTW ─+╮$/);
  assert.ok(running.slice(1, -1).every(row => row.startsWith("│") && row.endsWith("│")));
  assert.match(running[1]!, /^│ › What does retry do\? +│$/);
  assert.match(running[2]!, /^│ {3}It retries +│$/);
  assert.match(running[3]!, /^│ {3}[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] answering +│$/);
  assert.match(running.at(-2)!, /^│ › Ask a side question…/);
  assert.match(running.at(-1)!, /^╰─+ esc stop · ctrl\+c back ─╯$/);
  for (const row of f.raw(60)) {
    assert.ok(row.startsWith(panelBg) && row.endsWith("\x1b[49m"), "every row sits on the composer background");
    assert.equal(visibleWidth(row), 60);
  }
  // Narrow panes keep the back hint, dropping the border when there isn't room.
  assert.match(f.render(18).at(-1)!, /^╰─+ ctrl\+c back ─╯$/);
  assert.match(f.render(16).at(-1)!, /^\s+ctrl\+c back $/);

  await f.finish(0, "It retries **three** times.");
  const settled = f.render(60);
  assert.match(settled[2]!, /^│ {3}It retries three times\. +│$/);
  assert.doesNotMatch(settled.join("\n"), /answering|esc stop/);
  assert.match(settled.at(-1)!, /^╰─+ alt\+c copy · ctrl\+c back ─╯$/);

  f.press("\x03");
  await f.open("Broken?");
  f.requests[1]!.stream.push({
    type: "error",
    reason: "error",
    error: fauxAssistantMessage("", { stopReason: "error", errorMessage: "Rate limited" }),
  });
  await setImmediate();
  assert.match(f.render(60).join("\n"), / › Broken\? +│\n│ {3}✕ failed · Rate limited/);
});

test("scroll position is shown at both edges, and chrome gives way to the input on short terminals", async t => {
  const f = setup();
  t.after(() => f.tui.stop());
  f.terminal.rows = 20;
  await f.open("long");
  await f.finish(0, Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n\n"));
  const bottom = f.render(50);
  assert.equal(bottom.length, 13);
  assert.match(bottom[0]!, /^╭─ BTW ─+ ↑ \d+ more ─╮$/);
  assert.match(bottom.at(-3)!, /^│ +│$/);
  f.press("\x1b[5~");
  const scrolled = f.render(50);
  assert.match(scrolled.at(-3)!, /^│ +↓ 8 more │$/);
  assert.match(scrolled.at(-1)!, /pgup\/pgdn scroll · alt\+c copy · ctrl\+c back ─╯$/);
  f.press("\x1b[6~");
  for (const [rows, expected] of [
    [3, [/›/]],
    [6, [/^ BTW/, /^ ›/]],
    [9, [/^╭─ BTW/, /^│ +│$/, /line 29/, /›/, /ctrl\+c back ─╯$/]],
  ] as const) {
    f.terminal.rows = rows;
    const drawn = f.render(50);
    assert.equal(drawn.length, expected.length, `${rows} terminal rows`);
    drawn.forEach((row, i) => assert.match(row, expected[i]!));
  }
});

test("the context snapshot is bounded, ordered, and text-only", () => {
  const summary = { role: "compactionSummary" as const, summary: "Earlier context", tokensBefore: 100, timestamp: 1 };
  const assistant = fauxAssistantMessage([
    { type: "thinking", thinking: "private reasoning" },
    { type: "text", text: "Answer" },
  ]);
  assert.equal(
    snapshot([summary, user("Question"), assistant]),
    "compactionSummary: Earlier context\n\nuser: Question\n\nassistant: Answer",
  );
  const limited = snapshot([summary, user("x".repeat(50_000)), user("Latest question")]);
  assert.ok(limited.length <= 40_000);
  assert.match(limited, /user: …x.*\n\nuser: Latest question$/);
  assert.doesNotMatch(limited, /Earlier context/);
});
