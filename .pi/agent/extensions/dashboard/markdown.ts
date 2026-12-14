import { lstat } from "node:fs/promises";
import { extname, join, posix, relative, sep } from "node:path";
import hljs from "highlight.js/lib/common";
import { Marked, marked, Renderer, type MarkedOptions, type Token, type Tokens, type TokensList } from "marked";
import sanitizeHtml from "sanitize-html";
import { readWorkingBytes, readWorkingFile } from "./files.ts";
import { git, nulList } from "./git-source.ts";
import { mermaidImage } from "./markdown-diagram.ts";
import { digest, mdPath, walk, type Workspace } from "./workspace.ts";

type Heading = { id: string; text: string; level: number };
type TableRow = { header: boolean; columns: number };
export type Block = { start: number; end: number; source: string; hash: string; html: string; anchors: Heading[]; table?: TableRow };
export class DocumentUnavailable extends Error {
  constructor() {
    super("This document isn’t available in the selected worktree.");
  }
}
const validDocument = (path: string) => mdPath.test(path) && !path.split("/").some(part => !part || part === "." || part === "..");
const fileStatus = (path: string) =>
  lstat(path).catch(error => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw new DocumentUnavailable();
    throw error;
  });
const documentsDepth = 7;
const skippedFolder = (name: string) => name.startsWith(".") || ["node_modules", "vendor", "dist", "build"].includes(name);

const markdownPaths = [":(glob,icase)**/*.md", ":(glob,icase)**/*.markdown", ":(glob,icase)**/*.mdx"];

export async function documentListing(workspace: Workspace, signal: AbortSignal) {
  const [paths, statuses] = await Promise.all([
    documents(workspace, signal),
    workspace.listing === "git"
      ? git(
          workspace.root,
          ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--", ...markdownPaths],
          signal,
        )
      : "",
  ]);
  const changed = new Set(nulList(statuses).map(row => row.slice(3)));
  return { paths, changed: paths.filter(path => changed.has(path)) };
}

export async function documents(workspace: Workspace, signal: AbortSignal) {
  if (workspace.listing === "git") {
    const list = await git(
      workspace.root,
      ["ls-files", "-tz", "--cached", "--others", "--deleted", "--exclude-standard", "--", ...markdownPaths],
      signal,
    );
    const entries = nulList(list);
    const deleted = new Set(entries.filter(entry => entry.startsWith("R ")).map(entry => entry.slice(2)));
    return [...new Set(entries.map(entry => entry.slice(2)))].filter(path => !deleted.has(path)).sort();
  }
  const found: string[] = [];
  await walk(
    workspace.root,
    documentsDepth,
    (dir, entries) => {
      if (dir !== workspace.root && entries.some(e => e.name === ".git")) return false;
      for (const entry of entries) {
        if (found.length >= 4000) return false;
        if (entry.isFile() && !entry.name.startsWith(".") && mdPath.test(entry.name))
          found.push(relative(workspace.root, join(dir, entry.name)));
      }
      return true;
    },
    signal,
  );
  return found.sort();
}

// Check the selected path against the listing policy without rescanning the whole workspace.
async function isDocument(workspace: Workspace, path: string, signal: AbortSignal) {
  if (workspace.listing === "files") {
    const parts = path.split("/"),
      name = parts.pop()!;
    if (parts.length > documentsDepth || name.startsWith(".") || parts.some(skippedFolder)) return false;
    return true;
  }
  const list = await git(
    workspace.root,
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", `:(literal)${path}`],
    signal,
  );
  return nulList(list).includes(path);
}

// Images are inlined as data URIs: the browser can't send the dashboard's bearer token with <img src>.
const imageTypes: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
};
const imageLimit = 4 * 1024 * 1024,
  imagesLimit = 12 * 1024 * 1024;
export type ImageSources = ReadonlyMap<string, string>;

