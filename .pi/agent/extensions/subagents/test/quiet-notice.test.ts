import assert from "node:assert/strict";
import { test } from "node:test";
import { CustomMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { fakePi } from "../../../../tests/fake-pi.ts";
import subagents from "../index.ts";

const path = "delegate · 実装: implementation plan";
const lines = [
  "Run ID: d5032106-cc93-4dda-aaaf-de4388cd1b90",
  "Last progress: bash reported progress.",
  "Active tools: bash (5m 3s).",
  "Use subagent_status with includeActions to inspect the recent tool calls.",
];

for (const details of [{ duration: "5m 0s", path, lines }, undefined]) {
  test(`quiet transcript notice formats ${details ? "live" : "older saved"} messages`, () => {
    initTheme("dark");
    const pi = fakePi();
    subagents(pi);
    const customType = "subagents-quiet";
    const renderer = pi.messageRenderers.get(customType);
    assert.ok(renderer);
    const message = {
      role: "custom" as const,
      customType,
      content: [`Subagent quiet for 5m 0s: ${path}`, ...lines].join("\n"),
      display: true,
      timestamp: 0,
      details,
    };
    const component = new CustomMessageComponent(message, renderer);
    const render = (width: number) =>
      component
        .render(width)
        .map(stripTerminalSequences)
        .map(line => line.trimEnd())
        .filter(Boolean);
    const heading = `subagent · quiet for 5m 0s · ${path}`;
    assert.deepEqual(render(100), [` ▸ ${heading}`]);
    assert.match(render(37)[0] ?? "", /quiet for 5m 0s.*…$/);
    assert.ok(render(37).every(line => visibleWidth(line) <= 37));

    component.setExpanded(true);
    assert.deepEqual(render(100), [` ▾ ${heading}`, ...lines.map((line, i) => ` ${i === lines.length - 1 ? "╰" : "│"} ${line}`)]);
    const narrow = render(37);
    assert.ok(narrow.every(line => visibleWidth(line) <= 37));
    assert.match(narrow.at(-1) ?? "", /^ ╰ Use subagent_status.*…$/);
  });
}
