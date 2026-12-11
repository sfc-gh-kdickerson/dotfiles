import { copyToClipboard, getMarkdownTheme, rawKeyHint, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Input,
  Markdown,
  isKeyRelease,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { padEnd, padStart, underBackground } from "../lib/layout.ts";
import { multiline } from "../lib/text.ts";
import { startTicker } from "../lib/tui.ts";
import type { Thread, Turn } from "./thread.ts";

export const reopenKey = "alt+/";

const tallest = 26;
// Pi's loader frames at its 80ms interval, picked from the clock so the row needs no animation state.
const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const spinner = () => frames[Math.floor(Date.now() / 80) % frames.length]!;

// A panel on the composer's background, read top to bottom like the main transcript and composer:
//
//   ╭─ BTW ────────────────────────────╮
//   │ › What does the retry flag do?   │
//   │   ⠋ answering                   │
//   │ › Ask a side question…          │
//   ╰──────── esc stop · ctrl+c back ─╯
export function popup({
  thread,
  theme,
  maxHeight,
  render,
  close,
  submit,
  interrupt,
  notify,
}: {
  thread: Thread;
  theme: Theme;
  /** The most rows the popup may draw. */
  maxHeight(): number;
  render(): void;
  close(): void;
  submit(question: string): void;
  interrupt(): void;
  notify(message: string, type: "info" | "error"): void;
}) {
  const markdown = new WeakMap<Turn, { text: string; view: Markdown }>();
  const input = new Input({
    prompt: theme.fg("accent", "› "),
    placeholder: "Ask a side question…",
    placeholderStyle: text => theme.fg("dim", text),
  });
  input.setValue(thread.draft);
  let top = Infinity;
  let maxTop = 0;
  let limit = 1;
  let stopTicker: (() => void) | undefined;
  const busy = () => thread.turns.at(-1)?.state.kind === "running";

  // The spinner ticks only while an answer streams.
  const animate = () => {
    if (!busy() || stopTicker) return;
    stopTicker = startTicker(80, () => {
      if (!busy()) {
        stopTicker?.();
        stopTicker = undefined;
      }
      render();
    });
  };

  input.onSubmit = value => {
    const question = multiline(value).trim();
    if (!question || busy()) return;
    input.setValue("");
    thread.draft = "";
    top = Infinity;
    submit(question);
  };

  const scroll = (delta: number) => {
    const next = Math.max(0, Math.min(maxTop, Math.min(top, maxTop) + delta));
    top = next >= maxTop ? Infinity : next;
    render();
  };

  const copy = async () => {
    const turn = thread.turns.findLast(item => item.state.kind === "done");
    if (!turn) return;
    try {
      await copyToClipboard(turn.answer);
      notify("BTW answer copied", "info");
    } catch {
      notify("Could not copy the BTW answer", "error");
    }
  };

  const answerView = (turn: Turn): Markdown => {
    let cached = markdown.get(turn);
    if (!cached) {
      cached = { text: turn.answer, view: new Markdown(multiline(turn.answer), 0, 0, getMarkdownTheme()) };
      markdown.set(turn, cached);
    } else if (cached.text !== turn.answer) {
      cached.text = turn.answer;
      cached.view.setText(multiline(turn.answer));
    }
    return cached.view;
  };

  // A question, its answer and status hung under the question text.
  const turnRows = (turn: Turn, width: number): string[] => {
    const indent = width >= 8 ? 2 : 0;
    const pad = " ".repeat(indent);
    const room = Math.max(1, width - indent);
    const question = wrapTextWithAnsi(multiline(turn.question), room).map(
      (line, i) => (i ? pad : indent ? theme.fg("muted", "› ") : "") + theme.bold(theme.fg("userMessageText", line)),
    );
    const answer = turn.answer.trim()
      ? answerView(turn)
          .render(room)
          .map(line => pad + line)
      : [];
    const { state } = turn;
    const status =
      state.kind === "running"
        ? [pad + theme.fg("accent", spinner()) + theme.fg("muted", " answering")]
        : state.kind === "cancelled"
          ? [pad + theme.fg("dim", "stopped")]
          : state.kind === "error"
            ? wrapTextWithAnsi(`failed · ${multiline(state.message).trim()}`, Math.max(1, room - 2)).map(
                (line, i) => pad + theme.fg("error", (i ? "  " : "✕ ") + line),
              )
            : [];
    return [...question, ...answer, ...status];
  };

  // Hints anchor to the right edge like the composer's mode label; the least important drop first when narrow.
  const hints = (width: number): string => {
    const shown = [
      rawKeyHint("ctrl+c", "back"),
      ...(busy() ? [rawKeyHint("esc", "stop")] : []),
      ...(thread.turns.some(turn => turn.state.kind === "done") ? [rawKeyHint("alt+c", "copy")] : []),
      ...(maxTop ? [rawKeyHint("pgup/pgdn", "scroll")] : []),
    ];
    const join = () => [...shown].reverse().join(theme.fg("dim", " · "));
    while (shown.length > 1 && visibleWidth(join()) > width) shown.pop();
    return join();
  };

  // `left` with `right` flush against the right edge, or just `left` when both don't fit.
  const spread = (left: string, right: string, width: number): string => {
    const gap = width - visibleWidth(left) - visibleWidth(right);
    return right && gap >= 1 ? left + " ".repeat(gap) + right : left;
  };

  return {
    get focused() {
      return input.focused;
    },
    set focused(value: boolean) {
      input.focused = value;
    },
    invalidate() {
      for (const turn of thread.turns) markdown.get(turn)?.view.invalidate();
    },
    dispose() {
      stopTicker?.();
      stopTicker = undefined;
    },
    handleInput(data: string) {
      if (isKeyRelease(data)) return;
      if (matchesKey(data, "ctrl+c") || matchesKey(data, reopenKey)) return close();
      if (matchesKey(data, "escape")) return interrupt();
      if (matchesKey(data, "alt+c")) {
        void copy();
        return;
      }
      if (matchesKey(data, "pageUp")) return scroll(-Math.max(1, limit - 1));
      if (matchesKey(data, "pageDown")) return scroll(Math.max(1, limit - 1));
      if (matchesKey(data, "up")) return scroll(-1);
      if (matchesKey(data, "down")) return scroll(1);
      input.handleInput(data);
      const value = input.getValue();
      thread.draft = multiline(value);
      if (thread.draft !== value) input.setValue(thread.draft);
      render();
    },
    handleMouse(event: TuiMouseEvent) {
      if (event.type !== "wheel" || !event.wheelDelta) return;
      scroll(event.wheelDelta);
      return { handled: true };
    },
    render(width: number) {
      animate();
      const rows = Math.max(1, Math.min(tallest, Math.floor(maxHeight())));
      // Chrome gives way as rows run out: the gap first, then the hints, then the heading.
      const header = rows >= 2;
      const footer = rows >= 4;
      const gap = rows >= 6;
      limit = rows - 1 - Number(header) - Number(footer) - Number(gap);
      const framed = footer && width >= 18;
      const pad = width >= 12 ? " " : "";
      const border = (text: string) => theme.fg("borderMuted", text);
      const rail = framed ? border("│") : "";
      const inner = Math.max(1, width - 2 * (pad.length + Number(framed)));
      const bg = theme.getBgAnsi("userMessageBg");
      const paint = (line: string) => underBackground(line, bg) + "\x1b[49m";
      const panel = (line: string) => paint(rail + pad + padEnd(truncateToWidth(line, inner), inner) + pad + rail);
      // Put the title and hints in the edges so the frame doesn't take space from the answer.
      const edge = (start: string, end: string, left: string, right: string) => {
        const lhs = left ? ` ${left} ` : "";
        const rhs = right ? ` ${right} ` : "";
        const room = width - 4 - visibleWidth(lhs);
        const label = visibleWidth(rhs) <= room ? rhs : "";
        return paint(border(start + "─") + lhs + border("─".repeat(room - visibleWidth(label))) + label + border("─" + end));
      };

      const body = thread.turns.flatMap((turn, index) => [...(index ? [""] : []), ...turnRows(turn, inner)]);
      if (!body.length)
        body.push(...wrapTextWithAnsi("Side questions stay out of the main conversation.", inner).map(line => theme.fg("dim", line)));
      maxTop = Math.max(0, body.length - limit);
      if (top !== Infinity) top = Math.min(top, maxTop);
      const start = Math.min(top, maxTop);
      const below = body.length - start - limit;
      const more = (arrow: string, count: number) => (count > 0 ? theme.fg("dim", `${arrow} ${count} more`) : "");

      const title = theme.bold(theme.fg("accent", "BTW"));
      const above = more("↑", start);
      const hintWidth = framed ? inner - 2 : inner;
      const controls = footer ? truncateToWidth(hints(hintWidth), hintWidth) : "";
      return [
        ...(header ? [framed ? edge("╭", "╮", title, above) : panel(spread(title, above, inner))] : []),
        ...body.slice(start, start + limit).map(panel),
        ...(gap ? [panel(spread("", more("↓", below), inner))] : []),
        panel(input.render(inner)[0] ?? ""),
        ...(footer ? [framed ? edge("╰", "╯", "", controls) : panel(padStart(controls, inner))] : []),
      ];
    },
  };
}
