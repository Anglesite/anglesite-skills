import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "@astrojs/compiler";
import { findImportChain, relativeComponentImports, normalizeComponentPath } from "../server/component-import-graph.mjs";
import { resolveComponentStructure } from "../server/component-structure-edit.mjs";
import { buildTemplateNodeIndex } from "../server/component-node-index.mjs";
import { fileVersion } from "../server/file-version.mjs";

// Anglesite/Anglesite#2625: an insert must not put a component inside itself, directly or
// through other components.

let projectRoot;

function write(path, source) {
  mkdirSync(join(projectRoot, dirname(path)), { recursive: true });
  writeFileSync(join(projectRoot, path), source);
}

function component(imports, body) {
  const lines = imports.map(([name, specifier]) => `import ${name} from "${specifier}";\n`).join("");
  return `---\n${lines}---\n${body}\n`;
}

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "anglesite-import-graph-"));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

describe("normalizeComponentPath", () => {
  it.each([
    ["src/components/A.astro", "src/components/A.astro"],
    ["./src/components/A.astro", "src/components/A.astro"],
    ["/src/components/A.astro", "src/components/A.astro"],
    ["src/components/x/../A.astro", "src/components/A.astro"],
  ])("normalizes %s", (input, expected) => {
    expect(normalizeComponentPath(input)).toBe(expected);
  });

  it.each([["../A.astro"], ["src/components/A.ts"], [undefined]])("rejects %s", (input) => {
    expect(normalizeComponentPath(input)).toBeNull();
  });
});

describe("relativeComponentImports", () => {
  it("resolves relative .astro specifiers against the importing file and skips the rest", () => {
    const source = component(
      [["B", "./B.astro"], ["Layout", "../layouts/Base.astro"], ["Alias", "@/components/C.astro"], ["util", "./util.ts"]],
      "<B />"
    );
    expect(relativeComponentImports("src/components/A.astro", source)).toEqual([
      "src/components/B.astro",
      "src/layouts/Base.astro",
    ]);
  });

  it("returns nothing for a file with no frontmatter", () => {
    expect(relativeComponentImports("src/components/A.astro", "<p>x</p>\n")).toEqual([]);
  });
});

describe("findImportChain", () => {
  it("is a chain of one when a start is the target", () => {
    expect(findImportChain(projectRoot, ["src/components/A.astro"], "src/components/A.astro")).toEqual([
      "src/components/A.astro",
    ]);
  });

  it("follows imports through other components", () => {
    write("src/components/B.astro", component([["C", "./C.astro"]], "<C />"));
    write("src/components/C.astro", component([["A", "./A.astro"]], "<A />"));
    write("src/components/A.astro", component([], "<p>a</p>"));
    expect(findImportChain(projectRoot, ["src/components/B.astro"], "src/components/A.astro")).toEqual([
      "src/components/B.astro",
      "src/components/C.astro",
      "src/components/A.astro",
    ]);
  });

  it("is null when nothing reaches the target, and stops on a loop that doesn't include it", () => {
    write("src/components/B.astro", component([["C", "./C.astro"]], "<C />"));
    write("src/components/C.astro", component([["B", "./B.astro"]], "<B />"));
    expect(findImportChain(projectRoot, ["src/components/B.astro"], "src/components/A.astro")).toBeNull();
  });

  it("ends a branch at a file it can't read", () => {
    write("src/components/B.astro", component([["Gone", "./Gone.astro"]], "<Gone />"));
    expect(findImportChain(projectRoot, ["src/components/B.astro"], "src/components/A.astro")).toBeNull();
  });
});

describe("insertBlock refuses an insert that nests a component in itself", () => {
  const TARGET = `---\n---\n<section></section>\n`;

  async function sectionId(source) {
    const { ast } = await parse(source, { position: true });
    const { byId } = buildTemplateNodeIndex(ast, source);
    return [...byId.values()].find((n) => n.tag === "section").id;
  }

  async function insertIntoA(node) {
    write("src/components/A.astro", TARGET);
    return resolveComponentStructure(projectRoot, {
      op: "insertBlock",
      component: {
        path: "src/components/A.astro",
        baseVersion: fileVersion(TARGET),
        parentId: await sectionId(TARGET),
        index: 0,
        node,
      },
    });
  }

  it("refuses a raw insert whose component uses the target through another component", async () => {
    write("src/components/B.astro", component([["C", "./C.astro"]], "<C />"));
    write("src/components/C.astro", component([["A", "./A.astro"]], "<A />"));
    const result = await insertIntoA({
      kind: "raw",
      markup: "<B />",
      imports: [{ localName: "B", componentPath: "src/components/B.astro" }],
    });
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("nests-itself");
    expect(result.detail).toContain(
      "src/components/A.astro → src/components/B.astro → src/components/C.astro → src/components/A.astro"
    );
  });

  it("refuses a raw insert that imports the target itself", async () => {
    const result = await insertIntoA({
      kind: "raw",
      markup: "<A />",
      imports: [{ localName: "A", componentPath: "./src/components/A.astro" }],
    });
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("nests-itself");
  });

  it("refuses a component insert whose component uses the target", async () => {
    write("src/components/B.astro", component([["A", "./A.astro"]], "<A />"));
    const result = await insertIntoA({ kind: "component", tag: "B", componentPath: "src/components/B.astro" });
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("nests-itself");
  });

  it("allows an insert whose components never reach the target", async () => {
    write("src/components/B.astro", component([["C", "./C.astro"]], "<C />"));
    write("src/components/C.astro", component([], "<p>c</p>"));
    const result = await insertIntoA({
      kind: "raw",
      markup: "<B />",
      imports: [{ localName: "B", componentPath: "src/components/B.astro" }],
    });
    expect(result.refused).toBeUndefined();
    expect(result.replacement).toContain(`import B from "./B.astro";`);
  });

  it("does not follow an alias specifier, which can't be resolved here", async () => {
    const result = await insertIntoA({
      kind: "raw",
      markup: "<A />",
      imports: [{ localName: "A", specifier: "@/components/A.astro" }],
    });
    expect(result.refused).toBeUndefined();
  });
});
