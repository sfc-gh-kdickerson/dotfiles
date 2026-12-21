import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeCtx, fakePi, sharedEvents } from "../../../../tests/fake-pi.ts";
import { COLLECT, type CollectProviders, type DockProvider } from "../../lib/dock-provider.ts";
import { publishSubagentRuns, requestSubagentRuns, type LiveSubagentRun, type SubagentRuns } from "../../lib/subagent-runs.ts";
import workDock from "../../work-dock/index.ts";
import subagentDock from "../index.ts";

for (const sourceFirst of [true, false]) {
  test(`the bridge follows the live source and releases it on shutdown (source first: ${sourceFirst})`, async () => {
    const events = sharedEvents();
    const bridge = fakePi({ events });
    const dock = fakePi({ events });
    const listeners = new Set<() => void>();
    const actions: string[] = [];
    let widget: string[] | undefined;
    const ctx = fakeCtx({
      hasUI: true,
      mode: "rpc",
      ui: {
        notify: assert.fail,
        setWidget: (_id: string, value?: string[]) => {
          widget = value;
        },
      },
    });
    let rows: readonly LiveSubagentRun[] = [];
    const source: SubagentRuns = {
      snapshot: () => rows,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      inspect(id, view) {
        assert.equal(view, ctx);
        actions.push(`inspect:${id}`);
      },
      stop(id) {
        actions.push(`stop:${id}`);
        return rows.some(run => run.id === id);
      },
    };
    const collect = () => {
      const providers: DockProvider[] = [];
      events.emit(COLLECT, {
        add: provider => {
          providers.push(provider);
        },
      } satisfies CollectProviders);
      return providers;
    };
    subagentDock(bridge);
    workDock(dock);
    await dock.emit("session_start", {}, ctx);
    if (!sourceFirst) await bridge.emit("session_start", {}, ctx);
    assert.deepEqual(collect(), []);
    const unpublish = publishSubagentRuns(events, source);
    if (sourceFirst) await bridge.emit("session_start", {}, ctx);
    const [provider] = collect();
    assert.equal(provider?.id, "subagents");
    assert.equal(provider.icon, "\u{f06a9}");
    assert.equal(provider.color, "toolTitle");
    assert.equal(listeners.size, 1);
    assert.equal(widget, undefined);

    rows = [
      { id: "root", label: "Parent", state: "running" },
      { id: "child", parentId: "root", label: "Child", state: "waiting" },
    ];
    listeners.forEach(listener => listener());
    assert.deepEqual(widget, ["2 subagents"]);
    assert.deepEqual(provider.snapshot()[1], {
      id: "child",
      parentId: "root",
      label: "Child",
      status: "waiting",
      tone: "warning",
    });
    await provider.inspect?.("child", ctx);
    assert.equal(await provider.kill?.("child", ctx), true);
    assert.deepEqual(actions, ["inspect:child", "stop:child"]);

    unpublish();
    assert.deepEqual(collect(), []);
    assert.equal(widget, undefined);
    assert.equal(listeners.size, 0);
    const withdrawNext = publishSubagentRuns(events, source);
    assert.equal(listeners.size, 1);
    await bridge.emit("session_shutdown", {}, ctx);
    assert.deepEqual(collect(), []);
    assert.equal(listeners.size, 0);
    assert.equal(requestSubagentRuns(events), source);
    withdrawNext();
    await dock.emit("session_shutdown", {}, ctx);
  });
}
