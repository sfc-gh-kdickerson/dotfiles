import { renderedText, type Block } from "./markdown.ts";
import { digest } from "./workspace.ts";

interface MarkdownSource {
  source: string;
  blocks: Block[];
}
interface LineRange {
  start: number;
  end: number;
}
const maxBlocks = 8;
const blockText = new WeakMap<Block, string>();
function textOf(block: Block) {
  const text = blockText.get(block) ?? renderedText(block.html);
  blockText.set(block, text);
  return text;
}
const normalized = (text: string) => text.replace(/\s+/g, " ").trim();
const textOfSpan = (blocks: Block[]) => normalized(blocks.map(textOf).join(" "));
const spanHash = (blocks: Block[]) => (blocks.length === 1 ? blocks[0]!.hash : digest(blocks.map(block => block.hash)));

function span(data: MarkdownSource, blocks: Block[]) {
  const start = blocks[0]!.start,
    end = blocks.at(-1)!.end;
  const source =
    blocks.length === 1
      ? blocks[0]!.source
      : data.source
          .split("\n")
          .slice(start - 1, end)
          .join("\n");
  return { start, end, source, hash: spanHash(blocks), count: blocks.length };
}

export function markdownSpan(data: MarkdownSource, anchor: LineRange & { selection: string }) {
  const start = data.blocks.findIndex(block => block.start === anchor.start);
  if (start < 0) return undefined;
  const end = data.blocks.findIndex((block, index) => index >= start && block.end === anchor.end);
  if (end < start || end - start >= maxBlocks || (end > start && !anchor.selection)) return undefined;
  const blocks = data.blocks.slice(start, end + 1);
  const selection = normalized(anchor.selection);
  if (anchor.selection && (!selection || !textOfSpan(blocks).includes(selection))) return undefined;
  return span(data, blocks);
}

export function relocateMarkdownSpan(
  data: MarkdownSource,
  saved: { anchor: LineRange & { selection: string }; sourceId: string; blockHash: string; blockCount: number },
  sourceId: string,
) {
  const { anchor, blockCount, blockHash } = saved;
  if (sourceId === saved.sourceId) {
    const existing = markdownSpan(data, anchor);
    return existing?.hash === blockHash ? existing : undefined;
  }
  const selection = normalized(anchor.selection);
  let exact: Block[] | undefined,
    partial: Block[] | undefined,
    ambiguous = false;
  for (let index = 0; index <= data.blocks.length - blockCount; index++) {
    const blocks = data.blocks.slice(index, index + blockCount);
    const text = selection ? textOfSpan(blocks) : "";
    const at = selection ? text.indexOf(selection) : -1;
    if (selection && at < 0) continue;
    if (spanHash(blocks) === blockHash) {
      if (exact) return undefined;
      exact = blocks;
    }
    if (at >= 0) {
      if (partial || text.indexOf(selection, at + 1) !== -1) ambiguous = true;
      partial = blocks;
    }
  }
  const blocks = exact ?? (!ambiguous && partial);
  return blocks ? span(data, blocks) : undefined;
}
