import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveComponentStyle } from "../server/component-style-edit.mjs";
import { fileVersion } from "../server/file-version.mjs";

const CARD = `---
interface Props { title: string; }
---
<article class="card">
  <h2>{title}</h2>
</article>

<style>
  .card { padding: 1rem; color: red; }
  @media (max-width: 600px) {
    .card { padding: 0.5rem; }
  }
</style>
`;

describe("resolveComponentStyle", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "anglesite-cse-"));
    mkdirSync(join(tmpDir, "src", "components"), { recursive: true });
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), CARD);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function apply(resolution) {
    const source = readFileSync(join(tmpDir, "src", "components", "Card.astro"), "utf-8");
    return source.slice(0, resolution.range.start) + resolution.replacement + source.slice(resolution.range.end);
  }

  it("refuses with stale when baseVersion does not match", async () => {
    const edit = { op: "set-style-property", component: { path: "src/components/Card.astro", baseVersion: "sha256:000000000000", ruleSpan: [0, 1], property: "color", value: "blue" } };
    const result = await resolveComponentStyle(tmpDir, edit);
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("stale");
  });

  it("refuses with read-failed (not no-match) when the file can't be read", async () => {
    const edit = { op: "set-style-property", component: { path: "src/components/Missing.astro", baseVersion: "sha256:000000000000", ruleSpan: [0, 1], property: "color", value: "blue" } };
    const result = await resolveComponentStyle(tmpDir, edit);
    expect(result.refused).toBe(true);
    // Distinct from "no-match" (a rule span that doesn't resolve within a file that
    // DID read and parse successfully) — matches buildComponentModel's ComponentModelError
    // reason for the same failure mode on the same file.
    expect(result.reason).toBe("read-failed");
  });

  it("set-style-property updates an existing declaration in place", async () => {
    const baseVersion = fileVersion(CARD);
    // Recompute the real span via the resolver's own indexing to avoid hand-counting offsets:
    const { indexCssRules } = await import("../server/css-rule-index.mjs");
    const { buildLineStarts } = await import("../server/component-node-index.mjs");
    const { parse } = await import("@astrojs/compiler");
    const { ast } = await parse(CARD, { position: true });
    const styleEl = ast.children.find((n) => n.type === "element" && n.name === "style");
    const [cardRule] = indexCssRules(styleEl, buildLineStarts(CARD));

    const edit = { op: "set-style-property", component: { path: "src/components/Card.astro", baseVersion, ruleSpan: cardRule.span, property: "color", value: "blue" } };
    const result = await resolveComponentStyle(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    expect(apply(result)).toContain("color: blue");
    expect(apply(result)).not.toContain("color: red");
  });

  it("set-style-property inserts a new declaration when the property is absent", async () => {
    const baseVersion = fileVersion(CARD);
    const { indexCssRules } = await import("../server/css-rule-index.mjs");
    const { buildLineStarts } = await import("../server/component-node-index.mjs");
    const { parse } = await import("@astrojs/compiler");
    const { ast } = await parse(CARD, { position: true });
    const styleEl = ast.children.find((n) => n.type === "element" && n.name === "style");
    const [cardRule] = indexCssRules(styleEl, buildLineStarts(CARD));

    const edit = { op: "set-style-property", component: { path: "src/components/Card.astro", baseVersion, ruleSpan: cardRule.span, property: "margin", value: "0" } };
    const result = await resolveComponentStyle(tmpDir, edit);
    expect(apply(result)).toMatch(/margin: 0;\s*}/);
  });

  it("remove-style-property deletes the declaration and its semicolon", async () => {
    const baseVersion = fileVersion(CARD);
    const { indexCssRules } = await import("../server/css-rule-index.mjs");
    const { buildLineStarts } = await import("../server/component-node-index.mjs");
    const { parse } = await import("@astrojs/compiler");
    const { ast } = await parse(CARD, { position: true });
    const styleEl = ast.children.find((n) => n.type === "element" && n.name === "style");
    const [cardRule] = indexCssRules(styleEl, buildLineStarts(CARD));

    const edit = { op: "remove-style-property", component: { path: "src/components/Card.astro", baseVersion, ruleSpan: cardRule.span, property: "color" } };
    const result = await resolveComponentStyle(tmpDir, edit);
    expect(apply(result)).not.toContain("color");
    expect(apply(result)).toContain("padding: 1rem");
  });

  it("set-rule-selector renames only the prelude", async () => {
    const baseVersion = fileVersion(CARD);
    const { indexCssRules } = await import("../server/css-rule-index.mjs");
    const { buildLineStarts } = await import("../server/component-node-index.mjs");
    const { parse } = await import("@astrojs/compiler");
    const { ast } = await parse(CARD, { position: true });
    const styleEl = ast.children.find((n) => n.type === "element" && n.name === "style");
    const [cardRule] = indexCssRules(styleEl, buildLineStarts(CARD));

    const edit = { op: "set-rule-selector", component: { path: "src/components/Card.astro", baseVersion, ruleSpan: cardRule.span, selector: ".card--big" } };
    const result = await resolveComponentStyle(tmpDir, edit);
    expect(apply(result)).toContain(".card--big {");
    expect(apply(result)).toContain("padding: 1rem");
  });

  it("add-style-rule appends a new rule before the closing </style>", async () => {
    const baseVersion = fileVersion(CARD);
    const edit = { op: "add-style-rule", component: { path: "src/components/Card.astro", baseVersion, selector: "h2", declarations: [{ property: "font-weight", value: "bold" }] } };
    const result = await resolveComponentStyle(tmpDir, edit);
    const next = apply(result);
    expect(next).toMatch(/h2\s*{\s*font-weight: bold;\s*}/);
    expect(next.indexOf("h2 {")).toBeGreaterThan(next.indexOf(".card {"));
  });

  it("add-style-rule creates a <style> block when none exists", async () => {
    const noStyle = `---\n---\n<article class="card"><slot /></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), noStyle);
    const baseVersion = fileVersion(noStyle);
    const edit = { op: "add-style-rule", component: { path: "src/components/Card.astro", baseVersion, selector: ".card", declarations: [{ property: "padding", value: "1rem" }] } };
    const result = await resolveComponentStyle(tmpDir, edit);
    const next = apply(result);
    expect(next).toContain("<style>");
    expect(next).toMatch(/\.card\s*{\s*padding: 1rem;\s*}/);
  });

  it("add-style-rule appends inside an existing but empty <style></style> block", async () => {
    const emptyStyle = `---\n---\n<article class="card"><slot /></article>\n\n<style></style>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), emptyStyle);
    const baseVersion = fileVersion(emptyStyle);
    const edit = { op: "add-style-rule", component: { path: "src/components/Card.astro", baseVersion, selector: ".card", declarations: [{ property: "padding", value: "1rem" }] } };
    const result = await resolveComponentStyle(tmpDir, edit);
    const next = apply(result);
    // The new rule must land inside the <style> tags, not after them.
    expect(next.indexOf(".card {")).toBeGreaterThan(next.indexOf("<style>"));
    expect(next.indexOf(".card {")).toBeLessThan(next.indexOf("</style>"));
    expect(next).toMatch(/\.card\s*{\s*padding: 1rem;\s*}/);
  });

  it("refuses no-match when the rule span no longer exists", async () => {
    const baseVersion = fileVersion(CARD);
    const edit = { op: "set-style-property", component: { path: "src/components/Card.astro", baseVersion, ruleSpan: [9999, 10010], property: "color", value: "blue" } };
    const result = await resolveComponentStyle(tmpDir, edit);
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("no-match");
  });

  // @astrojs/compiler@4.0.0 reports `position.*.offset` as a UTF-8 byte offset, not a
  // JS-string (UTF-16) index — an emoji or other multi-byte-UTF-8 character earlier in
  // the source used to splice add-style-rule's new rule at the wrong position, most
  // visibly for an empty <style></style> block (see the analogous fix in css-rule-index.mjs).
  it("add-style-rule appends inside an empty <style></style> block when an emoji precedes it", async () => {
    const emojiEmptyStyle = `---\n---\n<article>\u{1F389} emoji</article>\n\n<style></style>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), emojiEmptyStyle);
    const baseVersion = fileVersion(emojiEmptyStyle);
    const edit = { op: "add-style-rule", component: { path: "src/components/Card.astro", baseVersion, selector: ".card", declarations: [{ property: "padding", value: "1rem" }] } };
    const result = await resolveComponentStyle(tmpDir, edit);
    const next = apply(result);
    expect(next.indexOf(".card {")).toBeGreaterThan(next.indexOf("<style>"));
    expect(next.indexOf(".card {")).toBeLessThan(next.indexOf("</style>"));
    expect(next).toMatch(/\.card\s*{\s*padding: 1rem;\s*}/);
  });
});

describe("resolveComponentStyle keeps what the rule has", () => {
  let tmpDir: string;
  const path = "src/components/Card.astro";

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "anglesite-cse-"));
    mkdirSync(join(tmpDir, "src", "components"), { recursive: true });
  });
  afterEach(() => rmSync(tmpDir, { recursive: true, force: true }));

  /** Writes a component with `css`, applies one edit, and gives the CSS after it, or the refusal. */
  async function edit(css: string, op: string, pick: (rules: any[]) => object) {
    const { buildComponentModel } = await import("../server/component-model.mjs");
    const source = `<p class="card">Hi</p>\n<style>\n${css}\n</style>\n`;
    writeFileSync(join(tmpDir, path), source);
    const { version, styles } = await buildComponentModel(tmpDir, path);
    const result: any = await resolveComponentStyle(tmpDir, { op, component: { path, baseVersion: version, ...pick(styles) } });
    if (result.refused) return result;
    const after = source.slice(0, result.range.start) + result.replacement + source.slice(result.range.end);
    return after.slice(after.indexOf("<style>\n") + 8, after.lastIndexOf("</style>")).trimEnd();
  }
  const first = (rest: object) => (rules: any[]) => ({ ruleSpan: rules[0].span, ...rest });

  it("keeps !important when only the value changes", async () => {
    expect(await edit(".card { color: red !important; }", "set-style-property", first({ property: "color", value: "blue" })))
      .toBe(".card { color: blue !important; }");
  });

  it("adds and removes !important when the editor says so", async () => {
    expect(await edit(".card { color: red; }", "set-style-property", first({ property: "color", value: "red", important: true })))
      .toBe(".card { color: red !important; }");
    expect(await edit(".card { color: red !important; }", "set-style-property", first({ property: "color", value: "red", important: false })))
      .toBe(".card { color: red; }");
  });

  it("takes an !important that the owner typed once", async () => {
    expect(await edit(".card { color: red !important; }", "set-style-property", first({ property: "color", value: "blue !important" })))
      .toBe(".card { color: blue !important; }");
  });

  it("keeps the space before the closing brace", async () => {
    expect(await edit(".card { color: red }", "set-style-property", first({ property: "color", value: "blue" })))
      .toBe(".card { color: blue }");
  });

  it("changes the declaration that the browser uses when a rule has two", async () => {
    const css = ".card { height: 100vh; height: 100dvh; }";
    expect(await edit(css, "set-style-property", first({ property: "height", value: "50dvh" }))).toBe(".card { height: 100vh; height: 50dvh; }");
    expect(await edit(".card { top: 0 !important; top: 1px; }", "set-style-property", first({ property: "top", value: "2px" })))
      .toBe(".card { top: 2px !important; top: 1px; }");
  });

  it("changes or removes the exact declaration when the editor names its span", async () => {
    const css = ".card { height: 100vh; height: 100dvh; }";
    const one = (rest: object) => (rules: any[]) => ({ ruleSpan: rules[0].span, declarationSpan: rules[0].declarations[0].span, property: "height", ...rest });
    expect(await edit(css, "set-style-property", one({ value: "50vh" }))).toBe(".card { height: 50vh; height: 100dvh; }");
    expect(await edit(css, "remove-style-property", one({}))).toBe(".card { height: 100dvh; }");
    expect((await edit(css, "set-style-property", (rules) => ({ ruleSpan: rules[0].span, declarationSpan: [0, 1], property: "height", value: "1px" }))).reason)
      .toBe("no-match");
  });

  it("edits a declaration in a nested at-rule, which has no selector to change", async () => {
    const css = ".card { top: 0; @media print { top: 1px; } }";
    const nested = (rest: object) => (rules: any[]) => ({ ruleSpan: rules[1].span, ...rest });
    expect(await edit(css, "set-style-property", nested({ property: "top", value: "2px" }))).toBe(".card { top: 0; @media print { top: 2px; } }");
    expect((await edit(css, "set-rule-selector", nested({ selector: ".x" }))).reason).toBe("unsupported-content");
  });

  it.each(["red; top: 0", "red } b { top: 0", "red /*", '"red', "url(x", "red</style><p>"])("refuses %s as a value", async (value) => {
    const css = ".card { color: red; }";
    expect((await edit(css, "set-style-property", first({ property: "color", value }))).reason).toBe("invalid-input");
    expect((await edit(css, "add-style-rule", () => ({ selector: ".b", declarations: [{ property: "color", value }] }))).reason).toBe("invalid-input");
  });

  it.each(["url(a;b)", '"a;b"', "min(100%, 2rem)", "light-dark(#fff, #000)", ""])("accepts %s as a value", async (value) => {
    expect(await edit(".card { color: red; }", "set-style-property", first({ property: "background", value }))).toBe(
      `.card { color: red; background: ${value}; }`,
    );
  });

  it("refuses a selector or a condition that ends its rule", async () => {
    const css = ".card { top: 0; }";
    expect((await edit(css, "set-rule-selector", first({ selector: ".a {} .b" }))).reason).toBe("invalid-input");
    expect((await edit(css, "add-style-rule", () => ({ selector: ".b", media: "print { } @media screen", declarations: [] }))).reason).toBe("invalid-input");
  });

  it("puts a new rule in the at-rules that the editor asks for", async () => {
    const atRules = [{ name: "layer", prelude: "block" }, { name: "container", prelude: "(width > 20rem)" }];
    expect(await edit(".card { top: 0; }", "add-style-rule", () => ({ selector: ".b", atRules, declarations: [{ property: "top", value: "1px", important: true }] })))
      .toBe(".card { top: 0; }\n\n\n@layer block {\n  @container (width > 20rem) {\n    .b {\n      top: 1px !important;\n    }\n  }\n}");
    expect((await edit(".card { top: 0; }", "add-style-rule", () => ({ selector: ".b", atRules: [{ name: "import", prelude: "x" }] }))).reason).toBe("invalid-input");
  });
});
