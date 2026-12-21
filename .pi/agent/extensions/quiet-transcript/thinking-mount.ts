import { AssistantMessageComponent, BashExecutionComponent, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type Container, sliceByColumn, truncateToWidth } from "@earendil-works/pi-tui";
import { headline } from "./headline.ts";
import { RENDER_DEPENDENCIES } from "../hyper-pi/cache-contract.ts";
import { THINK_ICON } from "./draw.ts";
import { drawInlineThinking, drawUserShell } from "./call-renderer.ts";
import { foldsThinkingWith, type Level, thinkingFoldTarget } from "./config.ts";
import { foldsHeld } from "./fold-hold.ts";

type AssistantMessage = Parameters<AssistantMessageComponent["updateContent"]>[0];

const THINKING_LABEL = "▸ thinking";
const plain = (line: string) => line.replace(/\x1b\[[0-9;:]*m|\x1b\]8;;[^\x07]*\x07/g, "").trim();

type Rendered = { readonly component: Component; readonly lines: readonly string[] };

/**
 * Drop folded thinking labels that directly follow another one, with the blank rows between them, so a run of
 * thinking-only messages, or of folded runs in one message, shows one `▸ thinking` row. `folded` says which components can draw the label.
 */
export const mergeThinkingLabels = (rendered: readonly Rendered[], folded: (component: Component) => boolean): Rendered[] => {
  const out: Rendered[] = [];
  let pending: Rendered[] = [];
  let afterLabel = false;
  for (const entry of rendered) {
    const rows = entry.lines.map(plain).filter(Boolean);
    if (!rows.length) {
      if (afterLabel) pending.push(entry);
      else out.push(entry);
      continue;
    }
    const label = folded(entry.component) && rows.every(row => row === THINKING_LABEL);
    const merge = label && afterLabel;
    for (const blank of pending) out.push(merge ? { component: blank.component, lines: [] } : blank);
    pending = [];
    // A message whose thinking runs are all folded shows one label too.
    const first = entry.lines.findIndex(line => plain(line) === THINKING_LABEL);
    const lines = merge ? [] : label ? entry.lines.slice(0, first + 1) : entry.lines;
    out.push(lines === entry.lines ? entry : { component: entry.component, lines });
    afterLabel = label;
  }
  return [...out, ...pending];
};

export type ThinkingMount = {
  readonly fold: () => void;
  readonly refresh: () => void;
  readonly dispose: () => void;
};

// Minimal thinking never puts streaming text into the history or opens it on expansion.
const mountMinimalThinking = (
  levelOf: (name: string) => Level,
  getTheme: () => Theme | undefined,
  thinkingVisible: () => boolean,
): ThinkingMount => {
  const proto = AssistantMessageComponent.prototype;
  const updateContent = proto.updateContent;
  const render = proto.render;
  const states = new WeakMap<AssistantMessageComponent, { label: string; pad: number }>();
  const update: typeof updateContent = function (this: AssistantMessageComponent, message, streaming) {
    const thought = message.content
      .filter(b => b.type === "thinking")
      .map(b => b.thinking)
      .join("\n\n");
    const first = thinkingFoldTarget(message.content);
    const folded = foldsThinkingWith(levelOf, first?.name);
    const previous = states.get(this);
    states.set(this, {
      label:
        folded || (streaming === true && !message.content.some(b => b.type === "text" && b.text.trim()))
          ? ""
          : headline(thought) || previous?.label || "",
      pad: (this as unknown as { outputPad?: number }).outputPad ?? 1,
    });
    updateContent.call(this, { ...message, content: message.content.filter(b => b.type !== "thinking") }, streaming);
  };
  // Pi returns the same lines until the message changes, so the labelled copy is reused until an input changes.
  const drawn = new WeakMap<AssistantMessageComponent, { inputs: readonly unknown[]; out: string[] }>();
  const draw: typeof render = function (this: AssistantMessageComponent, width) {
    const lines = render.call(this, width);
    const state = states.get(this);
    const th = getTheme();
    if (!thinkingVisible() || !state?.label || !th) return lines;
    const inputs = [lines, width, state.label, state.pad, th];
    const last = drawn.get(this);
    if (last && last.inputs.every((v, i) => v === inputs[i])) return last.out;
    const label = th.fg("thinkingMedium", THINK_ICON) + " " + th.italic(th.fg("muted", state.label));
    const out = ["", " ".repeat(state.pad) + truncateToWidth(label, Math.max(1, width - 2 * state.pad), "…"), ...lines];
    drawn.set(this, { inputs, out });
    return out;
  };
  const dependencyHost = proto as AssistantMessageComponent & { [RENDER_DEPENDENCIES]?: (width: number) => readonly unknown[] };
  const previousDependencies = dependencyHost[RENDER_DEPENDENCIES];
  const dependencies = function (this: AssistantMessageComponent) {
    return [thinkingVisible(), getTheme(), states.get(this)];
  };
  dependencyHost[RENDER_DEPENDENCIES] = dependencies;
  proto.updateContent = update;
  proto.render = draw;
  return {
    fold() {},
    refresh() {},
    dispose() {
      if (proto.updateContent === update) proto.updateContent = updateContent;
      if (proto.render === draw) proto.render = render;
      if (dependencyHost[RENDER_DEPENDENCIES] === dependencies) {
        if (previousDependencies) dependencyHost[RENDER_DEPENDENCIES] = previousDependencies;
        else delete dependencyHost[RENDER_DEPENDENCIES];
      }
    },
  };
};

