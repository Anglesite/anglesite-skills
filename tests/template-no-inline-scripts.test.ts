/**
 * The site's Content-Security-Policy (template/public/_headers, ADR-0008) has
 * `script-src 'self' …` with no `'unsafe-inline'`, hashes, or nonces. Any
 * script whose body ends up inline in the built HTML is silently blocked in
 * production — while working fine in `astro dev`, which sends no CSP.
 *
 * These tests guard the two ways a template script can end up inline:
 *   1. `<script is:inline>` / `define:vars` with a body (Astro leaves it inline)
 *   2. a bundled `<script>` smaller than Vite's `assetsInlineLimit` (Astro
 *      inlines it at build time unless the config says otherwise)
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const templateDir = resolve(import.meta.dirname!, "..", "template");

function astroFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return astroFiles(path);
    return entry.name.endsWith(".astro") ? [path] : [];
  });
}

/** Opening tags of scripts Astro will leave inline with an executable body. */
function inlineExecutableScripts(source: string): string[] {
  const found: string[] = [];
  // Attribute values may contain `>` inside {…} expressions, so match braces.
  const tag = /<script\b((?:\{(?:[^{}]|\{[^{}]*\})*\}|[^>{])*)>/g;
  for (const match of source.matchAll(tag)) {
    const attrs = match[1];
    if (/\bsrc\s*=/.test(attrs)) continue; // external file — CSP-checked by host
    if (/type\s*=\s*["']application\/ld\+json["']/.test(attrs)) continue; // data, not code
    if (/\bis:inline\b|\bdefine:vars\b/.test(attrs)) found.push(match[0]);
  }
  return found;
}

describe("inlineExecutableScripts (test helper)", () => {
  it("flags is:inline and define:vars scripts with a body", () => {
    expect(inlineExecutableScripts("<script is:inline>x()</script>")).toHaveLength(1);
    expect(
      inlineExecutableScripts("<script is:inline define:vars={{ a, b }}>x()</script>"),
    ).toHaveLength(1);
    expect(inlineExecutableScripts("<script define:vars={{ a }}>x()</script>")).toHaveLength(1);
  });

  it("ignores bundled, external, and JSON-LD scripts", () => {
    expect(inlineExecutableScripts("<script>import './x';</script>")).toEqual([]);
    expect(inlineExecutableScripts('<script is:inline defer src="/x.js"></script>')).toEqual([]);
    expect(
      inlineExecutableScripts(
        '<script is:inline type="application/ld+json" set:html={JSON.stringify(a)} />',
      ),
    ).toEqual([]);
    expect(
      inlineExecutableScripts("<script is:inline src={url} data-x={a > b ? 1 : 2}></script>"),
    ).toEqual([]);
  });
});

describe("template ships no CSP-blocked inline scripts", () => {
  const files = astroFiles(join(templateDir, "src"));

  it("finds the template's .astro files", () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it.each(files.map((f) => [relative(templateDir, f), f]))(
    "%s has no inline executable <script>",
    (_name, file) => {
      expect(inlineExecutableScripts(readFileSync(file, "utf-8"))).toEqual([]);
    },
  );

  it("the shipped CSP still forbids inline scripts", () => {
    const headers = readFileSync(join(templateDir, "public/_headers"), "utf-8");
    const scriptSrc = /script-src ([^;]*)/.exec(headers)?.[1] ?? "";
    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).not.toContain("'unsafe-inline'");
  });

  it("astro.config.ts never lets Vite inline bundled JavaScript", async () => {
    const config = readFileSync(join(templateDir, "astro.config.ts"), "utf-8");
    const fn = /assetsInlineLimit:\s*(\(filePath: string\) =>[^,]+),/.exec(config)?.[1];
    expect(fn, "vite.build.assetsInlineLimit must be a function").toBeDefined();
    const limit = new Function(`return ${fn!.replace(": string", "")}`)() as (
      p: string,
    ) => boolean | undefined;
    expect(limit("_astro/Premium.astro_astro_type_script_index_0_lang.abc.js")).toBe(false);
    expect(limit("_astro/chunk.mjs")).toBe(false);
    // Vite's default (inline when small) still applies to everything else.
    expect(limit("_astro/BaseLayout.abc.css")).toBeUndefined();
    expect(limit("_astro/logo.svg")).toBeUndefined();
  });
});
