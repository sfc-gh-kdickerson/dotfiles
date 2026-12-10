import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export type Thinking = NonNullable<ExtensionContext["thinkingLevel"]>;
export const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly Thinking[];
export const isThinking = (value: unknown): value is Thinking => THINKING.some(level => level === value);

export type Denials = Readonly<Record<"tools" | "mcp" | "skills", readonly string[]>>;
export const EMPTY_DENIALS: Denials = { tools: [], mcp: [], skills: [] };
export const inheritDenials = (parent: Denials, child: Denials): Denials => ({
  tools: [...new Set([...parent.tools, ...child.tools])],
  mcp: [...new Set([...parent.mcp, ...child.mcp])],
  skills: [...new Set([...parent.skills, ...child.skills])],
});

export type Definition = {
  name: string;
  description: string;
  prompt: string;
  source: string;
  model?: string;
  thinking?: Thinking;
  hidden?: boolean;
  guarded?: boolean;
  resumable?: boolean;
  deny: Denials;
};

export const DELEGATE: Definition = {
  name: "delegate",
  description: "General-purpose subagent for delegated coding and research tasks",
  prompt: "",
  source: "built-in",
  deny: EMPTY_DENIALS,
};

const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const legacySubagentTool = /^agent(?:_(?:message|status|stop|reply))?$/;
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const readDenials = (value: unknown): Denials => {
  if (value === undefined) return EMPTY_DENIALS;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("deny must be a mapping");
  const record = value as Record<string, unknown>;
  const read = (key: keyof Denials): string[] => {
    const values: unknown = record[key];
    if (values === undefined) return [];
    if (!Array.isArray(values) || !values.every(nonempty)) throw new Error(`deny.${key} must contain only nonempty names`);
    if (key === "tools" && values.some(name => name.includes("*"))) throw new Error("deny.tools requires exact tool names");
    return [
      ...new Set(
        values.map(name => {
          const trimmed = name.trim();
          return key === "tools" && legacySubagentTool.test(trimmed) ? `sub${trimmed}` : trimmed;
        }),
      ),
    ];
  };
  for (const key of Object.keys(record)) {
    if (!Object.hasOwn(EMPTY_DENIALS, key)) throw new Error(`unknown deny key: ${key}`);
  }
  return { tools: read("tools"), mcp: read("mcp"), skills: read("skills") };
};

export const parseDefinition = (text: string, source: string): Definition => {
  const {
    frontmatter: { name, description, model, thinking, hidden, guarded, resumable, deny },
    body,
  } = parseFrontmatter(text);
  if (typeof name !== "string" || !namePattern.test(name)) throw new Error("name must contain letters, numbers, hyphens, or underscores");
  if (!nonempty(description)) throw new Error("description is required");
  if (model !== undefined && !nonempty(model)) throw new Error("model must be a nonempty string");
  if (thinking !== undefined && !isThinking(thinking)) throw new Error(`thinking must be one of ${THINKING.join(", ")}`);
  if (hidden !== undefined && typeof hidden !== "boolean") throw new Error("hidden must be a boolean");
  if (guarded !== undefined && typeof guarded !== "boolean") throw new Error("guarded must be a boolean");
  if (resumable !== undefined && typeof resumable !== "boolean") throw new Error("resumable must be a boolean");
  return {
    name,
    description: description.trim(),
    prompt: body.trim(),
    source,
    model: model?.trim(),
    thinking,
    hidden,
    guarded,
    resumable,
    deny: readDenials(deny),
  };
};

export const loadDefinitions = (piAgentDir: string, trustedProject?: string) => {
  const definitions = new Map([[DELEGATE.name, DELEGATE]]);
  const errors: string[] = [];
  const report = (path: string, error: unknown) => errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  const readScope = (directory: string) => {
    const scope = new Map<string, Definition>();
    const duplicates = new Set<string>();
    const visit = (path: string, root = false) => {
      try {
        for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const child = join(path, entry.name);
          if (entry.isDirectory()) visit(child);
          else if ((entry.isFile() || (root && entry.isSymbolicLink())) && entry.name.endsWith(".md")) {
            try {
              const def = parseDefinition(readFileSync(child, "utf8"), child);
              const previous = scope.get(def.name);
              if (previous) scope.delete(def.name);
              if (previous || duplicates.has(def.name)) {
                duplicates.add(def.name);
                throw new Error(`duplicate subagent ${def.name}${previous ? ` (also ${previous.source})` : ""}`);
              }
              scope.set(def.name, def);
            } catch (error) {
              report(child, error);
            }
          }
        }
      } catch (error) {
        if (!(root && error instanceof Error && "code" in error && error.code === "ENOENT")) report(path, error);
      }
    };
    visit(directory, true);
    for (const name of duplicates) definitions.delete(name);
    for (const [name, def] of scope) definitions.set(name, def);
  };
  readScope(join(piAgentDir, "subagents"));
  if (trustedProject) readScope(join(trustedProject, ".pi", "subagents"));
  return { definitions, errors };
};
