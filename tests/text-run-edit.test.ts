import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "@astrojs/compiler";
import { buildTemplateNodeIndex } from "../server/component-node-index.mjs";
import { fileVersion } from "../server/file-version.mjs";
import { MARKS, resolveTextRuns } from "../server/text-run-edit.mjs";

const open = (mark: string) => (mark.startsWith("bdo-") ? `<bdo dir="${mark.slice(4)}">` : `<${mark}>`);
const close = (mark: string) => `</${mark.replace(/-.*/, "")}>`;

let projectRoot: string;
beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "anglesite-text-run-"));
  mkdirSync(join(projectRoot, "src", "pages"), { recursive: true });
});
afterEach(() => rmSync(projectRoot, { recursive: true, force: true }));

async function indexSource(source: string) {
  const { ast } = await parse(source, { position: true });
  return buildTemplateNodeIndex(ast, source);
}

describe("resolveTextRuns", () => {
  it("re-serializes runs as honest inline HTML, replacing the element's inner content", async () => {
    const source = `---\n---\n<p id="t">Hello world</p>\n`;
    writeFileSync(join(projectRoot, "src/pages/index.astro"), source);
    const { byId } = await indexSource(source);
    const p = [...byId.values()].find((n) => n.tag === "p")!;
    const result = await resolveTextRuns(projectRoot, {
      op: "editText",
      component: {
        path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: p.id,
        runs: [{ text: "Hello ", marks: [] }, { text: "world", marks: ["strong"] }],
      },
    });
    expect(result.replacement).toBe("Hello <strong>world</strong>");
  });

  it("keeps the spaces at the start of code, and its undo gives the same bytes", async () => {
    const edit = async (source: string, runs: unknown) => {
      writeFileSync(join(projectRoot, "src/pages/index.astro"), source);
      const { byId } = await indexSource(source);
      const pre = [...byId.values()].find((n) => n.tag === "pre")!;
      const { range, replacement, inverse } = await resolveTextRuns(projectRoot, {
        op: "editText", component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: pre.id, runs },
      });
      return { source: source.slice(0, range.start) + replacement + source.slice(range.end), inverse };
    };
    for (const [before, runs, after] of [
      [`<pre>\n  a\n    b\n</pre>`, [{ text: "    c\n  d", marks: [] }], `<pre>\n    c\n  d\n</pre>`],
      [`<pre><code>  a</code></pre>`, [{ text: "    c", marks: ["code"] }], `<pre><code>    c</code></pre>`],
      [`<pre>\na</pre>`, [{ text: "\na", marks: [] }], `<pre>\n\na</pre>`],
    ] as const) {
      const done = await edit(before, runs);
      expect(done.source).toBe(after);
      expect((await edit(after, done.inverse.component.runs)).source).toBe(before);
    }
    // What is typed as `&lt;` is shown as that, not as `<`.
    const typed = await edit(`<pre><code>a</code></pre>`, [{ text: "&lt;b> &amp;", marks: ["code"] }]);
    expect(typed.source).toBe(`<pre><code>&amp;lt;b&gt; &amp;amp;</code></pre>`);
    expect((await edit(typed.source, [{ text: "a", marks: ["code"] }])).inverse.component.runs[0].text).toBe("&lt;b> &amp;");
    // A browser drops a newline right after the tag.
    expect((await edit(`<pre>a</pre>`, [{ text: "\na", marks: [] }])).source).toBe(`<pre>\n\na</pre>`);
  });

  it.each([
    ["on lines of their own", "One\n    <ul>\n      <li>Two</li>\n    </ul>\n  ", "New\n    <ul>\n      <li>Two</li>\n    </ul>\n  "],
    ["on one line", "One <ul><li>Two</li></ul>", "New<ul><li>Two</li></ul>"],
    ["with no text yet", "\n    <ul><li>Two</li></ul>", "New\n    <ul><li>Two</li></ul>"],
  ])("changes only the text before the lists in a list item (Anglesite/Anglesite#2831): %s", async (_, inner, expected) => {
    const path = "src/pages/index.astro";
    const page = (content: string) => `---\n---\n<ul>\n  <li class="x">${content}</li>\n</ul>\n`;
    const edit = async (source: string, runs: unknown[]) => {
      writeFileSync(join(projectRoot, path), source);
      const { byId } = await indexSource(source);
      const li = [...byId.values()].find((n) => n.tag === "li")!;
      const done = await resolveTextRuns(projectRoot, { op: "editText", component: { path, baseVersion: fileVersion(source), textNodeId: li.id, runs } });
      expect(done.refused, done.detail).toBeFalsy();
      return { source: source.slice(0, done.range.start) + done.replacement + source.slice(done.range.end), inverse: done.inverse };
    };
    const changed = await edit(page(inner), [{ text: "New", marks: [] }]);
    expect(changed.source).toBe(page(expected));
    expect((await edit(changed.source, changed.inverse.component.runs)).source).toBe(page(inner));
  });

  it("escapes text content so a run's text can never break out as markup", async () => {
    const source = `---\n---\n<p id="t">old</p>\n`;
    writeFileSync(join(projectRoot, "src/pages/index.astro"), source);
    const { byId } = await indexSource(source);
    const p = [...byId.values()].find((n) => n.tag === "p")!;
    const result = await resolveTextRuns(projectRoot, {
      op: "editText",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: p.id, runs: [{ text: "<b>x</b> & y", marks: [] }] },
    });
    expect(result.replacement).toBe("&lt;b&gt;x&lt;/b&gt; &amp; y");
  });

  it("writes braces as text, not as an Astro expression, and reads them back (Anglesite/Anglesite#2831)", async () => {
    const path = "src/pages/index.astro";
    const source = `---\n---\n<p>old</p>\n`;
    writeFileSync(join(projectRoot, path), source);
    const edit = async (current: string, text: string) => {
      const { byId } = await indexSource(current);
      const p = [...byId.values()].find((n) => n.tag === "p")!;
      return resolveTextRuns(projectRoot, {
        op: "editText", component: { path, baseVersion: fileVersion(current), textNodeId: p.id, runs: [{ text, marks: [] }] },
      });
    };
    const first = await edit(source, "Use {name} here");
    expect(first.replacement).toBe("Use &#123;name&#125; here");
    const written = `---\n---\n<p>${first.replacement}</p>\n`;
    writeFileSync(join(projectRoot, path), written);
    const { ast } = await parse(written, { position: true });
    expect(JSON.stringify(ast)).not.toContain('"expression"');
    const second = await edit(written, "new");
    expect(second.inverse.component.runs).toEqual([{ text: "Use {name} here", marks: [] }]);
  });

  it.each(["<br>", "<br/>", "<br />"])("keeps a line break written as %s, and its undo gives the bytes back", async (br) => {
    const path = "src/pages/index.astro";
    const write = async (current: string, runs: unknown[]) => {
      writeFileSync(join(projectRoot, path), current);
      const { byId } = await indexSource(current);
      const p = [...byId.values()].find((n) => n.tag === "p")!;
      const result = await resolveTextRuns(projectRoot, { op: "editText", component: { path, baseVersion: fileVersion(current), textNodeId: p.id, runs } });
      expect(result.refused).toBeFalsy();
      return { result, source: current.slice(0, result.range.start) + result.replacement + current.slice(result.range.end) };
    };
    const source = `---\n---\n<p>\n  1 Main St${br}\n  <strong>Santa${br}Clara</strong>${br}\n</p>\n`;
    const line = { text: "\n", br: true, marks: [] };
    const edited = await write(source, [{ text: "2 Main St", marks: [] }, line, { text: "Clara", marks: ["strong"] }]);
    expect(edited.source).toBe(`---\n---\n<p>\n  2 Main St${br}<strong>Clara</strong>\n</p>\n`);
    expect(edited.result.inverse.component.runs).toEqual([
      { text: "1 Main St", marks: [] },
      line,
      { text: "\n  ", marks: [] },
      { text: "Santa", marks: ["strong"] },
      { ...line, marks: ["strong"] },
      { text: "Clara", marks: ["strong"] },
      line,
    ]);
    const undone = await write(edited.source, edited.result.inverse.component.runs);
    expect(undone.source).toBe(source);
  });

  it("computes an inverse editText restoring the original runs", async () => {
    const source = `---\n---\n<p id="t">Hello world</p>\n`;
    writeFileSync(join(projectRoot, "src/pages/index.astro"), source);
    const { byId } = await indexSource(source);
    const p = [...byId.values()].find((n) => n.tag === "p")!;
    const result = await resolveTextRuns(projectRoot, {
      op: "editText",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: p.id, runs: [{ text: "Bye", marks: [] }] },
    });
    expect(result.inverse).toEqual({
      op: "editText",
      component: { path: "src/pages/index.astro", textNodeId: p.id, runs: [{ text: "Hello world", marks: [] }] },
    });
  });

  // Fix round 1 — Critical: a literal ">" inside a quoted attribute value used to fool a naive
  // `indexOf(">", ...)` forward scan into landing inside the attribute list instead of past the
  // opening tag's real end, corrupting the splice. Reproduces the reviewer's exact repro case.
  it("resolves the inner-content boundary correctly when an attribute value contains a literal '>'", async () => {
    const source = `---\n---\n<p title="a>b">text</p>\n`;
    writeFileSync(join(projectRoot, "src/pages/index.astro"), source);
    const { byId } = await indexSource(source);
    const p = [...byId.values()].find((n) => n.tag === "p")!;
    const result = await resolveTextRuns(projectRoot, {
      op: "editText",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: p.id, runs: [{ text: "Bye", marks: ["strong"] }] },
    });
    expect(result.refused).toBeFalsy();
    // The attribute survives untouched, and the splice lands strictly inside the real
    // "text" content — not inside the attribute value (which would corrupt the tag).
    const spliced = source.slice(0, result.range.start) + result.replacement + source.slice(result.range.end);
    expect(spliced).toBe(`---\n---\n<p title="a>b"><strong>Bye</strong></p>\n`);
    expect(result.inverse.component.runs).toEqual([{ text: "text", marks: [] }]);
  });

  // #2361: multi-run content (the normal shape after a first edit) used to fall back to one
  // unmarked run of the stripped text, so undo lost every mark. The strict parser now keeps
  // each run's marks and href exactly.
  it("computes an exact multi-run inverse, keeping every mark and href", async () => {
    const source = `---\n---\n<p id="t">Hello <strong>world</strong>, see <a href="/x"><em>this</em></a></p>\n`;
    writeFileSync(join(projectRoot, "src/pages/index.astro"), source);
    const { byId } = await indexSource(source);
    const p = [...byId.values()].find((n) => n.tag === "p")!;
    const result = await resolveTextRuns(projectRoot, {
      op: "editText",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: p.id, runs: [{ text: "Bye", marks: [] }] },
    });
    expect(result.inverse.component.runs).toEqual([
      { text: "Hello ", marks: [] },
      { text: "world", marks: ["strong"] },
      { text: ", see ", marks: [] },
      { text: "this", marks: ["em"], href: "/x" },
    ]);
  });

  // Fix round 1 — Important 1 (positive case): a genuinely single-run, fully-marked original
  // (exactly the shape serializeRuns produces) still round-trips its marks precisely, so the
  // stricter fallback check isn't overly conservative.
  it("still recovers marks/text precisely for a genuine single marked run", async () => {
    const source = `---\n---\n<p id="t"><strong>Bye</strong></p>\n`;
    writeFileSync(join(projectRoot, "src/pages/index.astro"), source);
    const { byId } = await indexSource(source);
    const p = [...byId.values()].find((n) => n.tag === "p")!;
    const result = await resolveTextRuns(projectRoot, {
      op: "editText",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: p.id, runs: [{ text: "Hi", marks: [] }] },
    });
    expect(result.inverse.component.runs).toEqual([{ text: "Bye", marks: ["strong"] }]);
  });

  // Fix round 1 — Important 2: a component-kind node (an Astro component instance, e.g. a WYSIWYG
  // block) must be editable too, not just plain HTML elements — matches set-attr's uniform
  // element/component/slot treatment in component-structure-edit.mjs.
  it("edits a component-kind node's inner content", async () => {
    const source = `---\nimport Badge from "../components/Badge.astro";\n---\n<Badge>New</Badge>\n`;
    writeFileSync(join(projectRoot, "src/pages/index.astro"), source);
    const { byId } = await indexSource(source);
    const badge = [...byId.values()].find((n) => n.tag === "Badge")!;
    expect(badge.kind).toBe("component");
    const result = await resolveTextRuns(projectRoot, {
      op: "editText",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: badge.id, runs: [{ text: "Sale", marks: [] }] },
    });
    expect(result.refused).toBeFalsy();
    expect(result.replacement).toBe("Sale");
    expect(result.inverse.component.runs).toEqual([{ text: "New", marks: [] }]);
  });

  // Final review — Critical: the original inner HTML can carry ANY HTML entity, not just the
  // three unescapeText reverses (&lt;/&gt;/&amp;) — e.g. &nbsp;/&mdash; from a site author's own
  // markup or a prior hand-edit. unescapeText left them untouched (as literal text carrying a
  // real "&" character), which escapeText then re-escaped into &amp;nbsp;/&amp;mdash; on
  // write-back — silent, user-visible corruption on the undo path. Confirms the computed inverse
  // holds the raw entity text (not mangled) AND that actually applying it as a real editText op
  // restores the exact original bytes.
  it("preserves HTML entities other than lt/gt/amp exactly through the computed inverse", async () => {
    const source = `---\n---\n<p id="t">Cafe&nbsp;Bar &mdash; open</p>\n`;
    const filePath = join(projectRoot, "src/pages/index.astro");
    writeFileSync(filePath, source);
    const { byId } = await indexSource(source);
    const p = [...byId.values()].find((n) => n.tag === "p")!;
    const result = await resolveTextRuns(projectRoot, {
      op: "editText",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: p.id, runs: [{ text: "New text", marks: [] }] },
    });
    expect(result.refused).toBeFalsy();
    // The reconstructed inverse must NOT have turned the entities into "&amp;nbsp;"/"&amp;mdash;".
    expect(result.inverse.component.runs).toEqual([{ text: "Cafe&nbsp;Bar &mdash; open", marks: [] }]);

    const edited = source.slice(0, result.range.start) + result.replacement + source.slice(result.range.end);
    writeFileSync(filePath, edited);

    const undo = await resolveTextRuns(projectRoot, {
      op: "editText",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(edited), textNodeId: p.id, runs: result.inverse.component.runs },
    });
    expect(undo.refused).toBeFalsy();
    const restored = edited.slice(0, undo.range.start) + undo.replacement + edited.slice(undo.range.end);
    expect(restored).toBe(source);
  });

  // Minor: a void/self-closing element has no inner-content region at all — refuse cleanly
  // rather than guess.
  it("refuses cleanly for a self-closing element with no inner content region", async () => {
    const source = `---\n---\n<img id="t" src="x.jpg" />\n`;
    writeFileSync(join(projectRoot, "src/pages/index.astro"), source);
    const { byId } = await indexSource(source);
    const img = [...byId.values()].find((n) => n.tag === "img")!;
    const result = await resolveTextRuns(projectRoot, {
      op: "editText",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: img.id, runs: [{ text: "x", marks: [] }] },
    });
    expect(result.refused).toBe(true);
    expect(result.reason).toBe("no-match");
  });
});

