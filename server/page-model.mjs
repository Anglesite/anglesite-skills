import { readFileSync } from "node:fs";
import { join, normalize, dirname, sep } from "node:path";
import { parse } from "@astrojs/compiler";
import { fileVersion } from "./file-version.mjs";
import { buildTemplateNodeIndex, toPublicNode } from "./component-node-index.mjs";
import { parseImports } from "./frontmatter-imports.mjs";
import { loadBlockManifest, indexManifestByPath, BlockManifestError } from "./block-manifest.mjs";
import { editableTextByNode } from "./text-run-edit.mjs";
import { SpanResolutionError, resolveAllSpans } from "./component-structure-edit.mjs";

export class PageModelError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

function validPagePath(relPath) {
  return (
    typeof relPath === "string" &&
    relPath.endsWith(".astro") &&
    !normalize(relPath).startsWith("..") &&
    !relPath.startsWith("/")
  );
}

/** Resolves each locally-imported tag name to a project-relative path via the page's own
 *  frontmatter default imports — the join key against the block manifest's `path` field.
 *  Only relative specifiers are resolved; a package import is never a theme block. */
function resolveComponentPaths(relPath, frontmatterSource) {
  const pageDir = dirname(relPath);
  const byLocalName = new Map();
  for (const { localName, specifier } of parseImports(frontmatterSource ?? "")) {
    if (!specifier.startsWith(".")) continue;
    const resolved = normalize(join(pageDir, specifier)).split(sep).join("/");
    byLocalName.set(localName, resolved);
  }
  return byLocalName;
}

/** Adds the editable-text fields from `editableTextByNode` (#2393): `runs` on a node `editText`
 *  can rewrite without loss, `textEditable: false` on one whose text it would refuse. Both are
 *  absent everywhere else, so a reader that doesn't know them sees the same tree as before. A formula
 *  that is a node of its own gets `math`, and no children. */
function annotateText(node, editable) {
  const entry = editable.get(node.id);
  return { ...node, children: node.children.map((c) => annotateText(c, editable)), ...(entry ?? {}) };
}

/** Marks where HTML comments are (#2831), because the tree has no node for them: `commentBefore: true`
 *  on a node with one between it and the sibling before it, and `commentInside: true` on a node with
 *  one beside its children. An edit that joins the two siblings, or that takes the last child out of
 *  the node, would delete the comment. */
function annotateComments(node, spans, source) {
  const isComment = (from, to) => from !== undefined && to !== undefined && source.slice(from, to).includes("<!--");
  const [start, end] = spans.get(node.id) ?? [];
  let previousEnd;
  let inside = false;
  const children = node.children.map((child) => {
    const [childStart, childEnd] = spans.get(child.id) ?? [];
    const before = isComment(previousEnd, childStart);
    inside ||= before || (previousEnd === undefined && isComment(start, childStart));
    previousEnd = childEnd;
    return { ...annotateComments(child, spans, source), ...(before ? { commentBefore: true } : {}) };
  });
  inside ||= isComment(previousEnd, end);
  return { ...node, children, ...(inside ? { commentInside: true } : {}) };
}

/** Where each node is in the source, or nothing when the source and the tree can't be matched. */
function spansOf(byId, rootId, source) {
  try {
    return resolveAllSpans(byId, rootId, source);
  } catch (err) {
    if (err instanceof SpanResolutionError) return new Map();
    throw err;
  }
}

function annotateBlocks(node, byLocalName, manifestByPath) {
  let block = null;
  if (node.kind === "component" && node.tag) {
    const path = byLocalName.get(node.tag);
    const entry = path ? manifestByPath.get(path) : undefined;
    if (entry) {
      block = {
        manifestPath: entry.path,
        name: entry.name,
        description: entry.description,
        icon: entry.icon,
        propEditors: entry.propEditors,
        slots: entry.slots,
      };
    }
  }
  return { ...node, block, children: node.children.map((c) => annotateBlocks(c, byLocalName, manifestByPath)) };
}

/** `marks` are the inline elements that the reader knows, as `INLINE` names them. Without it, they are
 *  those of v1.18.0. */
export async function buildPageModel(projectRoot, relPath, marks) {
  if (!validPagePath(relPath)) {
    throw new PageModelError("invalid-input", `not a project-relative .astro path: ${relPath}`);
  }
  const absPath = join(projectRoot, relPath);
  let source;
  try {
    source = readFileSync(absPath, "utf-8");
  } catch (err) {
    throw new PageModelError("read-failed", `read ${relPath}: ${err.message}`);
  }
  let ast;
  try {
    ({ ast } = await parse(source, { position: true }));
  } catch (err) {
    throw new PageModelError("parse-failed", `parse ${relPath}: ${err.message}`);
  }
  const { byId, rootId } = buildTemplateNodeIndex(ast, source);
  const tree = annotateComments(
    annotateText(toPublicNode(byId, rootId), editableTextByNode(byId, rootId, source, marks)),
    spansOf(byId, rootId, source), source);
  const fmNode = (ast.children ?? []).find((n) => n.type === "frontmatter");
  const byLocalName = resolveComponentPaths(relPath, fmNode?.value ?? "");
  let manifest;
  try {
    manifest = loadBlockManifest(projectRoot);
  } catch (err) {
    // Surface the real BlockManifestError reason (parse-failed/invalid-manifest) rather than
    // letting it propagate as an untyped exception the tool handler would report as
    // "internal-error" — matching how every other PageModelError reason here is surfaced.
    if (!(err instanceof BlockManifestError)) throw err;
    throw new PageModelError(err.reason, err.message);
  }
  const manifestByPath = indexManifestByPath(manifest);
  return { version: fileVersion(source), path: relPath, tree: annotateBlocks(tree, byLocalName, manifestByPath) };
}
