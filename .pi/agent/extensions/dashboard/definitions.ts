// Search-based symbol definitions: per-language line templates for `git grep -E`, and ranking of its output.
// Templates use only syntax that means the same in POSIX ERE and JavaScript: literal characters go in brackets
// (`[(]`, `[.]`, `[$]`), whitespace is a space or tab, and there are no `\s`, `\w`, `\b`, or lookarounds. The same
// strings therefore drive Git's search and the per-file recheck here.
import { extname } from "node:path";

export type Strength = "definition" | "assignment";
type Template = { readonly strength: Strength; readonly pattern: (name: string) => string };
export type Language = {
  readonly id: string;
  readonly extensions: readonly string[];
  /** Line comment and block comment continuation markers. */
  readonly comments: readonly string[];
  readonly templates: readonly Template[];
  /** Lines a template matches that are statements, not declarations (`return foo(`). */
  readonly reject?: RegExp;
};
export type Definition = {
  path: string;
  line: number;
  text: string;
  comment?: string[];
  inReview: boolean;
  language: string;
};
export type DefinitionResult = { symbol: string; definitions: Definition[]; truncated: boolean; unavailable?: string };
export type GrepLine = { path: string; line: number; text: string };

const ws = "[ \t]";
const s0 = `${ws}*`;
const s1 = `${ws}+`;
const end = "([^A-Za-z0-9_$]|$)";
const words = (list: string) => `((${list})${s1})*`;
const def = (pattern: Template["pattern"]): Template => ({ strength: "definition", pattern });
const assign = (pattern: Template["pattern"]): Template => ({ strength: "assignment", pattern });
const cComments = ["//", "/*", "* ", "*/"];

const jsPrefix = `^${s0}(export${s1})?(default${s1})?(declare${s1})?`;
const jsMembers = "public|private|protected|static|readonly|abstract|override|async|get|set|declare|accessor";
const javaModifiers = words(
  "public|protected|private|static|abstract|final|sealed|non-sealed|strictfp|synchronized|native|default|transient|volatile",
);
const javaType = "[A-Za-z_$][A-Za-z0-9_$.]*(<[^>]*>)?([[]])*";
const kotlinModifiers = words(
  "public|private|protected|internal|open|abstract|override|final|inline|suspend|operator|infix|tailrec|external|data|sealed|enum|annotation|inner|value|companion|const|lateinit|actual|expect",
);
const scalaModifiers = `((private|protected)([[][A-Za-z0-9_.]*])?${s1}|(override|final|implicit|lazy|sealed|abstract|case|inline|transparent|open|opaque)${s1})*`;
const swiftModifiers = `(@[A-Za-z]+(${s0}[(][^)]*[)])?${s1})*((public|private|fileprivate|internal|open|static|class|final|override|mutating|nonmutating|convenience|required|lazy|weak|unowned|dynamic|indirect|nonisolated|package)(${s0}[(]set[)])?${s1})*`;
const rustVisibility = `(pub([(][^)]*[)])?${s1})?`;

