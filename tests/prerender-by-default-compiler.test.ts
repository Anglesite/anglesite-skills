import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

describe("prerender-by-default and @astrojs/compiler-rs", () => {
  it("pins the same compiler-rs range as the template's astro", () => {
    const pkg = JSON.parse(readFileSync("template/package.json", "utf-8"));
    const lock = JSON.parse(readFileSync("template/package-lock.json", "utf-8"));
    const astroRange = lock.packages["node_modules/astro"].dependencies["@astrojs/compiler-rs"];
    expect(pkg.dependencies["@astrojs/compiler-rs"]).toBe(astroRange);
  });

  it.each([
    ["no frontmatter node", { ast: {}, diagnostics: [] }],
    ["no program body", { ast: { frontmatter: { start: 0, end: 10, program: {} } }, diagnostics: [] }],
  ])("fails the build when the AST has %s", async (_, result) => {
    vi.resetModules();
    vi.doMock("@astrojs/compiler-rs", () => ({ parse: () => result }));
    try {
      const { hasPrerenderExport } = await import(
        "../template/src/integrations/prerender-by-default.ts"
      );
      expect(() => hasPrerenderExport("---\nconst a = 1;\n---\n<p/>", "x.astro")).toThrow(
        /compiler-rs may have changed its AST/,
      );
      if (!("frontmatter" in result.ast)) {
        // A page that has no frontmatter isn't expected to parse one.
        expect(hasPrerenderExport("<p/>", "x.astro")).toBe(false);
      }
    } finally {
      vi.doUnmock("@astrojs/compiler-rs");
      vi.resetModules();
    }
  });
});
