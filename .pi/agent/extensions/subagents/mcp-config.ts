import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as pi from "@earendil-works/pi-coding-agent";
import type { McpExtensionOptions } from "@earendil-works/pi-coding-agent";

type Config = ReturnType<NonNullable<McpExtensionOptions["loadConfig"]>>;
export type McpConfigLoader = (options: { cwd: string; agentDir: string; projectTrusted: boolean }) => Config;

/** SDK compatibility boundary for Pi's authoritative MCP merge and project-trust rules. */
export const loadPiMcpConfig = async (): Promise<McpConfigLoader> => {
  if ("loadMcpConfig" in pi && typeof pi.loadMcpConfig === "function") return pi.loadMcpConfig as McpConfigLoader;
  const path = join(pi.getPackageDir(), "dist", "extensions", "mcp", "config.js");
  const module: { loadMcpConfig?: McpConfigLoader } = await import(pathToFileURL(path).href);
  if (typeof module.loadMcpConfig !== "function") throw new Error(`Pi does not provide an MCP configuration reader: ${path}`);
  return module.loadMcpConfig;
};
