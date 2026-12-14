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
    snapshot: () => jobs.active().map((job) => ({
      id: job.id, label: job.name, status: job.phase, secondary: job.detail,
    })),
    subscribe: (onChange) => jobs.subscribe(onChange),
  });
```

Use a unique provider ID and stable row IDs within that provider. Return only
rows that belong in the live roster, in display order. Update state before
notifying subscribers. A `parentId` refers to another row from the same
provider. An optional `inspect(rowId, ctx)` opens the provider's detail view;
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

## Composer Layout: assign a placement role

Use Pi's ordinary `setWidget` with `placement: 'aboveEditor'`. If a component
needs one of the shared positions, put a marker from
[`composer-layout/roles.ts`](composer-layout/roles.ts) on the component returned
by the widget factory:

- `dockActivity`: a small live activity group, such as running subagents.
- `dockTurnSummary`: the final summary above the editor.
- `dockWorking`: the live working pane below other widgets, followed only by queued input.

For example, `{ [dockActivity]: true, render, invalidate }` opts a component
into the activity slot. These are singleton roles, not a provider registry;
leave ordinary widgets unmarked. The Composer Layout extension applies these
roles in the TUI independently of Quiet Transcript.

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
