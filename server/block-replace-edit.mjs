// `replaceBlocks`: replaces consecutive sibling blocks with one or more new ones, in one edit
// with one exact inverse (Anglesite/Anglesite#2831). The block editor's typing gestures all need
// it: Return splits one block into two, Backspace joins two into one, `/` turns the line it was
// typed on into another block, and a paste brings many. Done with insertBlock and deleteBlock,
// each of these is several edits, several undo steps, and a page that is briefly wrong.
//
// Payload: `component.nodeIds` (the blocks to replace, in order) and `component.nodes` (what goes
// there), where each node is one of
//   { kind: "element", tag, attrs?, attrsFrom?, runs?, children? }
//   { kind: "component", tag, componentPath | manifestBlock, attrs?, attrsFrom?, runs?, children? }
//   { kind: "existing", nodeId }          one of the replaced blocks, or a node inside one, as it is
//   { kind: "raw", markup, imports? }     source text, as in insertBlock; may hold several siblings
// `runs` are editText's. `children` are nodes again, after the runs. `attrsFrom` copies the
// attributes of a replaced node, so that a split or converted paragraph keeps its class. Existing
// children of that node that stay next to each other keep the source between them, and a comment
// beside one goes with it. An edit that would drop a comment is refused: the caller can't see them.
//
// The inverse is another replaceBlocks: its `nodeIds` are the new blocks' ids in the written file,
// which is also how the caller learns them, and its one raw node is the replaced source text.
import { parse } from "@astrojs/compiler";
import {
  SpanResolutionError,
  VOID_ELEMENTS,
  addImports,
  collectComponentTags,
  escapeAttr,
  importSpecifier,
  importsForComponents,
  isDescendant,
  loadFresh,
  ownLineIndent,
  resolveAllSpans,
  resolveRawImports,
  scanAttributes,
  scanTagOpen,
  validPath,
} from "./component-structure-edit.mjs";
import { buildTemplateNodeIndex } from "./component-node-index.mjs";
import { pruneImportIfUnused } from "./frontmatter-imports.mjs";
import { loadBlockManifest, indexManifestByName, BlockManifestError } from "./block-manifest.mjs";
import { findImportChain } from "./component-import-graph.mjs";
import { isFormula } from "./formula.mjs";
import { MARKS, serializeRuns, trimEdges } from "./text-run-edit.mjs";

const ELEMENT_TAG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const COMPONENT_TAG = /^[A-Z]\w*$/;
const ATTRIBUTE_NAME = /^[A-Za-z_@:][\w@:.-]*$/;
/** Whitespace shows inside these, so nothing is trimmed or laid out there. */
const PREFORMATTED = new Set(["pre", "textarea"]);

function refuse(reason, detail) {
  return { refused: true, reason, detail };
}

/** Stops the edit with this refusal. Only for this module: `resolveReplaceBlocks` catches it. */
class Refusal extends Error {
  constructor(reason, detail) {
    super(detail);
    this.reason = reason;
  }
}

function checkedRuns(runs) {
  const ok =
    Array.isArray(runs) &&
    runs.every(
      (r) =>
        r && typeof r === "object" && typeof r.text === "string" &&
        (r.marks === undefined || (Array.isArray(r.marks) && r.marks.every((m) => MARKS.includes(m)))) &&
        [r.href, r.time, r.ruby].every((value) => value === undefined || typeof value === "string") &&
        (r.math === undefined || isFormula(r.math)) &&
        [undefined, "pair", "ruby"].includes(r.rubyStart) &&
        (r.rp === undefined || (Array.isArray(r.rp) && r.rp.length === 2 && r.rp.every((text) => typeof text === "string"))) &&
        [r.br, r.wbr].every((value) => value === undefined || typeof value === "boolean"),
    );
  if (!ok) throw new Refusal("invalid-input", "runs must be an array of {text, marks?, href?, time?, ruby?, rubyStart?, rp?, br?, wbr?, math?}, and math one whole <math> element");
  return runs;
}

/** Writes node specs as source text and collects the imports they need. */
class MarkupWriter {
  imports = [];
  componentPaths = [];
  #file;
  #projectRoot;
  #source;
  #byId;
  #spans;
  #nodeIds;
  #manifest = null;
  /** Nodes whose `id` attribute is in the new markup already: an id must stay unique. */
  #idsUsed = new Set();

  #staying = new Set();

  constructor({ file, projectRoot, source, byId, spans, nodeIds, nodes }) {
    this.#file = file;
    this.#projectRoot = projectRoot;
    this.#source = source;
    this.#byId = byId;
    this.#spans = spans;
    this.#nodeIds = nodeIds;
    this.#findStaying(nodes);
  }

