import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
export const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
export const date = (value: unknown) => (typeof value === "number" && Number.isFinite(new Date(value).getTime()) ? count(value) : null);

function readConfig(path: string) {
  try {
    return record(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    return null;
  }
}

export function readAcpConfig(cwd: string, home = homedir()) {
  return { global: readConfig(join(home, ".pi", "acp.json")), project: readConfig(join(cwd, ".pi", "acp.json")) };
}

// Documented file settings, not live ACP state. The effective input budget can change at runtime.
export function acpThresholds(config: ReturnType<typeof readAcpConfig>, model?: { provider: string; id: string }) {
  if (!model || !config.global || !config.project || (config.project.enabled ?? config.global.enabled) === false) return null;
  const compress = [config.project, config.global].map(file => record(file.compress));
  const providers = compress.map(c => record(record(c.providers)[model.provider]));
  const models = providers.map(p => record(record(p.models)[model.id]));
  const layers = [...models, ...providers, ...compress];
  const ratio = (key: string, fallback: number) => {
    const layer = layers.find(layer => Object.hasOwn(layer, key));
    const raw = layer ? layer[key] : fallback;
    const n = typeof raw === "string" && /^\d+(?:\.\d+)?%$/.test(raw) ? Number(raw.slice(0, -1)) / 100 : count(raw);
    return n !== null && n > 0 && n <= 1 ? n : null;
  };
  const nudge = ratio("maxContextLimit", 0.75);
  const emergency = ratio("emergencyThresholdPercent", 0.95);
  return nudge !== null && emergency !== null && nudge <= emergency ? { nudge, emergency } : null;
}

// Read only the documented billion-context-pi sidecar v1 fields used by this view.
function blockMetadata(value: unknown) {
  const { blockId, runId, tier, createdAt, compressedTokens, active, expanded, compressCallId, directMessageIds } = record(value);
  const at = date(createdAt);
  const tokens = count(compressedTokens);
  if (
    typeof blockId !== "string" ||
    !/^b\d+$/.test(blockId) ||
    typeof runId !== "string" ||
    !runId ||
    (tier !== 1 && tier !== 2 && tier !== 3) ||
    typeof active !== "boolean" ||
    at === null ||
    tokens === null
  )
    return null;
  return {
    blockId,
    runId,
    tier,
    at,
    tokens,
    active: active && expanded !== true,
    callId: typeof compressCallId === "string" ? compressCallId : undefined,
    messageIds: Array.isArray(directMessageIds) ? directMessageIds.filter((id): id is string => typeof id === "string") : [],
  };
}

function parseSidecar(contents: string) {
  let json: unknown;
  try {
    json = JSON.parse(contents);
  } catch {
    return { status: "unavailable" as const };
  }
  const { schemaVersion = 1, blocks } = record(json);
  if (schemaVersion !== 1 || !Array.isArray(blocks)) return { status: "unsupported" as const };
  const metadata = blocks.map(blockMetadata).filter(block => block !== null);
  return metadata.length === blocks.length ? { status: "available" as const, blocks: metadata } : { status: "unsupported" as const };
}

export function createAcpReader() {
  let cached: { path: string; signature: string; value: ReturnType<typeof parseSidecar> } | undefined;
  return (sessionFile?: string) => {
    if (!sessionFile) return null;
    const path = `${sessionFile}.acp.json`;
    try {
      const stat = statSync(path);
      if (!stat.isFile()) return { status: "unavailable" as const };
      const signature = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
      if (cached?.path === path && cached.signature === signature) return cached.value;
      const value = parseSidecar(readFileSync(path, "utf8"));
      cached = { path, signature, value };
      return value;
    } catch (error) {
      cached = undefined;
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : { status: "unavailable" as const };
    }
  };
}