// Render thinking at its transcript position and fold at the configured boundary.
export const mountInlineThinking = (
  level: Exclude<Level, "native">,
  levelOf: (name: string) => Level,
  getTheme: () => Theme | undefined,
  showsThinking: (message: AssistantMessage, expanded: boolean) => boolean,
  foldsBack: (message: AssistantMessage) => boolean,
  thinkingRows: number,
  thinkingVisible = () => true,
): ThinkingMount => {
  if (level === "minimal") return mountMinimalThinking(levelOf, getTheme, thinkingVisible);
  const proto: AssistantMessageComponent & { setExpanded?: (expanded: boolean) => void } = AssistantMessageComponent.prototype;
  const updateContent = proto.updateContent;
  const setExpanded = proto.setExpanded;
  const setHideThinkingBlock = proto.setHideThinkingBlock;
  const live = new Set<AssistantMessageComponent>();
  const standalone = new WeakSet<AssistantMessageComponent>();
  const visibility = new WeakMap<AssistantMessageComponent, boolean>();
  const expandedOf = new WeakMap<AssistantMessageComponent, boolean>();
  const syncVisibility = (component: AssistantMessageComponent) => {
    const message = thinkingMessages.get(component);
    const shown = standalone.has(component) && !!message && showsThinking(message, expandedOf.get(component) ?? false);
    const hide = !thinkingVisible() || (level !== "persistent" && !live.has(component) && !shown);
    if (visibility.get(component) === hide) return;
    // Pi rebuilds the message in the setter, so record visibility first.
    visibility.set(component, hide);
    setHideThinkingBlock.call(component, hide);
  };
  const expand = function (this: AssistantMessageComponent, expanded: boolean) {
    expandedOf.set(this, expanded);
    setExpanded?.call(this, expanded);
    if (standalone.has(this)) syncVisibility(this);
  };
  const labels = new WeakMap<AssistantMessageComponent, string>();
  // Thinking can start folding back into the tool row above once the call store commits the message.
  const thinkingMessages = new Map<AssistantMessageComponent, AssistantMessage>();
  const classify = (component: AssistantMessageComponent, message: AssistantMessage) => {
    const first = thinkingFoldTarget(message.content);
    const folds = foldsThinkingWith(levelOf, first?.name) || foldsBack(message);
    if (level !== "hidden" && level !== "persistent" && !folds) standalone.add(component);
    else standalone.delete(component);
  };
  const syncLabel = (component: AssistantMessageComponent) => {
    const label = thinkingVisible() && standalone.has(component) ? "▸ thinking" : "";
    // Components built outside Pi's transcript (the subagents view) start with Pi's default "Thinking..." label.
    if (labels.get(component) === label) return;
    // The setter re-renders the message, so record the label before calling it.
    labels.set(component, label);
    component.setHiddenThinkingLabel(label);
  };
  const streamingMessages = new WeakSet<AssistantMessageComponent>();
  const unsettled = new Set<AssistantMessageComponent>();
  const styled = new WeakSet<Component>();
  const update: typeof updateContent = function (this: AssistantMessageComponent, message, streaming) {
    if (streaming === true) streamingMessages.add(this);
    // Held folds keep a finished message drawn as it streamed until `fold` runs.
    if (streaming === false) {
      if (foldsHeld()) unsettled.add(this);
      else streamingMessages.delete(this);
    }
    const hasThinking = message.content.some(block => block.type === "thinking" && block.thinking.trim());
    if (hasThinking) {
      thinkingMessages.set(this, message);
      classify(this, message);
      if (streaming && (level === "inline" || level === "inline-until-done")) live.add(this);
      if (level === "inline-until-done" && streaming === false && !foldsHeld()) live.delete(this);
      syncVisibility(this);
    }
    updateContent.call(this, message, streaming);
    if (!hasThinking) return;
    // Pi's Markdown slots preserve the native transcript position and click handling.
    const { markdownSlots, outputPad } = this as unknown as {
      markdownSlots?: readonly { kind: string; markdown: Component }[];
      outputPad?: number;
    };
    for (const { kind, markdown } of markdownSlots ?? []) {
      if (kind !== "thinking" || styled.has(markdown)) continue;
      styled.add(markdown);
      const render = markdown.render.bind(markdown);
      markdown.render = width => {
        const th = getTheme();
        const pad = " ".repeat(outputPad ?? 1);
        if (!th || width <= pad.length + 2) return render(width);
        const lines = render(width - 2);
        if (!lines.length) return lines;
        return drawInlineThinking({ th, width, pad }, lines, streamingMessages.has(this), thinkingRows);
      };
    }
    syncLabel(this);
  };
  // Pi's visibility toggle updates each message through this setter. Apply its setting without changing the
  // configured fold policy, so enabling thinking does not open every folded block.
  const setVisibility: typeof setHideThinkingBlock = function (this: AssistantMessageComponent, _hide) {
    syncVisibility(this);
    syncLabel(this);
  };
  const dependencyHost = proto as AssistantMessageComponent & { [RENDER_DEPENDENCIES]?: (width: number) => readonly unknown[] };
  const previousDependencies = dependencyHost[RENDER_DEPENDENCIES];
  const dependencies = function (this: AssistantMessageComponent) {
    return [
      thinkingVisible(),
      getTheme(),
      live.has(this),
      standalone.has(this),
      streamingMessages.has(this),
      visibility.get(this),
      labels.get(this),
    ];
  };
  dependencyHost[RENDER_DEPENDENCIES] = dependencies;
  proto.updateContent = update;
  proto.setExpanded = expand;
  proto.setHideThinkingBlock = setVisibility;
  // Consecutive thinking-only messages sit side by side in Pi's chat container; merge their labels there.
  const container = Object.getPrototypeOf(proto) as Container;
  const renderContainer = container.render;
  const folded = (component: Component) => standalone.has(component as AssistantMessageComponent);
  const renderMerged: typeof renderContainer = function (this: Container, width) {
    if (!this.children.some(folded)) return renderContainer.call(this, width);
    const rendered = mergeThinkingLabels(
      this.children.map(component => ({ component, lines: component.render(width) })),
      folded,
    );
    // Mouse hit-testing reads the heights Container.render records.
    Reflect.set(this, "mouseLayout", { width, children: rendered.map(({ component, lines }) => ({ component, height: lines.length })) });
    return rendered.flatMap(({ lines }) => lines);
  };
  container.render = renderMerged;
  const fold = () => {
    for (const component of unsettled) streamingMessages.delete(component);
    unsettled.clear();
    for (const component of live) {
      live.delete(component);
      syncVisibility(component);
    }
  };
  return {
    fold,
    refresh() {
      for (const [component, message] of thinkingMessages) {
        classify(component, message);
        syncVisibility(component);
        syncLabel(component);
      }
    },
    dispose() {
      fold();
      thinkingMessages.clear();
      if (proto.updateContent === update) proto.updateContent = updateContent;
      if (dependencyHost[RENDER_DEPENDENCIES] === dependencies) {
        if (previousDependencies) dependencyHost[RENDER_DEPENDENCIES] = previousDependencies;
        else delete dependencyHost[RENDER_DEPENDENCIES];
      }
      if (proto.setHideThinkingBlock === setVisibility) proto.setHideThinkingBlock = setHideThinkingBlock;
      if (container.render === renderMerged) container.render = renderContainer;
      if (proto.setExpanded === expand) {
        if (setExpanded) proto.setExpanded = setExpanded;
        else delete proto.setExpanded;
      }
    },
  };
};

