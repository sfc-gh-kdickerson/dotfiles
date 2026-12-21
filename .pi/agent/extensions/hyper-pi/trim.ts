const ESC = "\x1b";

// Where the trailing run of spaces starts, skipping escape sequences after it, or -1 when there is none.
const trailingSpaces = (line: string): { start: number; end: number } | undefined => {
  let end = line.length;
  for (;;) {
    if (line.endsWith("m", end)) {
      const csi = line.lastIndexOf(`${ESC}[`, end - 1);
      if (csi >= 0 && /^[0-9;:]*$/.test(line.slice(csi + 2, end - 1))) {
        end = csi;
        continue;
      }
    }
    if (line.endsWith("\x07", end)) {
      const osc = line.lastIndexOf(`${ESC}]8;`, end - 1);
      if (osc >= 0 && !line.slice(osc + 1, end - 1).includes(ESC)) {
        end = osc;
        continue;
      }
    }
    break;
  }
  let start = end;
  while (start > 0 && line.charCodeAt(start - 1) === 32) start--;
  return start < end ? { start, end } : undefined;
};

// Whether a space written after `head` would show: a background, inverse, underline or strikethrough is on.
const marksSpaces = (head: string): boolean => {
  let bg = false,
    inverse = false,
    underline = false,
    strike = false;
  for (const match of head.matchAll(/\x1b\[([0-9;:]*)m/g)) {
    const params = match[1] ?? "";
    if (params.includes(":")) return true; // extended underline styles; keep the line as it is
    const codes = params === "" ? [0] : params.split(";").map(Number);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === undefined) continue;
      if (code === 0) bg = inverse = underline = strike = false;
      else if (code === 38) i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
      else if (code === 48) {
        bg = true;
        i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
      } else if (code === 58) i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
      else if (code === 49) bg = false;
      else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) bg = true;
      else if (code === 7) inverse = true;
      else if (code === 27) inverse = false;
      else if (code === 4 || code === 21) underline = true;
      else if (code === 24) underline = false;
      else if (code === 9) strike = true;
      else if (code === 29) strike = false;
    }
  }
  return bg || inverse || underline || strike;
};

// Image protocols (kitty graphics, iTerm2) carry their payload in escape sequences; leave those lines alone.
const isImage = (line: string) => line.includes(`${ESC}_G`) || line.includes(`${ESC}]1337;`);

export const trimLine = (line: string): string => {
  if (!line.includes(" ") || isImage(line)) return line;
  const tail = trailingSpaces(line);
  if (!tail) return line;
  const head = line.slice(0, tail.start);
  return marksSpaces(head) ? line : head + line.slice(tail.end);
};

// Frames and their line arrays are immutable. Retain only the preceding frame and its changed-line results.
export function createTrimmer(): (lines: readonly string[]) => string[] {
  let previousInput: readonly string[] | undefined;
  let previousOutput: string[] | undefined;
  let previousChanged = new Map<string, string>();
  return lines => {
    if (lines === previousInput) return previousOutput!;
    const changed = new Map<string, string>();
    const output = new Array<string>(lines.length);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (previousInput && line === previousInput[i]) {
        output[i] = previousOutput![i]!;
      } else {
        output[i] = changed.get(line) ?? previousChanged.get(line) ?? trimLine(line);
        changed.set(line, output[i]!);
      }
    }
    previousInput = lines;
    previousOutput = output;
    previousChanged = changed;
    return output;
  };
}
