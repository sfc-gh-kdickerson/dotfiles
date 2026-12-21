// A small boxed header in place of pi's startup banner: version, model, directory, git branch, and the
// context files, skills and prompts that were picked up.
// Display only; every key still goes to the editor. It sits at the top of the transcript, so it scrolls
// away with the first messages.
//
// With startup.pinBottom enabled, the header ends with composer-layout's `HEADER_FILL`; blank rows
// after it push the editor and footer to the bottom while the conversation is shorter than the terminal.
//
// Set `"quietStartup": true` in settings.json to hide the resource listing below it.
import { VERSION, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { HEADER_FILL } from "./composer-layout/header-fill.ts";
import { readRepoStatus, type GitStatus } from "./lib/git.ts";
import { padEnd as pad, tailPath, tildePath } from "./lib/layout.ts";
import { flag, group, int, readSettings, section } from "./lib/settings.ts";

export const settings = section(
  "startup",
  group({
    enabled: flag(true, "Replace Pi's startup banner with the boxed header"),
    maxWidth: int(88, "Widest the header box grows, in terminal cells", { min: 24 }),
    pinBottom: flag(false, "Keep the composer at the bottom of the screen while the conversation is short"),
  }),
);

const gitText = (th: Theme, g: GitStatus): string => {
  const changed = g.changed + g.conflicts;
  const marks = [
    g.ahead ? th.fg("success", `↑${g.ahead}`) : "",
    g.behind ? th.fg("warning", `↓${g.behind}`) : "",
    changed ? th.fg("warning", `✎${changed}`) : "",
    g.untracked ? th.fg("dim", `?${g.untracked}`) : "",
  ].filter(Boolean);
  return `${th.fg(g.detached ? "warning" : "text", g.branch ?? "detached")}${marks.length ? `  ${marks.join(" ")}` : ""}`;
};

type Loaded = { context: string[]; skills: string[]; prompts: string[] };

// Names joined to fit one row; what does not fit becomes `+N`.
const names = (th: Theme, items: readonly string[], width: number): string => {
  if (!items.length) return th.fg("dim", "none");
  for (let shown = items.length; shown > 0; shown--) {
    const rest = items.length - shown;
    const text = items.slice(0, shown).join(", ") + (rest ? ` +${rest}` : "");
    if (visibleWidth(text) <= width) return th.fg("text", items.slice(0, shown).join(", ")) + (rest ? th.fg("dim", ` +${rest}`) : "");
  }
  return th.fg("dim", `${items.length}`);
};

const render = (
  th: Theme,
  git: GitStatus | undefined,
  loaded: Loaded,
  width: number,
  info: { model: string; thinking: string; cwd: string },
  layout: { maxWidth: number; pinBottom: boolean },
): string[] => {
  const outer = Math.min(width - 2, layout.maxWidth);
  if (outer < 24) return [""];
  const inner = outer - 4;
  const border = (s: string) => th.fg("borderMuted", s);
  const row = (text: string) => ` ${border("│")} ${pad(truncateToWidth(text, inner), inner)} ${border("│")}`;
  const field = (label: string, value: string) => `${th.fg("dim", pad(`${label}:`, 11))}${value}`;
  const valueWidth = inner - 11;

  const rows = [
    `${th.bold(th.fg("accent", "π pi"))} ${th.fg("dim", `v${VERSION}`)}`,
    "",
    field("model", `${th.fg("text", info.model)}${info.thinking ? th.fg("dim", ` · ${info.thinking}`) : ""}`),
    field("directory", th.fg("text", tailPath(info.cwd, valueWidth) || info.cwd)),
    ...(git ? [field("branch", gitText(th, git))] : []),
    ...(loaded.context.length ? [field("context", names(th, loaded.context, valueWidth))] : []),
    ...(loaded.skills.length ? [field("skills", names(th, loaded.skills, valueWidth))] : []),
    ...(loaded.prompts.length ? [field("prompts", names(th, loaded.prompts, valueWidth))] : []),
  ];
  return [
    "",
    ` ${border(`╭${"─".repeat(outer - 2)}╮`)}`,
    ...rows.map(row),
    ` ${border(`╰${"─".repeat(outer - 2)}╯`)}`,
    ...(layout.pinBottom ? [HEADER_FILL] : []),
  ].map(l => truncateToWidth(l, width));
};

// ── wiring ────────────────────────────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  let generation = 0; // a newer session start retires the load still in flight
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const config = readSettings(pi, settings, ctx);
    if (!config.enabled) return;

    // A context file is shown from the working directory when it lives there, else from home.
    // Pi exposes structured prompt options to command handlers only, so these come from the rendered prompt.
    const system = ctx.getSystemPrompt();
    const all = (re: RegExp): string[] => [...system.matchAll(re)].flatMap(m => (m[1] ? [m[1]] : []));
    const loaded: Loaded = {
      context: all(/<project_instructions path="([^"]+)"/g).map(path =>
        path.startsWith(`${ctx.cwd}/`) ? path.slice(ctx.cwd.length + 1) : tildePath(path),
      ),
      skills: all(/<skill>\s*<name>([^<]+)<\/name>/g).sort(),
      prompts: pi
        .getCommands()
        .filter(c => c.source === "prompt")
        .map(c => c.name)
        .sort(),
    };

    let git: GitStatus | undefined;
    let redraw: (() => void) | undefined;
    const mine = ++generation;

    ctx.ui.setHeader((tui, theme) => {
      redraw = () => tui.requestRender();
      // The header repeats every frame; it only changes with these inputs.
      let last: { key: readonly unknown[]; lines: string[] } | undefined;
      return {
        invalidate() {
          last = undefined;
        },
        render(width: number): string[] {
          const m = ctx.model;
          const level = pi.getThinkingLevel();
          const model = m ? m.name || m.id : "no model";
          const thinking = m?.reasoning && level !== "off" ? level : "";
          const key = [theme, git, width, model, thinking, ctx.cwd];
          if (last && key.every((v, i) => v === last!.key[i])) return last.lines;
          const lines = render(theme, git, loaded, width, { model, thinking, cwd: tildePath(ctx.cwd) }, config);
          last = { key, lines };
          return lines;
        },
      };
    });

    // Outside a repository, or without git, the branch row stays out.
    void readRepoStatus(ctx.cwd, { timeoutMs: 3000 }).then(status => {
      if (status && mine === generation) {
        git = status;
        redraw?.();
      }
    });
  });
}
