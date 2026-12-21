# TODO

Local task tracking for Pi: the `todo` tool, `/todos`, and an above-editor panel
published through `composer-layout/api.ts`. The panel is an ordinary reference
widget; it shares ordering, spacing, and mouse routing with the other owned
composer widgets.

The tool, reducer, session store, replay, response formatting, and panel are
derived from [`@juicesharp/rpiv-todo` 2.16.0](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-todo),
Copyright (c) 2026 juicesharp, under the [MIT license](LICENSE). The local
bootstrap uses Pi's `settings.json` → `todo` section, direct widget composition,
and the session-scoped `CHANGED` event from `api.ts`. Display strings are English.

Compatibility boundaries:

- Tool `todo`, command `/todos`, and the action schemas and result details.
- Session entries with `customType: "rpiv-todo-state"`, including mutations made
  through nested tool execution. Existing saved sessions replay without a migration.
- Per-session IDs, atomic batch validation, dependency checks, status transitions,
  tombstones, owner and metadata fields.
- The row budget, heading-click/shortcut collapse, completed-task hiding, and
  Unicode-aware width handling.

Settings and the event payload are documented in the parent
[extension guide](../README.md#todo) and [composition guide](../COMPOSITION.md#todo-task-change-snapshots).
