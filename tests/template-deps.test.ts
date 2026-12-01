import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const templatePkg = JSON.parse(
  readFileSync(resolve(__dirname, "../template/package.json"), "utf-8"),
);

describe("template/package.json", () => {
  it("has @astrojs/check in devDependencies so astro check runs non-interactively", () => {
    expect(templatePkg.devDependencies).toHaveProperty("@astrojs/check");
  });

  it("has typescript in devDependencies (required by @astrojs/check)", () => {
    expect(templatePkg.devDependencies).toHaveProperty("typescript");
  });

  it("has a check script that runs astro check", () => {
    expect(templatePkg.scripts.check).toBe("astro check");
  });

  it("has html-validate in devDependencies (required by a11y-validate.ts)", () => {
    expect(templatePkg.devDependencies).toHaveProperty("html-validate");
  });
});

// The site Worker (template/worker/site-entry.js and its local imports) is
// bundled by `astro build` via @cloudflare/vite-plugin, so a parse error or an
// unresolvable import there breaks every freshly scaffolded site. The rest of
// the suite aliases @dwk/* to stubs and vitest's transform tolerates duplicate
// declarations, so neither class of breakage shows up in the dispatch tests.
describe("template/worker modules bundled into the site Worker", () => {
  const workerDir = resolve(__dirname, "../template/worker");
  const read = (file: string) => readFileSync(resolve(workerDir, file), "utf-8");
  const importsOf = (src: string) =>
    [...src.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/gm)].map(
      (m) => m[1],
    );

  // Follow relative .js imports from the entry — the standalone workers in the
  // same directory (contact form, membership, …) deploy separately.
  const graph = new Set<string>();
  const visit = (file: string) => {
    if (graph.has(file)) return;
    graph.add(file);
    for (const spec of importsOf(read(file))) {
      if (spec.startsWith("./") && spec.endsWith(".js")) visit(spec.slice(2));
    }
  };
  visit("site-entry.js");

  it("every worker module parses as an ES module (no duplicate declarations)", () => {
    for (const file of readdirSync(workerDir).filter((f) => f.endsWith(".js"))) {
      expect(
        () =>
          execFileSync(process.execPath, ["--check", resolve(workerDir, file)], {
            stdio: "pipe",
          }),
        file,
      ).not.toThrow();
    }
  });

  it("every package the site Worker imports is a template dependency", () => {
    const missing: string[] = [];
    for (const file of graph) {
      for (const spec of importsOf(read(file))) {
        if (/^(\.|node:|cloudflare:|astro:)/.test(spec)) continue;
        const pkg = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
        if (!(pkg in templatePkg.dependencies)) missing.push(`${file}: ${pkg}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