  /** `indent` is the indentation of the line the node starts on, or null for inline layout. */
  write(spec, indent) {
    if (!spec || typeof spec !== "object") throw new Refusal("invalid-input", "each node must be an object");
    switch (spec.kind) {
      case "raw":
        return this.#raw(spec);
      case "existing": {
        const [start, end] = this.#replacedSpan(spec.nodeId, "nodeId");
        this.#idsUsed.add(spec.nodeId);
        return this.#source.slice(start, end);
      }
      case "element":
        if (typeof spec.tag !== "string" || !ELEMENT_TAG.test(spec.tag)) {
          throw new Refusal("invalid-input", `not an HTML tag name: ${spec.tag}`);
        }
        return this.#tag(spec.tag, spec, indent);
      case "component":
        return this.#component(spec, indent);
      default:
        throw new Refusal("invalid-input", `unsupported node.kind for replaceBlocks: ${spec.kind}`);
    }
  }

  #raw(spec) {
    if (typeof spec.markup !== "string") throw new Refusal("invalid-input", "node.markup is required for raw nodes");
    const resolved = resolveRawImports(this.#file, spec.imports ?? []);
    if (resolved.error) throw new Refusal("invalid-input", resolved.error);
    this.imports.push(...resolved.imports);
    this.componentPaths.push(...(spec.imports ?? []).map((i) => i.componentPath).filter((p) => typeof p === "string"));
    return spec.markup;
  }

