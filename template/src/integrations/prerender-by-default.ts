/**
 * Prerender every page in `src/pages/` that doesn't declare `prerender`
 * itself, while the build runs in `output: "server"` mode.
 *
 * Why: Astro 7's Cloudflare adapter (14.x) turns an `output: "static"` build
 * into an assets-only deploy. It drops the Worker `main` from the generated
 * deploy config, so `worker/site-entry.js` (membership gate, A/B routing,
 * consent geo, IndieWeb endpoints, the WebAuthn Durable Object) would never
 * be deployed. A `"server"` build keeps the custom Worker; this hook keeps
 * the pages static, matching what Astro 6's `output: "static"` + adapter
 * produced.
 *
 * Scope:
 * - Only routes whose component lives under `src/pages/` are touched. Routes
 *   that Astro, the adapter, or other integrations inject (`/_image`,
 *   `/_server-islands/[name]`, `/_actions/*`, …) keep whatever Astro decided.
 * - A page that exports `prerender` in any form (`export const prerender =
 *   false`, a typed or `let` declaration, an env-driven value, or
 *   `export { prerender }`) is left alone, so Astro's own evaluation wins.
 *   Only the page's code is searched: an `.astro` page's frontmatter, an
 *   `.mdx` page outside fenced code blocks, and the whole of a `.js`/`.ts`
 *   endpoint. Markdown (`.md`, `.mdoc`) and `.html` pages can't export, so a
 *   code sample in their body never opts the page out of prerendering.
 * - A page whose source can't be read fails the build instead of being
 *   silently prerendered.
 *
 * @module
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import type { AstroIntegration } from "astro";

/** `export const|let|var prerender …` (any type annotation or initializer). */
const DECLARED_EXPORT = /^\s*export\s+(?:const|let|var)\s+prerender\b/m;
/**
 * `export { prerender }` / `export { x as prerender }`, possibly multi-line,
 * starting a line or, in script, following another statement's `;`.
 */
const LIST_EXPORT = /(?:^|;)\s*export\s*\{[^}]*\bprerender\b[^}]*\}/m;
/** The same, starting a line only: MDX reads ESM only at the start of a line. */
const LINE_LIST_EXPORT = /^\s*export\s*\{[^}]*\bprerender\b[^}]*\}/m;
/**
 * A fenced code block in MDX: ``` or ~~~ (3+), closed by a fence of the same
 * character at least as long, or running to the end of the file if unclosed.
 * A backtick fence's info string can't contain a backtick, so a line such as
 * ```` ```code``` ```` is inline code, not a fence.
 */
const CODE_FENCE =
  /^[ \t]*(([`~])\2{2,})(?:(?<=`)[^`\n]*|(?<=~)[^\n]*)(?:\n[\s\S]*?(?:^[ \t]*\1\2*[ \t]*$|(?![\s\S]))|(?![\s\S]))/gm;
/** Page types whose body is prose, not module code, so they can't export. */
const NO_EXPORTS = /\.(?:md|markdown|mdown|mkdn|mkd|mdwn|mdoc|html?)$/i;

/**
 * Tracks just enough script syntax — quoted strings, comments, and template
 * literals with nested `${…}` — to tell whether the start of the next line is
 * top-level code. A backtick inside a string or comment is not a template.
 * Regex literals aren't tracked.
 */
function scriptScanner() {
  /** Open template literals and `${` expressions, innermost last. */
  const stack: Array<{ kind: "template" } | { kind: "expr"; depth: number }> = [];
  let inBlockComment = false;
  return {
    /** True when the scanner is in top-level code, outside any literal or comment. */
    atTopLevel: () => !inBlockComment && stack.length === 0,
    /** Advance over one line of script (without its newline). */
    feed(line: string) {
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        const top = stack.at(-1);
        if (inBlockComment) {
          if (ch === "*" && line[i + 1] === "/") {
            inBlockComment = false;
            i++;
          }
        } else if (top?.kind === "template") {
          if (ch === "\\") i++;
          else if (ch === "`") stack.pop();
          else if (ch === "$" && line[i + 1] === "{") {
            stack.push({ kind: "expr", depth: 0 });
            i++;
          }
        } else if (ch === "/" && line[i + 1] === "/") {
          return;
        } else if (ch === "/" && line[i + 1] === "*") {
          inBlockComment = true;
          i++;
        } else if (ch === '"' || ch === "'") {
          // Quoted strings end at their closing quote or, unterminated, the line.
          for (i++; i < line.length && line[i] !== ch; i++) if (line[i] === "\\") i++;
        } else if (ch === "`") {
          stack.push({ kind: "template" });
        } else if (top?.kind === "expr") {
          if (ch === "{") top.depth++;
          else if (ch === "}" && top.depth-- === 0) stack.pop();
        }
      }
    },
  };
}

/**
 * The `---` frontmatter of an `.astro` page, or "" when it has none. A `---`
 * line inside a multi-line template literal or block comment doesn't close the
 * frontmatter; backticks inside strings and comments are ignored. If the scan
 * still runs off the end (say, a backtick in a regex literal), the first `---`
 * line closes it instead, so the page body is never searched.
 */
function astroFrontmatter(source: string): string {
  const lines = source.split(/\r?\n/);
  let start = 0;
  while (start < lines.length && lines[start].trim() === "") start++;
  if (lines[start]?.trim() !== "---") return "";
  const scanner = scriptScanner();
  let end = start + 1;
  for (; end < lines.length; end++) {
    if (scanner.atTopLevel() && lines[end].trim() === "---") break;
    scanner.feed(lines[end]);
  }
  if (end === lines.length) {
    const first = lines.findIndex((line, i) => i > start && line.trim() === "---");
    if (first !== -1) end = first;
  }
  return lines.slice(start + 1, end).join("\n");
}

/** The part of a page's source that can hold module exports. */
function exportScope(source: string, file: string): string {
  if (/\.astro$/i.test(file)) return astroFrontmatter(source);
  if (/\.mdx$/i.test(file)) return source.replace(CODE_FENCE, "");
  if (NO_EXPORTS.test(file)) return "";
  return source;
}

/**
 * True when a page declares its own `prerender` export in any form.
 * `file` picks which part of `source` is code (see {@link exportScope});
 * it defaults to a script, where the whole source is searched.
 */
export function hasPrerenderExport(source: string, file = "page.ts"): boolean {
  const code = exportScope(source, file);
  const list = /\.mdx$/i.test(file) ? LINE_LIST_EXPORT : LIST_EXPORT;
  return DECLARED_EXPORT.test(code) || list.test(code);
}

/** True for route components that are the project's own pages. */
export function isProjectPage(component: string): boolean {
  return component.replace(/\\/g, "/").startsWith("src/pages/");
}

export default function prerenderByDefault(): AstroIntegration {
  let root = process.cwd();
  return {
    name: "anglesite:prerender-by-default",
    hooks: {
      "astro:config:setup": ({ config }) => {
        root = fileURLToPath(config.root);
      },
      "astro:route:setup": ({ route }) => {
        if (!isProjectPage(route.component)) return;
        const file = resolve(root, route.component);
        let source: string;
        try {
          source = readFileSync(file, "utf-8");
        } catch (err) {
          throw new Error(
            `anglesite:prerender-by-default could not read ${file} to check its prerender export`,
            { cause: err },
          );
        }
        if (!hasPrerenderExport(source, file)) route.prerender = true;
      },
    },
  };
}
