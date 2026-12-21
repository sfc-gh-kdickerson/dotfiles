# hyper-pi performance results

Implementation and measurements for regular-mode Pi, 2026-12-16. Scope: extension-owned rendering work, not Pi internals or Bili request processing.

## Decision

Keep regular mode and complete terminal scrollback. Enable indexed output trimming and shared context-usage snapshots, with an 80ms working-indicator interval for smooth animation. Quiet transcript owns its row shortcut and row-state memos.

Historical prefix caching is **opt-in**. It skips native historical renders correctly in the tested cases, but checking its dependencies costs more than the warm native renders it replaces on this transcript. The faster local-only defaults are the shipping path, as agreed after comparing both paths.

## What changed and why it helps

- **One performance entrypoint.** `hyper-pi/index.ts` owns runtime hooks, settings, disposal, trimming, shared usage, and decorative cadence. The standalone trim entrypoint is removed. An existing `trimOutput.enabled` preference still applies unless `hyperPi.trimOutput` is explicit. This avoids duplicate trim layers and gives the runtime hooks one disable path; consolidation itself is not a measured speedup.
- **Quiet tool-row work.** Closed nonleading group members return their existing empty presentation before building the full frame key. Thought tuples and settlement checks are memoized against call/structure revisions and visibility. Unrelated events preserve tuple identity. This reduces work even when a row already has cached rendered lines. It stays in quiet-transcript because grouping and thinking semantics belong there.
- **Indexed, identity-preserving trim.** The same ANSI-aware transform reuses the prior output when the raw line array is identical. Otherwise, unchanged lines at the same index reuse their trimmed strings. It retains frame-sized state, not a growing session-wide cache. Backgrounds, inverse, underline, strike, hyperlinks, and image protocols keep their visible whitespace.
- **One context-usage snapshot.** Footer and context bar share a 500ms snapshot keyed by session manager, session ID, and model identity/window. Undefined results are cached too. Usage and projection events invalidate it; without the provider, both features read directly from Pi. This removes duplicate expensive usage reads rather than promising a fixed per-frame reduction.
- **Configurable decorative cadence.** Quiet's working-indicator tick defaults to 80ms, matching the braille spinner's animation clock. Input handlers, message events, streamed updates, and tool results are not throttled. Slower intervals are an optional trade-off between animation smoothness and sustained rendering work, not faster request preparation.
- **Optional historical frame cache.** The last 100 transcript children remain live. Audited settled roots can reuse frames; unknown or opaque dynamic components remain live. The complete child list and native parent render/layout are retained. Native mutations, descendant changes, width/theme, and explicit quiet-renderer dependency tokens govern reuse. Quiet renderer mounts announce a fresh audit; incompatible prototype changes fail open. This feature is available for experimentation, not enabled for a net speedup on this workload.
- **Reload-safe method restoration.** Shared patch chains retain whether a method was originally inherited. Disposing overlapping layers in either order restores inheritance instead of pinning an obsolete method onto an instance. This is a correctness prerequisite for disable/reload, not a CPU optimization claim.

```mermaid
flowchart LR
    E[Input and message events] --> Q[Quiet rows: revision-keyed memos]
    Q --> N[Native full transcript renderer]
    N --> T[Indexed output trim]
    T --> D[Native terminal diff and output]
    F[Footer] --> U[Shared 500ms usage snapshot]
    C[Context bar] --> U
    P[Opt-in historical frame reuse] -.-> N
```

## Frame measurements

| Variant                                 | Animation frame | Dock-edit frame | Unchanged frame |
| --------------------------------------- | --------------: | --------------: | --------------: |
| Baseline                                |         5.795ms |         5.033ms |         4.909ms |
| Quiet row optimizations only            |         3.676ms |         3.587ms |         3.542ms |
| Indexed trim only                       |         4.512ms |         3.796ms |         3.640ms |
| Row + trim                              |         2.520ms |         2.459ms |         2.148ms |
| Shared usage only                       |         5.832ms |         5.125ms |         4.988ms |
| **Defaults: row + trim + shared usage** |     **2.425ms** |     **2.302ms** |     **2.232ms** |
| Row + trim + opt-in prefix              |         4.882ms |         4.759ms |         4.554ms |
| Defaults + opt-in prefix                |         4.911ms |         4.592ms |         4.331ms |

Defaults reduce the typical animation frame by about **58%**, and the dock-edit frame by about **54%**. The animation p95 is 9.399ms at baseline and 4.929ms with defaults. Shared usage halves actual usage reads in each 120-frame 80ms pass, from 34 to 17; its isolated median does not improve, so its benefit is the avoided reads and periodic spikes rather than a universal faster frame.

Opt-in prefix caching reduces native component renders from 4,440 to 2,898 per frame here, but adds dependency-validation work. Its total frame time is slower than defaults. Empty presentations remain live rather than spending more on cache guards than their native render costs.

