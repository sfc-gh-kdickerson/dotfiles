import { renderMermaidSVG } from "beautiful-mermaid";

// Keep layout work bounded; larger or unsupported diagrams remain readable as source.
export function mermaidImage(source: string): string | undefined {
  const text = source.trim();
  if (text.length > 2_000 || text.split(/[\n;]/).length > 50 || (text.match(/&/g)?.length ?? 0) > 12) return;
  try {
    // The renderer otherwise emits Google Fonts imports. Serve the SVG only as an inert image,
    // never as markup or a document: SVG image mode disables scripts and external resources.
    const svg = renderMermaidSVG(text, { font: "sans-serif", interactive: false }).replace(/^\s*@import [^\n]*;\s*$/gm, "");
    if (!svg.startsWith("<svg ") || svg.length > 96 * 1024) return;
    if (/<(?:!DOCTYPE|\?|\/?(?:script|foreignObject|image|use|a)\b)|\s(?:on[\w:-]+|(?:[\w-]+:)?href)\s*=/i.test(svg)) return;
    if ([...svg.matchAll(/\burl\(([^)]*)\)/gi)].some(([, url]) => !/^#[\w-]+$/.test(url!))) return;
    return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
  } catch {
    return undefined;
  }
}
