import { decodeSection, group, int, oneOf, section, Type, type Config, type Read } from "../lib/settings.ts";

/** `settings.json` → `subagents`. */
export const subagentSettings = section(
  "subagents",
  group({
    defaultModel: Type.Optional(
      Type.String({
        pattern: "\\S",
        description:
          "Model for subagents whose request and definition name none (`provider/model` or a unique model ID); the parent's model when unset",
      }),
    ),
    blockedModels: Type.Array(
      Type.Object({
        model: Type.String({ pattern: "\\S", description: "`provider/model`, or a bare model ID to block it on every provider" }),
        message: Type.Optional(Type.String({ pattern: "\\S", description: "Appended to the error, e.g. which model to use instead" })),
      }),
      {
        default: [],
        description:
          "Models subagents may not run on; a launch naming one, or inheriting one from the parent, fails with the entry's message",
      },
    ),
    maxDepth: int(2, "Deepest nesting of subagents; the main session is depth 0", { min: 1 }),
    quietAfterSeconds: int(
      300,
      "Integer seconds without observable progress before reporting a run as quiet; 0 disables; maximum 2,147,483",
      { min: 0, max: 2_147_483 },
    ),
    maxLiveRuns: int(4, "Live child sessions across the session, including waiting and nested runs", { min: 1 }),
    maxRetainedRuns: int(20, "Finished runs kept for inspection and follow-up messages; older ones are dropped", { min: 0 }),
    transcripts: oneOf(
      ["persist", "memory"],
      "persist",
      "Where child sessions live: persisted beside the parent session's file, or in memory only (always in memory when the parent session is not saved)",
    ),
    activityWidget: group({
      maxRuns: int(3, "Most runs listed in the activity widget", { min: 1 }),
      outputLayout: oneOf(
        ["off", "inline", "stacked"],
        "off",
        "Where live output from running subagents appears in the widget: stacked previews under each run, one inline line, or off",
      ),
      stackedPreviewLines: int(3, "Preview rows per run in the stacked layout", { min: 1, max: 5 }),
      contextThreshold: int(70, "Context use, in percent, at which a run's row shows it", { min: 0, max: 100 }),
    }),
  }),
);

export type SubagentSettings = Config<typeof subagentSettings>;
export type ActivitySettings = SubagentSettings["activityWidget"];

/** Decode the `subagents` section of a settings object; invalid values fall back to defaults and are reported as problems. */
export const parseSubagentSettings = (settings: unknown): Read<typeof subagentSettings.schema> => {
  const read = decodeSection(subagentSettings, settings);
  const model = read.value.defaultModel?.trim();
  const { defaultModel: _, ...rest } = read.value;
  return { ...read, value: model ? { ...rest, defaultModel: model } : rest };
};