  #component(spec, indent) {
    let { tag, componentPath } = spec;
    if (spec.manifestBlock !== undefined) {
      this.#manifest ??= indexManifestByName(loadBlockManifest(this.#projectRoot));
      const entry = this.#manifest.get(spec.manifestBlock);
      if (!entry) throw new Refusal("no-match", `no block named "${spec.manifestBlock}" in blocks.manifest.json`);
      tag = entry.export;
      componentPath = entry.path;
    }
    if (typeof tag !== "string" || !COMPONENT_TAG.test(tag)) {
      throw new Refusal("invalid-input", `not a component name: ${tag}`);
    }
    if (!validPath(componentPath)) {
      throw new Refusal("invalid-input", `not a project-relative .astro path: ${componentPath}`);
    }
    this.imports.push({ localName: tag, specifier: importSpecifier(this.#file, componentPath) });
    this.componentPaths.push(componentPath);
    return this.#tag(tag, spec, indent);
  }

  #tag(tag, spec, indent) {
    const open = `<${tag}${this.#attributes(spec)}`;
    const hasContent = spec.runs !== undefined || (spec.children?.length ?? 0) > 0;
    if (VOID_ELEMENTS.has(tag)) {
      if (hasContent) throw new Refusal("invalid-input", `<${tag}> can't have content`);
      return `${open} />`;
    }
    if (!hasContent && spec.kind === "component") return `${open} />`;
    const preformatted = PREFORMATTED.has(tag);
    const childIndent = indent === null || preformatted ? null : indent + (indent.includes("\t") ? "\t" : "  ");
    let content = "";
    if (spec.runs !== undefined) {
      const runs = checkedRuns(spec.runs);
      content = serializeRuns(indent === null || preformatted ? runs : trimEdges(runs, true, true));
      // A browser drops the first newline in these, so a text that starts with one needs two.
      if (preformatted && content.startsWith("\n")) content = `\n${content}`;
    }
    if (spec.children !== undefined && !Array.isArray(spec.children)) {
      throw new Refusal("invalid-input", "node.children must be an array");
    }
    const children = this.#children(spec, childIndent);
    if (children.length > 0) {
      content += childIndent === null
        ? children.join("")
        : children.map((c) => `\n${childIndent}${c}`).join("") + `\n${indent}`;
    }
    return `${open}>${content}</${tag}>`;
  }

  /** The markup of `spec.children`, with what the source has between and beside existing ones. */
  #children(spec, indent) {
    const children = spec.children ?? [];
    const siblings = this.#siblings(spec);
    const placeOf = (child) => (child?.kind === "existing" ? siblings.indexOf(child.nodeId) : -1);
    const written = [];
    for (let i = 0; i < children.length; i++) {
      const markup = this.write(children[i], indent);
      const first = placeOf(children[i]);
      if (first === -1) {
        written.push(markup);
        continue;
      }
      let last = first;
      while (i + 1 < children.length && placeOf(children[i + 1]) === last + 1) {
        this.write(children[++i], indent);
        last++;
      }
      const [start] = this.#spans.get(siblings[first]);
      const [, end] = this.#spans.get(siblings[last]);
      const { before, after } = this.#comments(spec.attrsFrom, siblings, first, last, indent);
      written.push(before + this.#source.slice(start, end) + after);
    }
    return written;
  }

  /**
   * The comments that go with the children `first` to `last` of a replaced node. A comment goes with
   * the child before it. If that one is taken out, it goes with the next that stays, or else with the
   * last that does.
   */
  #comments(parentId, siblings, first, last, indent) {
    const [parentStart, parentEnd] = this.#spans.get(parentId);
    const gap = (i) => {
      const from = i === 0 ? scanTagOpen(this.#source, parentStart)?.end : this.#spans.get(siblings[i - 1])?.[1];
      const to = i === siblings.length ? this.#source.lastIndexOf("<", parentEnd - 1) : this.#spans.get(siblings[i])?.[0];
      return from === undefined || to === undefined ? "" : this.#source.slice(from, to);
    };
    const stays = (i) => this.#staying.has(siblings[i]);
    const separator = indent === null ? "" : `\n${indent}`;
    let before = "";
    for (let i = first; i >= 0 && !stays(i - 1); i--) {
      if (i === first) before = gap(i).trimStart();
      else if (gap(i).trim() !== "") before = gap(i).trim() + separator + before;
    }
    let after = gap(last + 1).trimEnd();
    if (!siblings.slice(last + 1).some((id) => this.#staying.has(id))) {
      for (let i = last + 2; i <= siblings.length; i++) {
        if (gap(i).trim() !== "") after += separator + gap(i).trim();
      }
    }
    return { before, after };
  }

  /** The children of the node that `spec` copies its attributes from. */
  #siblings(spec) {
    return (spec?.attrsFrom !== undefined && this.#byId.get(spec.attrsFrom)?.childIds) || [];
  }

  /** The existing nodes that stay in a copy of their own parent. */
  #findStaying(specs) {
    for (const spec of Array.isArray(specs) ? specs : []) {
      const siblings = this.#siblings(spec);
      for (const child of Array.isArray(spec?.children) ? spec.children : []) {
        if (child?.kind === "existing" && siblings.includes(child.nodeId)) this.#staying.add(child.nodeId);
      }
      this.#findStaying(spec?.children);
    }
  }

  #attributes(spec) {
    const parts = [];
    const attrs = spec.attrs ?? {};
    if (typeof attrs !== "object" || Array.isArray(attrs)) throw new Refusal("invalid-input", "node.attrs must be an object");
    if (spec.attrsFrom !== undefined) {
      const [start] = this.#replacedSpan(spec.attrsFrom, "attrsFrom");
      const found = scanAttributes(this.#source, start);
      if (!found) throw new Refusal("no-match", "could not read the attributes of the attrsFrom node");
      for (const { name, text } of found) {
        if (Object.hasOwn(attrs, name)) continue;
        if (name === "id" && this.#idsUsed.has(spec.attrsFrom)) continue;
        parts.push(text);
      }
      this.#idsUsed.add(spec.attrsFrom);
    }
    for (const [name, value] of Object.entries(attrs)) {
      if (!ATTRIBUTE_NAME.test(name)) throw new Refusal("invalid-input", `not an attribute name: ${name}`);
      if (value === null) continue;
      if (typeof value !== "string") throw new Refusal("invalid-input", `the value of ${name} must be a string or null`);
      parts.push(`${name}="${escapeAttr(value)}"`);
    }
    return parts.map((p) => ` ${p}`).join("");
  }

  #replacedSpan(nodeId, field) {
    const inside = this.#nodeIds.some((id) => id === nodeId || isDescendant(this.#byId, id, nodeId));
    const span = inside ? this.#spans.get(nodeId) : undefined;
    if (!span) throw new Refusal("invalid-input", `${field} must name a node that is being replaced, or one inside it`);
    return span;
  }
}

export async function resolveReplaceBlocks(projectRoot, edit) {
  const { component } = edit;
  if (!component || typeof component !== "object") {
    return refuse("invalid-input", "component payload is required for replaceBlocks");
  }
  try {
    return await replaceBlocks(projectRoot, component);
  } catch (err) {
    if (err instanceof Refusal || err instanceof BlockManifestError) return refuse(err.reason, err.message);
    if (err instanceof SpanResolutionError) {
      return refuse("no-match", "could not find the blocks in the page's source, so nothing was changed");
    }
    throw err;
  }
}

async function replaceBlocks(projectRoot, { path: file, baseVersion, nodeIds, nodes }) {
  if (!validPath(file)) return refuse("invalid-input", `not a project-relative .astro path: ${file}`);
  if (!Array.isArray(nodeIds) || nodeIds.length === 0 || !Array.isArray(nodes) || nodes.length === 0) {
    return refuse("invalid-input", "replaceBlocks requires at least one of component.nodeIds and of component.nodes");
  }
  const loaded = await loadFresh(projectRoot, file, baseVersion);
  if (loaded.error) return loaded.error;
  const { source, byId, rootId } = loaded;

  const parent = byId.get(byId.get(nodeIds[0])?.parentId);
  if (!parent) return refuse("no-match", "no block found at the given id — the file may have changed");
  // Text between two of the blocks is a child too, so it breaks the run and is never deleted unseen.
  const first = parent.childIds.indexOf(nodeIds[0]);
  if (nodeIds.some((id, i) => parent.childIds[first + i] !== id)) {
    return refuse("invalid-input", "nodeIds must be consecutive children of one parent, in order");
  }

  const spans = resolveAllSpans(byId, rootId, source);
  const replaced = nodeIds.map((id) => spans.get(id));
  if (replaced.some((span) => !span)) return refuse("invalid-input", "replaceBlocks can't replace a bare text node");
  if (!onlySpaceBetween(source, replaced)) {
    return refuse("unsupported-content", "there is a comment between the blocks — refusing rather than deleting it");
  }
  const start = replaced[0][0];
  const end = replaced.at(-1)[1];

  const indent = start === 0 ? "" : ownLineIndent(source, start);
  const writer = new MarkupWriter({ file, projectRoot, source, byId, spans, nodeIds, nodes });
  const markup = nodes.map((spec) => writer.write(spec, indent)).join(indent === null ? "" : `\n${indent}`);

  // Raw markup is all that its sender wants there, such as an inverse.
  if (!nodes.some((spec) => spec.kind === "raw") && losesComment(source.slice(start, end), markup)) {
    return refuse("unsupported-content", "there is a comment in the blocks — refusing rather than deleting it");
  }

  const chain = writer.componentPaths.length === 0 ? null : findImportChain(projectRoot, writer.componentPaths, file);
  if (chain) {
    return refuse("nests-itself", `inserting this would put ${file} inside itself: ${[file, ...chain].join(" → ")}`);
  }

  const removedComponents = nodeIds.flatMap((id) => collectComponentTags(byId, id));
  const body = source.slice(0, start) + markup + source.slice(end);
  const withImports = writer.imports.length === 0 ? { source: body } : addImports(body, writer.imports);
  if (withImports.error) return refuse("invalid-input", withImports.error);
  const final = pruneImports(withImports.source, removedComponents);

  // Only the frontmatter in front of the blocks can have changed length since `body`.
  const newStart = start + final.length - body.length;
  const newIds = await writtenBlocks(final, newStart, newStart + markup.length, { byId, spans, start, end });
  if (!newIds) {
    return refuse("invalid-input", "the new blocks don't read back as whole blocks in their place — refusing rather than damaging the page");
  }

  const raw = { kind: "raw", markup: source.slice(start, end) };
  const imports = importsForComponents(file, source, removedComponents);
  if (imports.length > 0) raw.imports = imports;
  return {
    file,
    range: { start: 0, end: source.length },
    replacement: final,
    inverse: { op: "replaceBlocks", component: { path: file, nodeIds: newIds, nodes: [raw] } },
  };
}

function losesComment(before, after) {
  const count = (source) => source.split("<!--").length;
  return count(after) < count(before);
}

function onlySpaceBetween(source, spans) {
  return spans.every((span, i) => i === 0 || /^\s*$/.test(source.slice(spans[i - 1][1], span[0])));
}

function pruneImports(source, names) {
  const fm = source.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!fm || names.length === 0) return source;
  const [whole, open, body] = fm;
  let pruned = body;
  for (const name of new Set(names)) pruned = pruneImportIfUnused(pruned, source.slice(whole.length), name).source;
  return source.slice(0, open.length) + pruned + source.slice(open.length + body.length);
}

