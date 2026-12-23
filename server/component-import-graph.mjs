// Follows relative `.astro` imports between a site's files, to stop an insert from putting a
// component inside itself (Anglesite/Anglesite#2625). If `A.astro` gets a node that uses
// `<B />`, and `B.astro` already uses `<A />` (directly or through other components), A then
// renders B, which renders A, without end. Only relative specifiers are followed: an alias or
// package specifier can't be resolved without the project's build config.

import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parseImports } from "./frontmatter-imports.mjs";

const FRONTMATTER_RE = /^(---\r?\n)([\s\S]*?)(\r?\n---)/;

// More files than a site's components should ever need; a walk past this stops and allows the
// insert rather than block an edit on a site too large to check.
const MAX_FILES = 2000;

/** A project-relative `.astro` path in one spelling, or `null` for one outside the project. */
export function normalizeComponentPath(path) {
  if (typeof path !== "string" || !path.endsWith(".astro")) return null;
  const normalized = posix.normalize(path.replace(/^\/+/, ""));
  if (normalized.startsWith("../") || normalized === "..") return null;
  return normalized;
}

/** The project-relative `.astro` paths that `file`'s frontmatter imports by relative specifier. */
export function relativeComponentImports(file, source) {
  const fm = source.match(FRONTMATTER_RE);
  if (!fm) return [];
  const paths = [];
  for (const { specifier } of parseImports(fm[2])) {
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
    const path = normalizeComponentPath(posix.join(posix.dirname(file), specifier));
    if (path) paths.push(path);
  }
  return paths;
}

/**
 * The chain of files from one of `starts` to `target` through relative imports, such as
 * `["src/components/B.astro", "src/components/A.astro"]` when B imports A. `null` when no start
 * reaches `target`. A start equal to `target` is a chain of one. A file that can't be read ends
 * its branch: the walk is a guard, not a validator.
 */
export function findImportChain(projectRoot, starts, target) {
  const goal = normalizeComponentPath(target);
  if (!goal) return null;
  const previous = new Map();
  const queue = [];
  for (const start of starts) {
    const path = normalizeComponentPath(start);
    if (!path || previous.has(path)) continue;
    previous.set(path, null);
    queue.push(path);
  }
  for (let i = 0; i < queue.length && i < MAX_FILES; i++) {
    const current = queue[i];
    if (current === goal) {
      const chain = [];
      for (let at = current; at !== null; at = previous.get(at)) chain.unshift(at);
      return chain;
    }
    let source;
    try {
      source = readFileSync(join(projectRoot, current), "utf-8");
    } catch {
      continue;
    }
    for (const next of relativeComponentImports(current, source)) {
      if (previous.has(next)) continue;
      previous.set(next, current);
      queue.push(next);
    }
  }
  return null;
}