/** Workspace-relative path for a Markdown image reference, or undefined for remote, absolute, or escaping ones. */
export function imagePath(document: string, href: string): string | undefined {
  if (/^[a-z][a-z\d+.-]*:|^\/\/|^\//i.test(href)) return undefined;
  let decoded: string;
  try {
    decoded = decodeURI(href.replace(/[?#].*$/, ""));
  } catch {
    return undefined;
  }
  const path = posix.normalize(posix.join(posix.dirname(document.split(sep).join("/")), decoded));
  return path && path !== "." && !path.startsWith("../") && path !== ".." && imageTypes[extname(path).toLowerCase()] ? path : undefined;
}

async function loadImages(workspace: Workspace, document: string, tokens: TokensList): Promise<Map<string, string>> {
  const hrefs = new Set<string>();
  marked.walkTokens(tokens, token => {
    if (token.type === "image") hrefs.add(token.href);
    if (token.type === "html" && /<img\b/i.test(token.raw)) {
      sanitizeHtml(token.raw, {
        allowedTags: [],
        transformTags: {
          img: (tagName, attribs) => {
            if (attribs.src) hrefs.add(attribs.src);
            return { tagName, attribs };
          },
        },
      });
    }
  });
  const images = new Map<string, string>();
  let remaining = imagesLimit;
  for (const href of hrefs) {
    const path = imagePath(document, href);
    if (!path || remaining <= 0) continue;
    try {
      const bytes = await readWorkingBytes(workspace.root, path.split("/").join(sep), Math.min(imageLimit, remaining));
      remaining -= bytes.length;
      images.set(href, `data:${imageTypes[extname(path).toLowerCase()]};base64,${bytes.toString("base64")}`);
    } catch {
      /* Missing or oversized images render as their alt text. */
    }
  }
  return images;
}

const escapeAttr = (value: string) => value.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const whitespace = (text: string) => text.replace(/\s+/g, " ").trim();
const textTags = /<\/?(?:br|hr|p|div|h[1-6]|pre|blockquote|li|tr|th|td|summary)(?:\s[^>]*|\/?)>/gi;
export const renderedText = (html: string) =>
  whitespace(sanitizeHtml(html.replace(textTags, " "), { allowedTags: [] })).replace(
    /&(amp|lt|gt);/g,
    entity => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">" })[entity]!,
  );

function frontMatterEnd(source: string) {
  if (!source.startsWith("---\n")) return 0;
  const close = /^(?:---|\.\.\.)[ \t]*(?:\n|$)/m.exec(source.slice(4));
  if (!close) return 0;
  // A pair of thematic breaks isn't front matter unless the enclosed text looks like YAML metadata.
  const first = source
    .slice(4, 4 + close.index)
    .split("\n")
    .find(line => line.trim() && !line.trimStart().startsWith("#"));
  return first && /^\s*(?:[\w.-]+|"[^"]+"|'[^']+'):([ \t]|$)/.test(first) ? 4 + close.index + close[0].length : 0;
}

// Use the same tokens for rendering and source ranges. Footnote definitions and references
// get their own tokens rather than replacing text in the input before lexing.
const footnotes = new Marked().use({
  extensions: [
    {
      name: "noteDefinition",
      level: "block",
      start: src => /^\[\^[\w-]+\]:/m.exec(src)?.index,
      tokenizer(src) {
        const match = /^\[\^([\w-]+)\]:[ \t]*([^\n]*)(?:\n(?: {4}|\t)[^\n]*)*(?:\n|$)/.exec(src);
        if (!match) return;
        const text = match[0]
          .slice(match[0].indexOf(":") + 1)
          .trim()
          .replace(/\n(?: {4}|\t)/g, "\n");
        return { type: "noteDefinition", raw: match[0], label: match[1]!.toLowerCase(), tokens: this.lexer.inline(text) };
      },
    },
    {
      name: "noteReference",
      level: "inline",
      start: src => src.indexOf("[^"),
      tokenizer(src) {
        const match = /^\[\^([\w-]+)\]/.exec(src);
        if (match) return { type: "noteReference", raw: match[0], label: match[1]!.toLowerCase() };
      },
    },
  ],
}).defaults.extensions!;
const markdownOptions = { gfm: true, breaks: false, extensions: footnotes };
const lex = (source: string) => marked.lexer(source.slice(frontMatterEnd(source)), markdownOptions);
const noteFragment = (label: string) => `fn-${label}`;

function markdownRenderer(
  images: ImageSources,
  heading: (text: string, level: number) => string,
  highlight: boolean,
  diagrams: Set<string>,
) {
  const renderer = new Renderer();
  renderer.heading = function ({ tokens, depth }) {
    const html = this.parser.parseInline(tokens);
    return `<h${depth} id="${escapeAttr(heading(renderedText(html), depth))}">${html}</h${depth}>\n`;
  };
  renderer.image = ({ href, title, text }) => {
    const src = images.get(href);
    const alt = escapeAttr(text);
    if (!src) return `<span class="image-missing">[image: ${alt || escapeAttr(href)}]</span>`;
    return `<img src="${src}" alt="${alt}"${title ? ` title="${escapeAttr(title)}"` : ""}>`;
  };
  const plainCode = renderer.code.bind(renderer);
  let budget = 96 * 1024,
    diagramSlots = 8;
  renderer.code = token => {
    const lang = token.lang?.trim().split(/\s+/, 1)[0]?.toLowerCase();
    if (lang === "mermaid" && diagramSlots-- > 0) {
      const src = mermaidImage(token.text);
      if (src) {
        diagrams.add(src);
        return `<img src="${src}" alt="Mermaid diagram">\n`;
      }
    }
    if (!highlight || !lang || !/^[\w+-]+$/.test(lang) || !hljs.getLanguage(lang) || token.text.length > Math.min(32 * 1024, budget))
      return plainCode(token);
    budget -= token.text.length;
    try {
      const html = hljs.highlight(token.text, { language: lang, ignoreIllegals: true }).value;
      return `<pre><code class="hljs language-${lang}">${html.replace(/\n$/, "")}\n</code></pre>\n`;
    } catch {
      return plainCode(token);
    }
  };
  return renderer;
}
const slug = (text: string) =>
  text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
    .replace(/\s/g, "-");
const headingTags = ["h1", "h2", "h3", "h4", "h5", "h6"];
function linkAttributes(href: string, title: string | undefined, document: string | undefined): Record<string, string> {
  const attrs: Record<string, string> = title ? { title } : {};
  if (/^(?:https?:\/\/|mailto:)/i.test(href)) return { ...attrs, href, target: "_blank", rel: "noopener noreferrer" };
  if (document === undefined || !href || /^[a-z][a-z\d+.-]*:|^[\\/]|[\x00-\x1f]/i.test(href)) return attrs;
  const hash = href.indexOf("#");
  let path: string, fragment: string;
  try {
    path = decodeURIComponent(hash < 0 ? href : href.slice(0, hash));
    fragment = hash < 0 ? "" : slug(decodeURIComponent(href.slice(hash + 1)));
  } catch {
    return attrs;
  }
  if (path) {
    if (/^[\\/]|[\\:\x00-\x1f]/.test(path) || !mdPath.test(path)) return attrs;
    path = posix.normalize(posix.join(posix.dirname(document), path));
    if (!validDocument(path)) return attrs;
    attrs["data-md-path"] = path;
  }
  if (fragment) attrs["data-md-fragment"] = fragment;
  if (path || fragment) attrs.href = fragment ? `#md-${encodeURIComponent(fragment)}` : "#";
  return attrs;
}

function blockSanitizer(document: string | undefined, images: ImageSources, diagrams: ReadonlySet<string>) {
  const inline = new Set(images.values());
  return (html: string, ids: Set<string>) =>
    sanitizeHtml(html, {
      allowedTags: [...sanitizeHtml.defaults.allowedTags, "del", "s", "input", "img", "details", "summary"],
      allowedAttributes: {
        ...Object.fromEntries([...headingTags, "p"].map(tag => [tag, ["id"]])),
        a: ["href", "title", "target", "rel", "data-md-path", "data-md-fragment"],
        code: ["class"],
        span: ["class"],
        ol: ["start"],
        input: ["type", "disabled", "checked"],
        img: ["src", "alt", "title"],
        details: ["open"],
        td: [{ name: "align", values: ["left", "center", "right"] }],
        th: [{ name: "align", values: ["left", "center", "right"] }],
      },
      allowedClasses: { code: ["hljs", /^language-[\w+-]+$/], span: [/^hljs-[\w-]+$/, /^[\w-]+_+$/, "image-missing"] },
      allowedSchemes: ["http", "https", "mailto"],
      allowedSchemesByTag: { img: ["data"] },
      allowProtocolRelative: false,
      transformTags: {
        ...Object.fromEntries(
          [...headingTags, "p"].map(tag => [
            tag,
            (tagName: string, attribs: Record<string, string>) => ({
              tagName,
              attribs: ids.has(attribs.id ?? "") ? { id: attribs.id! } : {},
            }),
          ]),
        ),
        a: (tagName, attribs) => ({ tagName, attribs: linkAttributes(attribs.href ?? "", attribs.title, document) }),
        img: (tagName, attribs) => ({
          tagName,
          attribs: {
            ...attribs,
            src: images.get(attribs.src ?? "") ?? (inline.has(attribs.src ?? "") || diagrams.has(attribs.src ?? "") ? attribs.src! : ""),
          },
        }),
        input: (_tag, attrs) => ({
          tagName: "input",
          attribs: { type: "checkbox", disabled: "", ...(attrs.checked !== undefined ? { checked: "" } : {}) },
        }),
      },
      exclusiveFilter: frame => (frame.tag === "a" && !frame.attribs.href ? "excludeTag" : frame.tag === "img" && !frame.attribs.src),
    });
}

// Adjacent tokens can belong to the same disclosure. Keep the content inside its details element.
function* tokenGroups(tokens: TokensList): Iterable<{ raw: string; tokens: Token[]; table?: TableRow }> {
  const openings: number[] = [],
    ends = new Map<number, number>();
  for (const [index, token] of tokens.entries()) {
    if (token.type !== "html") continue;
    for (const tag of token.raw.matchAll(/<(\/?)details(?:\s[^>]*)?>/gi)) {
      if (!tag[1]) openings.push(index);
      else {
        const start = openings.pop();
        if (start !== undefined && start < index) ends.set(start, index + 1);
      }
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (
      token.type === "list" &&
      token.items.length > 1 &&
      token.items
        .map((item: Tokens.ListItem) => item.raw)
        .join("")
        .trimEnd() === token.raw.trimEnd()
    ) {
      const list = token as Tokens.List;
      for (const [index, item] of list.items.entries()) {
        yield { raw: item.raw, tokens: [{ ...list, start: list.ordered ? Number(list.start) + index : "", items: [item] }] };
      }
      continue;
    }
    const end = ends.get(i);
    if (end !== undefined) {
      const group = tokens.slice(i, end);
      yield { raw: group.map(t => t.raw).join(""), tokens: group };
      i = end - 1;
      continue;
    }
    if (token.type === "table") {
      const table = token as Tokens.Table;
      const raw = table.raw.replace(/\n+$/, "").split("\n");
      if (raw.length === table.rows.length + 2) {
        const columns = table.header.length;
        yield {
          raw: raw.slice(0, 2).join("\n"),
          tokens: [{ type: "reviewTableRow", raw: raw[0]!, cells: table.header }],
          table: { header: true, columns },
        };
        for (const [index, row] of table.rows.entries())
          yield {
            raw: raw[index + 2]!,
            tokens: [{ type: "reviewTableRow", raw: raw[index + 2]!, cells: row }],
            table: { header: false, columns },
          };
        continue;
      }
    }
    yield { raw: token.raw, tokens: [token] };
  }
}

export function renderReply(source: string): string {
  const images = new Map<string, string>(),
    diagrams = new Set<string>();
  const renderer = markdownRenderer(images, () => "", true, diagrams);
  const options = { gfm: true, renderer };
  return blockSanitizer(undefined, images, diagrams)(marked.parse(source, { ...options, async: false }), new Set());
}

export function renderBlocks(
  source: string,
  images: ImageSources = new Map(),
  tokens = lex(source),
  document = "",
  highlight = true,
): Block[] {
  const seen = new Map<string, number>(),
    notes = new Set<string>(),
    diagrams = new Set<string>();
  const definitions = new Set<string>();
  marked.walkTokens(tokens, token => {
    if (token.type === "noteDefinition") definitions.add(`md-${noteFragment(token.label)}`);
  });
  const usedIds = new Set(definitions);
  let anchors: Heading[] = [],
    ids = new Set<string>();
  const options: MarkedOptions = {
    ...markdownOptions,
    renderer: markdownRenderer(
      images,
      (text, level) => {
        const base = `md-${slug(text) || "heading"}`;
        let count = seen.get(base) ?? 0,
          id = count ? `${base}-${count}` : base;
        while (usedIds.has(id)) id = `${base}-${++count}`;
        seen.set(base, count + 1);
        usedIds.add(id);
        ids.add(id);
        anchors.push({ id, text, level });
        return id;
      },
      highlight,
      diagrams,
    ),
    extensions: {
      ...footnotes,
      renderers: {
        reviewTableRow(token) {
          const text = (token.cells as Tokens.TableCell[]).map(cell => this.parser.renderer.tablecell(cell)).join("");
          return this.parser.renderer.tablerow({ text });
        },
        noteDefinition(token) {
          const id = `md-${noteFragment(token.label)}`;
          if (notes.has(id)) return "";
          notes.add(id);
          ids.add(id);
          return `<p id="${id}"><sup>${escapeAttr(token.label)}</sup> ${this.parser.parseInline(token.tokens ?? [])}</p>\n`;
        },
        noteReference(token) {
          const fragment = noteFragment(token.label);
          return definitions.has(`md-${fragment}`)
            ? `<sup><a href="#${fragment}">[${escapeAttr(token.label)}]</a></sup>`
            : escapeAttr(token.raw);
        },
      },
    },
  };
  const sanitize = blockSanitizer(document, images, diagrams);
  function render(group: Token[], start: number, text: string, table?: TableRow): Block | undefined {
    anchors = [];
    ids = new Set();
    const html = sanitize(marked.parser(group, options), ids);
    if (!html.trim()) return undefined;
    return {
      start,
      end: start + text.split("\n").length - 1,
      source: text,
      hash: digest(text),
      html: table ? html.trimEnd() : html,
      anchors,
      ...(table && { table }),
    };
  }
  const blocks: Block[] = [];
  let offset = frontMatterEnd(source),
    line = source.slice(0, offset).split("\n").length;
  const firstLine = line,
    firstOffset = offset;
  // Locate all groups before rendering so fallback can't reuse a partially mutated renderer.
  const groups = [];
  for (const group of tokenGroups(tokens)) {
    const { raw } = group;
    const at = source.indexOf(raw, offset);
    if (!raw || at < 0 || source.slice(offset, at).trim()) {
      const block = render(tokens, firstLine, source.slice(firstOffset).replace(/\n+$/, ""));
      return block ? [block] : [];
    }
    line += source.slice(offset, at).split("\n").length - 1;
    if (group.tokens.some(token => token.type !== "space" && token.type !== "def")) groups.push({ ...group, start: line });
    line += raw.split("\n").length - 1;
    offset = at + raw.length;
  }
  for (const group of groups) {
    const block = render(group.tokens, group.start, group.raw.replace(/\n+$/, ""), group.table);
    if (block) blocks.push(block);
  }
  return blocks;
}

export async function readDocumentSource(workspace: Workspace, path: string, signal: AbortSignal) {
  if (!validDocument(path)) throw new Error(new DocumentUnavailable().message);
  if (!(await isDocument(workspace, path, signal))) throw new DocumentUnavailable();
  const parts = path.split("/"),
    name = parts.pop()!;
  let dir = workspace.root;
  for (const part of parts) {
    signal.throwIfAborted();
    dir = join(dir, part);
    if (!(await fileStatus(dir)).isDirectory()) throw new DocumentUnavailable();
    if (
      workspace.listing === "files" &&
      (await lstat(join(dir, ".git")).then(
        () => true,
        () => false,
      ))
    )
      throw new DocumentUnavailable();
  }
  const file = await fileStatus(join(dir, name));
  if (!file.isFile()) throw new Error("File is missing or is a symbolic link.");
  signal.throwIfAborted();
  return (await readWorkingFile(workspace.root, path, 384 * 1024)).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

export async function readDocument(workspace: Workspace, path: string, signal: AbortSignal) {
  const source = await readDocumentSource(workspace, path, signal);
  const tokens = lex(source);
  const images = await loadImages(workspace, path, tokens);
  return { source, images, tokens };
}