export const languages: readonly Language[] = [
  {
    id: "python",
    extensions: [".py", ".pyi"],
    comments: ["#"],
    templates: [
      def(n => `^${s0}(async${s1})?def${s1}${n}${s0}[([]`),
      def(n => `^${s0}class${s1}${n}${end}`),
      def(n => `^${s0}type${s1}${n}${s0}[=[]`),
      assign(n => `^${s0}${n}${s0}(:|=([^=]|$))`),
    ],
  },
  {
    id: "typescript",
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    comments: cComments,
    templates: [
      def(n => `${jsPrefix}(async${s1})?function${s0}[*]?${s0}${n}${s0}[(<]`),
      def(n => `${jsPrefix}(abstract${s1})?class${s1}${n}${end}`),
      def(n => `${jsPrefix}(interface|type|enum|const${s1}enum|namespace|module)${s1}${n}${end}`),
      def(n => `${jsPrefix}(const|let|var)${s1}${n}${s0}([=:;,]|$)`),
      def(n => `^${s1}${words(jsMembers)}[*]?${n}${s0}(<[^>]*>)?${s0}[(][^()]*[)]${s0}(:[^=;{}]*)?[{]`),
      def(n => `^${s1}((${jsMembers})${s1})+[*]?${n}${s0}(<[^>]*>)?${s0}[(]`),
      assign(n => `^${s1}${words("public|private|protected|static|readonly|declare|override")}${n}${s0}[?!]?${s0}(:|=([^=>]|$))`),
    ],
  },
  {
    id: "java",
    extensions: [".java"],
    comments: cComments,
    reject: /^\s*(return|throw|new|else|case|yield|await|assert|package|import)\b/,
    templates: [
      def(n => `^${s0}${javaModifiers}(class|interface|enum|record|@interface)${s1}${n}${end}`),
      def(n => `^${s0}${javaModifiers}(<[^>]*>${s0})?${javaType}${s1}${n}${s0}[(]`),
      assign(n => `^${s0}${javaModifiers}${javaType}${s1}${n}${s0}(=([^=]|$)|;)`),
    ],
  },
  {
    id: "kotlin",
    extensions: [".kt", ".kts"],
    comments: cComments,
    templates: [
      def(
        n => `^${s0}${kotlinModifiers}(fun|class|interface|object|typealias|val|var)${s1}(<[^>]*>${s0})?([A-Za-z0-9_<>?]+[.])?${n}${end}`,
      ),
      def(n => `^${s0}${kotlinModifiers}fun${s1}interface${s1}${n}${end}`),
    ],
  },
  {
    id: "scala",
    extensions: [".scala", ".sc"],
    comments: cComments,
    templates: [def(n => `^${s0}${scalaModifiers}(def|val|var|class|object|trait|type|enum|given)${s1}${n}${end}`)],
  },
  {
    id: "go",
    extensions: [".go"],
    comments: cComments,
    templates: [
      def(n => `^func${s1}${n}${s0}[([]`),
      def(n => `^func${s0}[(][^)]*[)]${s0}${n}${s0}[([]`),
      def(n => `^${s0}(type|var|const)${s1}${n}${end}`),
      def(n => `^${s1}${n}${s1}(struct|interface)${end}`),
      assign(n => `^${s1}${n}(${s1}[^=]*)?${s0}=([^=]|$)`),
    ],
  },
  {
    id: "rust",
    extensions: [".rs"],
    comments: cComments,
    templates: [
      def(n => `^${s0}${rustVisibility}((default|const|async|unsafe|extern(${s1}"[^"]*")?)${s1})*fn${s1}${n}${s0}[(<]`),
      def(n => `^${s0}${rustVisibility}(unsafe${s1})?(struct|enum|trait|type|union|mod)${s1}${n}${end}`),
      def(n => `^${s0}${rustVisibility}(const|static)${s1}(mut${s1})?${n}${s0}:`),
      def(n => `^${s0}macro_rules!${s0}${n}${end}`),
    ],
  },
  {
    id: "c",
    extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx", ".ipp", ".m", ".mm"],
    comments: cComments,
    reject: /^\s*(return|else|case|new|delete|throw|goto|co_return|co_yield|sizeof)\b/,
    templates: [
      def(n => `^${s0}#${s0}define${s1}${n}${end}`),
      def(
        n =>
          `^${s0}(template${s0}<[^>]*>${s0})?(typedef${s1})?(struct|union|enum|class|namespace)(${s1}(class|struct))?${s1}${n}${s0}([{:;]|$)`,
      ),
      def(n => `^${s0}using${s1}${n}${s0}=`),
      def(n => `^([A-Za-z_][A-Za-z0-9_:<>,*& \t]*[ \t*&:])?${n}${s0}[(]`),
      def(n => `^${s1}${words("virtual|static|inline|explicit|constexpr|friend")}[A-Za-z_][A-Za-z0-9_:<>,*&]*${s1}[*&]*${n}${s0}[(]`),
      assign(n => `^${s0}[}]${s0}${n}${s0};`),
    ],
  },
  {
    id: "ruby",
    extensions: [".rb", ".rake", ".gemspec"],
    comments: ["#"],
    templates: [
      def(n => `^${s0}def${s1}(self[.])?${n}${end}`),
      def(n => `^${s0}(class|module)${s1}([A-Za-z0-9_]+::)*${n}${end}`),
      assign(n => `^${s0}${n}${s0}=([^=~>]|$)`),
      assign(n => `^${s0}attr_(reader|writer|accessor)${s1}.*:${n}${end}`),
    ],
  },
  {
    id: "swift",
    extensions: [".swift"],
    comments: cComments,
    templates: [
      def(n => `^${s0}${swiftModifiers}(func|class|struct|enum|protocol|typealias|actor|let|var|associatedtype)${s1}${n}${end}`),
      assign(n => `^${s0}case${s1}${n}${end}`),
    ],
  },
  {
    id: "lua",
    extensions: [".lua"],
    comments: ["--"],
    templates: [
      def(n => `^${s0}(local${s1})?function${s1}([A-Za-z0-9_]+[.:])*${n}${s0}[(]`),
      def(n => `^${s0}(local${s1})?([A-Za-z0-9_]+[.])*${n}${s0}=${s0}function${end}`),
      assign(n => `^${s0}(local${s1})?([A-Za-z0-9_]+[.])*${n}${s0}=([^=]|$)`),
    ],
  },
  {
    id: "shell",
    extensions: [".sh", ".bash", ".zsh", ".ksh"],
    comments: ["#"],
    templates: [
      def(n => `^${s0}function${s1}${n}${end}`),
      def(n => `^${s0}${n}${s0}[(]${s0}[)]`),
      assign(n => `^${s0}((export|local|readonly|declare|typeset)(${s1}-[A-Za-z]+)*${s1})?${n}=`),
    ],
  },
];

