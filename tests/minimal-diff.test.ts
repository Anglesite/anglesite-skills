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
import { resolveComponentFrontmatter } from "../server/component-frontmatter-edit.mjs";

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

// set-props-interface (Component Editor ▸ Props form). The form sends the WHOLE props array,
// so the writer must diff it against what it read: changing one prop changes one line, and
// doc comments, the destructure's renames and rest element, and the block's layout survive.
// Shaped like the template's own components (JSDoc on each member, a renamed destructure).
describe("set-props-interface changes only the prop that changed (#2362)", () => {
  const COMPONENT = `---
import { sitePath } from "../lib/paths";

export interface Props {
  /** The sound file: a path on this site. */
  src: string;
  /** The name of the recording. */
  title?: string;   // shown above the player
  /** Show a link to download the file. */
  download?: boolean;
}

const {
  src: requestedSrc,
  title,
  download = false,
  ...attrs
} = Astro.props;

const src = sitePath(requestedSrc);
---
<audio src={src} {...attrs}></audio>
`;
  const CP = "src/components/AudioPlayer.astro";
  // What the Props form shows for COMPONENT (parseProps), i.e. what an unedited save sends.
  const SHOWN = [
    { name: "src", type: "string", optional: false, default: null },
    { name: "title", type: "string", optional: true, default: null },
    { name: "download", type: "boolean", optional: true, default: "false" },
  ];
  const withProps = (props) => ({ op: "set-props-interface", component: { props } });
  const edit = (props) => run(resolveComponentFrontmatter, withProps(props), COMPONENT, CP);

  beforeEach(() => mkdirSync(join(root, "src/components"), { recursive: true }));

  it("an unedited save is byte-identical", async () => {
    const { after } = await edit(SHOWN);
    expect(after).toBe(COMPONENT);
  });

  it("a type change rewrites only that type, keeping the line's comment", async () => {
    const { after } = await edit(SHOWN.map((p) => (p.name === "title" ? { ...p, type: "string | null" } : p)));
    expect(after).toBe(COMPONENT.replace("title?: string;", "title?: string | null;"));
  });

  it("making a prop required removes only its ?", async () => {
    const { after } = await edit(SHOWN.map((p) => (p.name === "title" ? { ...p, optional: false } : p)));
    expect(after).toBe(COMPONENT.replace("title?: string;", "title: string;"));
  });

  it("a default change rewrites only that default", async () => {
    const { after } = await edit(SHOWN.map((p) => (p.name === "download" ? { ...p, default: "true" } : p)));
    expect(after).toBe(COMPONENT.replace("download = false,", "download = true,"));
  });

  it("a new prop adds one member line and one destructure line, before the rest element", async () => {
    const { after } = await edit([...SHOWN, { name: "loop", type: "boolean", optional: true, default: null }]);
    expect(after).toBe(
      COMPONENT.replace("  download?: boolean;\n", "  download?: boolean;\n  loop?: boolean;\n").replace(
        "  download = false,\n",
        "  download = false,\n  loop,\n",
      ),
    );
  });

  it("removing a prop removes its member, its doc comment and its destructure line only", async () => {
    const { after } = await edit(SHOWN.filter((p) => p.name !== "title"));
    expect(after).toBe(
      COMPONENT.replace("  /** The name of the recording. */\n  title?: string;   // shown above the player\n", "").replace("  title,\n", ""),
    );
  });

  it("keeps a renamed destructure (src: requestedSrc) when that prop is unchanged", async () => {
    const { after } = await edit(SHOWN.map((p) => (p.name === "download" ? { ...p, default: null } : p)));
    expect(after).toBe(COMPONENT.replace("  download = false,\n", "  download,\n"));
    expect(after).toContain("  src: requestedSrc,\n");
  });

  it("an inline destructure stays on one line", async () => {
    const source = `---\ninterface Props {\n  a: string;\n  b?: number;\n}\nconst { a, b = 1 } = Astro.props;\n---\n<p>{a}</p>\n`;
    const props = [
      { name: "a", type: "string", optional: false, default: null },
      { name: "b", type: "number", optional: true, default: "1" },
      { name: "c", type: "string", optional: true, default: '"x"' },
    ];
    const { after } = await run(resolveComponentFrontmatter, withProps(props), source, CP);
    expect(after).toBe(source.replace("  b?: number;\n", "  b?: number;\n  c?: string;\n").replace("b = 1 }", 'b = 1, c = "x" }'));
  });
});
