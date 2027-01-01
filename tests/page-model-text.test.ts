// get_page_model's editable-text fields (#2393): `runs` on nodes editText can rewrite without
// loss, `textEditable: false` on nodes whose text it would refuse.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildPageModel } from "../server/page-model.mjs";
import { resolveTextRuns } from "../server/text-run-edit.mjs";

let dir: string;
const PAGE = "src/pages/index.astro";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anglesite-page-model-text-"));
  mkdirSync(join(dir, "src", "pages"), { recursive: true });
  writeFileSync(join(dir, "blocks.manifest.json"), JSON.stringify({ schemaVersion: "anglesite-block-manifest/1", modules: [] }));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Node = { id: string; kind: string; tag: string | null; text?: string; runs?: unknown[]; textEditable?: boolean; children: Node[] };

async function model(body: string, marks?: string[]) {
  writeFileSync(join(dir, PAGE), `---\nconst price = 5;\n---\n${body}\n`);
  return buildPageModel(dir, PAGE, marks);
}

function find(node: Node, tag: string): Node | undefined {
  if (node.tag === tag) return node;
  for (const c of node.children) {
    const hit = find(c, tag);
    if (hit) return hit;
  }
  return undefined;
}

function all(node: Node): Node[] {
  return [node, ...node.children.flatMap(all)];
}

const LONG = "this is a long paragraph that goes on well past eighty characters, to be sure, yes.";

