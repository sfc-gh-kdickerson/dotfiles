import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import installStartup from "../agent/extensions/startup.ts";

test("startup renders without waiting for Git and ignores older sessions' results", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-startup-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", "-b", "startup-test", cwd]);

  // Observe the real Git subprocesses so assertions run after both lookups settle.
  const pending: Promise<void>[] = [];
  const emit = ChildProcess.prototype.emit;
  t.mock.method(ChildProcess.prototype, "emit", function (this: ChildProcess, event: string | symbol, ...args: unknown[]) {
    if (event === "spawn") pending.push(new Promise<void>(resolve => this.once("close", () => resolve())));
    return Reflect.apply(emit, this, [event, ...args]);
  });

  type Start = (event: { type: "session_start" }, ctx: ExtensionContext) => unknown;
  type HeaderFactory = NonNullable<Parameters<ExtensionContext["ui"]["setHeader"]>[0]>;
  const handlers: Start[] = [];
  const pi = {
    on: (event: string, handler: Start) => {
      if (event === "session_start") handlers.push(handler);
    },
    getSettings: () => ({}),
    getCommands: () => [],
    getThinkingLevel: () => "off",
  } as unknown as ExtensionAPI;
  installStartup(pi);
  const start = handlers[0];
  assert.ok(start);

  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as ExtensionContext["ui"]["theme"];
  const headers: Array<{ component: ReturnType<HeaderFactory>; redraws: { count: number } }> = [];
  const ctx = {
    mode: "tui",
    cwd,
    getSystemPrompt: () => "",
    ui: {
      setHeader: (factory: HeaderFactory) => {
        const redraws = { count: 0 };
        const component = factory(
          {
            requestRender: () => {
              redraws.count++;
            },
          } as Parameters<HeaderFactory>[0],
          theme,
        );
        headers.push({ component, redraws });
      },
    },
  } as unknown as ExtensionContext;

  assert.equal(start({ type: "session_start" }, ctx), undefined);
  assert.equal(start({ type: "session_start" }, ctx), undefined);
  assert.equal(headers.length, 2);
  for (const header of headers) assert.doesNotMatch(header.component.render(88).join("\n"), /branch:/);

  await setImmediate();
  assert.equal(pending.length, 2);
  await Promise.all(pending);
  await setImmediate();

  assert.doesNotMatch(headers[0]!.component.render(88).join("\n"), /branch:/);
  assert.match(headers[1]!.component.render(88).join("\n"), /branch:\s+startup-test/);
  assert.equal(headers[0]!.redraws.count, 0);
  assert.equal(headers[1]!.redraws.count, 1);
});
