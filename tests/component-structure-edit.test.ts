import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "@astrojs/compiler";
import { resolveComponentStructure } from "../server/component-structure-edit.mjs";
import { buildTemplateNodeIndex } from "../server/component-node-index.mjs";
import { fileVersion } from "../server/file-version.mjs";

const CARD = `---
interface Props { title: string; }
---
<article class="card" data-size="lg">
  <h2>{title}</h2>
</article>
`;

async function nodeIndex(source) {
  const { ast } = await parse(source, { position: true });
  return buildTemplateNodeIndex(ast, source);
}

// Shared by the inverse-op tests below: parses `source` directly into a byId/rootId index
// without touching disk — the tests that need this only care about node identity/shape, not
// about resolveComponentStructure's own file-loading path (that's covered separately by the
// baseVersion/stale/read-failed tests elsewhere in this file).
async function indexSource(source) {
  const { ast } = await parse(source, { position: true });
  return buildTemplateNodeIndex(ast, source);
}

describe("resolveComponentStructure — set-attr", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "anglesite-cse2-"));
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

  it("refuses invalid-input with no component payload", async () => {
    const result = await resolveComponentStructure(tmpDir, { op: "set-attr" });
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("invalid-input");
  });

  it("refuses stale when baseVersion does not match", async () => {
    const edit = { op: "set-attr", component: { path: "src/components/Card.astro", baseVersion: "sha256:000000000000", nodeId: "n1", name: "class", value: "x" } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("stale");
  });

  it("replaces an existing attribute's value in place", async () => {
    const baseVersion = fileVersion(CARD);
    const { byId, rootId } = await nodeIndex(CARD);
    const article = byId.get(byId.get(rootId).childIds[0]);
    const edit = { op: "set-attr", component: { path: "src/components/Card.astro", baseVersion, nodeId: article.id, name: "class", value: "card--big" } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    expect(apply(result)).toContain('class="card--big"');
    expect(apply(result)).toContain('data-size="lg"');
  });

  it("adds a new attribute when absent", async () => {
    const baseVersion = fileVersion(CARD);
    const { byId, rootId } = await nodeIndex(CARD);
    const article = byId.get(byId.get(rootId).childIds[0]);
    const edit = { op: "set-attr", component: { path: "src/components/Card.astro", baseVersion, nodeId: article.id, name: "id", value: "hero-card" } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(apply(result)).toMatch(/<article class="card" data-size="lg" id="hero-card">/);
  });

  it("removes an attribute when value is null", async () => {
    const baseVersion = fileVersion(CARD);
    const { byId, rootId } = await nodeIndex(CARD);
    const article = byId.get(byId.get(rootId).childIds[0]);
    const edit = { op: "set-attr", component: { path: "src/components/Card.astro", baseVersion, nodeId: article.id, name: "data-size", value: null } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(apply(result)).not.toContain("data-size");
    expect(apply(result)).toContain('class="card"');
  });

  it("refuses no-match when the nodeId no longer exists", async () => {
    const baseVersion = fileVersion(CARD);
    const edit = { op: "set-attr", component: { path: "src/components/Card.astro", baseVersion, nodeId: "n999", name: "class", value: "x" } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("no-match");
  });

  it("escapes double quotes and ampersands in an attribute value", async () => {
    const baseVersion = fileVersion(CARD);
    const { byId, rootId } = await nodeIndex(CARD);
    const article = byId.get(byId.get(rootId).childIds[0]);
    const edit = {
      op: "set-attr",
      component: { path: "src/components/Card.astro", baseVersion, nodeId: article.id, name: "title", value: 'Say "hi" to us & co' },
    };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result);

    // Re-parse the patched source and confirm exactly one "title" attribute exists
    // (an unescaped quote would break out of the attribute and produce phantom
    // extra attributes instead), and that its unescaped value round-trips.
    const { ast } = await parse(next, { position: true });
    const { byId: nextById, rootId: nextRootId } = buildTemplateNodeIndex(ast, next);
    const nextArticle = nextById.get(nextById.get(nextRootId).childIds[0]);
    const titleAttrs = nextArticle.attrs.filter((a) => a.name === "title");
    expect(titleAttrs).toHaveLength(1);
    expect(titleAttrs[0].value).toBe('Say "hi" to us & co');
  });

  // The compiler doesn't say where an attribute ends, and it gives the value as a browser reads it. An
  // edit that took the length from that value was written into the middle of the attribute.
  it.each([
    ['href="/?a=1&amp;b=2"', "an entity"],
    ["href='/?a=1&amp;b=2'", "single quotes"],
    ["href=/menu", "no quotes"],
    ['href = "/menu"', "spaces around the equals sign"],
    ['title="a > b 🎉"', "a tag end in the text"],
    ['title="C:\\"', "a backslash before the quote"],
    ["title={label(`}`)}", "code"],
    ["title=`${label}&amp;`", "a template string"],
    ["{title}", "a shorthand"],
    ["{...rest}", "a spread"],
    ["hidden", "no value"],
  ])("edits beside and on %s (%s)", async (attribute) => {
    const edited = async (tag: string, name: string, value: string | null) => {
      const source = `<p>🎉</p>\n<a ${tag}>Menu</a>\n`;
      writeFileSync(join(tmpDir, "src", "components", "Card.astro"), source);
      const { byId, rootId } = await nodeIndex(source);
      const link = byId.get(byId.get(rootId).childIds[1]);
      const component = { path: "src/components/Card.astro", baseVersion: fileVersion(source), nodeId: link.id, name, value };
      const result = await resolveComponentStructure(tmpDir, { op: "set-attr", component });
      expect(result.refused).toBeFalsy();
      return apply(result).split("\n")[1];
    };
    expect(await edited(attribute, "class", "button")).toBe(`<a ${attribute} class="button">Menu</a>`);
    expect(await edited(`class="a" ${attribute}`, "class", "b")).toBe(`<a class="b" ${attribute}>Menu</a>`);
    const name = /^[a-z]+/.exec(attribute)?.[0];
    if (!name) return;
    expect(await edited(`${attribute} id="x"`, name, "new")).toBe(`<a ${name}="new" id="x">Menu</a>`);
    expect(await edited(`${attribute} id="x"`, name, null)).toBe('<a id="x">Menu</a>');
  });

  it("removes an attribute from a one-per-line-formatted tag without leaving a blank line", async () => {
    const multiline = `---\n---\n<article\n  class="card"\n  data-size="lg"\n  id="hero"\n>\n  <h2>title</h2>\n</article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), multiline);
    const baseVersion = fileVersion(multiline);
    const { byId, rootId } = await nodeIndex(multiline);
    const article = byId.get(byId.get(rootId).childIds[0]);

    const edit = { op: "set-attr", component: { path: "src/components/Card.astro", baseVersion, nodeId: article.id, name: "data-size", value: null } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result);

    expect(next).not.toContain("data-size");
    // Exclude the final split segment: it's the empty string after the file's own
    // trailing newline, not a blank line the removal introduced.
    const lines = next.split("\n");
    expect(lines.slice(0, -1).some((line) => line.trim() === "")).toBe(false);
    expect(next).toContain('  class="card"\n  id="hero"');
  });

  it("adds an attribute to an element with no existing attributes", async () => {
    const bare = `---\n---\n<article><p></p></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), bare);
    const baseVersion = fileVersion(bare);
    const { byId, rootId } = await nodeIndex(bare);
    const article = byId.get(byId.get(rootId).childIds[0]);
    const p = byId.get(article.childIds[0]);

    const edit = { op: "set-attr", component: { path: "src/components/Card.astro", baseVersion, nodeId: p.id, name: "class", value: "lead" } };
    const result = await resolveComponentStructure(tmpDir, edit);
    const source = readFileSync(join(tmpDir, "src", "components", "Card.astro"), "utf-8");
    const next = source.slice(0, result.range.start) + result.replacement + source.slice(result.range.end);
    expect(next).toContain('<p class="lead"></p>');
  });

  // set-attr must refuse non-tag-shaped nodes (text/expression/tagless-fragment) rather
  // than splice attribute syntax into their span — see resolveAllSpans' precedent for
  // refusing these kinds and the review finding that flagged this gap.
  describe("kind guard", () => {
    const KINDS = `---\n---\n<article>\n  <p>Hello world</p>\n  <h2>{title}</h2>\n</article>\n`;

    it("refuses set-attr on a text node instead of splicing into running text", async () => {
      writeFileSync(join(tmpDir, "src", "components", "Card.astro"), KINDS);
      const baseVersion = fileVersion(KINDS);
      const { byId, rootId } = await nodeIndex(KINDS);
      const article = byId.get(byId.get(rootId).childIds[0]);
      const p = byId.get(article.childIds[0]);
      const text = byId.get(p.childIds[0]);
      expect(text.kind).toBe("text");

      const edit = { op: "set-attr", component: { path: "src/components/Card.astro", baseVersion, nodeId: text.id, name: "class", value: "x" } };
      const result = await resolveComponentStructure(tmpDir, edit);
      expect(result.refused).toBe(true);
      expect(result.reason).toBe("invalid-input");

      // The file on disk must be untouched — no test relies on `result.range`/`replacement`
      // when refused, but assert the source itself never gets corrupted either way.
      const onDisk = readFileSync(join(tmpDir, "src", "components", "Card.astro"), "utf-8");
      expect(onDisk).toBe(KINDS);
    });

    it("refuses set-attr on an expression node instead of trusting its unreliable span", async () => {
      writeFileSync(join(tmpDir, "src", "components", "Card.astro"), KINDS);
      const baseVersion = fileVersion(KINDS);
      const { byId, rootId } = await nodeIndex(KINDS);
      const article = byId.get(byId.get(rootId).childIds[0]);
      const h2 = byId.get(article.childIds[1]);
      const expr = byId.get(h2.childIds[0]);
      expect(expr.kind).toBe("expression");

      const edit = { op: "set-attr", component: { path: "src/components/Card.astro", baseVersion, nodeId: expr.id, name: "class", value: "x" } };
      const result = await resolveComponentStructure(tmpDir, edit);
      expect(result.refused).toBe(true);
      expect(result.reason).toBe("invalid-input");
    });

    it("still allows set-attr on element/component/slot nodes", async () => {
      const baseVersion = fileVersion(CARD);
      const { byId, rootId } = await nodeIndex(CARD);
      const article = byId.get(byId.get(rootId).childIds[0]);
      expect(article.kind).toBe("element");

      const edit = { op: "set-attr", component: { path: "src/components/Card.astro", baseVersion, nodeId: article.id, name: "id", value: "ok" } };
      const result = await resolveComponentStructure(tmpDir, edit);
      expect(result.refused).toBeFalsy();
    });
  });
});

