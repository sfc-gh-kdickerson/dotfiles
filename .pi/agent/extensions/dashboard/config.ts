import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { flag, group, ms, oneOf, readSettings, section, text, type Config } from "../lib/settings.ts";

const pages = ["context", "code", "markdown"] as const;
const uiThemes = ["system", "graphite", "mocha", "paper"] as const;
const markdownThemes = ["inherit", "cursor", "paper", "graphite", "mocha"] as const;
const diffModes = ["unified", "split"] as const;
const textSizes = ["small", "normal", "large", "extra-large"] as const;

/** `settings.json` → `dashboard`. Browser choices for the same dashboard URL still win. */
export const settings = section(
  "dashboard",
  group({
    page: oneOf(pages, "markdown", "Page the status link opens: `context`, `code`, or `markdown`"),
    visualizationsDirectory: text(
      "",
      "Visualization folder (absolute or relative to Pi’s working directory); empty uses the default `visualizations/` folder",
    ),
    theme: oneOf(uiThemes, "mocha", "Interface theme: `mocha`, `graphite`, `paper`, or `system`"),
    markdownTheme: oneOf(markdownThemes, "cursor", "Markdown preview theme: `cursor`, `inherit`, `graphite`, `mocha`, or `paper`"),
    diffMode: oneOf(diffModes, "unified", "Diff layout when the browser has no choice saved: `unified` or `split`"),
    wrapLines: flag(true, "Wrap long lines in diffs and Markdown when the browser has no choice saved"),
    textSize: oneOf(textSizes, "normal", "Diff and Markdown text size when the browser has no choice saved"),
    pollMs: ms(3000, "How often a visible review checks the worktree, and how often the page polls Pi while idle", 250),
    requestTimeoutMs: ms(15_000, "Deadline for one dashboard request before it surfaces as an error", 250),
  }),
);

export type ReviewConfig = Config<typeof settings>;
export type ReviewPage = ReviewConfig["page"];

export const readReview = (pi: { getSettings: () => unknown }, ctx?: ExtensionContext): ReviewConfig =>
  readSettings(pi as Pick<ExtensionAPI, "getSettings">, settings, ctx);

/** The appearance and pacing defaults the browser applies until a saved choice exists. */
export const browserDefaults = ({ theme, markdownTheme, diffMode, wrapLines, textSize, pollMs, requestTimeoutMs }: ReviewConfig) => ({
  theme,
  markdownTheme,
  diffMode,
  wrapLines,
  textSize,
  pollMs,
  requestTimeoutMs,
});
