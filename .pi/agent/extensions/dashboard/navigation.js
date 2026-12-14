const { compare } = new Intl.Collator(undefined, { numeric: true });

/** @param {string} path */
export function fileInfo(path) {
  const slash = path.lastIndexOf("/");
  return { name: path.slice(slash + 1), dir: path.slice(0, slash + 1) };
}

/** @typedef {{folders: Map<string, Directory>, files: {path: string, name: string}[]}} Tree */
/** @typedef {Tree & {name: string, path: string}} Directory */

/** @param {string[]} paths @returns {Tree} */
export function fileTree(paths) {
  /** @type {Tree} */
  const root = { folders: new Map(), files: [] };
  for (const path of [...paths].sort(compare)) {
    const { dir, name } = fileInfo(path);
    let node = root,
      prefix = "";
    for (const part of dir.split("/").slice(0, -1)) {
      prefix += `${part}/`;
      const folder = node.folders.get(part) ?? { name: part, path: prefix, folders: new Map(), files: [] };
      node.folders.set(part, folder);
      node = folder;
    }
    node.files.push({ path, name });
  }
  return root;
}

/** @param {string} text @param {string} term */
function match(text, term) {
  const at = text.indexOf(term);
  if (at >= 0) return 80 + (text === term ? 60 : at === 0 ? 30 : /[\W_]/.test(text[at - 1]) ? 15 : 0) - Math.min(at, 40);
  let end = -1,
    start = -1,
    score = 0;
  for (const char of term) {
    const next = text.indexOf(char, end + 1);
    if (next < 0) return -Infinity;
    if (start < 0) start = next;
    else if (next === end + 1) score += 4;
    if (next === 0 || /[\W_]/.test(text[next - 1])) score += 6;
    end = next;
  }
  return Math.max(0, Math.min(50, 30 + score - start - (end - start + 1 - term.length)));
}

/** @param {string[]} paths @param {string} query @param {string | null} [current] */
export function findFiles(paths, query, current) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [...paths].sort((a, b) => Number(b === current) - Number(a === current) || compare(a, b));
  return paths
    .map(path => {
      const lower = path.toLowerCase(),
        name = fileInfo(lower).name;
      const score = terms.reduce((sum, term) => sum + Math.max(match(name, term) + 55, match(lower, term)), 0);
      return { path, score };
    })
    .filter(x => x.score !== -Infinity)
    .sort((a, b) => b.score - a.score || compare(a.path, b.path))
    .map(x => x.path);
}