const byExtension = new Map(languages.flatMap(language => language.extensions.map(ext => [ext, language] as const)));
export const languageFor = (path: string) => byExtension.get(extname(path).toLowerCase());

const symbolPattern = /^[\p{L}_$][\p{L}\p{M}\p{Nd}_$]{0,127}$/u;
/** A symbol is one identifier: Unicode letters, digits, `_`, and `$`, not starting with a digit, up to 128 characters. */
export const validSymbol = (value: unknown): value is string => typeof value === "string" && symbolPattern.test(value);
// `$` is the only character a valid symbol can contain that either regex dialect treats specially.
export const escapeSymbol = (symbol: string) => symbol.replaceAll("$", "[$]");

/**
 * `git grep -E` pattern arguments for one symbol: lines containing the name, and one alternation of templates per
 * language. Git evaluates `--and` left to right, so the costly alternations only run on lines that mention the name.
 */
export function grepExpression(symbol: string) {
  const name = escapeSymbol(symbol);
  const alternations = languages.map(language => language.templates.map(t => `(${t.pattern(name)})`).join("|"));
  return ["-e", name, "--and", "(", ...alternations.flatMap(pattern => ["-e", pattern]), ")"];
}
export const pathspecs = languages.flatMap(language => language.extensions.map(ext => `*${ext}`));

/** Parse `git grep -n -z` output, with or without context lines: `path\0line\0text\n` records and `--` separators. */
export function parseGrep(output: string, prefix = ""): GrepLine[] {
  const lines: GrepLine[] = [];
  let at = 0;
  while (at < output.length) {
    if (output.startsWith("--\n", at)) {
      at += 3;
      continue;
    }
    const pathEnd = output.indexOf("\0", at);
    const lineEnd = pathEnd < 0 ? -1 : output.indexOf("\0", pathEnd + 1);
    if (lineEnd < 0) break;
    const textEnd = output.indexOf("\n", lineEnd + 1);
    const path = output.slice(at, pathEnd);
    const line = Number(output.slice(pathEnd + 1, lineEnd));
    const text = output.slice(lineEnd + 1, textEnd < 0 ? output.length : textEnd).replace(/\r$/, "");
    at = textEnd < 0 ? output.length : textEnd + 1;
    if (Number.isSafeInteger(line) && line > 0 && path.startsWith(prefix)) lines.push({ path: path.slice(prefix.length), line, text });
  }
  return lines;
}

