import { flag, group, int, oneOf, section, text } from "../lib/settings.ts";

export const goalSettings = section(
  "goal",
  group({
    judge: group({
      enabled: flag(false, "Review valid completion proposals with the bundled goal judge (opt-in)"),
      model: text("", "Judge model: provider/model or a unique model ID; required when judging is enabled"),
      reasoning: oneOf(
        ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
        "low",
        "Judge reasoning effort; support depends on the configured model",
      ),
      maxPacketChars: int(24000, "Maximum judge packet characters, including requirements, claims and evidence", {
        min: 2000,
        max: 100000,
      }),
    }),
  }),
);
