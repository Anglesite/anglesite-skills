import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "@astrojs/compiler";
import { z } from "zod";
import { buildTemplateNodeIndex } from "../server/component-node-index.mjs";
import { fileVersion } from "../server/file-version.mjs";
import { resolve } from "../server/patcher.mjs";
import { applyEditInputShape } from "../server/apply-edit-schema.mjs";

const path = "src/pages/index.astro";
let projectRoot: string;
beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "anglesite-replace-blocks-"));
  mkdirSync(join(projectRoot, "src", "pages"), { recursive: true });
  mkdirSync(join(projectRoot, "src", "components"), { recursive: true });
});
afterEach(() => rmSync(projectRoot, { recursive: true, force: true }));

type Spec = Record<string, unknown>;

/** The ids of the elements with these tags or text previews, in source order. */
async function ids(source: string, pick: (n: { tag?: string; kind: string }) => boolean): Promise<string[]> {
  const { ast } = await parse(source, { position: true });
  const { byId } = buildTemplateNodeIndex(ast, source);
  return [...byId.values()].filter(pick).map((n) => n.id);
}
const tag = (...names: string[]) => (n: { tag?: string }) => n.tag !== undefined && names.includes(n.tag);

async function send(source: string, component: Spec) {
  writeFileSync(join(projectRoot, path), source);
  const edit = { id: "1", path, op: "replaceBlocks", component: { path, baseVersion: fileVersion(source), ...component } };
  expect(z.object(applyEditInputShape).safeParse(edit).error).toBeUndefined();
  return resolve(projectRoot, edit) as Promise<any>;
}

/** Replaces, checks that the inverse gives every byte back and that redo works, and returns the page. */
async function replace(source: string, nodeIds: string[], nodes: Spec[]): Promise<string> {
  const done = await send(source, { nodeIds, nodes });
  expect(done.refused, done.detail).toBeFalsy();
  expect(done.range).toEqual({ start: 0, end: source.length });
  const undone = await send(done.replacement, done.inverse.component);
  expect(undone.refused, undone.detail).toBeFalsy();
  expect(undone.replacement).toBe(source);
  const redone = await send(source, undone.inverse.component);
  expect(redone.replacement).toBe(done.replacement);
  return done.replacement;
}

const page = (body: string) => `---\nconst x = 1;\n---\n<main>\n  ${body}\n</main>\n`;
const text = (t: string, ...marks: string[]) => ({ text: t, marks });

