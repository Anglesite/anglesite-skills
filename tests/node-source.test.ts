import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "@astrojs/compiler";
import { readNodeSource, resolveComponentStructure } from "../server/component-structure-edit.mjs";
import { buildTemplateNodeIndex } from "../server/component-node-index.mjs";
import { fileVersion } from "../server/file-version.mjs";

// #2316: get_node_source — what the app's Copy reads. It must match what a Cut takes from
// remove-node's inverse, and it must never change the file.
const PAGE = `---\nimport Callout from "../components/Callout.astro";\nimport Icon from "@/components/Icon.astro";\n---\n<main><p id="keep">a</p><Callout title="x"><Icon /><p>in</p></Callout></main>\n`;
const PATH = "src/pages/index.astro";

describe("readNodeSource (get_node_source)", () => {
  let projectRoot;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), "anglesite-node-source-"));
    mkdirSync(join(projectRoot, "src", "pages"), { recursive: true });
    writeFileSync(join(projectRoot, PATH), PAGE);
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  async function idOf(predicate) {
    const { ast } = await parse(PAGE, { position: true });
    const { byId, rootId } = buildTemplateNodeIndex(ast, PAGE);
    return { id: [...byId.values()].find(predicate)?.id, rootId };
  }

  it("returns the node's own markup and its component imports, and leaves the file unchanged", async () => {
    const { id } = await idOf((n) => n.tag === "Callout");
    const result = await readNodeSource(projectRoot, { path: PATH, nodeId: id, baseVersion: fileVersion(PAGE) });
    expect(result).toEqual({
      path: PATH,
      nodeId: id,
      version: fileVersion(PAGE),
      markup: `<Callout title="x"><Icon /><p>in</p></Callout>`,
      imports: [
        { localName: "Callout", componentPath: "src/components/Callout.astro" },
        { localName: "Icon", specifier: "@/components/Icon.astro" },
      ],
    });
    expect(readFileSync(join(projectRoot, PATH), "utf-8")).toBe(PAGE);
  });

  it("matches what remove-node's inverse carries, so a copy pastes like a cut", async () => {
    const { id } = await idOf((n) => n.tag === "Callout");
    const read = await readNodeSource(projectRoot, { path: PATH, nodeId: id, baseVersion: fileVersion(PAGE) });
    const removed = await resolveComponentStructure(projectRoot, {
      op: "remove-node",
      component: { path: PATH, baseVersion: fileVersion(PAGE), nodeId: id },
    });
    expect(removed.inverse.component.node).toEqual({ kind: "raw", markup: read.markup, imports: read.imports });
  });

  it("omits imports for a plain element", async () => {
    const { id } = await idOf((n) => n.tag === "p" && n.attrs.some((a) => a.value === "keep"));
    const result = await readNodeSource(projectRoot, { path: PATH, nodeId: id, baseVersion: fileVersion(PAGE) });
    expect(result.markup).toBe(`<p id="keep">a</p>`);
    expect(result).not.toHaveProperty("imports");
  });

  it("refuses a stale baseVersion, a missing baseVersion, an unknown id, the root, and a bad path", async () => {
    const { id, rootId } = await idOf((n) => n.tag === "Callout");
    expect((await readNodeSource(projectRoot, { path: PATH, nodeId: id, baseVersion: "sha256:000000000000" })).reason).toBe("stale");
    expect((await readNodeSource(projectRoot, { path: PATH, nodeId: id })).reason).toBe("invalid-input");
    expect((await readNodeSource(projectRoot, { path: PATH, nodeId: "n999", baseVersion: fileVersion(PAGE) })).reason).toBe("no-match");
    expect((await readNodeSource(projectRoot, { path: PATH, nodeId: rootId, baseVersion: fileVersion(PAGE) })).reason).toBe("invalid-input");
    expect((await readNodeSource(projectRoot, { path: "../x.astro", nodeId: id, baseVersion: fileVersion(PAGE) })).reason).toBe("invalid-input");
  });
});