// #2361: editText must never rewrite markup the runs model can't hold. Each case is a hand-edit
// an owner (or a helper in VS Code) could make in `Source/`. Before the fix every one of these
// was silently deleted, and the computed inverse could not restore it.
describe("resolveTextRuns refuses content it cannot represent (#2361)", () => {
  const cases: Record<string, string> = {
    "a child component": `Call <Icon name="phone" /> us`,
    "an Astro expression": `Hi {site.owner}, welcome`,
    "an HTML comment": `Open <!-- TODO hours --> daily`,
    "a <br> with an attribute": `Line one<br class="wide">Line two`,
    "a <span> with a class": `Price <span class="sale">$5</span>`,
    "an <a> with an attribute besides href": `<a href="/x" target="_blank">Go</a>`,
    "a mark with an attribute": `<strong class="x">Bold</strong>`,
    "a <span> (not in the honest set)": `<span>Plain</span>`,
    "a <bdo> with no direction": `<bdo>abc</bdo>`,
    "a <time> with an empty date": `<time datetime="">today</time>`,
    "two readings for one text": `<ruby>漢字<rt>kanji</rt><rt>hanzi</rt></ruby>`,
    "a <ruby> with one bracket": `<ruby>漢字<rp>(</rp><rt>kanji</rt></ruby>`,
    "a <ruby> with text after its last reading": `<ruby>漢<rt>kan</rt>字</ruby>`,
    "a <ruby> with a format and no text": `<ruby><em></em><rt>kanji</rt></ruby>`,
    "a format over two parts of a <ruby>": `<ruby><em>漢<rt>kan</rt>字</em><rt>ji</rt></ruby>`,
    "W3C's <rb>": `<ruby><rb>漢</rb><rb>字</rb><rt>kan</rt><rt>ji</rt></ruby>`,
    "W3C's <rtc>": `<ruby>漢字<rtc><rt>kanji</rt></rtc></ruby>`,
    "a <ruby> in a <ruby>": `<ruby><ruby>漢<rt>kan</rt></ruby><rt>han</rt></ruby>`,
    "a <ruby> with a format in its reading": `<ruby>漢字<rt><em>kanji</em></rt></ruby>`,
    "a <ruby> with no reading": `<ruby>漢字</ruby>`,
    "a <ruby> with no text": `<ruby><rt>kanji</rt></ruby>`,
    "a formula with an expression in it": `Cost <math><mn>{price}</mn></math>`,
    "a formula with an expression in an attribute": `Cost <math class={kind}><mn>5</mn></math>`,
    "a formula with a picture in it": `<math><mtext><img src="a.png"></mtext></math> and`,
    "a formula that runs something": `<math onclick="x()"><mi>x</mi></math> and`,
    "a formula with a formula in it": `<math><mtext><math><mi>x</mi></math></mtext></math> and`,
    "two <time> with the same date, which would become one": `<time datetime="2027-01-05">Jan 5</time><time datetime="2027-01-05">5/1</time>`,
    "an abbreviation with its meaning": `<abbr title="HyperText Markup Language">HTML</abbr>`,
    "a tag that starts like a mark": `<summary>Sum</summary>`,
    "a single-quoted href": `<a href='/x'>Go</a>`,
    "nested links": `<a href="/a">x <a href="/b">y</a></a>`,
  };
  for (const [what, inner] of Object.entries(cases)) {
    it(`refuses when the element holds ${what}`, async () => {
      const source = `---\n---\n<p id="t">${inner}</p>\n`;
      writeFileSync(join(projectRoot, "src/pages/index.astro"), source);
      const { byId } = await indexSource(source);
      const p = [...byId.values()].find((n) => n.tag === "p")!;
      const result = await resolveTextRuns(projectRoot, {
        op: "editText",
        component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: p.id, runs: [{ text: "Edited", marks: [] }] },
      });
      expect(result.refused).toBe(true);
      expect(result.reason).toBe("unsupported-content");
      expect(result.range).toBeUndefined();
    });
  }

  // Malformed markup: the span resolver already refuses these (`no-match`) before the content
  // guard runs. Either refusal is safe; what matters is that nothing is written.
  for (const [what, inner] of Object.entries({
    "an unclosed mark": `<strong>Bold`,
    "mismatched closing tags": `<strong><em>x</strong></em>`,
  })) {
    it(`refuses when the element holds ${what}`, async () => {
      const source = `---\n---\n<p id="t">${inner}</p>\n`;
      writeFileSync(join(projectRoot, "src/pages/index.astro"), source);
      const { byId } = await indexSource(source);
      const p = [...byId.values()].find((n) => n.tag === "p")!;
      const result = await resolveTextRuns(projectRoot, {
        op: "editText",
        component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: p.id, runs: [{ text: "Edited", marks: [] }] },
      });
      expect(result.refused).toBe(true);
      expect(result.range).toBeUndefined();
    });
  }

  // The guard must not block content the editor itself wrote: every serializeRuns output
  // parses, and edit-then-undo restores the original bytes exactly.
  const editorWritten: Record<string, string> = {
    "plain text": `Hello world`,
    "multi-run marks": `Hello <strong>world</strong> and <em>more</em>`,
    "all marks nested canonically": `<strong><em><code>x</code></em></strong>`,
    "every mark, one after the other": MARKS.map((m) => `${open(m)}${m}${close(m)}`).join(" "),
    "every mark, one in the other": MARKS.map(open).join("") + "x" + [...MARKS].reverse().map(close).join(""),
    "a link wrapping marks": `<a href="/x?a=1&amp;b=2"><strong>Go</strong></a> now`,
    "entities": `Cafe&nbsp;Bar &mdash; 3 &lt; 4 &amp; done`,
    "a date": `Open from <time datetime="2027-01-05T09:30">January <strong>5</strong></time>, <time>2027</time>`,
    "readings": `<ruby>漢字<rt>kan &amp; ji</rt></ruby><ruby><strong>父</strong>母<rt>fubo</rt></ruby>`,
    "a reading for each character": `<ruby>東<rt>とう</rt>京<rt>きょう</rt></ruby>は<ruby><strong>取</strong><rt>と</rt>り<rt></rt>引<rt>ひ</rt>き<rt></rt></ruby>`,
    "the same reading for each character": `<ruby>人<rt>ひと</rt>人<rt>ひと</rt></ruby>`,
    "two <ruby> with the same reading": `<ruby>日<rt>に</rt></ruby><ruby>二<rt>に</rt></ruby>`,
    "readings in brackets": `<ruby>漢<rp>（</rp><rt>かん</rt><rp>）</rp>字<rp> [</rp><rt>じ</rt><rp>]</rp></ruby><ruby>漢字<rp>(</rp><rt>a &lt; b</rt><rp>)</rp></ruby>`,
    "a formula": `So <math><msup><mi>x</mi><mn>2</mn></msup></math>, <strong><math display="block"><mi>y</mi></math></strong>`,
    "a formula alone": `<math><mi>x</mi></math>`,
    "two formulas and no text": `<math><mi>x</mi></math><math><mi>x</mi></math>`,
    "places to break a word": `Donau<wbr>dampf<wbr>schiff`,
    "empty content": ``,
  };
  for (const [what, inner] of Object.entries(editorWritten)) {
    it(`accepts and round-trips byte-for-byte: ${what}`, async () => {
      const source = `---\n---\n<p id="t">${inner}</p>\n`;
      const filePath = join(projectRoot, "src/pages/index.astro");
      writeFileSync(filePath, source);
      const { byId } = await indexSource(source);
      const p = [...byId.values()].find((n) => n.tag === "p")!;
      const edit = await resolveTextRuns(projectRoot, {
        op: "editText",
        component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: p.id, runs: [{ text: "Edited", marks: ["em"] }] },
      });
      expect(edit.refused).toBeFalsy();
      const edited = source.slice(0, edit.range.start) + edit.replacement + source.slice(edit.range.end);
      writeFileSync(filePath, edited);

      const undo = await resolveTextRuns(projectRoot, {
        op: "editText",
        component: { path: "src/pages/index.astro", baseVersion: fileVersion(edited), textNodeId: p.id, runs: edit.inverse.component.runs },
      });
      expect(undo.refused).toBeFalsy();
      const restored = edited.slice(0, undo.range.start) + undo.replacement + edited.slice(undo.range.end);
      expect(restored).toBe(source);
    });
  }

  it("leaves every byte outside the element's inner content unchanged", async () => {
    const source = `---\nconst x = 1;\n---\n<!-- keep -->\n<div   class="a">{x}<p id="t">Old <em>text</em></p><Icon /></div>\n<style>p{color:red}</style>\n`;
    writeFileSync(join(projectRoot, "src/pages/index.astro"), source);
    const { byId } = await indexSource(source);
    const p = [...byId.values()].find((n) => n.tag === "p")!;
    const result = await resolveTextRuns(projectRoot, {
      op: "editText",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: p.id, runs: [{ text: "New", marks: [] }] },
    });
    expect(result.refused).toBeFalsy();
    const edited = source.slice(0, result.range.start) + result.replacement + source.slice(result.range.end);
    expect(edited).toBe(source.replace("Old <em>text</em>", "New"));
  });
});

