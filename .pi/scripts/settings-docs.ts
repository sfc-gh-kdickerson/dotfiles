// Regenerates the settings tables in agent/extensions/README.md from each extension's settings schema.
// A table lives between `<!-- settings:KEY -->` and `<!-- /settings -->`, where KEY is the section's key.
//
//   node scripts/settings-docs.ts           rewrite README.md
//   node scripts/settings-docs.ts --check   exit 1 when README.md is out of date
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { subagentSettings } from "../agent/extensions/subagents/config.ts";
import { btwSettings } from "../agent/extensions/btw/config.ts";
import { settings as codeBlocks } from "../agent/extensions/code-blocks.ts";
import { codemodeSettings } from "../agent/extensions/codemode-view/index.ts";
import { composerSettings } from "../agent/extensions/composer/config.ts";
import { settings as dashboard } from "../agent/extensions/dashboard.ts";
import { settings as environmentContext } from "../agent/extensions/environment-context/index.ts";
import { settings as footer } from "../agent/extensions/footer/index.ts";
import { goalSettings } from "../agent/extensions/goal/config.ts";
import { settings as imageChips } from "../agent/extensions/image-chips/index.ts";
import { settingsLeaves, type Section } from "../agent/extensions/lib/settings.ts";
import { linksSettings } from "../agent/extensions/links/config.ts";
import { manualSkillToolPolicy } from "../agent/extensions/manual-skill-tool-policy/config.ts";
import { settings as startupUpdates } from "../agent/extensions/no-update-nag.ts";
import { settings as quietTranscript } from "../agent/extensions/quiet-transcript/config.ts";
import { settings as review } from "../agent/extensions/review/config.ts";
import { changedFilesSettings } from "../agent/extensions/session-files/config.ts";
import { sessionPrsSettings } from "../agent/extensions/session-prs/config.ts";
import { settings as shellGuard } from "../agent/extensions/shell-guard/index.ts";
import { settings as skillsList } from "../agent/extensions/skills-list.ts";
import { settings as stock } from "../agent/extensions/stock.ts";
import { toastSettings } from "../agent/extensions/toast.ts";
import { settings as trimOutput } from "../agent/extensions/trim-output.ts";
import { settings as turnSummary } from "../agent/extensions/turn-summary/index.ts";
import { workDockSettings } from "../agent/extensions/work-dock/config.ts";

export const sections: readonly Section[] = [
  subagentSettings,
  btwSettings,
  changedFilesSettings,
  codeBlocks,
  codemodeSettings,
  composerSettings,
  dashboard,
  environmentContext,
  footer,
  goalSettings,
  imageChips,
  linksSettings,
  manualSkillToolPolicy,
  quietTranscript,
  review,
  sessionPrsSettings,
  shellGuard,
  skillsList,
  startupUpdates,
  stock,
  toastSettings,
  trimOutput,
  turnSummary,
  workDockSettings,
];

export const readmePath = fileURLToPath(new URL("../agent/extensions/README.md", import.meta.url));
export const settingsPath = fileURLToPath(new URL("../agent/settings.json", import.meta.url));

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const lookup = (root: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), root);
const code = (value: unknown) => `\`${JSON.stringify(value)}\``;

/** A section's settings as a Markdown table: key relative to the section, default, the value `settings` sets, and description. */
export const settingsTable = (section: Section, settings: unknown): string[] => [
  "| Key | Default | Set here | What it does |",
  "| --- | --- | --- | --- |",
  ...settingsLeaves(section).map(({ path, value, description }) => {
    const set = lookup(settings, path);
    const cellsOf = [
      `\`${path.slice(section.key.length + 1)}\``,
      value === undefined ? "unset" : code(value),
      set === undefined ? "–" : code(set),
      description.replaceAll("|", "\\|"),
    ];
    return `| ${cellsOf.join(" | ")} |`;
  }),
];

const cells = (text: string) => [...text].length;

/** Pad each column to its widest cell, the way prettier lays out Markdown tables. */
const align = (rows: readonly string[]): string[] => {
  const split = rows.map(row =>
    row
      .slice(2, -2)
      .split(/(?<!\\) \| /u)
      .map(cell => cell.trim()),
  );
  const widths = split[0]?.map((_, i) => Math.max(...split.map(row => (/^-+$/u.test(row[i] ?? "") ? 3 : cells(row[i] ?? ""))))) ?? [];
  return split.map(row =>
    /^-+$/u.test(row[0] ?? "")
      ? `| ${widths.map(width => "-".repeat(width)).join(" | ")} |`
      : `| ${row.map((cell, i) => cell + " ".repeat((widths[i] ?? 0) - cells(cell))).join(" | ")} |`,
  );
};

const block = /<!-- settings:([A-Za-z]+) -->\n[\s\S]*?<!-- \/settings -->/gu;

/** README text with every settings table regenerated from the schemas and `settings`; throws on a marker naming an unknown section. */
export const renderReadme = (readme: string, settings: unknown): string =>
  readme.replace(block, (_match, key: string) => {
    const section = sections.find(s => s.key === key);
    if (!section) throw new Error(`README.md: no settings section named ${key}`);
    return [`<!-- settings:${key} -->`, "", ...align(settingsTable(section, settings)), "", "<!-- /settings -->"].join("\n");
  });

export const readSettingsFile = (): unknown => JSON.parse(readFileSync(settingsPath, "utf8"));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const readme = readFileSync(readmePath, "utf8");
  const next = renderReadme(readme, readSettingsFile());
  if (process.argv.includes("--check")) {
    if (next !== readme) {
      console.error("README.md settings tables are out of date; run `npm run docs`");
      process.exit(1);
    }
  } else if (next !== readme) writeFileSync(readmePath, next);
}