describe("get_page_model editable text (#2393)", () => {
  it("gives a paragraph with marks its full runs, with no 80-character cut", async () => {
    const m = await model(`<main>\n  <p>Hello <strong>world</strong>, ${LONG}</p>\n</main>`);
    const p = find(m.tree, "p")!;
    expect(p.runs).toEqual([
      { text: "Hello ", marks: [] },
      { text: "world", marks: ["strong"] },
      { text: `, ${LONG}`, marks: [] },
    ]);
    expect(p.textEditable).toBeUndefined();
  });

  it("carries links and stacked marks", async () => {
    const m = await model(`<p>See <a href="/about"><em>about</em> us</a>.</p>`);
    expect(find(m.tree, "p")!.runs).toEqual([
      { text: "See ", marks: [] },
      { text: "about", marks: ["em"], href: "/about" },
      { text: " us", marks: [], href: "/about" },
      { text: ".", marks: [] },
    ]);
  });

  it("gives runs to an element whose only child is a mark", async () => {
    const m = await model(`<p><strong>All bold</strong></p>`);
    expect(find(m.tree, "p")!.runs).toEqual([{ text: "All bold", marks: ["strong"] }]);
    expect(find(m.tree, "strong")!.runs).toBeUndefined();
  });

  it("gives runs to a text in which each word has a format (Anglesite/Anglesite#2831)", async () => {
    const m = await model(`<li><code>npm i</code><br><strong>then</strong> <em>run</em></li>`);
    expect(find(m.tree, "li")!.runs).toEqual([
      { text: "npm i", marks: ["code"] }, { text: "\n", br: true, marks: [] }, { text: "then", marks: ["strong"] },
      { text: " ", marks: [] }, { text: "run", marks: ["em"] },
    ]);
    const links = await model(`<p><a href="/">Home</a> <a href="/b">Blog</a></p>`);
    expect(find(links.tree, "p")!.runs).toBeUndefined();
  });

  it("gives runs to a text with any inline text element (Anglesite/Anglesite#2831)", async () => {
    const m = await model(`<p>H<sub>2</sub>O, <cite>Moby <em>Dick</em></cite></p>\n<li><small>All of it</small></li>\n<td><kbd>⌘</kbd><kbd>C</kbd></td>`);
    expect(find(m.tree, "p")!.runs).toEqual([
      { text: "H", marks: [] },
      { text: "2", marks: ["sub"] },
      { text: "O, ", marks: [] },
      { text: "Moby ", marks: ["cite"] },
      { text: "Dick", marks: ["em", "cite"] },
    ]);
    expect(find(m.tree, "sub")!.runs).toBeUndefined();
    expect(find(m.tree, "li")!.runs).toEqual([{ text: "All of it", marks: ["small"] }]);
    expect(find(m.tree, "td")!.runs).toEqual([{ text: "⌘", marks: ["kbd"] }, { text: "C", marks: ["kbd"] }]);
  });

  describe("inline elements that a reader can name (Anglesite/Anglesite#2831)", () => {
    const page = `<p>A <b>bold</b> word</p>\n<h2>On <time datetime="2027-01-05">January 5</time></h2>\n<li><ruby>漢字<rt>kanji</rt></ruby></li>\n<dd>Donau<wbr>dampf</dd>\n<dt>H<sub>2</sub>O</dt>`;

    it("gives their runs to a reader that names them", async () => {
      const m = await model(page, ["b", "time", "ruby", "wbr"]);
      expect(find(m.tree, "p")!.runs).toEqual([{ text: "A ", marks: [] }, { text: "bold", marks: ["b"] }, { text: " word", marks: [] }]);
      expect(find(m.tree, "h2")!.runs).toEqual([{ text: "On ", marks: [] }, { text: "January 5", marks: [], time: "2027-01-05" }]);
      expect(find(m.tree, "li")!.runs).toEqual([{ text: "漢字", marks: [], ruby: "kanji" }]);
      expect(find(m.tree, "dd")!.runs).toEqual([{ text: "Donau", marks: [] }, { text: "\u200b", wbr: true, marks: [] }, { text: "dampf", marks: [] }]);
      expect(find(m.tree, "dt")!.textEditable).toBe(false);
    });

    it("locks the text for a reader that doesn't, which would write it back without them", async () => {
      const m = await model(page);
      for (const tag of ["p", "h2", "dd"]) {
        expect(find(m.tree, tag)!.runs, tag).toBeUndefined();
        expect(find(m.tree, tag)!.textEditable, tag).toBe(false);
      }
      expect(find(m.tree, "li")!.runs).toBeUndefined();
      expect(find(m.tree, "dt")!.runs).toHaveLength(3);
    });
  });

  it("gives a <ruby> with more than one reading, or with brackets, only to a reader of pairs", async () => {
    const page = `<p><ruby>東<rt>とう</rt>京<rt>きょう</rt></ruby></p>\n<h2><ruby>東京<rp>(</rp><rt>とうきょう</rt><rp>)</rp></ruby></h2>\n<li><ruby>日<rt>に</rt></ruby><ruby>二<rt>に</rt></ruby></li>`;
    const old = await model(page, ["ruby"]);
    for (const tag of ["p", "h2", "li"]) expect(find(old.tree, tag)!.runs, tag).toBeUndefined();
    const m = await model(page, ["ruby", "ruby-pairs"]);
    expect(find(m.tree, "p")!.runs).toEqual([{ text: "東", marks: [], ruby: "とう" }, { text: "京", marks: [], ruby: "きょう", rubyStart: "pair" }]);
    expect(find(m.tree, "h2")!.runs).toEqual([{ text: "東京", marks: [], ruby: "とうきょう", rp: ["(", ")"] }]);
    expect(find(m.tree, "li")!.runs).toEqual([{ text: "日", marks: [], ruby: "に" }, { text: "二", marks: [], ruby: "に", rubyStart: "ruby" }]);
  });

  it("gives an empty list of runs to an empty summary, button or label", async () => {
    const m = await model(`<details><summary></summary></details><button></button><label></label>`);
    for (const tag of ["summary", "button", "label"]) expect(find(m.tree, tag)!.runs, tag).toEqual([]);
  });

  it("keeps a <small> or a <mark> as a text of its own where it isn't part of a text", async () => {
    const m = await model(`<footer><small>© Us</small></footer>\n<p>Only {price} <mark>today</mark> and <em>now</em></p>`);
    expect(find(m.tree, "footer")!.runs).toBeUndefined();
    expect(find(m.tree, "small")!.runs).toEqual([{ text: "© Us", marks: [] }]);
    expect(find(m.tree, "p")!.textEditable).toBe(false);
    expect(find(m.tree, "mark")!.runs).toEqual([{ text: "today", marks: [] }]);
    expect(find(m.tree, "em")!.runs).toBeUndefined();
  });

  it("gives an empty address an empty list of runs", async () => {
    expect(find((await model(`<address></address>`)).tree, "address")!.runs).toEqual([]);
  });

  it("trims the element's own layout whitespace from the runs", async () => {
    const m = await model(`<p>\n    Hello there\n  </p>`);
    expect(find(m.tree, "p")!.runs).toEqual([{ text: "Hello there", marks: [] }]);
  });

  it("does not mark the runs' own children, and leaves containers alone", async () => {
    const m = await model(`<main>\n  <p>Hi <em>you</em></p>\n</main>`);
    const nodes = all(m.tree as Node);
    expect(nodes.filter((n) => n.runs).map((n) => n.tag)).toEqual(["p"]);
    expect(find(m.tree, "main")!.textEditable).toBeUndefined();
  });

  it("treats several links with no text of their own as a container", async () => {
    const m = await model(`<nav>\n  <a href="/">Home</a>\n  <a href="/b">Blog</a>\n</nav>`);
    expect(find(m.tree, "nav")!.runs).toBeUndefined();
    expect(all(m.tree as Node).filter((n) => n.tag === "a").map((n) => n.runs)).toEqual([
      [{ text: "Home", marks: [] }],
      [{ text: "Blog", marks: [] }],
    ]);
  });

  it.each([
    ["an expression", `<p>Price: {price} dollars</p>`],
    ["a component", `<p>Hello <Badge>new</Badge> there</p>`],
    ["a line break with an attribute", `<p>One<br class="wide">two</p>`],
    ["a span", `<p>Hello <span class="x">there</span></p>`],
    ["an attribute on a mark", `<p>Hello <strong class="x">there</strong></p>`],
  ])("locks a paragraph that holds %s", async (_label, body) => {
    const m = await model(body);
    const p = find(m.tree, "p")!;
    expect(p.textEditable).toBe(false);
    expect(p.runs).toBeUndefined();
  });

  it("gives a paragraph with a line break its runs", async () => {
    const m = await model(`<p>One<br>two</p>`);
    expect(find(m.tree, "p")!.runs).toEqual([
      { text: "One", marks: [] },
      { text: "\n", br: true, marks: [] },
      { text: "two", marks: [] },
    ]);
  });

  it("gives an empty paragraph, heading, list item or table cell an empty list of runs", async () => {
    const m = await model(`<p></p>\n<h2> </h2>\n<ul><li></li></ul>\n<table><tr><th></th><td></td></tr></table>\n<div></div>\n<p><!-- x --></p>`);
    expect(["p", "h2", "li", "th", "td"].map((t) => find(m.tree, t)!.runs)).toEqual([[], [], [], [], []]);
    expect(find(m.tree, "div")!.runs).toBeUndefined();
    expect(all(m.tree as Node).filter((n) => n.tag === "p")[1].runs).toBeUndefined();
  });

  it("keeps the spaces and lines of code, but not the line break right after <pre>", async () => {
    const m = await model(`<pre>\n  a\n    b\n</pre>\n<pre><code>  if (x)\n</code></pre>\n<pre><code></code></pre>\n<pre><b>x</b> y</pre>`);
    const pres = all(m.tree as Node).filter((n) => n.tag === "pre");
    expect(pres.slice(0, 3).map((n) => n.runs)).toEqual([
      [{ text: "  a\n    b", marks: [] }], [{ text: "  if (x)", marks: ["code"] }], [],
    ]);
    expect(pres[3]).toMatchObject({ textEditable: false });
  });

  it("does not give runs to a locked paragraph's own marks", async () => {
    const m = await model(`<p>Pay <strong>now</strong>: {price}</p>`);
    expect(find(m.tree, "p")!.textEditable).toBe(false);
    expect(find(m.tree, "strong")!.runs).toBeUndefined();
  });

  it("still finds editable text inside a locked node's elements", async () => {
    const m = await model(`<section>Intro {price}<h2>Title</h2></section>`);
    expect(find(m.tree, "section")!.textEditable).toBe(false);
    expect(find(m.tree, "h2")!.runs).toEqual([{ text: "Title", marks: [] }]);
  });

  it("gives runs to a component with plain text content", async () => {
    const m = await model(`<p><Badge>New</Badge> and more</p>`);
    expect(find(m.tree, "p")!.textEditable).toBe(false);
    expect(find(m.tree, "Badge")!.runs).toEqual([{ text: "New", marks: [] }]);
  });

  it("marks nothing on an element with no text", async () => {
    const m = await model(`<div></div><img src="a.png" alt="A">`);
    for (const n of all(m.tree as Node)) {
      expect(n.runs).toBeUndefined();
      expect(n.textEditable).toBeUndefined();
    }
  });

  it("keeps the truncated text field on text nodes as before", async () => {
    const m = await model(`<p>${LONG}</p>`);
    const text = find(m.tree, "p")!.children[0];
    expect(text.kind).toBe("text");
    expect(text.text).toBe(LONG.slice(0, 80));
  });

  it.each([
    ["plain", `<p>Hello there</p>`],
    ["marks", `<p>Hello <strong>world</strong> and <em>you</em>.</p>`],
    ["link", `<p>See <a href="/a?b=1&amp;c=2">the <code>docs</code></a>.</p>`],
    ["layout", `<p>\n    Hello <em>there</em>\n  </p>`],
    ["entities", `<p>Fish &amp; chips &lt;3</p>`],
    ["component", `<Badge>New</Badge>`],
  ])("round-trips: editText with the model's runs writes the same bytes (%s)", async (_label, body) => {
    const m = await model(body);
    const target = all(m.tree as Node).find((n) => n.runs)!;
    const result = await resolveTextRuns(dir, {
      component: { path: PAGE, baseVersion: m.version, textNodeId: target.id, runs: target.runs },
    });
    expect(result.refused).toBeUndefined();
    const source = `---\nconst price = 5;\n---\n${body}\n`;
    const out = source.slice(0, result.range.start) + result.replacement + source.slice(result.range.end);
    expect(out).toBe(source);
  });
});

