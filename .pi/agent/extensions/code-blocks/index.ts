// Markdown tweaks. Table header rows take the heading color. Fenced code blocks lose their ``` rows and
// get the language as a dim italic label instead. Mermaid source Pi leaves undrawn (too wide for the pane, or
// `markdown.mermaid` off) gets syntax colors.
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, backgroundAnsi, mixColors, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Color } from "@earendil-works/pi-tui";
import { highlightMermaid } from "./mermaid.ts";
import { padEnd, underBackground } from "../lib/layout.ts";
import { liveTheme, wrapMethod } from "../lib/patch.ts";
import { defaults, flag, group, num, oneOf, readSettings, section } from "../lib/settings.ts";

const RESET = "\x1b[0m";

export const settings = section(
  "codeBlocks",
  group({
    enabled: flag(true, "Enable code block and table rendering tweaks"),
    style: oneOf(
      ["plain", "rail", "rule", "bg"],
      "rail",
      "How a block is drawn: `plain` label row then code; `rail` a dim bar down the left edge; `rule` thin lines above and below; `bg` a slightly darker background",
    ),
    wrap: oneOf(["wrap", "truncate"], "wrap", "Rows wider than the pane `wrap` inside the block or `truncate` with `…`"),
    label: flag(true, "Show the language"),
    mermaid: flag(true, "Syntax-color Mermaid source that Pi doesn't draw as a diagram"),
    shade: num(0.015, "`bg` style only: how far the background moves from the user message color toward the text color (0 to 1)", {
      min: 0,
      max: 1,
    }),
  }),
);
let options = defaults(settings);

type Token = { type?: string; lang?: string; text?: string };

const language = (token: Token): string => (token.lang ?? "").trim().split(/\s+/)[0] ?? "";

// pi indents each code row by two columns and leaves long rows for the page to wrap, which would put
// the continuation at the left edge, outside the block. Fit rows here so each keeps its prefix.
const rewrap = (body: readonly string[], width: number, prefix: string): string[] => {
  const room = Math.max(1, width - visibleWidth(prefix));
  return body.flatMap(l => {
    const code = l.startsWith("  ") ? l.slice(2) : l;
    return options.wrap === "truncate" ? [prefix + truncateToWidth(code, room, "…")] : wrapTextWithAnsi(code, room).map(w => prefix + w);
  });
};

const paint = (lines: string[], token: Token, width: number, theme: Theme): string[] => {
  if (lines.length < 2) return lines;
  // pi's own rows: opening fence, code, closing fence, and a spacer when more content follows.
  const spacer = lines.at(-1) === "" ? [""] : [];
  const source = lines.slice(1, spacer.length ? -2 : -1);
  // Each of pi's code rows carries the two-column indent `rewrap` strips.
  const mermaid = options.mermaid && language(token).toLowerCase() === "mermaid" && typeof token.text === "string";
  const body = mermaid ? highlightMermaid(token.text ?? "", theme).map(row => `  ${row}`) : source;
  const lang = options.label ? language(token) : "";
  const label = lang ? theme.italic(theme.fg("dim", lang)) : "";
  const edge = (s: string): string => theme.fg("mdCodeBlockBorder", s);

  switch (options.style) {
    case "plain":
      return [...(label ? [`  ${label}`] : []), ...rewrap(body, width, "  "), ...spacer];

    case "rail": {
      // The two-column indent pi puts before each code row becomes the bar.
      return [`${edge("╭")} ${label}`.trimEnd(), ...rewrap(body, width, `${edge("│")} `), edge("╰"), ...spacer];
    }

    case "rule": {
      const span = Math.max(8, Math.min(width, 100));
      const head = label ? ` ${label} ` : "";
      const top = edge("──") + head + edge("─".repeat(Math.max(0, span - 2 - visibleWidth(head))));
      return [top, ...rewrap(body, width, "  "), edge("─".repeat(span)), ...spacer];
    }

    case "bg": {
      const colors = theme.colors as Readonly<Record<string, Color>>;
      const base = colors.userMessageBg;
      const text = colors.text;
      if (!base || !text) return lines;
      const bg = backgroundAnsi(mixColors(base, text, options.shade, "srgb"), theme.getColorMode());
      const row = (x: string): string => {
        const clipped = truncateToWidth(x, width, "");
        return underBackground(padEnd(clipped, width), bg) + RESET;
      };
      return [row(label ? `  ${label}` : ""), ...rewrap(body, width, "  ").map(row), row(""), ...spacer];
    }
  }
};

// A table's header row sits between its top border and the `├` separator; paint each cell's text.
const paintTableHeader = (lines: string[], theme: Theme): string[] => {
  const end = lines.findIndex(l => l.startsWith("├"));
  if (end < 2) return lines;
  return lines.map((line, i) =>
    i >= 1 && i < end
      ? line
          .split("│")
          .map(cell => (cell.trim() ? theme.fg("mdHeading", cell) : cell))
          .join("│")
      : line,
  );
};

type RenderToken = (this: unknown, token: Token, width: number, ...rest: unknown[]) => string[];

const patchKey = Symbol.for("kaleb.code-blocks.patch");
const runtime = globalThis as typeof globalThis & { [patchKey]?: () => void };

const install = (): (() => void) | undefined => {
  // `renderToken` is private to Markdown; this is the shape it has at runtime.
  const proto = Markdown.prototype as unknown as { renderToken: RenderToken };
  if (typeof proto.renderToken !== "function") return;
  return wrapMethod(
    proto,
    "renderToken",
    "code-blocks",
    original =>
      function (token, width, ...rest) {
        const lines = original.call(this, token, width, ...rest);
        if (!Array.isArray(lines)) return lines;
        const theme = liveTheme();
        if (!theme) return lines;
        if (token?.type === "code") return paint(lines, token, width, theme);
        if (token?.type === "table") return paintTableHeader(lines, theme);
        return lines;
      },
  );
};

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    options = readSettings(pi, settings, ctx);
    if (options.enabled) {
      const remove = install();
      if (remove) runtime[patchKey] = remove;
    } else {
      runtime[patchKey]?.();
      delete runtime[patchKey];
    }
  });
}
