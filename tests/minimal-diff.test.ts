// #2362 (Anglesite/Anglesite): an edit to one value changes the smallest possible span of
// source. Each case applies ONE block-editor/style op to a hand-formatted page and asserts the
// exact result, so any reformatting, reordering or glued-together output fails here. The
// round-trip cases assert that undo restores the original bytes on one-per-line markup.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "@astrojs/compiler";
import { buildTemplateNodeIndex, buildLineStarts } from "../server/component-node-index.mjs";
import { indexCssRules } from "../server/css-rule-index.mjs";
import { fileVersion } from "../server/file-version.mjs";
import { resolveComponentStructure } from "../server/component-structure-edit.mjs";
import { resolveComponentStyle } from "../server/component-style-edit.mjs";
import { resolveDesignToken } from "../server/design-token-edit.mjs";

const PAGE = `---
import Card from "../components/Card.astro";
---
<main class="page">
  <section id="from">
    <h2 class='heading' data-x="1">Our hours</h2>
    <p id="m">Open daily.</p>
    <Card
      title="One"
      featured
    />
  </section>
  <section id="to">
    <p id="last">Last</p>
  </section>
</main>

<style>
  .page {
    color: red;
    margin: 0 auto;   /* centered */
  }
  .inline { color: red; }
  .nosemi {
    color: red
  }
  .empty {}
</style>
`;
const CSS = `:root {\n  --color-primary: #2563eb;   /* brand */\n  --space: 1rem;\n}\n`;
const PG = "src/pages/index.astro";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "anglesite-min-diff-"));
  mkdirSync(join(root, "src/pages"), { recursive: true });
  mkdirSync(join(root, "src/styles"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function index(source: string) {
  const { ast } = await parse(source, { position: true });
  return { ast, ...buildTemplateNodeIndex(ast, source) };
}
const byAttr = (byId, name, value) => [...byId.values()].find((n: any) => n.attrs?.some((a) => a.name === name && a.value === value));
const byTag = (byId, tag) => [...byId.values()].find((n: any) => n.tag === tag);
const apply = (source: string, r) => source.slice(0, r.range.start) + r.replacement + source.slice(r.range.end);

async function run(resolver, edit, source = PAGE, path = PG) {
  writeFileSync(join(root, path), source);
  const r = await resolver(root, { ...edit, component: { ...edit.component, path, baseVersion: fileVersion(source) } });
  expect(r.refused, r.detail).toBeFalsy();
  return { result: r, after: apply(source, r) };
}

async function ruleSpan(selector: string) {
  const { ast } = await index(PAGE);
  const style = ast.children.find((n) => n.type === "element" && n.name === "style");
  return indexCssRules(style, buildLineStarts(PAGE)).find((r) => r.selector === selector).span;
}

describe("one edit changes one value (#2362)", () => {
  it("setProp changes an existing attribute in place, keeping its neighbours' quotes", async () => {
    const { byId } = await index(PAGE);
    const { after } = await run(resolveComponentStructure, { op: "setProp", component: { nodeId: byTag(byId, "h2").id, name: "data-x", value: "2" } });
    expect(after).toBe(PAGE.replace(`data-x="1"`, `data-x="2"`));
  });

  it("setProp adds a new attribute after the last one", async () => {
    const { byId } = await index(PAGE);
    const { after } = await run(resolveComponentStructure, { op: "setProp", component: { nodeId: byTag(byId, "h2").id, name: "title", value: "t" } });
    expect(after).toBe(PAGE.replace(`data-x="1">`, `data-x="1" title="t">`));
  });

  it("setProp with null removes only that attribute", async () => {
    const { byId } = await index(PAGE);
    const { after } = await run(resolveComponentStructure, { op: "setProp", component: { nodeId: byTag(byId, "h2").id, name: "class", value: null } });
    expect(after).toBe(PAGE.replace(`<h2 class='heading' data-x="1">`, `<h2 data-x="1">`));
  });

  it("setProp on a multi-line component changes only that prop's line", async () => {
    const { byId } = await index(PAGE);
    const { after } = await run(resolveComponentStructure, { op: "setProp", component: { nodeId: byTag(byId, "Card").id, name: "title", value: "Two" } });
    expect(after).toBe(PAGE.replace(`title="One"`, `title="Two"`));
  });

  it("deleteBlock removes the node's whole line and nothing else", async () => {
    const { byId } = await index(PAGE);
    const { after } = await run(resolveComponentStructure, { op: "deleteBlock", component: { nodeId: byAttr(byId, "id", "m").id } });
    expect(after).toBe(PAGE.replace(`\n    <p id="m">Open daily.</p>`, ""));
  });

  it("insertBlock appends on its own line at the siblings' indentation", async () => {
    const { byId } = await index(PAGE);
    const { after } = await run(resolveComponentStructure, { op: "insertBlock", component: { parentId: byAttr(byId, "id", "to").id, index: 1, node: { kind: "element", tag: "p" } } });
    expect(after).toBe(PAGE.replace(`<p id="last">Last</p>`, `<p id="last">Last</p>\n    <p></p>`));
  });

  it("insertBlock before a sibling goes on its own line above it", async () => {
    const { byId } = await index(PAGE);
    const { after } = await run(resolveComponentStructure, { op: "insertBlock", component: { parentId: byAttr(byId, "id", "to").id, index: 0, node: { kind: "element", tag: "p" } } });
    expect(after).toBe(PAGE.replace(`    <p id="last">Last</p>`, `    <p></p>\n    <p id="last">Last</p>`));
  });

  it("insertBlock into an inline parent stays inline", async () => {
    const source = `---\n---\n<p><em>a</em></p>\n`;
    const { byId } = await index(source);
    const { after } = await run(resolveComponentStructure, { op: "insertBlock", component: { parentId: byTag(byId, "p").id, index: 1, node: { kind: "element", tag: "strong" } } }, source);
    expect(after).toBe(`---\n---\n<p><em>a</em><strong></strong></p>\n`);
  });

  it("moveBlock moves the node's line, not just its tag", async () => {
    const { byId } = await index(PAGE);
    const { after } = await run(resolveComponentStructure, { op: "moveBlock", component: { nodeId: byAttr(byId, "id", "m").id, newParentId: byAttr(byId, "id", "to").id, newIndex: 1 } });
    expect(after).toBe(
      PAGE.replace(`\n    <p id="m">Open daily.</p>`, "").replace(`<p id="last">Last</p>`, `<p id="last">Last</p>\n    <p id="m">Open daily.</p>`),
    );
  });

  it("set-style-property changes an existing declaration's value only", async () => {
    const { after } = await run(resolveComponentStyle, { op: "set-style-property", component: { ruleSpan: await ruleSpan(".page"), property: "color", value: "blue" } });
    expect(after).toBe(PAGE.replace(`    color: red;\n    margin`, `    color: blue;\n    margin`));
  });

  it("set-style-property adds a new declaration on its own line, after the last one's comment", async () => {
    const { after } = await run(resolveComponentStyle, { op: "set-style-property", component: { ruleSpan: await ruleSpan(".page"), property: "padding", value: "1rem" } });
    expect(after).toBe(PAGE.replace(`/* centered */\n`, `/* centered */\n    padding: 1rem;\n`));
  });

  it("set-style-property on a one-line rule stays on that line", async () => {
    const { after } = await run(resolveComponentStyle, { op: "set-style-property", component: { ruleSpan: await ruleSpan(".inline"), property: "margin", value: "0" } });
    expect(after).toBe(PAGE.replace(`.inline { color: red; }`, `.inline { color: red; margin: 0; }`));
  });

  it("set-style-property adds the missing semicolon before a new declaration", async () => {
    const { after } = await run(resolveComponentStyle, { op: "set-style-property", component: { ruleSpan: await ruleSpan(".nosemi"), property: "margin", value: "0" } });
    expect(after).toBe(PAGE.replace(`    color: red\n  }`, `    color: red;\n    margin: 0;\n  }`));
  });

  it("set-style-property fills an empty rule with one indented line", async () => {
    const { after } = await run(resolveComponentStyle, { op: "set-style-property", component: { ruleSpan: await ruleSpan(".empty"), property: "margin", value: "0" } });
    expect(after).toBe(PAGE.replace(`.empty {}`, `.empty {\n    margin: 0;\n  }`));
  });

  it("setDesignToken changes the value and keeps the trailing comment", async () => {
    const { after } = await run(resolveDesignToken, { op: "setDesignToken", component: { token: "--color-primary", tokenValue: "#111111" } }, CSS, "src/styles/global.css");
    expect(after).toBe(CSS.replace("#2563eb", "#111111"));
  });
});

// Undo must restore the original bytes on one-per-line markup. Before #2362 the inserted or
// re-inserted node landed glued to its sibling (`<p>Last</p><p></p>`), so these were only
// "structurally" equal.
describe("undo restores the original bytes on multi-line markup (#2362)", () => {
  async function roundTrip(edit) {
    const { result, after } = await run(resolveComponentStructure, edit);
    expect(result.inverse).toBeTruthy();
    const { after: restored } = await run(resolveComponentStructure, { op: result.inverse.op, component: result.inverse.component }, after);
    expect(restored).toBe(PAGE);
  }

  it("insertBlock then its deleteBlock inverse", async () => {
    const { byId } = await index(PAGE);
    await roundTrip({ op: "insertBlock", component: { parentId: byAttr(byId, "id", "to").id, index: 0, node: { kind: "element", tag: "p" } } });
  });

  it("deleteBlock then its insertBlock inverse", async () => {
    const { byId } = await index(PAGE);
    await roundTrip({ op: "deleteBlock", component: { nodeId: byAttr(byId, "id", "m").id } });
  });

  it("deleteBlock of a last child then its insertBlock inverse", async () => {
    const { byId } = await index(PAGE);
    await roundTrip({ op: "deleteBlock", component: { nodeId: byAttr(byId, "id", "last").id } });
  });

  it("moveBlock then its moveBlock inverse", async () => {
    const { byId } = await index(PAGE);
    await roundTrip({ op: "moveBlock", component: { nodeId: byAttr(byId, "id", "m").id, newParentId: byAttr(byId, "id", "to").id, newIndex: 1 } });
  });
});