const compiled = new Map<string, readonly { strength: Strength; regex: RegExp }[]>();
function matchers(language: Language, symbol: string) {
  const key = `${language.id}\0${symbol}`;
  let list = compiled.get(key);
  if (!list) {
    const name = escapeSymbol(symbol);
    list = language.templates.map(t => ({ strength: t.strength, regex: new RegExp(t.pattern(name)) }));
    if (compiled.size > 256) compiled.clear();
    compiled.set(key, list);
  }
  return list;
}

const isComment = (language: Language, trimmed: string) => trimmed === "*" || language.comments.some(marker => trimmed.startsWith(marker));
/** How a line defines `symbol` in `language`, or undefined when it doesn't. Comment lines never define anything. */
export function classify(language: Language, symbol: string, text: string): Strength | undefined {
  if (isComment(language, text.trim()) || language.reject?.test(text)) return undefined;
  const hits = matchers(language, symbol).filter(m => m.regex.test(text));
  return hits.some(m => m.strength === "definition") ? "definition" : hits[0]?.strength;
}

const attribute = /^\s*(@|#\[|\[\[)/;
const commentAbove = (language: Language, lines: Map<number, string> | undefined, line: number) => {
  const found: string[] = [];
  for (let n = line - 1; n > 0 && found.length < 6; n--) {
    const text = lines?.get(n);
    if (text === undefined) break;
    const trimmed = text.trim();
    // Bare delimiters such as `/**` and `*/` continue the comment without adding a line.
    if (isComment(language, trimmed)) {
      if (/[\p{L}\p{N}]/u.test(trimmed)) found.unshift(trimmed.slice(0, 200));
    } else if (!attribute.test(text) || found.length) break;
  }
  return found.length ? found : undefined;
};

const directories = (path: string) => path.split("/").slice(0, -1);
/** Directory steps between two files: 0 for the same folder. */
export function pathDistance(a: string, b: string) {
  const x = directories(a),
    y = directories(b);
  let common = 0;
  while (common < x.length && common < y.length && x[common] === y[common]) common++;
  return x.length - common + (y.length - common);
}

const lineLimit = 2000;
const textLimit = 300;
/**
 * Definitions of `symbol` among grep output lines, best first: the clicked file's language, keyword definitions over
 * assignments, the clicked file, files changed in the review, nearby folders, then path and line. Within a language,
 * assignment-style matches are only kept when it has no keyword definition. Lines over 2,000 characters (minified or
 * generated code) are skipped.
 */
export function rankDefinitions(
  lines: readonly GrepLine[],
  symbol: string,
  from: string,
  changed: ReadonlySet<string>,
  limit = 50,
): Omit<DefinitionResult, "symbol"> {
  const byPath = new Map<string, Map<number, string>>();
  for (const { path, line, text } of lines) {
    const file = byPath.get(path) ?? new Map<number, string>();
    file.set(line, text);
    byPath.set(path, file);
  }
  const home = languageFor(from);
  const found: (GrepLine & { language: Language; strength: Strength })[] = [];
  for (const [path, file] of byPath) {
    const language = languageFor(path);
    if (!language) continue;
    for (const [line, text] of file) {
      if (text.length > lineLimit) continue;
      const strength = classify(language, symbol, text);
      if (strength) found.push({ path, line, text, language, strength });
    }
  }
  const defined = new Set(found.filter(d => d.strength === "definition").map(d => d.language.id));
  const kept = found.filter(d => d.strength === "definition" || !defined.has(d.language.id));
  const key = (d: (typeof kept)[number]) =>
    [
      Number(d.language !== home),
      Number(d.strength !== "definition"),
      Number(d.path !== from),
      Number(!changed.has(d.path)),
      pathDistance(d.path, from),
    ] as const;
  kept.sort((a, b) => {
    const ka = key(a),
      kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line;
  });
  return {
    definitions: kept.slice(0, limit).map(d => {
      const comment = commentAbove(d.language, byPath.get(d.path), d.line);
      return {
        path: d.path,
        line: d.line,
        text: d.text.slice(0, textLimit),
        ...(comment && { comment }),
        inReview: changed.has(d.path),
        language: d.language.id,
      };
    }),
    truncated: kept.length > limit,
  };
}
