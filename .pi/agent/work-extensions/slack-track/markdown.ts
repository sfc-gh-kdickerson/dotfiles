const partSize = 4400;
const maxParts = 8;

export function messageParts(text: string): string[] {
  const parts: string[] = [];
  let remaining = text.trim();
  let fence: { delimiter: string; opening: string } | undefined;
  while (remaining && parts.length < maxParts) {
    let end = remaining.length;
    if (end > partSize) {
      end = remaining.lastIndexOf("\n", partSize - 1) + 1;
      if (end < partSize / 3) {
        const space = remaining.lastIndexOf(" ", partSize - 1) + 1;
        end = space >= partSize / 3 ? space : partSize;
      }
      if (/^[\uDC00-\uDFFF]$/.test(remaining[end] ?? "")) end--;
    }
    const chunk = remaining.slice(0, end);
    remaining = remaining.slice(end);
    const opening = fence ? `${fence.opening}\n` : "";
    for (const line of chunk.split("\n")) {
      const match = /^ {0,3}(`{3,}|~{3,})([^`~]*)$/.exec(line);
      if (!match) continue;
      const delimiter = match[1]!;
      if (!fence) fence = { delimiter, opening: line };
      else if (delimiter.startsWith(fence.delimiter) && !match[2]?.trim()) fence = undefined;
    }
    parts.push(opening + chunk.trimEnd() + (fence ? `\n${fence.delimiter}` : ""));
  }
  if (remaining) parts[parts.length - 1] += "\n\n_Output continues in Pi._";
  return parts.map((part, index) => {
    return parts.length > 1 ? `**Pi (${index + 1}/${parts.length})**\n\n${part}` : part;
  });
}
