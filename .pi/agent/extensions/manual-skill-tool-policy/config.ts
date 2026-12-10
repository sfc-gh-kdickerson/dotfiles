import { isDeepStrictEqual } from "node:util";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { decodeSection, group, section, Type, type Config } from "../lib/settings.ts";

export const manualSkillToolPolicy = section(
  "manualSkillToolPolicy",
  group({
    rules: Type.Array(
      Type.Object(
        {
          match: Type.Object(
            { tool: Type.String({ pattern: "^[^\\s*?]+$" }), args: Type.Optional(Type.Record(Type.String(), Type.Unknown())) },
            { additionalProperties: false },
          ),
          allowFrom: Type.Object(
            {
              skills: Type.Array(Type.String({ pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }), { minItems: 1, uniqueItems: true }),
              maxCalls: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
            },
            { additionalProperties: false },
          ),
        },
        { additionalProperties: false },
      ),
      { default: [], description: "Explicit skill grants for matching tool calls; read from user settings only" },
    ),
  }),
);

export type Rule = Config<typeof manualSkillToolPolicy>["rules"][number];
export type Policy = { rules: Rule[]; error?: never } | { rules?: never; error: string };

export const matches = ({ match }: Rule, tool: string, input: Record<string, unknown>) =>
  match.tool === tool &&
  Object.entries(match.args ?? {}).every(([key, value]) => Object.hasOwn(input, key) && isDeepStrictEqual(input[key], value));

const overlaps = (a: Rule, b: Rule) => {
  const other = b.match.args ?? {};
  return (
    a.match.tool === b.match.tool &&
    Object.entries(a.match.args ?? {}).every(([key, value]) => !Object.hasOwn(other, key) || isDeepStrictEqual(other[key], value))
  );
};

export const parsePolicy = (settings: unknown): Policy => {
  const {
    value: { rules },
    problems,
  } = decodeSection(manualSkillToolPolicy, settings);
  if (problems.length) return { error: problems.join("; ") };
  for (const [index, rule] of rules.entries()) {
    const other = rules.slice(0, index).findIndex(candidate => overlaps(rule, candidate));
    if (other !== -1) return { error: `manualSkillToolPolicy.rules: rules ${other + 1} and ${index + 1} overlap` };
  }
  return { rules };
};

export const readUserPolicy = (cwd: string, agentDir: string): Policy => {
  const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const [issue] = settings.drainErrors();
  if (issue) return { error: `Could not read the user settings: ${issue.error.message}` };
  return parsePolicy(settings.getGlobalSettings());
};
