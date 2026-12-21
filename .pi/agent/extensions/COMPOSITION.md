# Composing Pi extensions

Extensions own their state and choose which UI surface to publish to. None of these contracts changes tool arguments, results, or what enters model context.

## Work Dock: publish live rows

Use [`publishDockProvider`](lib/dock-provider.ts) during setup. Providers publish over Pi's event bus and do not need the Work Dock extension loaded. The dock owns input, selection, rendering, and collapse. For example, an extension with an existing observable job store can expose it like this:

```ts
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { publishDockProvider } from './lib/dock-provider.ts';

type Job = { id: string; name: string; phase: string; detail?: string };
type JobStore = {
  active(): readonly Job[];
  subscribe(onChange: () => void): () => void;
};

export const showJobs = (pi: ExtensionAPI, jobs: JobStore) =>
  publishDockProvider(pi.events, {
    id: 'example-jobs', singular: 'job', plural: 'jobs',
    icon: '◇', color: 'accent',
    snapshot: () => jobs.active().map((job) => ({
      id: job.id, label: job.name, status: job.phase, secondary: job.detail,
    })),
    subscribe: (onChange) => jobs.subscribe(onChange),
  });
```

Use a unique provider ID and stable row IDs within that provider. Return only
rows that belong in the live roster, in display order. Update state before
notifying subscribers. A `parentId` refers to another row from the same
provider. Optional `icon` and `color` (a Pi `ThemeColor`) style the leading
type marker and collapsed count. The singular name stays visible beside the
icon; selection and row status have independent styling.
An optional `inspect(rowId, ctx)` opens the provider's detail view;
if it opens an overlay, await dismissal so the dock can restore focus.
An optional `kill(rowId, ctx)` runs the provider's stop action. Return
`false` if the row does not support it, return normally on success, and
throw on failure. The dock shows a toast for unsupported actions and failures.
Call the function returned by `publishDockProvider` to withdraw the provider.
RPC clients get the collapsed counts only. Consumers that need to know if subagents are running should use [`requestSubagentRuns`](lib/subagent-runs.ts), not dock rows. The live source is session-scoped; `subagent-dock` adapts it into rows and Goal queries it directly.

## Quiet Transcript: publish presentation hints

Register metadata for your exact tool name during extension setup. It is read
at session start. The first registration for a name wins. Quiet Transcript
still owns grouping, truncation, and folding. The `quietTranscript.levels`
settings still apply: `hidden` hides the tool and `native` delegates to Pi's
renderer chain. Extensions that don't publish metadata get standard folding.

```ts
import { publishToolPresentation } from './quiet-transcript/api.ts';

publishToolPresentation(pi.events, 'run_checks', {
  label: 'checks',
  icon: '✓',
  color: 'success',
  summarize: ({ suite }) => typeof suite === 'string' ? suite : undefined,
});
```

All hints are optional. `color` is a Pi theme role for live and open rows;
folded headings keep the muted transcript style. Keep `summarize(args, cwd)`
synchronous, cheap, and side-effect free: it runs during rendering. Returning
`undefined` or throwing falls back to the ordinary detail. Returning `''`
suppresses the detail. Failed calls keep a short error receipt unless hidden
or native.

`body(call, { th, maxRows, view })` draws lines under the header of an inline
block or the per-call Expanded view. Return styled, unclipped lines; Quiet
Transcript adds the rail and clips to width. `view` is `live` or `expanded`.
Expanded bodies are capped at `maxRows` (`previewRows.body`); codemode uses its
own script cap and lists every nested call. A block with a body skips its
one-line header summary. Keep `body` synchronous and cheap; do slow work (such
as formatting) in the background and read the cached result.

`nested(details)` returns the actual nested calls as `{ name, failed, error? }`
records. Quiet Transcript adds tool names and repeat counts to the collapsed
chip, plus a receipt for a nested failure even if the parent succeeded.
`codemode-view/` uses both hooks for the formatted script and nested calls.
Delete the directory to turn it off.

For a completion or similar custom message, use the shared notice renderer
with Pi's `registerMessageRenderer`. It can be used without enabling the
Quiet Transcript tool renderer. The message's original `content` stays intact.

```ts
import { createTranscriptNoticeRenderer } from './quiet-transcript/api.ts';

pi.registerMessageRenderer('example:completed',
  createTranscriptNoticeRenderer('checks', ({ content }) => ({
    status: 'done', tone: 'success',
    fields: ['unit suite'],
    markdown: typeof content === 'string' ? content : undefined,
  })));
```