// #2362: an editText changes the text, not the element's layout or markup shape.
describe("resolveTextRuns keeps the element's layout and markup shape (#2362)", () => {
  async function edit(inner: string, runs, wrap = (i: string) => `<p id="t">${i}</p>`) {
    const source = `---\n---\n${wrap(inner)}\n`;
    const filePath = join(projectRoot, "src/pages/index.astro");
    writeFileSync(filePath, source);
    const { byId } = await indexSource(source);
    const node = [...byId.values()].find((n) => n.attrs?.some((a) => a.name === "id" && a.value === "t"))!;
    const result = await resolveTextRuns(projectRoot, {
      op: "editText",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(source), textNodeId: node.id, runs },
    });
    expect(result.refused, result.detail).toBeFalsy();
    const after = source.slice(0, result.range.start) + result.replacement + source.slice(result.range.end);
    return { source, after, result, filePath, nodeId: node.id };
  }

  it("keeps a multi-line element's line breaks and indentation", async () => {
    const wrap = (i: string) => `<section>\n  <h2 id="t" class='heading'>${i}</h2>\n</section>`;
    const { source, after } = await edit(`\n    Our hours\n  `, [{ text: "Our new hours", marks: [] }], wrap);
    expect(after).toBe(source.replace("Our hours", "Our new hours"));
  });

  it("gives the multi-line element's undo the trimmed text and restores the original bytes", async () => {
    const wrap = (i: string) => `<h2 id="t">${i}</h2>`;
    const { source, after, result, filePath, nodeId } = await edit(`\n  Our <em>hours</em>\n`, [{ text: "New", marks: [] }], wrap);
    expect(result.inverse.component.runs).toEqual([{ text: "Our ", marks: [] }, { text: "hours", marks: ["em"] }]);
    writeFileSync(filePath, after);
    const undo = await resolveTextRuns(projectRoot, {
      op: "editText",
      component: { path: "src/pages/index.astro", baseVersion: fileVersion(after), textNodeId: nodeId, runs: result.inverse.component.runs },
    });
    expect(after.slice(0, undo.range.start) + undo.replacement + after.slice(undo.range.end)).toBe(source);
  });

  it("keeps the original nesting order of marks", async () => {
    const { source, after } = await edit(`Open <em><strong>daily</strong></em> from 9.`, [
      { text: "Open ", marks: [] },
      { text: "daily", marks: ["strong", "em"] },
      { text: " from 10.", marks: [] },
    ]);
    expect(after).toBe(source.replace("from 9.", "from 10."));
  });

  it("writes the default order when the text has the same marks in two orders", async () => {
    const { after } = await edit(`<sub><u>a</u></sub> <u><sub>b</sub></u>`, [{ text: "c", marks: ["sub", "u"] }]);
    expect(after).toBe(`---\n---\n<p id="t"><u><sub>c</sub></u></p>\n`);
  });

  it("keeps a mark wrapping a link", async () => {
    const { source, after } = await edit(`<strong><a href="/x">Go</a></strong> now`, [
      { text: "Go!", marks: ["strong"], href: "/x" },
      { text: " now", marks: [] },
    ]);
    expect(after).toBe(source.replace(">Go<", ">Go!<"));
  });

  it("writes a pair with no `<ruby>` before it as a `<ruby>`, and keeps the brackets with the reading", async () => {
    const { after } = await edit(`x`, [
      { text: "東", marks: [], ruby: "とう", rubyStart: "pair" },
      { text: "京", marks: ["em"], ruby: "きょう", rubyStart: "pair", rp: ["(", ")"] },
      { text: "都", marks: [], ruby: "きょう", rp: ["(", ")"] },
      { text: " ", marks: [], rubyStart: "pair" },
    ]);
    expect(after).toBe(`---\n---\n<p id="t"><ruby>東<rt>とう</rt><em>京</em>都<rp>(</rp><rt>きょう</rt><rp>)</rp></ruby> </p>\n`);
  });

  it("writes the links and the meaning that a formula can have", async () => {
    const formulas = [
      '<math><mrow href="https://example.com/?a=1&amp;b=2"><mi>x</mi></mrow><mi href="#x">x</mi><mi xlink:href="notes/x.html">x</mi></math>',
      '<math><semantics><mi>x</mi><annotation-xml encoding="MathML-Content"><apply><root/><ci>x</ci></apply></annotation-xml></semantics></math>',
      '<math class="k" style="color:red" data-x="on"><mspace width=".2em"/><mo stretchy=false>(</mo></math>',
    ];
    for (const math of formulas) {
      const { after } = await edit("x", [{ text: "\ufffc", marks: [], math }]);
      expect(after).toBe(`---\n---\n<p id="t">${math}</p>\n`);
    }
  });

  it("writes a formula as it is, and refuses a run whose formula isn't one whole <math>", async () => {
    const math = "<math><mo>&#123;</mo><mi>x</mi><mo>&#125;</mo></math>";
    const { after } = await edit("x", [{ text: "\ufffc", marks: [], math }, { text: " & more", marks: [] }]);
    expect(after).toBe(`---\n---\n<p id="t">${math} &amp; more</p>\n`);
    const wrong = ["", "x", "<math>", "<math/>", math + "x", " " + math, math + math, "<math><mo>{</mo></math>", "<math><script>x</script></math>", "<mathx></mathx>",
      // Nothing that a page would load or run.
      ...["<iframe src='/'></iframe>", "<a href='/'>x</a>", "<svg></svg>", "<image href='x'/>", "<p>x</p>", "<style>x</style>", "<img/src=x>"]
        .map((html) => `<math><mtext>${html}</mtext></math>`),
      "<math><!--><img src=x>--></math>", "<math><!-- --!><img src=x>--></math>", "<math><![CDATA[<img>]]></math>",
      ...["onclick='x()'", "ONCLICK=x()", "set:html='x'", "/onclick='x()'", "a='b'onclick='x()'", "href='javascript:x()'", "href=' JavaScript:x()'",
        "xlink:href='java&#115;cript:x()'", "href='data:text/html,x'", "src='vbscript:x'"].map((attribute) => `<math><mi ${attribute}>x</mi></math>`)];
    for (const other of wrong) {
      const result = await resolveTextRuns(projectRoot, {
        op: "editText", component: { path: "src/pages/index.astro", baseVersion: "", textNodeId: "n1", runs: [{ text: "\ufffc", marks: [], math: other }] },
      });
      expect(result, other).toMatchObject({ refused: true, reason: "invalid-input" });
    }
  });

  it("keeps one element around runs that share a mark", async () => {
    const { source, after } = await edit(`<strong>Open <em>daily</em></strong>`, [
      { text: "Open ", marks: ["strong"] },
      { text: "nightly", marks: ["strong", "em"] },
    ]);
    expect(after).toBe(source.replace("daily", "nightly"));
  });

  it("writes whitespace-only content as plain text", async () => {
    const { after } = await edit(`\n  `, [{ text: "New", marks: [] }]);
    expect(after).toBe(`---\n---\n<p id="t">New</p>\n`);
  });

  // Writing back the runs a page already holds must not change a single byte — for content the
  // editor wrote AND for honest-markup content a person wrote in another nesting/layout.
  const unchanged: Record<string, string> = {
    "plain": `Hello world`,
    "nested canonical": `<strong><em><code>x</code></em></strong> y`,
    "nested reversed": `<code><em>x</em></code> y`,
    "shared outer mark": `<em>a <strong>b</strong> c</em>`,
    "mark around link": `<em><a href="/x">a</a></em>`,
    "every mark, in the reverse order": [...MARKS].reverse().map(open).join("") + "x" + MARKS.map(close).join(""),
    "a reading inside a format": `<em>It says <ruby>漢字<rt>kanji</rt></ruby> here</em>`,
    "readings for each character inside a format": `<em>It says <ruby>漢<rt>kan</rt>字<rt>ji</rt></ruby> here</em>`,
    "the same reading inside and after a format": `<em><ruby>日<rt>に</rt></ruby></em><ruby>二<rt>に</rt></ruby>`,
    "a date around a link": `<time datetime="2027-01-05"><a href="/x">Jan 5</a></time>`,
    "a formula in its author's own form": `Let <math xmlns='http://www.w3.org/1998/Math/MathML' alttext="{\\displaystyle a>b}" >\n  <mi >a</mi><mo>&gt;</mo><!-- </math> {b} --><mi mathvariant=normal>b</mi><mspace width=".2em" />\n</math> be&nbsp;<em>it</em>`,
    "<wbr> as XML": `Donau<wbr />dampf`,
    "superscript and subscript": `H<sub>2</sub>O is <strong>10 m<sup>2</sup></strong>`,
    "multi-line": `\n    Hello <strong>world</strong>\n  `,
    "entities": `Cafe&nbsp;Bar &mdash; 3 &lt; 4`,
  };
  for (const [what, inner] of Object.entries(unchanged)) {
    it(`writing back the page's own runs changes nothing: ${what}`, async () => {
      // First call only reads the runs (via the inverse); the second writes them back.
      const probe = await edit(inner, [{ text: "x", marks: [] }]);
      const { source, after } = await edit(inner, probe.result.inverse.component.runs);
      expect(after).toBe(source);
    });
  }
});
