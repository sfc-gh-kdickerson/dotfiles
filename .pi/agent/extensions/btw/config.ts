import { group, section, Type, type Config } from "../lib/settings.ts";

export const btwSettings = section(
  "btw",
  group({
    model: Type.Optional(
      Type.String({
        pattern: "\\S",
        description: "Side-thread model (`provider/model` or a unique model ID); inherits the active model when unset",
      }),
    ),
    reasoning: Type.Optional(
      Type.Enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"], {
        description: "Side-thread reasoning effort; inherits the active effort when unset and is adjusted for the selected model",
      }),
    ),
  }),
);

export type BtwSettings = Config<typeof btwSettings>;