describe("replaceBlocks", () => {
  describe("lists in lists", () => {
    const existing = (...nodeIds: string[]) => nodeIds.map((nodeId) => ({ kind: "existing", nodeId }));
    const list = `<ul class="x">\n    <li id="a">a</li>\n    <li>b <em>it</em></li>\n    <li>c</li>\n  </ul>`;

    it("moves an item into a new list in the item before it, and into the list that is there", async () => {
      const source = page(list);
      const [a, b, c] = await ids(source, tag("li"));
      const nested = await replace(source, [a, b], [
        { kind: "element", tag: "li", attrsFrom: a, runs: [text("a")], children: [{ kind: "element", tag: "ul", children: existing(b) }] },
      ]);
      expect(nested).toBe(page(
        `<ul class="x">\n    <li id="a">a\n      <ul>\n        <li>b <em>it</em></li>\n      </ul>\n    </li>\n    <li>c</li>\n  </ul>`));
      const [, inner] = await ids(nested, tag("ul"));
      const [a2, b2, c2] = await ids(nested, tag("li"));
      expect(c).toBeDefined();
      expect(await replace(nested, [a2, c2], [
        { kind: "element", tag: "li", attrsFrom: a2, runs: [text("a")], children: [{ kind: "element", tag: "ul", attrsFrom: inner, children: existing(b2, c2) }] },
      ])).toBe(page(
        `<ul class="x">\n    <li id="a">a\n      <ul>\n        <li>b <em>it</em></li>\n        <li>c</li>\n      </ul>\n    </li>\n  </ul>`));
    });

    it("moves an item out, with the items after it in a list of its own", async () => {
      const source = page(`<ul>\n    <li>a\n      <ul>\n        <li>b</li>\n        <li>c</li>\n        <li>d</li>\n      </ul>\n    </li>\n  </ul>`);
      const [, inner] = await ids(source, tag("ul"));
      const [a, b, c, d] = await ids(source, tag("li"));
      const part = (...nodeIds: string[]) => ({ kind: "element", tag: "ul", attrsFrom: inner, children: existing(...nodeIds) });
      expect(await replace(source, [a], [
        { kind: "element", tag: "li", attrsFrom: a, runs: [text("a")], children: [part(b)] },
        { kind: "element", tag: "li", attrsFrom: c, runs: [text("c")], children: [part(d)] },
      ])).toBe(page(
        `<ul>\n    <li>a\n      <ul>\n        <li>b</li>\n      </ul>\n    </li>\n    <li>c\n      <ul>\n        <li>d</li>\n      </ul>\n    </li>\n  </ul>`));
    });
  });

  describe("comments between the children of a replaced block", () => {
    const list = `<ul class="x">\n    <!-- keep in step with the menu -->\n    <li>a</li>\n\n    <!-- b is new --><li>b</li>\n    <li>c</li> <!-- last -->\n  </ul>`;
    const item = (t: string) => ({ kind: "element", tag: "p", runs: [text(t)] });
    const part = (from: string, ...children: string[]) => ({
      kind: "element", tag: "ul", attrsFrom: from, children: children.map((nodeId) => ({ kind: "existing", nodeId })),
    });

    it("stay where they are when an item leaves the list, with the space between the items", async () => {
      const source = page(list);
      const [ul] = await ids(source, tag("ul"));
      const [a, b, c] = await ids(source, tag("li"));
      expect(await replace(source, [ul], [part(ul, a, b), item("c")])).toBe(page(
        `<ul class="x">\n    <!-- keep in step with the menu -->\n    <li>a</li>\n\n    <!-- b is new --><li>b</li>\n    <!-- last -->\n  </ul>\n  <p>c</p>`));
      expect(await replace(source, [ul], [part(ul, a), item("b"), part(ul, c)])).toBe(page(
        `<ul class="x">\n    <!-- keep in step with the menu -->\n    <li>a</li>\n\n    <!-- b is new -->\n  </ul>\n  <p>b</p>\n  <ul class="x">\n    <li>c</li> <!-- last -->\n  </ul>`));
      expect(await replace(source, [ul], [item("a"), part(ul, b, c)])).toBe(page(
        `<p>a</p>\n  <ul class="x">\n    <!-- keep in step with the menu -->\n    <!-- b is new --><li>b</li>\n    <li>c</li> <!-- last -->\n  </ul>`));
    });

    it("stay in a list on one line", async () => {
      const source = `<div><ul><!-- 1 --><li>a</li><!-- 2 --><li>b</li></ul></div>`;
      const [ul] = await ids(source, tag("ul"));
      const [a, b] = await ids(source, tag("li"));
      expect(await replace(source, [ul], [part(ul, a), item("b")])).toBe(
        `<div><ul><!-- 1 --><li>a</li><!-- 2 --></ul><p>b</p></div>`);
      expect(await replace(source, [ul], [item("a"), part(ul, b)])).toBe(
        `<div><p>a</p><ul><!-- 1 --><!-- 2 --><li>b</li></ul></div>`);
    });

    it("refuses an edit that would delete one", async () => {
      const source = page(`<ul>\n    <!-- only -->\n    <li>a</li>\n  </ul>`);
      const [ul] = await ids(source, tag("ul"));
      expect(await send(source, { nodeIds: [ul], nodes: [item("a")] })).toMatchObject({ refused: true, reason: "unsupported-content" });
    });
  });

  it("writes an address, and text with any inline text element", async () => {
    const source = page(`<p>One</p>`);
    const [p] = await ids(source, tag("p"));
    const nodes = [{ kind: "element", tag: "address", runs: [text("H"), text("2", "sub"), text("O "), text("⌘", "strong", "kbd")] }];
    expect(await replace(source, [p], nodes)).toBe(page(`<address>H<sub>2</sub>O <strong><kbd>⌘</kbd></strong></address>`));
  });

  it("writes text with a date, two readings, a direction and a place to break", async () => {
    const source = page(`<p>One</p>`);
    const [p] = await ids(source, tag("p"));
    const runs = [
      { text: "Jan 5", marks: [], time: "2027-01-05" }, { text: ", ", marks: [] }, { text: "漢", marks: [], ruby: "kan", rp: ["(", ")"] },
      { text: "字", marks: [], ruby: "ji", rubyStart: "pair" },
      { text: " ", marks: [] }, { text: "abc", marks: ["bdo-rtl"] }, { text: "\u200b", marks: [], wbr: true }, { text: "def", marks: ["b"] },
    ];
    expect(await replace(source, [p], [{ kind: "element", tag: "p", runs }])).toBe(
      page(`<p><time datetime="2027-01-05">Jan 5</time>, <ruby>漢<rp>(</rp><rt>kan</rt><rp>)</rp>字<rt>ji</rt></ruby> <bdo dir="rtl">abc</bdo><wbr><b>def</b></p>`));
  });

  it("writes a text with a formula, and refuses one that isn't a whole <math>", async () => {
    const source = page("<p>One</p>");
    const [p] = await ids(source, tag("p"));
    const nodes = (math: string) => [{ kind: "element", tag: "p", runs: [text("So "), { text: "\ufffc", marks: [], math }] }];
    expect(await replace(source, [p], nodes("<math><mi>x</mi></math>"))).toBe(page("<p>So <math><mi>x</mi></math></p>"));
    expect(await send(source, { nodeIds: [p], nodes: nodes("<math><mi>x</mi>") })).toMatchObject({ refused: true, reason: "invalid-input" });
  });

  it("replaces a formula that is a block", async () => {
    const old = `<math display="block">\n    <mi>x</mi><!-- y -->\n  </math>`;
    const source = page(`<p>One</p>\n  ${old}\n  <p>Two</p>`);
    const [math] = await ids(source, tag("math"));
    const markup = `<math display="block"><mi>z</mi></math>`;
    expect(await replace(source, [math], [{ kind: "raw", markup }])).toBe(source.replace(old, markup));
  });

  it("splits a paragraph in two, and gives back the ids of both", async () => {
    const source = page(`<p id="a" class="lede">Open <strong>daily</strong>. Closed Mondays.</p>\n  <p>Next</p>`);
    const [p] = await ids(source, tag("p"));
    const nodes = [
      { kind: "element", tag: "p", attrsFrom: p, runs: [text("Open "), text("daily", "strong"), text(".")] },
      { kind: "element", tag: "p", attrsFrom: p, runs: [text(" Closed Mondays.")] },
    ];
    const after = await replace(source, [p], nodes);
    expect(after).toBe(
      page(`<p id="a" class="lede">Open <strong>daily</strong>.</p>\n  <p class="lede">Closed Mondays.</p>\n  <p>Next</p>`),
    );
    const done = await send(source, { nodeIds: [p], nodes });
    expect(done.inverse.component.nodeIds).toEqual((await ids(after, tag("p"))).slice(0, 2));
  });

  it("joins two blocks into one", async () => {
    const source = page(`<h2>Hours</h2>\n\n  <p>Daily</p>\n  <p>Next</p>`);
    const [h, p] = await ids(source, tag("h2", "p"));
    expect(await replace(source, [h, p], [{ kind: "element", tag: "h2", attrsFrom: h, runs: [text("HoursDaily")] }])).toBe(
      page(`<h2>HoursDaily</h2>\n  <p>Next</p>`),
    );
  });

  it("starts an empty paragraph", async () => {
    const source = page(`<p>One</p>`);
    const [p] = await ids(source, tag("p"));
    expect(await replace(source, [p], [{ kind: "existing", nodeId: p }, { kind: "element", tag: "p", runs: [] }])).toBe(
      page(`<p>One</p>\n  <p></p>`),
    );
  });

  it("writes a nested list on its own lines", async () => {
    const source = page(`<p>One</p>`);
    const [p] = await ids(source, tag("p"));
    const item = (t: string, ...children: Spec[]) => ({ kind: "element", tag: "li", runs: [text(t)], ...(children.length ? { children } : {}) });
    const list = { kind: "element", tag: "ul", children: [item("One", { kind: "element", tag: "ol", children: [item("Inner")] }), item("Two")] };
    expect(await replace(source, [p], [list])).toBe(
      page(`<ul>\n    <li>One\n      <ol>\n        <li>Inner</li>\n      </ol>\n    </li>\n    <li>Two</li>\n  </ul>`),
    );
  });

  it("adds no whitespace to code, or to a page that is all on one line", async () => {
    const source = page(`<p>One</p>`);
    const [p] = await ids(source, tag("p"));
    const code = { kind: "element", tag: "pre", children: [{ kind: "element", tag: "code", runs: [text("  if (a) { b }\n")] }] };
    expect(await replace(source, [p], [code])).toBe(page(`<pre><code>  if (a) &#123; b &#125;\n</code></pre>`));
    const runs = { kind: "element", tag: "pre", runs: [{ text: "  if (a)\n    b", marks: ["code"] }] };
    expect(await replace(source, [p], [runs])).toBe(page(`<pre><code>  if (a)\n    b</code></pre>`));
    // A browser drops a newline right after the tag.
    const line = { kind: "element", tag: "pre", runs: [{ text: "\na", marks: [] }] };
    expect(await replace(source, [p], [line])).toBe(page(`<pre>\n\na</pre>`));

    const inline = `<main><p>One</p><p>Two</p></main>`;
    const [q] = await ids(inline, tag("p"));
    const quote = { kind: "element", tag: "blockquote", children: [{ kind: "element", tag: "p", runs: [text("One")] }] };
    expect(await replace(inline, [q], [quote, { kind: "element", tag: "hr" }])).toBe(
      `<main><blockquote><p>One</p></blockquote><hr /><p>Two</p></main>`,
    );
  });

  it("writes attributes, escaped, and lets them replace the copied ones", async () => {
    const source = page(`<p class="a b" data-x={x > 1 ? "}" : '>'} hidden style="color: red">One</p>`);
    const [p] = await ids(source, tag("p"));
    const nodes = [
      { kind: "element", tag: "h2", attrsFrom: p, attrs: { style: null, class: 'say "hi"' }, runs: [text("One")] },
      { kind: "element", tag: "img", attrs: { src: "/images/a.webp", alt: "" } },
    ];
    expect(await replace(source, [p], nodes)).toBe(
      page(`<h2 data-x={x > 1 ? "}" : '>'} hidden class="say &quot;hi&quot;">One</h2>\n  <img src="/images/a.webp" alt="" />`),
    );
  });

  it("imports a manifest block one time, and removes the import on undo", async () => {
    writeFileSync(join(projectRoot, "src/components/Card.astro"), "<slot />\n");
    writeFileSync(
      join(projectRoot, "blocks.manifest.json"),
      JSON.stringify({
        schemaVersion: "anglesite-block-manifest/1",
        modules: [{
          path: "src/components/Card.astro", export: "Card", kind: "astro", name: "Info Card", description: "A card",
          icon: null, propEditors: [], slots: ["default"], placement: { allowedParents: null },
        }],
      }),
    );
    const source = `---\nimport Base from "../components/Base.astro";\n---\n<Base>\n  <p>One</p>\n</Base>\n`;
    const [p] = await ids(source, tag("p"));
    const card = { kind: "component", manifestBlock: "Info Card", attrs: { title: "T" } };
    expect(await replace(source, [p], [card, { ...card, children: [{ kind: "existing", nodeId: p }] }])).toBe(
      `---\nimport Base from "../components/Base.astro";\nimport Card from "../components/Card.astro";\n---\n` +
        `<Base>\n  <Card title="T" />\n  <Card title="T">\n    <p>One</p>\n  </Card>\n</Base>\n`,
    );
    const unknown = await send(source, { nodeIds: [p], nodes: [{ kind: "component", manifestBlock: "Nope" }] });
    expect(unknown.reason).toBe("no-match");
  });

  it("undo puts a replaced component's import back", async () => {
    const source = `---\nimport Base from "../components/Base.astro";\nimport Card from "../components/Card.astro";\n---\n<Base>\n  <Card />\n</Base>\n`;
    const [card] = await ids(source, tag("Card"));
    expect(await replace(source, [card], [{ kind: "element", tag: "p", runs: [text("x")] }])).toBe(
      `---\nimport Base from "../components/Base.astro";\n---\n<Base>\n  <p>x</p>\n</Base>\n`,
    );
  });

  it("works after an emoji, and at the top of a page with no frontmatter", async () => {
    const source = `<h1>👋🏽 Hi</h1>\n<p>One</p>\n`;
    const [h, p] = await ids(source, tag("h1", "p"));
    expect(await replace(source, [p], [{ kind: "raw", markup: "<p>1</p>\n<p>2</p>" }])).toBe(`<h1>👋🏽 Hi</h1>\n<p>1</p>\n<p>2</p>\n`);
    expect(await replace(source, [h], [{ kind: "existing", nodeId: h }, { kind: "element", tag: "hr" }])).toBe(`<h1>👋🏽 Hi</h1>\n<hr />\n<p>One</p>\n`);
  });

  it("refuses to delete what the caller can't see between two blocks", async () => {
    const withText = page(`<div><p>One</p> and <p>Two</p></div>`);
    const [a, b] = await ids(withText, tag("p"));
    expect((await send(withText, { nodeIds: [a, b], nodes: [{ kind: "element", tag: "p" }] })).reason).toBe("invalid-input");
    const withComment = page(`<p>One</p>\n  <!-- keep -->\n  <p>Two</p>`);
    const [c, d] = await ids(withComment, tag("p"));
    expect((await send(withComment, { nodeIds: [c, d], nodes: [{ kind: "element", tag: "p" }] })).reason).toBe("unsupported-content");
  });

  it.each([
    ["an unclosed tag", "<div>"],
    ["an end tag too many", "<p>x</p></main>"],
    ["bare text", "hello"],
    ["text after a block", "<p>x</p> hello"],
    ["an open comment", "<p>x</p><!--"],
    ["nothing", ""],
  ])("refuses raw markup with %s", async (_label, markup) => {
    const source = page(`<p>One</p>\n  <div>Two</div>`);
    const [p] = await ids(source, tag("p"));
    expect((await send(source, { nodeIds: [p], nodes: [{ kind: "raw", markup }] })).refused).toBe(true);
  });

  it("refuses input that isn't valid", async () => {
    const source = page(`<p>One</p>\n  <p>Two</p>`);
    const [root, main] = ["n0", ...(await ids(source, tag("main")))];
    const [p, q] = await ids(source, tag("p"));
    const [bare] = await ids(source, (n) => n.kind === "text");
    const para = { kind: "element", tag: "p" };
    const cases: [string[], unknown[]][] = [
      [[], [para]],
      [[p], []],
      [[q, p], [para]],
      [["n99"], [para]],
      [[root], [para]],
      [[bare], [para]],
      [[p], [{ kind: "element", tag: "p onclick=x" }]],
      [[p], [{ kind: "component", tag: "Card", componentPath: "../Card.astro" }]],
      [[p], [{ kind: "element", tag: "p", attrs: { "a b": "x" } }]],
      [[p], [{ kind: "element", tag: "p", attrsFrom: q }]],
      [[p], [{ kind: "existing", nodeId: main }]],
      [[p], [{ kind: "element", tag: "hr", runs: [text("x")] }]],
      [[p], [{ kind: "element", tag: "ul", children: [{ kind: "element", tag: "li", runs: "x" }] }]],
    ];
    for (const [nodeIds, nodes] of cases) {
      const result = await send(source, { nodeIds, nodes });
      expect(result.refused, JSON.stringify(nodes)).toBe(true);
    }
    const stale = await send(source, { nodeIds: [p], nodes: [para], baseVersion: "sha256:000000000000" });
    expect(stale.reason).toBe("stale");
  });
});
