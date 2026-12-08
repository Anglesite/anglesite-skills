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
 *   Only the page's code is checked: an `.astro` page's frontmatter, parsed
 *   with Astro's compiler (so a commented-out or type-only export doesn't
 *   count), an `.mdx` page outside fenced code blocks, and the whole of a
 *   `.js`/`.ts` endpoint. Markdown (`.md`, `.mdoc`) and `.html` pages can't
 *   export, so a code sample in their body never opts the page out of
 *   prerendering.
 * - A page whose source can't be read fails the build instead of being
 *   silently prerendered.
 *
 * @module
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { parse } from "@astrojs/compiler-rs";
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

/** The subset of an ESTree node this module reads. */
interface EstreeNode {
  type: string;
  name?: string;
  value?: unknown;
  exportKind?: string;
  /** Binding patterns. */
  properties?: EstreeNode[];
  elements?: Array<EstreeNode | null>;
  argument?: EstreeNode;
  left?: EstreeNode;
  /** Export declarations. */
  declaration?: { declarations?: Array<{ id: EstreeNode }> } | null;
  specifiers?: Array<{ exported: EstreeNode; exportKind?: string }>;
}

/** True when a binding pattern (`x`, `{ a: x }`, `[x = 1]`, `...x`) binds `name`. */
function binds(pattern: EstreeNode | null | undefined, name: string): boolean {
  switch (pattern?.type) {
    case "Identifier":
      return pattern.name === name;
    case "ObjectPattern":
      return pattern.properties!.some((p) =>
        binds(p.type === "RestElement" ? p.argument : (p.value as EstreeNode), name),
      );
    case "ArrayPattern":
      return pattern.elements!.some((e) => binds(e, name));
    case "RestElement":
      return binds(pattern.argument, name);
    case "AssignmentPattern":
      return binds(pattern.left, name);
    default:
      return false;
  }
}

/** True when a module body exports a runtime binding named `prerender`. */
function bodyExportsPrerender(body: EstreeNode[]): boolean {
  return body.some(
    (node) =>
      node.type === "ExportNamedDeclaration" &&
      node.exportKind !== "type" &&
      (node.declaration?.declarations?.some((d) => binds(d.id, "prerender")) ||
        node.specifiers?.some(
          (s) =>
            s.exportKind !== "type" &&
            (s.exported.name ?? s.exported.value) === "prerender",
        )),
  );
}

/**
 * True when an `.astro` page's frontmatter exports `prerender`. Astro's own
 * compiler parses the frontmatter, so its end is found exactly as Astro finds
 * it, and strings, comments, template and regex literals can't fool the check.
 *
 * Frontmatter with a syntax error falls back to the regex search over the
 * frontmatter's text: the build will report the error, and until it's fixed
 * the page's own export (if any) should still win. An AST without the
 * expected shape (a compiler change) fails the build rather than silently
 * prerendering every opted-out page.
 */
function astroExportsPrerender(source: string, file: string): boolean {
  const { ast, diagnostics } = parse(source);
  const frontmatter = ast.frontmatter;
  if (frontmatter) {
    // AST offsets count UTF-16 code units; diagnostic offsets count UTF-8 bytes.
    const startByte = Buffer.byteLength(source.slice(0, frontmatter.start));
    const endByte = startByte + Buffer.byteLength(source.slice(frontmatter.start, frontmatter.end));
    const broken = diagnostics.some(
      (d) =>
        d.severity === "error" && d.labels.some((l) => l.start >= startByte && l.start < endByte),
    );
    if (broken) {
      return regexExportsPrerender(source.slice(frontmatter.start, frontmatter.end), LIST_EXPORT);
    }
  }
  if (!frontmatter) {
    const firstLine = source.split(/\r?\n/).find((line) => line.trim() !== "");
    if (firstLine?.trim() === "---") {
      throw new Error(
        `anglesite:prerender-by-default found no frontmatter in Astro's parse of ${file}; ` +
          "@astrojs/compiler-rs may have changed its AST",
      );
    }
    return false;
  }
  const body: unknown = frontmatter.program?.body;
  if (!Array.isArray(body)) {
    throw new Error(
      `anglesite:prerender-by-default could not read the frontmatter of ${file}; ` +
        "@astrojs/compiler-rs may have changed its AST",
    );
  }
  return bodyExportsPrerender(body);
}

/** True when `code` matches a declared or list `prerender` export. */
function regexExportsPrerender(code: string, list: RegExp): boolean {
  return DECLARED_EXPORT.test(code) || list.test(code);
}

/** The part of a non-Astro page's source that can hold module exports. */
function exportScope(source: string, file: string): string {
  if (/\.mdx$/i.test(file)) return source.replace(CODE_FENCE, "");
  if (NO_EXPORTS.test(file)) return "";
  return source;
}

/**
 * True when a page declares its own `prerender` export in any form.
 * `file` picks how `source` is read: an `.astro` page's frontmatter is parsed,
 * other pages are searched within {@link exportScope}. It defaults to a
 * script, where the whole source is searched.
 */
export function hasPrerenderExport(source: string, file = "page.ts"): boolean {
  if (/\.astro$/i.test(file)) return astroExportsPrerender(source, file);
  const list = /\.mdx$/i.test(file) ? LINE_LIST_EXPORT : LIST_EXPORT;
  return regexExportsPrerender(exportScope(source, file), list);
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