Each number is the median of three pass medians, with 120 measured frames per pass after warmup. Animation uses simulated 80ms ticks; the dock-edit case changes editor text every 10ms without invoking a real keyboard. The unchanged case advances no virtual time. These are main-thread render durations, **not live typing-latency measurements**.

The frozen workload contains 5,054 session entries, 4,811 transcript components, and 1,961 tool components. Every variant retains all 13,242 rendered lines. It uses Pi 1.10.0's real regular renderer, native components, quiet rows/thinking, composer host, footer, and context bar at 376 columns by 65 rows, under Node 22.23.5. The terminal is a counting sink. There are no provider requests, Rex rendering, network latency, terminal backpressure, git watching, or custom tool presentations in this replay.

The animation comparison holds the render policy fixed and changes only the decorative tick interval. It does not combine cadence savings with frame-time savings as if they were independent percentages.

| Render policy | Work per simulated second, 80ms ticks | Work per simulated second, 200ms ticks |
| ------------- | ------------------------------------: | -------------------------------------: |
| Baseline      |                               75.25ms |                                34.13ms |
| Defaults      |                               35.80ms |                                16.55ms |

These totals include the measured render and ticker durations. At the default 80ms interval, the rendering optimizations reduce sustained measured work by about **52%**, from 75.25ms to 35.80ms per simulated second. An optional 200ms interval reduces work further, but makes the spinner less smooth. Cadence settings change how often decorative animation renders, not the speed or delivery of input and stream events.

Shared usage reads are counted separately because their benefit is periodic. Cold first-render and uncollected heap/RSS samples are not clean retained-memory measurements; no memory-reduction claim is made. Prefix admission also adds startup work, so its warm cache-hit count alone is not a reason to enable it.

## Correctness and runtime checks

- Focused tests cover quiet row grouping, thinking visibility and publishing order; original trim semantics plus a deterministic 2,000-frame edit/insert/delete/reorder replay; shared usage TTL, undefined values, session/model isolation and invalidation; and patch-layer disposal in both orders.
- Native cached-versus-uncached replay compares raw line arrays through streaming assistant changes, partial/final tool results, expansion, thinking folds, historical padding changes, width/theme changes, branch replacement, direct child-list edits, unknown renderers, and disable/reinstall. Synthetic policy tests also check render-time mutation and dependency-token aliasing.
- A separate PTY runs the actual Pi executable with hyper-pi, quiet-transcript, and a probe. It adds 110 UI-only native messages, checks unchanged output and historical invalidation, reloads, then disables hyper-pi and reloads again. With prefix caching explicitly enabled, warm native renders drop from 110 to 100 while all children remain present. Master disable restores 110 native renders and removes the instance hooks. No model request is made and the user's active terminal is not driven.
- Repository-wide TypeScript checking and the full test suite pass, including the changed implementation and added tests.

The benchmark's final-frame hashes, line counts, and output character counts match across variants. That is not a claim of byte-for-byte equality for every intermediate benchmark frame; the dynamic native replay provides separate raw-array comparisons.

## Configuration and rollback

No user settings are rewritten. Defaults:

```json
{
  "hyperPi": {
    "enabled": true,
    "prefixCache": false,
    "trimOutput": true,
    "contextUsage": true,
    "animationIntervalMs": 80
  }
}
```

After updating the extension files, use `/reload` to load the new runtime. To remove hyper-pi's hooks, set `hyperPi.enabled` to `false` and reload. Context UI remains functional through direct Pi reads, native historical rendering stays active, and decorative cadence falls back to 80ms. Quiet's feature-local row optimizations remain part of quiet-transcript. Set `animationIntervalMs` to `200` for less frequent decorative updates and lower animation rendering work, or toggle individual hyper-pi features.

Prefix caching wraps private renderer details at runtime. It needs compatibility checks when Pi changes, and should stay off unless measurements on the intended workload justify it. It does not make regular-mode resize/reflow or terminal scrollback replay bounded: those operations can still touch or emit the full transcript.

Bili and installed Pi code are unchanged. In particular, these changes do not remove full-history cloning, provider-body JSON serialization, or Bili's repeated prefix derivations. The user's sidecar improvement is separate from these rendering measurements.

## Measurement artifacts

The local investigation artifacts are under `/tmp/pi-hyper-pi-measurements/`:

- `benchmark.mjs`, frozen `baseline-extensions/`, and variant JSON files: attributable render replay and counters.
- `summary-final.json`: frame, cadence, usage, and output-equivalence comparisons.
- `live-smoke.py`, `smoke-probe.ts`, and `live-smoke-result.json`: actual executable startup/reload/disable checks.
- `integration-verification.json`: task-owned file inventory and baseline-preservation check.

The frozen transcript itself is scratch data, not a repository fixture. The focused regression tests live under `hyper-pi/test/`, alongside the existing quiet, context-bar, footer, and patch tests.
