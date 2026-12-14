import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  classify,
  grepExpression,
  languageFor,
  languages,
  parseGrep,
  pathDistance,
  rankDefinitions,
  validSymbol,
  type Strength,
} from "../definitions.ts";

type Case = [line: string, expected: Strength | undefined];
// Each language: lines that define `foo` (or `Foo`), and lines that only use it, mention it in a comment, or define a
// longer name containing it.
const cases: Record<string, { file: string; symbol: string; lines: Case[] }> = {
  python: {
    file: "m.py",
    symbol: "foo",
    lines: [
      ["def foo(x):", "definition"],
      ["    async def foo(self):", "definition"],
      ["class foo(Base):", "definition"],
      ["class foo:", "definition"],
      ["type foo = int", "definition"],
      ["foo = 1", "assignment"],
      ["    foo: int = 3", "assignment"],
      ["foo == 1", undefined],
      ["# def foo(x):", undefined],
      ["def foobar(x):", undefined],
      ["def barfoo(x):", undefined],
      ["    return foo(x)", undefined],
    ],
  },
  typescript: {
    file: "m.ts",
    symbol: "foo",
    lines: [
      ["export function foo(a: number) {", "definition"],
      ["export default async function* foo() {", "definition"],
      ["function foo<T>(value: T) {", "definition"],
      ["export class foo extends Base {", "definition"],
      ["export abstract class foo {", "definition"],
      ["interface foo {", "definition"],
      ["export type foo<T> = T[];", "definition"],
      ["export const enum foo {", "definition"],
      ["declare namespace foo {", "definition"],
      ["export const foo = () => 1;", "definition"],
      ["  let foo: string;", "definition"],
      ["  foo(a: string): void {", "definition"],
      ["  private static async foo(", "definition"],
      ["  get foo() {", "definition"],
      ["  foo: number;", "assignment"],
      ["  readonly foo = 3;", "assignment"],
      ["foo();", undefined],
      ["  foo(() => {", undefined],
      ["  if (foo) {", undefined],
      ["// export function foo() {", undefined],
      [" * function foo() {", undefined],
      ["export function foobar() {", undefined],
      ["const foo2 = 1;", undefined],
      ["  foo === bar;", undefined],
    ],
  },
  java: {
    file: "M.java",
    symbol: "foo",
    lines: [
      ["public final class foo {", "definition"],
      ["record foo(int x) {}", "definition"],
      ["  public static List<String> foo(int a) {", "definition"],
      ["  private int[] foo(", "definition"],
      ["  private final int foo = 3;", "assignment"],
      ["    return foo(x);", undefined],
      ["    throw new foo(x);", undefined],
      ["    foo(x);", undefined],
      ["  public void foobar() {", undefined],
    ],
  },
  kotlin: {
    file: "m.kt",
    symbol: "foo",
    lines: [
      ["fun foo(x: Int) = x", "definition"],
      ["suspend fun <T> List<T>.foo(): T {", "definition"],
      ["data class foo(val x: Int)", "definition"],
      ["private val foo = 3", "definition"],
      ["fun interface foo {", "definition"],
      ["  foo(3)", undefined],
      ["fun foobar() {}", undefined],
    ],
  },
  scala: {
    file: "m.scala",
    symbol: "foo",
    lines: [
      ["  def foo(x: Int): Int = x", "definition"],
      ["case class foo(x: Int)", "definition"],
      ["private[pkg] lazy val foo = 1", "definition"],
      ["object foo {", "definition"],
      ["sealed trait foo", "definition"],
      ["  type foo = Int", "definition"],
      ["  foo(1)", undefined],
      ["  def foo_bar = 1", undefined],
    ],
  },
  go: {
    file: "m.go",
    symbol: "Foo",
    lines: [
      ["func Foo(x int) int {", "definition"],
      ["func (s *Server) Foo(ctx context.Context) error {", "definition"],
      ["func Foo[T any](x T) {", "definition"],
      ["type Foo struct {", "definition"],
      ["var Foo = 3", "definition"],
      ["\tFoo struct {", "definition"],
      ["\tFoo = 3", "assignment"],
      ["\tx := Foo(3)", undefined],
      ["// func Foo() {", undefined],
      ["func FooBar() {", undefined],
    ],
  },
  rust: {
    file: "m.rs",
    symbol: "foo",
    lines: [
      ["pub fn foo(x: u32) -> u32 {", "definition"],
      ["pub(crate) async unsafe fn foo<T>() {", "definition"],
      ['extern "C" fn foo() {', "definition"],
      ["struct foo {", "definition"],
      ["pub enum foo {", "definition"],
      ["mod foo;", "definition"],
      ["pub static mut foo: u32 = 0;", "definition"],
      ["macro_rules! foo {", "definition"],
      ["    foo(3);", undefined],
      ["fn foo_bar() {}", undefined],
    ],
  },
  c: {
    file: "m.cc",
    symbol: "foo",
    lines: [
      ["#define foo(x) ((x) + 1)", "definition"],
      ["struct foo {", "definition"],
      ["typedef struct foo {", "definition"],
      ["struct foo *make(void);", undefined],
      ["enum class foo : int {", "definition"],
      ["namespace foo {", "definition"],
      ["using foo = int;", "definition"],
      ["static int foo(int x) {", "definition"],
      ["void Widget::foo(int x) {", "definition"],
      ["foo(int x)", "definition"],
      ["  virtual void foo(int x) = 0;", "definition"],
      ["} foo;", "assignment"],
      ["  return foo(x);", undefined],
      ["  x = foo(3);", undefined],
      ["// void foo(int x) {", undefined],
      ["int foobar(int x) {", undefined],
    ],
  },
  ruby: {
    file: "m.rb",
    symbol: "foo",
    lines: [
      ["  def foo(x)", "definition"],
      ["  def self.foo", "definition"],
      ["  def foo?", "definition"],
      ["class foo < Base", "definition"],
      ["module Outer::foo", "definition"],
      ["foo = 3", "assignment"],
      ["  attr_reader :bar, :foo", "assignment"],
      ["  foo == 3", undefined],
      ["# def foo", undefined],
      ["  def foobar", undefined],
    ],
  },
  swift: {
    file: "m.swift",
    symbol: "foo",
    lines: [
      ["func foo(x: Int) -> Int {", "definition"],
      ["@MainActor public static func foo() {", "definition"],
      ["final class foo: Base {", "definition"],
      ["private(set) var foo = 0", "definition"],
      ["  case foo", "assignment"],
      ["  foo(x: 1)", undefined],
      ["func foobar() {}", undefined],
    ],
  },
  lua: {
    file: "m.lua",
    symbol: "foo",
    lines: [
      ["local function foo(x)", "definition"],
      ["function M.foo(x)", "definition"],
      ["function M:foo()", "definition"],
      ["M.foo = function(x)", "definition"],
      ["local foo = 3", "assignment"],
      ["-- function foo()", undefined],
      ["  foo(3)", undefined],
      ["if foo == 3 then", undefined],
    ],
  },
  shell: {
    file: "m.sh",
    symbol: "foo",
    lines: [
      ["function foo {", "definition"],
      ["function foo() {", "definition"],
      ["foo() {", "definition"],
      ["export foo=1", "assignment"],
      ["local -r foo=2", "assignment"],
      ["foo", undefined],
      ["# foo() {", undefined],
      ["foobar() {", undefined],
    ],
  },
};

