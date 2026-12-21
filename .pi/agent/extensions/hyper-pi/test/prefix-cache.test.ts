import assert from "node:assert/strict";
import { test } from "node:test";
import { Container, Text, type Component } from "@earendil-works/pi-tui";
import { installPrefixCache, type CachePolicy } from "../prefix-cache.ts";
import { RENDER_DEPENDENCIES } from "../cache-contract.ts";

const policy: CachePolicy = {
  root: component => component instanceof Container,
  native: component => Object.getPrototypeOf(component) === Container.prototype || component instanceof Text,
  children: component => (component instanceof Container ? component.children : []),
};
const fixture = (tail = 1) => {
  const chat = new Container();
  const history = new Container();
  const text = new Text("history", 0, 0);
  history.addChild(text);
  chat.addChild(history);
  const live = new Text("live", 0, 0);
  chat.addChild(live);
  return { chat, history, text, live, cache: installPrefixCache(chat, policy, tail) };
};

test("dependency tokens retain their element values when a provider reuses its array", t => {
  const { chat, text, cache } = fixture();
  t.after(cache.dispose);
  const values = ["before"];
  text.render = () => [values[0]!];
  Object.defineProperty(text, RENDER_DEPENDENCIES, { configurable: true, value: () => values });
  assert.equal(chat.render(80)[0], "before");
  values[0] = "after";
  assert.equal(chat.render(80)[0], "after");
});

test("adding a dependency getter to an admitted descendant participates in later cache hits", t => {
  const { chat, text, cache } = fixture();
  t.after(cache.dispose);
  let value = "before";
  text.render = () => [value];
  assert.equal(chat.render(80)[0], "before");
  Object.defineProperty(text, RENDER_DEPENDENCIES, { configurable: true, value: () => [value] });
  text.invalidate();
  assert.equal(chat.render(80)[0], "before");
  value = "after";
  assert.equal(chat.render(80)[0], "after");
});

test("dependency snapshots describe state before a renderer mutates a reused token array", t => {
  const { chat, text, cache } = fixture();
  t.after(cache.dispose);
  const values = [0];
  text.render = () => {
    const value = values[0]!;
    values[0] = 1;
    return [String(value)];
  };
  Object.defineProperty(text, RENDER_DEPENDENCIES, { configurable: true, value: () => values });
  assert.equal(chat.render(80)[0], "0");
  assert.equal(chat.render(80)[0], "1");
});

test("empty native history stays live and can acquire visible descendants", t => {
  const { chat, history, cache } = fixture();
  t.after(cache.dispose);
  history.clear();
  chat.render(80);
  chat.render(80);
  const visible = new Text("visible", 0, 0);
  history.children.push(visible);
  assert.equal(chat.render(80)[0]?.trimEnd(), "visible");
  chat.render(80);
  visible.setText("updated");
  assert.equal(chat.render(80)[0]?.trimEnd(), "updated");
});

test("cached history retains original children, full output, and native mouse-layout heights", t => {
  const { chat, history, text, live, cache } = fixture();
  t.after(cache.dispose);
  const render = t.mock.method(text, "render");
  const expected = chat.render(80);
  const children = [...chat.children];
  for (let i = 0; i < 10; i++) {
    live.setText(`live ${i}`);
    assert.deepEqual(chat.render(80), [...history.render(80), ...live.render(80)]);
  }
  assert.equal(render.mock.callCount(), 1);
  assert.deepEqual(chat.children, children);
  assert.match(expected.join("\n"), /history/);
  const layout = Reflect.get(chat, "childLines") as { children: Component[]; parts: string[][] };
  assert.equal(layout.children[0], history);
  assert.equal(layout.parts[0]?.length, history.render(80).length);
});

test("native and descendant mutators, recursive invalidation, resize, and direct child edits cannot reuse stale output", t => {
  const { chat, history, text, cache } = fixture();
  t.after(cache.dispose);
  chat.render(80);
  text.setText("changed");
  assert.match(chat.render(80).join("\n"), /changed/);
  const replacement = new Text("replacement", 0, 0);
  history.children.splice(0, 1, replacement);
  assert.match(chat.render(80).join("\n"), /replacement/);
  history.clear();
  history.addChild(new Text("reflow ".repeat(20), 0, 0));
  assert.notDeepEqual(chat.render(20), chat.render(80));
  chat.invalidate();
  cache.clear();
  assert.match(chat.render(80).join("\n"), /reflow/);
});

