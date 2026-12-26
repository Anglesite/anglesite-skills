import { describe, it, expect } from "vitest";
import { parseImports, ensureImport, pruneImportIfUnused } from "../server/frontmatter-imports.mjs";

const FM_WITH_IMPORTS = `
import Badge from "./Badge.astro";
import { formatDate } from "../lib/dates";
interface Props { title: string; }
`;

describe("parseImports", () => {
  it("finds default-import lines with local name, specifier, and line span", () => {
    const imports = parseImports(FM_WITH_IMPORTS);
    const badge = imports.find((i) => i.localName === "Badge");
    expect(badge.specifier).toBe("./Badge.astro");
    expect(FM_WITH_IMPORTS.slice(badge.span[0], badge.span[1])).toBe('import Badge from "./Badge.astro";\n');
  });

  it("ignores named imports (not component-shaped)", () => {
    const imports = parseImports(FM_WITH_IMPORTS);
    expect(imports.some((i) => i.specifier === "../lib/dates")).toBe(false);
  });

  it("returns [] for frontmatter with no imports", () => {
    expect(parseImports("interface Props {}\n")).toEqual([]);
  });
});

// Most page templates end their frontmatter with an import, so the frontmatter body has no line
// break after it (Anglesite/Anglesite#2831).
describe("an import that is the last line of the frontmatter", () => {
  const base = `import Base from "../Base.astro";`;
  const card = { localName: "Card", specifier: "../Card.astro" };
  const cardLine = `import Card from "../Card.astro";`;

  it("gets the new import on its own line, and a second one is not added", () => {
    const once = ensureImport(base, card);
    expect(once.source).toBe(`${base}\n${cardLine}`);
    expect(ensureImport(once.source, card)).toEqual({ source: once.source, added: false });
  });

  it("uses the file's own line breaks", () => {
    const crlf = `import A from "../A.astro";\r\n${base}`;
    expect(ensureImport(crlf, card).source).toBe(`${crlf}\r\n${cardLine}`);
    expect(pruneImportIfUnused(`${crlf}\r\n${cardLine}`, "", "Card").source).toBe(crlf);
  });

  it("is removed with the line break before it, so an undo gives the first bytes back", () => {
    expect(pruneImportIfUnused(`${base}\n${cardLine}`, "", "Card").source).toBe(base);
    expect(pruneImportIfUnused(base, "", "Base").source).toBe("");
  });

  it("is found on a page where an older version wrote two on one line", () => {
    const joined = `${base}${cardLine}\nconst x = 1;`;
    expect(parseImports(joined).map((i) => i.localName)).toEqual(["Base", "Card"]);
    expect(ensureImport(joined, card).added).toBe(false);
    expect(pruneImportIfUnused(joined, "", "Card").source).toBe(`${base}\nconst x = 1;`);
    expect(pruneImportIfUnused(joined, "", "Base").source).toBe(`${cardLine}\nconst x = 1;`);
  });

  it("does not take text in a comment or a string for an import", () => {
    expect(parseImports(`// x; import Card from "../Card.astro";\nconst s = 'a;import B from "b"';`)).toEqual([]);
  });
});

describe("ensureImport", () => {
  it("appends a new import after the last existing import", () => {
    const { source, added } = ensureImport(FM_WITH_IMPORTS, { localName: "Callout", specifier: "./Callout.astro" });
    expect(added).toBe(true);
    expect(source).toContain('import Callout from "./Callout.astro";');
    expect(source.indexOf('import Callout')).toBeGreaterThan(source.indexOf('import Badge'));
    expect(source.indexOf('import Callout')).toBeLessThan(source.indexOf('interface Props'));
  });

  it("inserts at the very start when there are no existing imports", () => {
    const { source, added } = ensureImport("interface Props {}\n", { localName: "Callout", specifier: "./Callout.astro" });
    expect(added).toBe(true);
    expect(source.indexOf('import Callout')).toBeLessThan(source.indexOf('interface Props'));
  });

  it("is a no-op when an import for the same specifier already exists", () => {
    const { source, added } = ensureImport(FM_WITH_IMPORTS, { localName: "Badge", specifier: "./Badge.astro" });
    expect(added).toBe(false);
    expect(source).toBe(FM_WITH_IMPORTS);
  });
});

describe("pruneImportIfUnused", () => {
  it("removes the import line when the tag no longer appears in the template", () => {
    const { source, removed } = pruneImportIfUnused(FM_WITH_IMPORTS, "<article><h2>gone</h2></article>", "Badge");
    expect(removed).toBe(true);
    expect(source).not.toContain("Badge");
  });

  it("keeps the import when the tag is still used", () => {
    const { source, removed } = pruneImportIfUnused(FM_WITH_IMPORTS, "<article><Badge label=\"x\" /></article>", "Badge");
    expect(removed).toBe(false);
    expect(source).toBe(FM_WITH_IMPORTS);
  });

  it("is a no-op when there is no import for that name", () => {
    const { source, removed } = pruneImportIfUnused(FM_WITH_IMPORTS, "<article></article>", "Nope");
    expect(removed).toBe(false);
    expect(source).toBe(FM_WITH_IMPORTS);
  });
});
