import { randomBytes } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readWorkingFile } from "./files.ts";
import { git, gitPath } from "./git-source.ts";
import { HttpError } from "./http.ts";

export const visualizationPreviewPath = "/visualization-preview";
export const visualizationPreviewPolicy =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; " +
  "base-uri 'none'; frame-ancestors 'self'; form-action 'none'";

// Fit within the opaque-origin document; the dashboard never needs access to its DOM.
export function fitVisualization(html: string): string {
  return html + `
<script>(() => {
  const root = document.documentElement;
  const body = document.body;
  if (!body) return;
  const sheet = document.createElement("style");
  sheet.textContent = ":root {}";
  document.head.append(sheet);
  const fit = sheet.sheet?.cssRules[0].style;
  if (!fit) return;
  const viewport = document.compatMode === "BackCompat" ? body : root;
  let queued = 0;
  function schedule() {
    if (queued) return;
    queued = requestAnimationFrame(() => {
      queued = 0;
      fit.cssText = "";
      const available = viewport.clientWidth;
      const width = Math.max(root.scrollWidth, body.scrollWidth);
      if (!available || width <= available) return;
      const layoutWidth = getComputedStyle(root).width;
      fit.zoom = String(available / width);
      // Percentage-based boxes can overflow again when zoom gives them more layout space.
      if (viewport.scrollWidth > viewport.clientWidth) fit.maxWidth = layoutWidth;
    });
  }
  const sizes = new ResizeObserver(schedule);
  sizes.observe(root);
  sizes.observe(body);
  new MutationObserver(schedule).observe(body, { subtree: true, childList: true, attributes: true, characterData: true });
  window.addEventListener("resize", schedule);
  window.addEventListener("load", schedule, true);
  document.fonts.ready.then(schedule);
  schedule();
})();</script>
`;
}

const previewTtlMs = 60_000;
const maxGrants = 32;
const maxFileBytes = 2 * 1024 * 1024;
const isHtmlName = (file: string) => !/[/\\\0]/.test(file) && file.toLowerCase().endsWith(".html");
const statIfPresent = (path: string) =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });

export function createVisualizations(cwd: string, configuredDirectory: string | undefined, signal: AbortSignal) {
  let directory: Promise<string> | undefined;
  const locate = () =>
    (directory ??= (async () => {
      if (configuredDirectory) return resolve(cwd, configuredDirectory);
      const root = await git(cwd, ["rev-parse", "--show-toplevel"], signal)
        .then(gitPath)
        .catch(() => cwd);
      return join(root, "visualizations");
    })());
  async function openDirectory(path: string) {
    const entry = await statIfPresent(path);
    if (!entry) return undefined;
    if (!entry.isDirectory()) throw new HttpError(422, "The visualizations path must be a directory, not a file or symbolic link.");
    return realpath(path);
  }
  const grants = new Map<string, { root: string; file: string; expires: number }>();

  return {
    async list() {
      const path = await locate();
      const root = await openDirectory(path);
      const entries = root ? await readdir(root, { withFileTypes: true }) : [];
      const files = entries.filter(entry => entry.isFile() && isHtmlName(entry.name)).map(entry => entry.name);
      return { directory: path, files: files.sort((a, b) => a.localeCompare(b)) };
    },
    async issue(file: unknown) {
      if (typeof file !== "string" || !isHtmlName(file)) throw new HttpError(400, "Expected an HTML filename.");
      const root = await openDirectory(await locate());
      const info = root && (await statIfPresent(join(root, file)));
      if (!root || !info || !info.isFile()) throw new HttpError(404, "Visualization not found.");
      if (info.size > maxFileBytes) throw new HttpError(413, "Visualization exceeds 2 MiB.");
      signal.throwIfAborted();
      const now = Date.now();
      for (const [id, grant] of grants) if (grant.expires <= now) grants.delete(id);
      if (grants.size >= maxGrants) grants.delete(grants.keys().next().value!);
      const id = randomBytes(24).toString("base64url");
      grants.set(id, { root, file, expires: now + previewTtlMs });
      return { url: `${visualizationPreviewPath}?grant=${id}` };
    },
    async read(id: string) {
      const grant = grants.get(id);
      if (!grant || grant.expires <= Date.now()) {
        grants.delete(id);
        throw new HttpError(404, "Preview unavailable. Select the visualization again.");
      }
      return readWorkingFile(grant.root, grant.file, maxFileBytes);
    },
    dispose: () => grants.clear(),
  };
}