## Composer Layout: publish an above-editor widget

Use [`setComposerWidget`](composer-layout/api.ts) for owned above-editor widgets.
The host composes them into one public Pi widget and owns child creation,
replacement, invalidation, and disposal. It forwards mouse events to the child
at the painted position, including when edge blanks have been trimmed.

```mermaid
flowchart LR
  Publishers[Owned widgets] -->|Pi events| Host[Composer Layout]
  Host --> Above[One above-editor widget]
  Packages[Package widgets] --> Separate[Separate Pi widgets]
```

Put a marker from [`composer-layout/roles.ts`](composer-layout/roles.ts) on the
component returned by the factory. Each component has at most one role:

- `dockGoal`: the goal, before ordinary reference widgets.
- Unmarked: reference widgets such as TODOs, PRs, and the stock chart.
- `dockActivity`: live background activity, such as processes or subagents.
- `dockTurnSummary`: the final turn summary.
- `dockWorking`: Quiet Transcript's live working row.
- `dockQueue`: queued input, closest to the editor.

Widgets in the same slot sort by key, so updates and re-registration do not
move them. Empty children add no rows; activity widgets and distinct groups
have one blank row between them.

```ts
import { setComposerWidget } from './composer-layout/api.ts';
import { dockActivity } from './composer-layout/roles.ts';

setComposerWidget(pi.events, ctx, 'example-jobs', (tui, theme) => ({
  [dockActivity]: true,
  render: width => renderJobs(width, theme),
  invalidate() {},
  dispose() { stopUpdates(); },
}));
// Remove the child and dispose its resources.
setComposerWidget(pi.events, ctx, 'example-jobs', undefined);
```

RPC string arrays and setups without Composer Layout use Pi's ordinary widget
API. Work Dock stays below the editor. Third-party widgets are separate and
retain Pi's insertion order relative to the host. Screen-bottom pinning is
separate from composition and off by default. With `startup.pinBottom: true`,
the host wraps the full-frame render to expand the header's `HEADER_FILL` marker;
otherwise, it mounts the composite without a render wrapper.

## TODO: task-change snapshots

The local TODO extension publishes its panel directly through `setComposerWidget`.
Other extensions can subscribe to `CHANGED` from [`todo/api.ts`](todo/api.ts),
whose event name is `kaleb:todo:v1:changed`. The payload is a `TodoSnapshot`:
`{ sessionId, tasks, nextId }`. It is emitted after a committed mutation and
after branch replay, not for reads, no-ops, or failed mutations.

Filter by `sessionId` before updating session-owned UI. Each payload is a cloned
snapshot, not the store itself; treat it as read-only. The event is a change
notification, not a replay log. Existing session consumers can continue reading
`rpiv-todo-state` entries and `todo` tool-result details.

## Composer: decorate the active editor

Use [`publishComposerDecorator`](composer/api.ts) at extension setup when a
feature needs to decorate the editor Pi or Pi Vim creates. The shared host
attaches after editor setup, in ascending `order` (then by `id`), and runs
cleanup in reverse. Use a unique `id`, delegate input you don't handle, and
return a cleanup function that restores the methods you wrapped. For example:

```ts
publishComposerDecorator(pi, {
  id: 'example-draft-label', order: 40,
  attach(editor, ctx) {
    const render = editor.render;
    const labeled = (width: number) => [
      ...render.call(editor, width),
      ...(width >= 5 && editor.getText() ? [ctx.ui.theme.fg('dim', 'draft')] : []),
    ];
    editor.render = labeled;
    return () => { if (editor.render === labeled) editor.render = render; };
  },
});
```

For raw terminal shortcuts, use [`getComposer` or `bindFocus`](composer/focus.ts)
so keys pass through when an overlay or another component owns input. The
composer adapter does not replace the editor or depend on Work Dock.

## Native transcript: decorate built-in messages

[`registerTranscriptDecoration`](native-transcript/insertion.ts) owns the
TUI insertion hook for built-in messages. Timestamps annotate native rows;
Image Chips supplies a display-only replacement and appends an image preview.
Image Chips also owns the Markdown transform for numbered labels and resize notes.
Decorations run in feature-ID order. Register before the first chat replay and
call the returned disposer on shutdown. Do not mutate the source message or
use this adapter for custom message types; use Pi’s `registerMessageRenderer`
for those.
