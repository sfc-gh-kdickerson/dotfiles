import assert from "node:assert/strict";
import test from "node:test";
import { trimLine } from "../agent/extensions/hyper-pi/trim.ts";

const RESET = "\x1b[0m\x1b]8;;\x07";

test("drops plain trailing spaces and keeps the escapes after them", () => {
  assert.equal(trimLine(`\x1b[38;2;1;2;3mhi\x1b[39m    ${RESET}`), `\x1b[38;2;1;2;3mhi\x1b[39m${RESET}`);
  assert.equal(trimLine("      "), "");
  assert.equal(trimLine("a b"), "a b");
});

test("keeps spaces that show: background, inverse, underline, strikethrough", () => {
  for (const on of ["\x1b[48;2;1;2;3m", "\x1b[41m", "\x1b[7m", "\x1b[4m", "\x1b[9m", "\x1b[4:3m"]) {
    const line = `${on}x    ${RESET}`;
    assert.equal(trimLine(line), line, JSON.stringify(on));
  }
});

test("trims once the background is turned off", () => {
  assert.equal(trimLine(`\x1b[48;5;10mx\x1b[49m   `), `\x1b[48;5;10mx\x1b[49m`);
  assert.equal(trimLine(`\x1b[38;2;48;0;0mx  `), `\x1b[38;2;48;0;0mx`);
});

test("leaves image lines alone", () => {
  const kitty = "\x1b_Ga=T;AAAA\x1b\\   ";
  assert.equal(trimLine(kitty), kitty);
});
