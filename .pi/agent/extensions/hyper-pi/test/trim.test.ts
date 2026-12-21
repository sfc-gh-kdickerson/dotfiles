import assert from "node:assert/strict";
import test from "node:test";
import { createTrimmer, trimLine } from "../trim.ts";

const reset = "\x1b[0m\x1b]8;;\x07";
const fixtures = [
  "",
  "   ",
  "a b",
  "x   ",
  `\x1b[38;2;1;2;3mhi\x1b[39m    ${reset}`,
  `\x1b[48;5;10mx\x1b[49m   `,
  `\x1b[38;2;48;0;0mx  `,
  "\x1b_Ga=T;AAAA\x1b\\   ",
  "\x1b]1337;File=AAAA\x07   ",
  `\x1b]8;;https://example.invalid\x07label   ${reset}`,
  ...["\x1b[48;2;1;2;3m", "\x1b[41m", "\x1b[7m", "\x1b[4m", "\x1b[9m", "\x1b[4:3m"].map(on => `${on}x    ${reset}`),
];

test("trims plain trailing spaces while preserving escapes, visible spaces, and images", () => {
  assert.equal(trimLine(`\x1b[38;2;1;2;3mhi\x1b[39m    ${reset}`), `\x1b[38;2;1;2;3mhi\x1b[39m${reset}`);
  assert.equal(trimLine("      "), "");
  assert.equal(trimLine("a b"), "a b");
  for (const on of ["\x1b[48;2;1;2;3m", "\x1b[41m", "\x1b[7m", "\x1b[4m", "\x1b[9m", "\x1b[4:3m"]) {
    const line = `${on}x    ${reset}`;
    assert.equal(trimLine(line), line, JSON.stringify(on));
  }
  assert.equal(trimLine("\x1b[48;5;10mx\x1b[49m   "), "\x1b[48;5;10mx\x1b[49m");
  assert.equal(trimLine("\x1b[38;2;48;0;0mx  "), "\x1b[38;2;48;0;0mx");
  for (const line of ["\x1b_Ga=T;AAAA\x1b\\   ", "\x1b]1337;File=AAAA\x07   "]) assert.equal(trimLine(line), line);
});

test("indexed trimming matches pure trimming across edits, insertions, shifts, and immutable array reuse", () => {
  const trim = createTrimmer();
  let seed = 0x51a97;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  let lines = fixtures.slice();
  for (let frame = 0; frame < 2000; frame++) {
    const before = lines.slice();
    const output = trim(lines);
    assert.deepEqual(output, lines.map(trimLine), `frame ${frame}`);
    assert.strictEqual(trim(lines), output, "the same immutable input reuses its output array");
    assert.deepEqual(lines, before, "input is not mutated");
    const next = lines.slice();
    switch (random(5)) {
      case 0:
        next.push(fixtures[random(fixtures.length)]!);
        break;
      case 1:
        next.splice(random(next.length + 1), random(4), fixtures[random(fixtures.length)]!);
        break;
      case 2:
        if (next.length) next[random(next.length)] = fixtures[random(fixtures.length)]!;
        break;
      case 3:
        next.reverse();
        break;
      case 4:
        if (next.length > 100) next.length = 10;
        break;
    }
    lines = next;
  }
  assert.deepEqual(trim([]), []);
  assert.deepEqual(trim(fixtures), fixtures.map(trimLine));
});

test("duplicate blank results, indexed reuse, and separate trimmers remain independent", () => {
  const trim = createTrimmer();
  const first = ["   ", "x  ", "   "];
  const output = trim(first);
  assert.deepEqual(output, ["", "x", ""]);
  const copied = trim([...first]);
  assert.notStrictEqual(copied, output);
  assert.deepEqual(copied, output);
  assert.deepEqual(trim(["x  ", "   ", "x  "]), ["x", "", "x"]);
  assert.deepEqual(createTrimmer()(["other   "]), ["other"]);
  assert.deepEqual(trim(first), output);
});