test("each language's templates tell definitions from uses, comments, and longer names", () => {
  assert.deepEqual(new Set(Object.keys(cases)), new Set(languages.map(language => language.id)));
  for (const [id, { file, symbol, lines }] of Object.entries(cases)) {
    const language = languageFor(file);
    assert.equal(language?.id, id);
    for (const [line, expected] of lines) assert.equal(classify(language!, symbol, line), expected, `${id}: ${line}`);
  }
});

test("names with $ are escaped, and the templates only use syntax shared by POSIX ERE and JavaScript", () => {
  const ts = languageFor("x.ts")!;
  assert.equal(classify(ts, "$el", "const $el = 1;"), "definition");
  assert.equal(classify(ts, "$el", "const xel = 1;"), undefined);
  assert.equal(classify(ts, "el", "const $el = 1;"), undefined);
  assert.equal(classify(ts, "naïve", "export function naïve() {"), "definition");
  const expression = grepExpression("$el");
  assert.deepEqual(expression.slice(0, 4), ["-e", "[$]el", "--and", "("]);
  assert.equal(expression.at(-1), ")");
  for (const pattern of expression.filter((_, i) => expression[i - 1] === "-e")) {
    assert.doesNotMatch(pattern, /\\[sSwWbBd]|\(\?|\[\[[=.:]|\[[^\]]*\\/, pattern);
    assert.doesNotThrow(() => new RegExp(pattern));
  }
});

test("validates symbols as single identifiers", () => {
  for (const ok of ["foo", "_private", "$el", "Foo2", "naïve", "日本語", "x".repeat(128)]) assert.ok(validSymbol(ok), ok);
  for (const bad of ["", "1abc", "a.b", "a*", "x|y", "(", "-e", "--all", "a b", "foo\n", "a\0", "[$]", "x".repeat(129), 42, null])
    assert.equal(validSymbol(bad), false, String(bad));
});

test("Git's extended regexes match every line the JavaScript recheck accepts", async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "pi-definitions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["-C", root, "init", "-q"]);
  for (const { file, lines } of Object.values(cases)) await writeFile(join(root, file), lines.map(([line]) => line).join("\n") + "\n");
  execFileSync("git", ["-C", root, "add", "."]);
  for (const { file, symbol, lines } of Object.values(cases)) {
    let output = "";
    try {
      output = execFileSync("git", ["-C", root, "grep", "-n", "-z", "-E", ...grepExpression(symbol), "--", file], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
      });
    } catch (error) {
      assert.equal((error as { status?: number }).status, 1, String(error));
    }
    const matched = new Set(parseGrep(output).map(line => line.text));
    for (const [line, expected] of lines) if (expected) assert.ok(matched.has(line), `${file}: git grep missed ${line}`);
  }
});

test("parses grep output with tree prefixes, context separators, and newlines in paths", () => {
  const output = [
    "abc:a.ts\x001\x00// doc\n",
    "abc:a.ts\x002\x00export const x = 1;\r\n",
    "--\n",
    "abc:odd\nname.ts\x007\x00let x;\n",
  ].join("");
  assert.deepEqual(parseGrep(output, "abc:"), [
    { path: "a.ts", line: 1, text: "// doc" },
    { path: "a.ts", line: 2, text: "export const x = 1;" },
    { path: "odd\nname.ts", line: 7, text: "let x;" },
  ]);
  assert.equal(pathDistance("a/b/c.ts", "a/b/d.ts"), 0);
  assert.equal(pathDistance("a/b/c.ts", "a/x/d.ts"), 2);
  assert.equal(pathDistance("c.ts", "a/b/d.ts"), 2);
});

test("ranks by language, keyword over assignment, clicked file, review, and folder; keeps comments above", () => {
  const lines = [
    { path: "z/far/other.ts", line: 1, text: "export function foo() {}" },
    { path: "src/near.ts", line: 4, text: "export function foo() {}" },
    { path: "lib/changed.ts", line: 9, text: "export function foo() {}" },
    { path: "src/here.ts", line: 1, text: "/** Adds one. */" },
    { path: "src/here.ts", line: 2, text: "@decorator()" },
    { path: "src/here.ts", line: 3, text: "export function foo() {}" },
    { path: "src/here.ts", line: 12, text: "  foo: 3," },
    { path: "tools/foo.py", line: 2, text: "def foo():" },
    { path: "tools/assign.py", line: 1, text: "foo = 1" },
    { path: "src/min.js", line: 1, text: `function foo(){${"x;".repeat(1500)}}` },
  ];
  const { definitions, truncated } = rankDefinitions(lines, "foo", "src/here.ts", new Set(["lib/changed.ts"]));
  assert.deepEqual(
    definitions.map(d => `${d.path}:${d.line}`),
    ["src/here.ts:3", "lib/changed.ts:9", "src/near.ts:4", "z/far/other.ts:1", "tools/foo.py:2"],
  );
  assert.deepEqual(definitions[0]!.comment, ["/** Adds one. */"]);
  assert.deepEqual(
    definitions.map(d => [d.inReview, d.language]),
    [
      [false, "typescript"],
      [true, "typescript"],
      [false, "typescript"],
      [false, "typescript"],
      [false, "python"],
    ],
  );
  assert.equal(truncated, false);
  // Without a keyword definition in the language, assignments are the candidates.
  assert.deepEqual(
    rankDefinitions(lines.slice(8, 9), "foo", "x.py", new Set()).definitions.map(d => d.path),
    ["tools/assign.py"],
  );
  const many = Array.from({ length: 60 }, (_, i) => ({ path: `f${i}.ts`, line: 1, text: "const foo = 1;" }));
  const capped = rankDefinitions(many, "foo", "f0.ts", new Set());
  assert.equal(capped.definitions.length, 50);
  assert.equal(capped.truncated, true);
});