describe("get_page_model comments (Anglesite/Anglesite#2831)", () => {
  it("marks a node with a comment between it and the one before it, and a node with one beside its children", async () => {
    const m = await model(
      `<main>\n  <!-- first -->\n  <h1>A</h1>\n  <p>B</p><!-- one -->\n  <!-- two -->\n  <p>C {price}</p>\n  <ul><li>D <!-- in it --></li><li>E</li><!-- x --><li>F</li></ul>\n</main>`);
    const marked = all(m.tree as Node).filter((n) => (n as { commentBefore?: boolean }).commentBefore);
    const texts = marked.map((n) => all(n).find((c) => c.text)?.text ?? n.tag);
    expect(texts).toEqual(["C", "F"]);
    const holders = all(m.tree as Node).filter((n) => (n as { commentInside?: boolean }).commentInside);
    expect(holders.map((n) => n.tag)).toEqual(["main", "ul"]);
  });
});

describe("get_page_model list items with lists in them (Anglesite/Anglesite#2831)", () => {
  const items = async (body: string) => {
    const m = await model(body);
    return all(m.tree as Node).filter((n) => n.tag === "li") as (Node & { ownRuns?: unknown[] })[];
  };

  it("gives the text before the lists as ownRuns, and the items in the lists as usual", async () => {
    const [outer, inner] = await items(`<ul>\n  <li>One <strong>bold</strong>\n    <ul>\n      <li>Two</li>\n    </ul>\n  </li>\n</ul>`);
    expect(outer.ownRuns).toEqual([{ text: "One ", marks: [] }, { text: "bold", marks: ["strong"] }]);
    // For a reader that doesn't know ownRuns.
    expect(outer.textEditable).toBe(false);
    expect(outer.runs).toBeUndefined();
    expect(inner.runs).toEqual([{ text: "Two", marks: [] }]);
  });

  it("gives an empty list when there is no text yet", async () => {
    const [outer] = await items(`<ul><li>\n<ol><li>Two</li></ol></li></ul>`);
    expect(outer.ownRuns).toEqual([]);
  });

  it.each([
    ["a paragraph", `<p>One</p><ul><li>Two</li></ul>`],
    ["text after the list", `One<ul><li>Two</li></ul>after`],
    ["a comment", `One<!-- x --><ul><li>Two</li></ul>`],
    ["a comment between the lists", `One<ul><li>Two</li></ul><!-- x --><ol><li>Three</li></ol>`],
    ["a live value", `One {price}<ul><li>Two</li></ul>`],
  ])("gives none with %s", async (_, content) => {
    const [outer] = await items(`<ul><li>${content}</li></ul>`);
    expect(outer.ownRuns).toBeUndefined();
  });
});

