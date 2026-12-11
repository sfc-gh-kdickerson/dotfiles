export const dockGoal = Symbol.for("kaleb.pi.dock-goal");
export const dockActivity = Symbol.for("kaleb.pi.dock-activity");
export const dockTurnSummary = Symbol.for("kaleb.pi.dock-turn-summary");
export const dockWorking = Symbol.for("kaleb.pi.dock-working");
export const dockQueue = Symbol.for("kaleb.pi.dock-queue");

type Role<K extends symbol> = { readonly [P in K]: true };

/** A widget takes at most one dock role; an unmarked widget is a reference row. */
export type DockWidget = { readonly [role: symbol]: unknown } & (
  | Role<typeof dockGoal>
  | Role<typeof dockActivity>
  | Role<typeof dockTurnSummary>
  | Role<typeof dockWorking>
  | Role<typeof dockQueue>
  | {
      readonly [dockGoal]?: never;
      readonly [dockActivity]?: never;
      readonly [dockTurnSummary]?: never;
      readonly [dockWorking]?: never;
      readonly [dockQueue]?: never;
    }
);