const isShellBlank = (line: string | undefined): boolean => line !== undefined && line.replace(/\x1b\[[0-9;:]*m/g, "").trim() === "";

// User shell commands have their own transcript component, outside the tool renderer API.
export const mountUserShell = (getTheme: () => Theme | undefined): (() => void) => {
  const proto = BashExecutionComponent.prototype;
  const original = proto.render;
  const ownRender = Object.hasOwn(proto, "render");
  const render: typeof original = function (this: BashExecutionComponent, width) {
    const th = getTheme();
    const { colorKey, outputPad, contentContainer, loader } = this as unknown as {
      colorKey?: "bashMode" | "dim";
      outputPad?: number;
      contentContainer?: Container;
      loader?: Component;
    };
    if (
      !th ||
      (colorKey !== "bashMode" && colorKey !== "dim") ||
      outputPad === undefined ||
      !contentContainer?.children.length ||
      width < 2 * outputPad + 3
    ) {
      return original.call(this, width);
    }

    // Keep Pi's streaming, expansion, and status sections; only replace the frame and command row.
    const bodyWidth = width - 2;
    const rows = contentContainer.children.slice(1).flatMap(child => {
      const lines = child.render(bodyWidth);
      const start = isShellBlank(lines[0]) ? 1 : 0;
      let end = lines.length;
      while (end > start && isShellBlank(lines[end - 1])) end--;
      const inset = child === loader ? 1 : outputPad;
      return lines.slice(start, end).map(line => sliceByColumn(line, inset, bodyWidth - inset).trimEnd());
    });
    const d = { th, width, pad: " ".repeat(outputPad) };
    return drawUserShell(d, colorKey, this.getCommand(), rows);
  };
  proto.render = render;
  return () => {
    if (proto.render !== render) return;
    if (ownRender) proto.render = original;
    else Reflect.deleteProperty(proto, "render");
  };
};
