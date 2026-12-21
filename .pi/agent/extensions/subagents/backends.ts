import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { JsonObject } from "@earendil-works/pi-ai";
import { findBlockedModel, type BlockedModel } from "./config.ts";
import type { Thinking } from "./definitions.ts";

export type BackendEvent =
  | { type: "text" | "thinking"; delta: string }
  | { type: "tool-start"; id: string; name: string; args: JsonObject }
  | { type: "tool-end"; id: string; text: string; isError: boolean }
  | { type: "usage"; outputTokens: number; turns?: number };

export type BackendSession = {
  run(task: string, options: { signal: AbortSignal; onEvent(event: BackendEvent): void }): Promise<string>;
  steer(text: string): Promise<"delivered" | "followup">;
  close(): Promise<void>;
  /** Releases the executor and returns native continuation data kept in Pi's memory. */
  checkpoint?(): Promise<JsonObject>;
};

export type CreateBackend = (options: {
  cwd: string;
  model: string;
  thinking?: Thinking;
  systemPrompt: string;
  resume?: JsonObject;
  signal: AbortSignal;
  requireUnrestrictedTools(): void;
  authorizeTool(name: string, args: Record<string, unknown>, scope?: "projection"): void;
}) => Promise<BackendSession>;

type BackendModel = {
  alias: string;
  model: string;
  name: string;
  enabled: boolean;
  load(): Promise<CreateBackend>;
};

const idPattern = /^[a-z][a-z0-9-]*$/u;
const aliasPattern = /^[^/\s]+\/\S+$/u;
const nonblank = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const missing = (error: unknown) => record(error) && error.code === "ENOENT";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Backend code is trusted user configuration, not a project extension or a sandbox.
const localPath = (directory: string, name: string): string => {
  const path = realpathSync(join(directory, name));
  if (dirname(path) !== directory) throw new Error(`${name} must resolve inside ${directory}`);
  return path;
};

export const loadBackends = (agentDir: string) => {
  const models = new Map<string, BackendModel>();
  const namespaces = new Set<string>();
  const errors: string[] = [];
  const read = () => {
    try {
      const root = localPath(realpathSync(agentDir), "subagent-backends");
      return { root, entries: readdirSync(root, { withFileTypes: true }) };
    } catch (error) {
      if (!missing(error)) errors.push(message(error));
    }
  };
  const directory = read();
  if (directory) {
    for (const entry of directory.entries) {
      const id = entry.name;
      if (!entry.isDirectory() || !idPattern.test(id)) continue;
      namespaces.add(id);
      try {
        const dir = localPath(directory.root, id);
        const manifest: unknown = JSON.parse(readFileSync(localPath(dir, "backend.json"), "utf8"));
        if (!record(manifest) || manifest.version !== 1 || manifest.id !== id || !Array.isArray(manifest.models))
          throw new Error("Expected a version 1 manifest with matching id and a models array");
        const parsed = new Map<string, BackendModel>();
        const load: BackendModel["load"] = async () => {
          try {
            const path = localPath(dir, "index.mjs");
            if (!statSync(path).isFile()) throw new Error("index.mjs must be a file");
            const module: { createBackend?: CreateBackend } = await import(pathToFileURL(path).href);
            if (typeof module.createBackend !== "function") throw new Error("Missing createBackend export");
            return module.createBackend;
          } catch (error) {
            throw new Error(`Could not load subagent backend ${id}: ${message(error)}`, { cause: error });
          }
        };
        for (const value of manifest.models as unknown[]) {
          if (!record(value)) throw new Error("Expected a model object");
          const { alias, model, name, enabled } = value;
          if (typeof alias !== "string" || !alias.startsWith(`${id}/`) || !aliasPattern.test(alias) || !nonblank(model) || !nonblank(name))
            throw new Error(`Expected an exact ${id}/model alias, backend model ID, and display name`);
          if (enabled !== undefined && typeof enabled !== "boolean") throw new Error(`${alias}: enabled must be a boolean`);
          if (parsed.has(alias)) throw new Error(`Duplicate model alias ${alias}`);
          parsed.set(alias, { alias, model, name, enabled: enabled === true, load });
        }
        for (const [alias, model] of parsed) models.set(alias, model);
      } catch (error) {
        errors.push(`Subagent backend ${id}: ${message(error)}`);
      }
    }
  }
  const claims = (reference: string) => namespaces.has(reference.split("/", 1)[0] ?? "") && reference.includes("/");
  const blocked = (reference: string, rules: readonly BlockedModel[]) => {
    const model = models.get(reference);
    return findBlockedModel(reference, rules) ?? (model && rules.find(rule => rule.model === model.model));
  };
  return {
    errors,
    claims,
    choices(rules: readonly BlockedModel[]) {
      return [...models.values()]
        .filter(model => model.enabled && !blocked(model.alias, rules))
        .map(model => model.alias)
        .sort();
    },
    select(reference: string | undefined, rules: readonly BlockedModel[]): BackendModel | undefined {
      if (!reference || !claims(reference)) return;
      const block = blocked(reference, rules);
      if (block) throw new Error(`Model ${reference} is blocked for subagents. ${block.message ?? "Pick another model."}`);
      const model = models.get(reference);
      if (!model?.enabled) throw new Error(`Subagent backend model ${reference} is not enabled in its user backend manifest`);
      return model;
    },
  };
};

export type Backends = ReturnType<typeof loadBackends>;
