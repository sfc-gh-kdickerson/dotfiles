import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { group, readSettings, section, text, Type } from "../lib/settings.ts";

export const DEFAULT_MAX_WIDGET_LINES = 12;
export const DEFAULT_COLLAPSE_KEY = "ctrl+shift+t";
export const COLLAPSE_KEY_OFF = "off";
export type CollapseKeySpec = string;

export const todoSettings = section(
  "todo",
  group({
    maxWidgetLines: Type.Union([Type.Literal(0), Type.Integer({ minimum: 3 })], {
      default: DEFAULT_MAX_WIDGET_LINES,
      description: "Maximum TODO content rows, including the heading and overflow summary; 0 hides the widget.",
    }),
    collapseKey: text(DEFAULT_COLLAPSE_KEY, "Collapse/expand key; off disables the shortcut. Reload after changing it."),
    guidance: group({
      promptSnippet: Type.Optional(Type.String({ minLength: 1, description: "TODO tool prompt snippet; unset uses built-in guidance." })),
      promptGuidelines: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), {
          minItems: 1,
          description: "TODO tool prompt guidelines; unset uses built-in guidance. Reload after changing them.",
        }),
      ),
    }),
  }),
);

export type TodoConfig = ReturnType<typeof loadConfig>;
export const loadConfig = (pi: ExtensionAPI) => readSettings(pi, todoSettings);
export const getMaxWidgetLines = (pi: ExtensionAPI) => loadConfig(pi).maxWidgetLines;

const SPECIAL_KEYS = new Set([
  "escape",
  "esc",
  "enter",
  "return",
  "tab",
  "space",
  "backspace",
  "delete",
  "insert",
  "clear",
  "home",
  "end",
  "pageup",
  "pagedown",
  "up",
  "down",
  "left",
  "right",
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
]);
const MODIFIERS = new Set(["ctrl", "shift", "alt", "super"]);

export function isValidCollapseKeySpec(spec: string): boolean {
  if (!spec || spec.startsWith("+") || spec.endsWith("+") || spec.includes("++")) return false;
  const parts = spec.split("+");
  const base = parts.at(-1) ?? "";
  const modifiers = parts.slice(0, -1);
  if (modifiers.length !== new Set(modifiers).size || !modifiers.every(m => MODIFIERS.has(m))) return false;
  return base.length === 1 ? /[a-z0-9_\-!@#$%^&*()|~`'":;,./<>?[\]{}=\\]/.test(base) : SPECIAL_KEYS.has(base);
}

export function resolveCollapseKey(pi: ExtensionAPI): CollapseKeySpec {
  const raw = loadConfig(pi).collapseKey.trim().toLowerCase();
  if (raw === COLLAPSE_KEY_OFF) return COLLAPSE_KEY_OFF;
  return isValidCollapseKeySpec(raw) ? raw : DEFAULT_COLLAPSE_KEY;
}