test("explicit dependencies govern dynamic children, including historical display changes and unsettled state", t => {
  let value = "done";
  let eligible = true;
  let draws = 0;
  const row: Component & { [RENDER_DEPENDENCIES](): unknown[] | undefined } = {
    render: () => {
      draws++;
      return [value];
    },
    invalidate() {},
    [RENDER_DEPENDENCIES]: () => (eligible ? [value] : undefined),
  };
  const { chat, history, cache } = fixture();
  t.after(cache.dispose);
  history.clear();
  history.addChild(row);
  assert.match(chat.render(80).join("\n"), /done/);
  chat.render(80);
  assert.equal(draws, 1);
  value = "expanded";
  assert.match(chat.render(80).join("\n"), /expanded/);
  eligible = false;
  chat.render(80);
  chat.render(80);
  assert.equal(draws, 4);
  eligible = true;
  chat.render(80);
  assert.equal(draws, 5);
  row.invalidate();
  value = "result";
  assert.match(chat.render(80).join("\n"), /result/);
});

test("unknown custom renderers remain live and append/reorder/remove preserve history and the live boundary", t => {
  let draws = 0;
  const unknown: Component = { render: () => [String(++draws)], invalidate() {} };
  const { chat, history, cache } = fixture();
  t.after(cache.dispose);
  history.addChild(unknown);
  assert.notDeepEqual(chat.render(80), chat.render(80));
  const sibling = new Container();
  sibling.addChild(new Text("new branch", 0, 0));
  chat.children.splice(0, 1, sibling);
  assert.match(chat.render(80).join("\n"), /new branch/);
  assert.equal(Object.hasOwn(history, "render"), false);
  chat.children.reverse();
  assert.match(chat.render(80).join("\n"), /new branch/);
  chat.clear();
  assert.deepEqual(chat.render(80), []);
});

test("separate chats sharing descendants invalidate independently", t => {
  const shared = new Text("original", 0, 0);
  const chats = [new Container(), new Container()];
  const removers: Array<() => void> = [];
  for (const chat of chats) {
    const history = new Container();
    history.addChild(shared);
    chat.addChild(history);
    const cache = installPrefixCache(chat, policy, 0);
    t.after(cache.dispose);
    removers.push(cache.dispose);
    chat.render(80);
  }
  shared.setText("changed");
  for (const chat of chats) assert.match(chat.render(80).join("\n"), /changed/);
  for (const remove of removers) remove();
  assert.equal(Object.hasOwn(shared, "invalidate"), false);
  assert.equal(Object.hasOwn(shared, "setText"), false);
});

test("a render-time mutation is not published as a stable frame", t => {
  let draws = 0;
  const child: Component & { [RENDER_DEPENDENCIES](): unknown[] } = {
    render() {
      draws++;
      this.invalidate();
      return ["mutating"];
    },
    invalidate() {},
    [RENDER_DEPENDENCIES]: () => [],
  };
  const { chat, history, cache } = fixture();
  t.after(cache.dispose);
  history.clear();
  history.addChild(child);
  chat.render(80);
  chat.render(80);
  assert.equal(draws, 2);
});

test("disable/reinstall restores inherited methods, invalidation, and current prototype renderers", () => {
  const { chat, history, text, cache } = fixture();
  chat.render(80);
  cache.dispose();
  cache.dispose();
  assert.equal(Object.hasOwn(history, "render"), false);
  assert.equal(Object.hasOwn(text, "setText"), false);
  const restored = chat.render(80);
  const again = installPrefixCache(chat, policy, 1);
  assert.deepEqual(chat.render(80), restored);
  again.dispose();
});

test("renderer prototype replacement fails open without hiding the new renderer", () => {
  const { chat, cache } = fixture();
  chat.render(80);
  const original = Container.prototype.render;
  try {
    Container.prototype.render = () => ["new renderer"];
    assert.deepEqual(chat.render(80), ["new renderer"]);
    assert.equal(Object.hasOwn(chat, "render"), false);
  } finally {
    cache.dispose();
    Container.prototype.render = original;
  }
});