describe("get_page_model formulas", () => {
  const X = "<math><msup><mi>x</mi><mn>2</mn></msup></math>";
  const known = ["strong", "em", "math"];

  it("gives a formula in a text as one run, to a reader that knows formulas", async () => {
    const body = `<p>So ${X} is <strong>${X}</strong></p>\n<p>${X}</p>`;
    const [first, second] = all((await model(body, known)).tree as Node).filter((n) => n.tag === "p");
    const math = { text: "\ufffc", math: X };
    expect(first.runs).toEqual([{ text: "So ", marks: [] }, { ...math, marks: [] }, { text: " is ", marks: [] }, { ...math, marks: ["strong"] }]);
    expect(second.runs).toEqual([{ ...math, marks: [] }]);
    for (const marks of [undefined, ["strong", "em"]]) {
      const old = all((await model(body, marks)).tree as Node);
      expect(old.find((n) => n.tag === "p")!.textEditable).toBe(false);
      expect(old.some((n) => n.tag === "mi")).toBe(true);
      expect(old.some((n) => "math" in n)).toBe(false);
    }
  });

  it("gives a formula outside a text as one node with its source", async () => {
    const block = `<math display="block">\n  <mi>\u{1d465}</mi>\n</math>`;
    const m = await model(`<main>\n  <p>\u{1f600}</p>\n  ${block}\n  <p>Locked {price} ${X}</p>\n  <p>Next</p></main>`, known);
    const nodes = all(m.tree as Node);
    expect(nodes.filter((n) => n.tag === "math")).toMatchObject([{ math: block, children: [] }, { math: X, children: [] }]);
    expect(nodes.flatMap((n) => n.runs ?? [])).toEqual([{ text: "\u{1f600}", marks: [] }, { text: "Next", marks: [] }]);
  });

  it("locks a formula with a live value in it", async () => {
    const m = await model("<math><mi>x</mi><mn>{price}</mn></math>", known);
    const formula = find(m.tree as Node, "math")!;
    expect(formula).toMatchObject({ textEditable: false, children: [] });
    expect("math" in formula).toBe(false);
  });
});