/**
 * The ids of the top-level blocks at [`start`, `end`) of the written source, or null when the new
 * markup isn't whole blocks there. An unclosed tag in raw markup swallows what comes after it, so
 * the blocks outside the range must also be the same ones as before the edit.
 */
async function writtenBlocks(source, start, end, before) {
  const { ast } = await parse(source, { position: true });
  const { byId, rootId } = buildTemplateNodeIndex(ast, source);
  let spans;
  try {
    spans = resolveAllSpans(byId, rootId, source);
  } catch (err) {
    if (!(err instanceof SpanResolutionError)) throw err;
    return null;
  }
  const inside = (span) => span !== undefined && span[0] >= start && span[1] <= end;
  const blocks = [...spans].filter(([id, span]) => inside(span) && !inside(spans.get(byId.get(id).parentId)));
  blocks.sort(([, a], [, b]) => a[0] - b[0]);
  const blockSpans = blocks.map(([, span]) => span);
  if (blocks.length === 0 || blockSpans[0][0] !== start || blockSpans.at(-1)[1] !== end) return null;
  if (!onlySpaceBetween(source, blockSpans)) return null;
  const outside = (index, all, from, to) =>
    [...all].filter(([, s]) => s[0] < from || s[1] > to).map(([id]) => index.get(id).tag ?? "").join(" ");
  if (outside(byId, spans, start, end) !== outside(before.byId, before.spans, before.start, before.end)) return null;
  return blocks.map(([id]) => id);
}