describe("resolveComponentStructure — remove-node", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "anglesite-cse3-"));
    mkdirSync(join(tmpDir, "src", "components"), { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function apply(resolution, before) {
    return before.slice(0, resolution.range.start) + resolution.replacement + before.slice(resolution.range.end);
  }

  it("removes a plain element subtree", async () => {
    const src = `---\n---\n<article><h2>Title</h2><p>Body</p></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);
    const p = byId.get(article.childIds[1]);

    const edit = { op: "remove-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: p.id } };
    const result = await resolveComponentStructure(tmpDir, edit);
    const next = apply(result, src);
    expect(next).not.toContain("Body");
    expect(next).toContain("<h2>Title</h2>");
  });

  it("removing the last usage of a component prunes its import", async () => {
    const src = `---\nimport Badge from "./Badge.astro";\n---\n<article><Badge label="new" /></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);
    const badge = byId.get(article.childIds[0]);

    const edit = { op: "remove-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: badge.id } };
    const result = await resolveComponentStructure(tmpDir, edit);
    const next = apply(result, src);
    expect(next).not.toContain("Badge");
    expect(next).not.toContain("import Badge");
  });

  it("keeps the import when another usage remains", async () => {
    const src = `---\nimport Badge from "./Badge.astro";\n---\n<article><Badge label="a" /><Badge label="b" /></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);
    const firstBadge = byId.get(article.childIds[0]);

    const edit = { op: "remove-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: firstBadge.id } };
    const result = await resolveComponentStructure(tmpDir, edit);
    const next = apply(result, src);
    expect(next).toContain("import Badge");
    expect(next).toContain('label="b"');
    expect(next).not.toContain('label="a"');
  });

  it("refuses no-match for an unknown nodeId", async () => {
    const src = `---\n---\n<article></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const edit = { op: "remove-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: "n999" } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("no-match");
  });

  it("refuses invalid-input when trying to remove the fragment root", async () => {
    const src = `---\n---\n<article></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const edit = { op: "remove-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: "n0" } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("invalid-input");
  });

  it("removes an expression node as a single opaque unit (spec §2.2: move/remove as a unit only)", async () => {
    const src = `---\n---\n<ul>{items.map((i) => (<li>{i}</li>))}</ul>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const ul = byId.get(byId.get(rootId).childIds[0]);
    const expr = byId.get(ul.childIds[0]);
    expect(expr.kind).toBe("expression");

    const edit = { op: "remove-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: expr.id } };
    const result = await resolveComponentStructure(tmpDir, edit);
    const next = apply(result, src);
    // The whole {items.map(...)} block is gone in one piece — not just the <li> JSX inside it.
    expect(next).not.toContain("items.map");
    expect(next).not.toContain("<li>");
    expect(next).toContain("<ul></ul>");
  });

  it("correctly removes the target expression node when Unicode precedes it, without touching a different expression", async () => {
    const src = `---\n---\n<p>🎉 emoji {first} then {second}</p>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const p = byId.get(byId.get(rootId).childIds[0]);
    const firstExpr = byId.get(p.childIds.find((id) => byId.get(id).kind === "expression"));

    const edit = { op: "remove-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: firstExpr.id } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result, src);
    expect(next).not.toContain("{first}");
    expect(next).toContain("{second}");
  });

  it("correctly removes a plain element when Unicode precedes it, without corrupting a later sibling", async () => {
    const src = `---\n---\n<div>🎉 emoji before <p>Body</p><span>Keep</span></div>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const div = byId.get(byId.get(rootId).childIds[0]);
    const p = byId.get(div.childIds.find((id) => byId.get(id).tag === "p"));

    const edit = { op: "remove-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: p.id } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result, src);
    expect(next).not.toContain("Body");
    expect(next).toContain("<span>Keep</span>");
    const { ast } = await parse(next, { position: true });
    expect(ast).toBeDefined(); // re-parses cleanly, no tag-soup corruption
  });

  it("does not confuse a nested same-tag descendant with a later top-level sibling", async () => {
    const src = `---\n---\n<div><div>Inner</div></div><div>Target</div>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const topLevelDivs = byId.get(rootId).childIds.map((id) => byId.get(id));
    const targetDiv = topLevelDivs[1]; // the second top-level <div>, containing "Target"

    const edit = { op: "remove-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: targetDiv.id } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result, src);
    expect(next).not.toContain("Target");
    expect(next).toContain("Inner");
  });

  it("does not confuse a nested expression with a sibling expression at a shallower depth", async () => {
    const src = `---\n---\n<div>{a}<span>{b}</span></div>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const div = byId.get(byId.get(rootId).childIds[0]);
    const span = byId.get(div.childIds.find((id) => byId.get(id).tag === "span"));
    const bExpr = byId.get(span.childIds.find((id) => byId.get(id).kind === "expression"));

    const edit = { op: "remove-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: bExpr.id } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result, src);
    expect(next).not.toContain("{b}");
    expect(next).toContain("{a}");
  });

  it("does not refuse removal when the file contains a bare void element elsewhere", async () => {
    const src = `---\n---\n<div><img src="x.jpg"><p>Keep</p><p>Target</p></div>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const div = byId.get(byId.get(rootId).childIds[0]);
    const paragraphs = div.childIds.map((id) => byId.get(id)).filter((n) => n.tag === "p");
    const target = paragraphs[1];

    const edit = { op: "remove-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: target.id } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result, src);
    expect(next).not.toContain("Target");
    expect(next).toContain("Keep");
    expect(next).toContain('<img src="x.jpg">');
  });

  it("removes a bare void element directly", async () => {
    const src = `---\n---\n<div><img src="x.jpg"><p>Keep</p></div>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const div = byId.get(byId.get(rootId).childIds[0]);
    const img = byId.get(div.childIds.find((id) => byId.get(id).tag === "img"));

    const edit = { op: "remove-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: img.id } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result, src);
    expect(next).not.toContain("img");
    expect(next).toContain("<p>Keep</p>");
  });

  it("does not corrupt the frontmatter delimiter when removing the first top-level node with no gap to its sibling", async () => {
    const src = `---\nconst x = 1;\n---\n<div id="first">a</div><div id="second">b</div>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const [first] = byId.get(rootId).childIds.map((id) => byId.get(id));

    const edit = { op: "remove-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: first.id } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result, src);

    // A prior bug unconditionally trimmed the newline right after the frontmatter's
    // closing `---`, gluing it directly onto the next sibling (`---<div...`) whenever
    // nothing else supplied a replacement newline — which @astrojs/compiler silently
    // misparses as frontmatter-adjacent text instead of an element, with no diagnostic.
    const { ast } = await parse(next, { position: true });
    expect(ast.children[0].type).toBe("frontmatter");
    const secondDiv = ast.children.find((c) => c.type === "element" && c.name === "div");
    expect(secondDiv).toBeDefined();
  });
});

describe("resolveComponentStructure — insert-node", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "anglesite-cse4-"));
    mkdirSync(join(tmpDir, "src", "components"), { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function apply(resolution, before) {
    return before.slice(0, resolution.range.start) + resolution.replacement + before.slice(resolution.range.end);
  }

  it("inserts a plain element as the last child of a parent with existing children", async () => {
    const src = `---\n---\n<article><h2>Title</h2></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);

    const edit = {
      op: "insert-node",
      component: { path: "src/components/Card.astro", baseVersion, parentId: article.id, index: 1, node: { kind: "element", tag: "p" } },
    };
    const result = await resolveComponentStructure(tmpDir, edit);
    const next = apply(result, src);
    expect(next).toContain("<h2>Title</h2><p></p>");

    // Re-parses cleanly.
    const { ast } = await parse(next, { position: true });
    expect(ast).toBeDefined();
  });

  it("inserts a top-level element when parentId is the fragment root", async () => {
    const src = `---\n---\n<article></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { rootId } = await nodeIndex(src);

    const edit = {
      op: "insert-node",
      component: { path: "src/components/Card.astro", baseVersion, parentId: rootId, index: 1, node: { kind: "element", tag: "footer" } },
    };
    const result = await resolveComponentStructure(tmpDir, edit);
    const next = apply(result, src);
    // Whitespace-insensitive: insertion lands right after </article>'s own resolved span,
    // not necessarily preserving the original file's exact trailing-newline formatting.
    expect(next).toMatch(/<article><\/article>\s*<footer><\/footer>/);
  });

  it("inserts a slot", async () => {
    const src = `---\n---\n<article></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);

    const edit = {
      op: "insert-node",
      component: { path: "src/components/Card.astro", baseVersion, parentId: article.id, index: 0, node: { kind: "slot", slotName: "footer" } },
    };
    const result = await resolveComponentStructure(tmpDir, edit);
    const next = apply(result, src);
    expect(next).toContain('<slot name="footer" />');
  });

  it("inserts a component instance and adds its import", async () => {
    const src = `---\n---\n<article></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    mkdirSync(join(tmpDir, "src", "components"), { recursive: true });
    writeFileSync(join(tmpDir, "src", "components", "Badge.astro"), `---\n---\n<span>Badge</span>\n`);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);

    const edit = {
      op: "insert-node",
      component: {
        path: "src/components/Card.astro",
        baseVersion,
        parentId: article.id,
        index: 0,
        node: { kind: "component", tag: "Badge", componentPath: "src/components/Badge.astro" },
      },
    };
    const result = await resolveComponentStructure(tmpDir, edit);
    const next = apply(result, src);
    expect(next).toContain('import Badge from "./Badge.astro";');
    expect(next).toContain("<Badge />");

    const { ast } = await parse(next, { position: true });
    expect(ast).toBeDefined();
  });

  it("reuses an existing import instead of duplicating it", async () => {
    const src = `---\nimport Badge from "./Badge.astro";\n---\n<article><Badge label="a" /></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);

    const edit = {
      op: "insert-node",
      component: {
        path: "src/components/Card.astro",
        baseVersion,
        parentId: article.id,
        index: 1,
        node: { kind: "component", tag: "Badge", componentPath: "src/components/Badge.astro" },
      },
    };
    const result = await resolveComponentStructure(tmpDir, edit);
    const next = apply(result, src);
    expect(next.match(/import Badge/g)).toHaveLength(1);
  });

  it("refuses invalid-input when a component node has no componentPath", async () => {
    const src = `---\n---\n<article></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);

    const edit = {
      op: "insert-node",
      component: { path: "src/components/Card.astro", baseVersion, parentId: article.id, index: 0, node: { kind: "component", tag: "Badge" } },
    };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("invalid-input");
  });

  it("refuses no-match when parentId doesn't exist", async () => {
    const src = `---\n---\n<article></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const edit = {
      op: "insert-node",
      component: { path: "src/components/Card.astro", baseVersion, parentId: "n999", index: 0, node: { kind: "element", tag: "p" } },
    };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("no-match");
  });

  // Beyond the original plan's 7 cases: proves the resolveAllSpans-based insertion offset
  // (and its forward/backward resolvable-sibling search) works correctly when a preceding
  // sibling is a Unicode-containing text node rather than a spanned element — the case the
  // now-superseded raw node.span approach could not have handled reliably (see Task 5's
  // history: astral-plane Unicode earlier in the source corrupts the compiler's own byte
  // offsets for everything that follows).
  it("inserts before an element sibling that follows a Unicode-containing text node", async () => {
    const src = `---\n---\n<article>🎉 some text <h2>Title</h2></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);
    // children: [text("🎉 some text"), h2] — index 1 targets "right before the h2".
    expect(article.childIds.length).toBe(2);

    const edit = {
      op: "insert-node",
      component: { path: "src/components/Card.astro", baseVersion, parentId: article.id, index: 1, node: { kind: "element", tag: "p" } },
    };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result, src);

    // The new <p> lands immediately before <h2>, not corrupting the preceding Unicode text
    // or the h2's own content.
    expect(next).toContain("🎉 some text <p></p><h2>Title</h2>");

    const { ast } = await parse(next, { position: true });
    expect(ast).toBeDefined();
  });

  it("falls back to inserting after the preceding resolvable sibling when the target index lands on trailing text", async () => {
    const src = `---\n---\n<article><h2>Title</h2> trailing text</article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);
    // children are [h2, text] — index 1 targets the text node, which has no resolvable span.

    const edit = {
      op: "insert-node",
      component: { path: "src/components/Card.astro", baseVersion, parentId: article.id, index: 1, node: { kind: "element", tag: "p" } },
    };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result, src);
    expect(next).toContain("<h2>Title</h2><p></p> trailing text");

    const { ast } = await parse(next, { position: true });
    expect(ast).toBeDefined();
  });

  it("falls back to the childless insertion point when no child in the parent has a resolvable span", async () => {
    const src = `---\n---\n<article>just some text, no elements</article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);

    const edit = {
      op: "insert-node",
      component: { path: "src/components/Card.astro", baseVersion, parentId: article.id, index: 1, node: { kind: "element", tag: "p" } },
    };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result, src);
    expect(next).toContain("just some text, no elements<p></p>");
    expect(next.indexOf("<p></p>")).toBeLessThan(next.indexOf("</article>"));

    const { ast } = await parse(next, { position: true });
    expect(ast).toBeDefined();
  });
});

describe("resolveComponentStructure — move-node", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "anglesite-cse5-"));
    mkdirSync(join(tmpDir, "src", "components"), { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function apply(resolution, before) {
    return before.slice(0, resolution.range.start) + resolution.replacement + before.slice(resolution.range.end);
  }

  it("reorders two siblings under the same parent", async () => {
    const src = `---\n---\n<article><h2>A</h2><h3>B</h3></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);
    const [h2, h3] = article.childIds.map((id) => byId.get(id));

    const edit = { op: "move-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: h2.id, newParentId: article.id, newIndex: 1 } };
    const result = await resolveComponentStructure(tmpDir, edit);
    const next = apply(result, src);
    expect(next.indexOf("<h3>B</h3>")).toBeLessThan(next.indexOf("<h2>A</h2>"));

    const { ast } = await parse(next, { position: true });
    expect(ast).toBeDefined();
  });

  it("reparents a node into a different element", async () => {
    const src = `---\n---\n<article><h2>Title</h2></article><footer></footer>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const [article, footer] = byId.get(rootId).childIds.map((id) => byId.get(id));
    const h2 = byId.get(article.childIds[0]);

    const edit = { op: "move-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: h2.id, newParentId: footer.id, newIndex: 0 } };
    const result = await resolveComponentStructure(tmpDir, edit);
    const next = apply(result, src);
    expect(next).toContain("<footer><h2>Title</h2></footer>");
    expect(next).not.toContain("<article><h2>Title</h2></article>");

    const { ast } = await parse(next, { position: true });
    expect(ast).toBeDefined();
  });

  it("refuses invalid-input when moving a node into its own subtree", async () => {
    const src = `---\n---\n<article><section><h2>Title</h2></section></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);
    const section = byId.get(article.childIds[0]);

    const edit = { op: "move-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: article.id, newParentId: section.id, newIndex: 0 } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("invalid-input");
  });

  it("refuses no-match when nodeId doesn't exist", async () => {
    const src = `---\n---\n<article></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { rootId } = await nodeIndex(src);
    const edit = { op: "move-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: "n999", newParentId: rootId, newIndex: 0 } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("no-match");
  });

  // Beyond the brief's original 4 cases: the two tests above both move a node FORWARD (its
  // new position lands after its old one in the source), so the offset-shift-on-insert-side
  // arithmetic only ever exercises the "insertion point at/after the removal point" branch.
  // This test exercises the opposite direction — moving the LAST of three siblings to become
  // the FIRST — so the insertion point falls BEFORE the node's own current position, and no
  // offset-shift is needed on the insert side (the removal happens entirely after the splice).
  it("moves a node to an earlier position, where the insertion point precedes the node's own current span", async () => {
    const src = `---\n---\n<article><h2>A</h2><h3>B</h3><p>C</p></article>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const article = byId.get(byId.get(rootId).childIds[0]);
    const [, , p] = article.childIds.map((id) => byId.get(id));

    const edit = { op: "move-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: p.id, newParentId: article.id, newIndex: 0 } };
    const result = await resolveComponentStructure(tmpDir, edit);
    const next = apply(result, src);
    expect(next).toContain("<article><p>C</p><h2>A</h2><h3>B</h3></article>");

    const { ast } = await parse(next, { position: true });
    expect(ast).toBeDefined();
  });

  // Beyond the brief's original 4 cases: proves the insert-side fallback logic Task 6 added
  // to applyInsertNode (forward search for a resolvable sibling, then backward fallback) also
  // works correctly when move-node's destination parent has a text-kind sibling sitting right
  // at the target index — the moved node must land after the resolvable <span>, not swallowed
  // into (or corrupting) the unresolvable trailing text.
  it("moves a node into a destination parent whose target index lands on a trailing text sibling", async () => {
    const src = `---\n---\n<article><h2>Title</h2></article><footer><span>X</span> trailing text</footer>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const [article, footer] = byId.get(rootId).childIds.map((id) => byId.get(id));
    const h2 = byId.get(article.childIds[0]);
    // footer's children are [span, text] — index 1 targets the unresolvable trailing text.
    expect(footer.childIds.length).toBe(2);

    const edit = { op: "move-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: h2.id, newParentId: footer.id, newIndex: 1 } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result, src);
    expect(next).toContain("<span>X</span><h2>Title</h2> trailing text");
    expect(next).not.toContain("<article><h2>Title</h2></article>");

    const { ast } = await parse(next, { position: true });
    expect(ast).toBeDefined();
  });

  it("does not corrupt the frontmatter delimiter when moving away the first top-level node with no gap to its sibling", async () => {
    const src = `---\nconst x = 1;\n---\n<div id="first">a</div><div id="second">b</div><footer></footer>\n`;
    writeFileSync(join(tmpDir, "src", "components", "Card.astro"), src);
    const baseVersion = fileVersion(src);
    const { byId, rootId } = await nodeIndex(src);
    const [first, , footer] = byId.get(rootId).childIds.map((id) => byId.get(id));

    const edit = { op: "move-node", component: { path: "src/components/Card.astro", baseVersion, nodeId: first.id, newParentId: footer.id, newIndex: 0 } };
    const result = await resolveComponentStructure(tmpDir, edit);
    expect(result.refused).toBeFalsy();
    const next = apply(result, src);

    // Same frontmatter-delimiter corruption applyRemoveNode's regression test guards
    // against — applyMoveNode's old-location cleanup shares the identical trim logic.
    const { ast } = await parse(next, { position: true });
    expect(ast.children[0].type).toBe("frontmatter");
    const secondDiv = ast.children.find((c) => c.type === "element" && c.name === "div");
    expect(secondDiv).toBeDefined();
  });
});

describe("resolveComponentStructure — invertible ops (insertBlock/moveBlock/deleteBlock/setProp)", () => {
  let tmpDir;
  let projectRoot;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "anglesite-cse6-"));
    projectRoot = tmpDir;
    mkdirSync(join(projectRoot, "src", "pages"), { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function writePage(source) {
    writeFileSync(join(projectRoot, "src", "pages", "index.astro"), source);
  }

  it("setProp's inverse restores the previous attribute value", async () => {
    const source = `---\n---\n<div id="a" title="old">x</div>\n`;
    writePage(source);
    const { byId } = await indexSource(source);
    const divId = [...byId.values()].find((n) => n.tag === "div").id;
    const result = await resolveComponentStructure(projectRoot, {
      op: "setProp",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), nodeId: divId, name: "title", value: "new" },
    });
    expect(result.inverse).toEqual({
      op: "setProp",
      component: { path: "src/pages/index.astro", nodeId: divId, name: "title", value: "old" },
    });
  });

  it("setProp's inverse removes an attribute that didn't exist before", async () => {
    const source = `---\n---\n<div id="a">x</div>\n`;
    writePage(source);
    const { byId } = await indexSource(source);
    const divId = [...byId.values()].find((n) => n.tag === "div").id;
    const result = await resolveComponentStructure(projectRoot, {
      op: "setProp",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), nodeId: divId, name: "title", value: "new" },
    });
    expect(result.inverse.component.value).toBeNull();
  });

  it("deleteBlock's inverse is a raw insertBlock reconstructing the exact removed markup", async () => {
    const source = `---\n---\n<main><p id="keep">a</p><p id="gone">b</p></main>\n`;
    writePage(source);
    const { byId } = await indexSource(source);
    const main = [...byId.values()].find((n) => n.tag === "main");
    const gone = [...byId.values()].find((n) => n.tag === "p" && n.attrs.some((a) => a.name === "id" && a.value === "gone"));
    const goneIndex = main.childIds.indexOf(gone.id);
    const result = await resolveComponentStructure(projectRoot, {
      op: "deleteBlock",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), nodeId: gone.id },
    });
    expect(result.inverse.op).toBe("insertBlock");
    expect(result.inverse.component.parentId).toBe(main.id);
    expect(result.inverse.component.index).toBe(goneIndex);
    expect(result.inverse.component.node).toEqual({ kind: "raw", markup: `<p id="gone">b</p>` });
  });

  // #2316: a delete's inverse carries the removed subtree's component imports, and a raw insert
  // re-adds them — so undo, or the app pasting a cut block, restores a pruned import.
  describe("component imports on raw inserts (#2316)", () => {
    const PAGE = `---\nimport Callout from "../components/Callout.astro";\nimport Icon from "@/components/Icon.astro";\n---\n<main><p id="keep">a</p><Callout title="x"><Icon /><p>in</p></Callout></main>\n`;

    async function deleteCallout() {
      writePage(PAGE);
      const { byId } = await indexSource(PAGE);
      const callout = [...byId.values()].find((n) => n.tag === "Callout");
      return resolveComponentStructure(projectRoot, {
        op: "deleteBlock",
        component: { path: "src/pages/index.astro", baseVersion: fileVersion(PAGE), nodeId: callout.id },
      });
    }

    it("deleteBlock's inverse lists the removed subtree's imports: relative as componentPath, others verbatim", async () => {
      const result = await deleteCallout();
      expect(result.replacement).not.toContain("import Callout");
      expect(result.replacement).not.toContain("import Icon");
      expect(result.inverse.component.node.imports).toEqual([
        { localName: "Callout", componentPath: "src/components/Callout.astro" },
        { localName: "Icon", specifier: "@/components/Icon.astro" },
      ]);
    });

    it("replaying the inverse restores the markup and both pruned imports", async () => {
      const deleted = await deleteCallout();
      const afterDelete = deleted.replacement;
      writePage(afterDelete);
      const replay = await resolveComponentStructure(projectRoot, {
        op: deleted.inverse.op,
        component: { ...deleted.inverse.component, baseVersion: fileVersion(afterDelete) },
      });
      expect(replay.refused).toBeUndefined();
      expect(replay.replacement).toContain(`import Callout from "../components/Callout.astro";`);
      expect(replay.replacement).toContain(`import Icon from "@/components/Icon.astro";`);
      expect(replay.replacement).toContain(`<Callout title="x"><Icon /><p>in</p></Callout>`);
    });

    it("a raw insert into another file computes the specifier relative to that file", async () => {
      const deleted = await deleteCallout();
      mkdirSync(join(projectRoot, "src", "pages", "blog"), { recursive: true });
      const other = `---\n---\n<article></article>\n`;
      writeFileSync(join(projectRoot, "src", "pages", "blog", "post.astro"), other);
      const { byId } = await indexSource(other);
      const article = [...byId.values()].find((n) => n.tag === "article");
      const result = await resolveComponentStructure(projectRoot, {
        op: "insertBlock",
        component: { path: "src/pages/blog/post.astro", baseVersion: fileVersion(other), parentId: article.id, index: 0, node: deleted.inverse.component.node },
      });
      expect(result.refused).toBeUndefined();
      expect(result.replacement).toContain(`import Callout from "../../components/Callout.astro";`);
      expect(result.replacement).toContain(`<article><Callout title="x">`);
    });

    it("a raw insert into a file with no frontmatter synthesizes one", async () => {
      const bare = `<main></main>\n`;
      writePage(bare);
      const { byId } = await indexSource(bare);
      const main = [...byId.values()].find((n) => n.tag === "main");
      const result = await resolveComponentStructure(projectRoot, {
        op: "insertBlock",
        component: {
          path: "src/pages/index.astro", baseVersion: fileVersion(bare), parentId: main.id, index: 0,
          node: { kind: "raw", markup: `<Callout />`, imports: [{ localName: "Callout", componentPath: "src/components/Callout.astro" }] },
        },
      });
      expect(result.refused).toBeUndefined();
      expect(result.replacement.startsWith(`---\nimport Callout from "../components/Callout.astro";\n---\n<main><Callout /></main>`)).toBe(true);
      expect(result.inverse.op).toBe("deleteBlock");
    });

    it("an import the page already has is not added twice", async () => {
      const page = `---\nimport Callout from "../components/Callout.astro";\n---\n<main><Callout /></main>\n`;
      writePage(page);
      const { byId } = await indexSource(page);
      const main = [...byId.values()].find((n) => n.tag === "main");
      const result = await resolveComponentStructure(projectRoot, {
        op: "insertBlock",
        component: {
          path: "src/pages/index.astro", baseVersion: fileVersion(page), parentId: main.id, index: 1,
          node: { kind: "raw", markup: `<Callout />`, imports: [{ localName: "Callout", componentPath: "src/components/Callout.astro" }] },
        },
      });
      expect(result.replacement.match(/import Callout/g)).toHaveLength(1);
    });

    it.each([
      ["a local name imported from a different file", [{ localName: "Callout", componentPath: "src/components/Other.astro" }], "already imports"],
      ["an entry with both componentPath and specifier", [{ localName: "X", componentPath: "src/components/X.astro", specifier: "@/X.astro" }], "exactly one"],
      ["a localName that isn't an identifier", [{ localName: "X; evil()", specifier: "@/X.astro" }], "identifier"],
      ["a specifier with a quote", [{ localName: "X", specifier: `@/X.astro"; evil()` }], "quotes"],
      ["a componentPath outside the project", [{ localName: "X", componentPath: "../X.astro" }], "project-relative"],
    ])("refuses %s", async (_label, imports, message) => {
      const page = `---\nimport Callout from "../components/Callout.astro";\n---\n<main></main>\n`;
      writePage(page);
      const { byId } = await indexSource(page);
      const main = [...byId.values()].find((n) => n.tag === "main");
      const result = await resolveComponentStructure(projectRoot, {
        op: "insertBlock",
        component: { path: "src/pages/index.astro", baseVersion: fileVersion(page), parentId: main.id, index: 0, node: { kind: "raw", markup: `<p>x</p>`, imports } },
      });
      expect(result.refused).toBe(true);
      expect(result.detail).toContain(message);
    });
  });

  it("insertBlock's inverse is a deleteBlock targeting the newly created node's post-edit id", async () => {
    const source = `---\n---\n<main></main>\n`;
    writePage(source);
    const { byId } = await indexSource(source);
    const main = [...byId.values()].find((n) => n.tag === "main");
    const result = await resolveComponentStructure(projectRoot, {
      op: "insertBlock",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), parentId: main.id, index: 0, node: { kind: "element", tag: "p" } },
    });
    expect(result.inverse.op).toBe("deleteBlock");
    // Re-parse the RESULT and confirm the inverse's nodeId actually resolves to the inserted <p>.
    const rewritten = result.replacement; // whole-file replacement per the {start:0,end:len} range
    const { byId: newById } = await indexSource(rewritten);
    const target = newById.get(result.inverse.component.nodeId);
    expect(target?.tag).toBe("p");
  });

  // Anglesite/Anglesite#2831: the second insert added the import again, and the page couldn't build.
  it.each([
    ["ends with an import", `---\nimport Base from "../components/Base.astro";\n---\n<Base>\n  <p>Hi</p>\n</Base>\n`, `import Base from "../components/Base.astro";\nimport Card from "../components/Card.astro";`],
    ["is empty", `---\n---\n<main>\n  <p>Hi</p>\n</main>\n`, `import Card from "../components/Card.astro";`],
  ])("inserts a component twice with one import when the frontmatter %s, and undoes both", async (_, source, imports) => {
    const path = "src/pages/index.astro";
    const run = async (op, current, component) => {
      writePage(current);
      const result = await resolveComponentStructure(projectRoot, { op, component: { path, baseVersion: fileVersion(current), ...component } });
      expect(result.refused).toBeFalsy();
      return result;
    };
    const node = { kind: "component", tag: "Card", componentPath: "src/components/Card.astro" };
    const { rootId, byId } = await indexSource(source);
    const parentId = byId.get(rootId).childIds[0];
    const first = await run("insertBlock", source, { parentId, index: 1, node });
    const second = await run("insertBlock", first.replacement, { parentId, index: 2, node });
    expect(second.replacement.startsWith(`---\n${imports}\n---\n<`)).toBe(true);
    expect(second.replacement.match(/<Card \/>/g)).toHaveLength(2);

    const undoSecond = await run("deleteBlock", second.replacement, { nodeId: second.inverse.component.nodeId });
    expect(undoSecond.replacement).toBe(first.replacement);
    const undoFirst = await run("deleteBlock", undoSecond.replacement, { nodeId: first.inverse.component.nodeId });
    // An empty frontmatter gets one blank line; Astro reads both the same.
    expect(undoFirst.replacement.replace("---\n\n---", "---\n---")).toBe(source);
  });

  it("inserts an element that has no end tag as one tag", async () => {
    const source = `<main>\n  <p>Hi</p>\n</main>\n`;
    writePage(source);
    const { rootId, byId } = await indexSource(source);
    const result = await resolveComponentStructure(projectRoot, {
      op: "insertBlock",
      component: {
        path: "src/pages/index.astro", baseVersion: fileVersion(source),
        parentId: byId.get(rootId).childIds[0], index: 1, node: { kind: "element", tag: "img" },
      },
    });
    expect(result.replacement).toBe(`<main>\n  <p>Hi</p>\n  <img />\n</main>\n`);
  });

  it("duplicateBlock copies the whole subtree as the next sibling, and its inverse deletes the copy", async () => {
    const source = `---\n---\n<main>\n  <section class="hero">\n    <h2>Title</h2>\n    <p>Body <em>text</em></p>\n  </section>\n  <footer></footer>\n</main>\n`;
    writePage(source);
    const { byId } = await indexSource(source);
    const section = [...byId.values()].find((n) => n.tag === "section");
    const result = await resolveComponentStructure(projectRoot, {
      op: "duplicateBlock",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), nodeId: section.id },
    });
    expect(result.refused).toBeFalsy();
    const sectionMarkup = `<section class="hero">\n    <h2>Title</h2>\n    <p>Body <em>text</em></p>\n  </section>`;
    expect(result.replacement).toBe(
      `---\n---\n<main>\n  ${sectionMarkup}\n  ${sectionMarkup}\n  <footer></footer>\n</main>\n`,
    );

    // The inverse targets the COPY (the second <section>), not the original.
    expect(result.inverse.op).toBe("deleteBlock");
    const { byId: newById } = await indexSource(result.replacement);
    const main = [...newById.values()].find((n) => n.tag === "main");
    const sections = main.childIds.map((id) => newById.get(id)).filter((n) => n.tag === "section");
    expect(sections).toHaveLength(2);
    expect(result.inverse.component.nodeId).toBe(sections[1].id);

    // Applying the inverse gives back the original source, byte for byte.
    writePage(result.replacement);
    const undone = await resolveComponentStructure(projectRoot, {
      op: "deleteBlock",
      component: { ...result.inverse.component, baseVersion: fileVersion(result.replacement) },
    });
    expect(undone.replacement).toBe(source);
  });

  it("duplicateBlock keeps a component instance's import as is (the copy is in the same file)", async () => {
    const source = `---\nimport Card from "../components/Card.astro";\n---\n<Card title="A"><p>child</p></Card>\n`;
    writePage(source);
    const { byId } = await indexSource(source);
    const card = [...byId.values()].find((n) => n.tag === "Card");
    const result = await resolveComponentStructure(projectRoot, {
      op: "duplicateBlock",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), nodeId: card.id },
    });
    expect(result.refused).toBeFalsy();
    expect(result.replacement).toBe(
      `---\nimport Card from "../components/Card.astro";\n---\n<Card title="A"><p>child</p></Card>\n<Card title="A"><p>child</p></Card>\n`,
    );
  });

  it("duplicateBlock refuses a text node, the root, and an unknown id", async () => {
    const source = `---\n---\n<p>hello</p>\n`;
    writePage(source);
    const { byId, rootId } = await indexSource(source);
    const text = [...byId.values()].find((n) => n.kind === "text" && n.parentId !== rootId);
    const base = { path: "src/pages/index.astro", baseVersion: fileVersion(source) };
    for (const nodeId of [text.id, rootId, "n999"]) {
      const result = await resolveComponentStructure(projectRoot, { op: "duplicateBlock", component: { ...base, nodeId } });
      expect(result.refused).toBe(true);
    }
    const missing = await resolveComponentStructure(projectRoot, { op: "duplicateBlock", component: base });
    expect(missing.reason).toBe("invalid-input");
  });

  it("moveBlock's inverse moves the node back to its original parent/index", async () => {
    const source = `---\n---\n<main><section id="from"><p id="m">x</p></section><section id="to"></section></main>\n`;
    writePage(source);
    const { byId } = await indexSource(source);
    const p = [...byId.values()].find((n) => n.attrs.some((a) => a.name === "id" && a.value === "m"));
    const to = [...byId.values()].find((n) => n.attrs.some((a) => a.name === "id" && a.value === "to"));
    const result = await resolveComponentStructure(projectRoot, {
      op: "moveBlock",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), nodeId: p.id, newParentId: to.id, newIndex: 0 },
    });
    const { byId: newById } = await indexSource(result.replacement);
    const movedBack = newById.get(result.inverse.component.nodeId);
    expect(movedBack?.attrs.some((a) => a.name === "id" && a.value === "m")).toBe(true);
    const newFromParent = [...newById.values()].find((n) => n.attrs.some((a) => a.name === "id" && a.value === "from"));
    expect(result.inverse.component.newParentId).toBe(newFromParent.id);
    expect(result.inverse.component.newIndex).toBe(0);
  });

  // The fragment root has no lexical span (resolveAllSpans never spans it), so
  // computeMoveInverse's root-parent branch takes a special path (reusing the fresh re-parse's
  // deterministic "n0" root id directly instead of offset-matching) — every other moveBlock test
  // above moves a node whose original parent is a real, spanned element, so this exercises the
  // root special-case explicitly (reviewer-flagged coverage gap).
  it("moveBlock's inverse resolves newParentId to the fresh root id when the original parent is the fragment root", async () => {
    const source = `---\n---\n<h1>Top</h1>\n<p id="m">x</p><footer id="f"></footer>\n`;
    writePage(source);
    const { byId, rootId } = await indexSource(source);
    const rootChildren = byId.get(rootId).childIds.map((id) => byId.get(id));
    const p = rootChildren.find((n) => n.tag === "p");
    const footer = rootChildren.find((n) => n.tag === "footer");
    expect(p.parentId).toBe(rootId); // genuinely top-level: a direct child of the fragment root

    const result = await resolveComponentStructure(projectRoot, {
      op: "moveBlock",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), nodeId: p.id, newParentId: footer.id, newIndex: 0 },
    });
    expect(result.refused).toBeFalsy();
    expect(result.inverse.op).toBe("moveBlock");

    const { rootId: newRootId } = await indexSource(result.replacement);
    expect(result.inverse.component.newParentId).toBe(newRootId);
    expect(result.inverse.component.newIndex).toBe(1); // p was root's 2nd child: [h1, p, footer]
  });

  it("insertBlock resolves manifestBlock to the registered component's tag/path", async () => {
    writeFileSync(join(projectRoot, "blocks.manifest.json"), JSON.stringify({
      schemaVersion: "anglesite-block-manifest/1",
      modules: [{ path: "src/components/Testimonial.astro", export: "Testimonial", name: "Testimonial" }],
    }));
    mkdirSync(join(projectRoot, "src", "components"), { recursive: true });
    writeFileSync(join(projectRoot, "src", "components", "Testimonial.astro"), `---\n---\n<blockquote>Great!</blockquote>\n`);
    const source = `---\n---\n<main></main>\n`;
    writePage(source);
    const { byId } = await indexSource(source);
    const main = [...byId.values()].find((n) => n.tag === "main");
    const result = await resolveComponentStructure(projectRoot, {
      op: "insertBlock",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), parentId: main.id, index: 0, manifestBlock: "Testimonial" },
    });
    expect(result.replacement).toContain("<Testimonial");
    expect(result.replacement).toContain(`import Testimonial from`);
  });

  // Final review — Important: insertBlock's `node.kind: "raw"` accepts arbitrary caller-supplied
  // markup with zero validation beyond `typeof === "string"` (componentEditSchema). Malformed
  // markup used to get spliced into the file anyway (a success response with no inverse),
  // producing an unparseable file with no way to undo it. Reuses computeInsertInverse's own
  // re-parse-and-locate check: when it can't find a single well-formed node starting exactly at
  // the insertion offset, refuse the WHOLE op rather than writing broken markup.
  it("refuses a raw insertBlock whose markup doesn't parse as a single well-formed node", async () => {
    const source = `---\n---\n<main></main>\n`;
    writePage(source);
    const { byId } = await indexSource(source);
    const main = [...byId.values()].find((n) => n.tag === "main");
    const before = readFileSync(join(projectRoot, "src/pages/index.astro"), "utf-8");
    const result = await resolveComponentStructure(projectRoot, {
      op: "insertBlock",
      component: {
        path: "src/pages/index.astro", baseVersion: fileVersion(source), parentId: main.id, index: 0,
        node: { kind: "raw", markup: "</div><script>x()</script>" },
      },
    });
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("invalid-input");
    // Refusing at resolve time means nothing was ever written to disk.
    expect(readFileSync(join(projectRoot, "src/pages/index.astro"), "utf-8")).toBe(before);
  });

  // Well-formed raw markup must still succeed with a real computed inverse — the fix above must
  // not broaden the refusal beyond genuinely malformed markup.
  it("still accepts well-formed raw insertBlock markup with a computed inverse", async () => {
    const source = `---\n---\n<main></main>\n`;
    writePage(source);
    const { byId } = await indexSource(source);
    const main = [...byId.values()].find((n) => n.tag === "main");
    const result = await resolveComponentStructure(projectRoot, {
      op: "insertBlock",
      component: {
        path: "src/pages/index.astro", baseVersion: fileVersion(source), parentId: main.id, index: 0,
        node: { kind: "raw", markup: `<p id="gone">b</p>` },
      },
    });
    expect(result.refused).toBeFalsy();
    expect(result.inverse.op).toBe("deleteBlock");
  });

  // Final review — Important: an invalid blocks.manifest.json used to propagate as an untyped
  // BlockManifestError exception straight out of resolveComponentStructure instead of a normal
  // refusal — the module's own established pattern (every other resolver here returns
  // `refuse(reason, detail)`, never throws for a data-shaped problem).
  it("refuses cleanly (rather than throwing) when insertBlock's manifestBlock resolves against a malformed manifest", async () => {
    writeFileSync(join(projectRoot, "blocks.manifest.json"), "{ not valid json");
    const source = `---\n---\n<main></main>\n`;
    writePage(source);
    const { byId } = await indexSource(source);
    const main = [...byId.values()].find((n) => n.tag === "main");
    const result = await resolveComponentStructure(projectRoot, {
      op: "insertBlock",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), parentId: main.id, index: 0, manifestBlock: "Testimonial" },
    });
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("parse-failed");
  });
});
